'use strict';
/* Proactive status monitor (v9). Deterministic, no AI, so every flag can be explained and tested.
 *
 * scan(db, now)        -> flags found right now, each with a plain-language "why" built from the record
 * sync(db, now, opts)  -> merges the scan into db.monitor: tracks first seen, escalation level, notifications,
 *                         acknowledgement and documented closure; closes a flag by itself when its cause clears
 * ack / close          -> a named person acknowledges or closes a flag; a closure needs a reason (and a note
 *                         when the reason is "not needed")
 *
 * Flag types:
 *   clearance_delay    a pre-op step (consent, bloods, ECG/anaesthetic review, MRSA, pre-authorisation) not done and
 *                      overdue, or still open close to the operation date
 *   followup_missed    a post-op step (follow-up visit, physiotherapy, teach-back, calls) open well past its due date
 *   handoff_incomplete an alert nobody acknowledged, a patient message nobody answered, a doctor-only task waiting,
 *                      or a "tell the patient" task left open
 *   trend_worsening    the patient's own readings moving the wrong way over several days (temperature, pulse,
 *                      CRP, pain, knee bending, calf swelling)
 *
 * Thresholds below are ILLUSTRATIVE DRAFTS for the prototype. A clinician must set and sign them off before real use. */

var HOUR = 3600 * 1000, DAY = 24 * HOUR;

var CFG = {
  clearanceOverdueH: 24,        // a clearance step this far past due is flagged
  clearanceSoonDays: 7,         // an unfinished clearance step this close to the operation is flagged even if not yet overdue
  clearanceRedDays: 3,          // red when the operation is this close
  followupOverdueDays: 2,
  followupRedDays: 7,
  alertAckMin: { EMERGENCY: 15, 'SAME-DAY': 60, other: 240 },
  messageUnansweredH: 4,
  doctorTaskWaitH: 48,
  abnormalH: { red: 4, amber: 24 },   // an auto-detected abnormal result with no recorded action after this long
  tellPatientH: 24,
  // minutes after "since" at which a flag moves up: level 1 = a doctor sees it, level 2 = the chief doctor sees it
  escalateH: { red: [4, 24], amber: [24, 72] }
};

var CLEARANCE_RE = /consent|bloods|ecg|anaesthetic|mrsa|pre-?auth|insurance|medical clearance|clearance|blood-?thinner|anticoag/i;
var CLEARANCE_KINDS = { review: 1, screen: 1, appt: 1, admin: 1, med: 1 };   // med: the blood-thinner stop/restart plan before surgery
var FOLLOW_KINDS = { appt: 1, physio: 1, call: 1, teachback: 1, brief: 1 };

var CLOSE_REASONS = {
  done: 'The step was done',
  resolved: 'The problem was assessed and dealt with',
  rescheduled: 'Operation or visit was rescheduled',
  not_needed: 'Not needed for this patient',
  patient_declined: 'Patient declined or cannot attend',
  duplicate: 'Duplicate of another flag'
};

function dayStr(ms) { return new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }); }
function when(ms, now) {
  var d = Math.round((now - ms) / DAY * 10) / 10, h = Math.round((now - ms) / HOUR);
  if (Math.abs(now - ms) < 48 * HOUR) return h >= 0 ? h + ' h ago' : 'in ' + (-h) + ' h';
  var dd = Math.round(Math.abs(d));
  return d >= 0 ? dd + ' days ago' : 'in ' + dd + ' days';
}
function otMsOf(pt) { return new Date(pt.otDate + 'T08:00:00').getTime(); }
function dayRel(otMs, at) { var a = new Date(otMs), b = new Date(at); return Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / DAY); }

function flag(type, level, pt, key, owner, since, title, why, next, extra) {
  return Object.assign({ id: type + ':' + pt.id + ':' + key, type: type, level: level, pid: pt.id, name: pt.name, rn: pt.rn, owner: owner,
    since: since, title: title, why: why, next: next }, extra || {});
}

function scan(db, now) {
  now = now || Date.now();
  var out = [];
  var pts = db.patients.filter(function (p) { return p.active; });
  var byId = {}; pts.forEach(function (p) { byId[p.id] = p; });

  // ---- pre-op clearance delays and missed post-op follow-ups ----
  db.tasks.forEach(function (t) {
    var pt = byId[t.pid]; if (!pt || t.state !== 'open' || t.auto || !pt.otDate) return;
    var ot = otMsOf(pt), day = dayRel(ot, now), toOp = Math.round((ot - now) / DAY * 10) / 10;
    var pre = t.due < 0;
    if (pre && day < 0 && (CLEARANCE_KINDS[t.kind] || CLEARANCE_RE.test(t.title))) {
      var overdueH = (now - t.dueAt) / HOUR, soon = toOp <= CFG.clearanceSoonDays;
      if (overdueH >= CFG.clearanceOverdueH || soon) {
        var red = toOp <= CFG.clearanceRedDays;
        var dueTxt = t.dueAt < now ? 'was due ' + dayStr(t.dueAt) + ' (' + when(t.dueAt, now) + ')' : 'is due ' + dayStr(t.dueAt);
        out.push(flag('clearance_delay', red ? 'red' : 'amber', pt, t.id, t.owner, Math.min(t.dueAt, now),
          'Pre-op step not done: ' + t.title,
          '"' + t.title + '" ' + dueTxt + ' and is still open. The operation is on ' + dayStr(ot) + ' (' + (toOp < 1 ? 'today or tomorrow' : 'in ' + Math.round(toOp) + ' days') + ').' + (red ? ' Inside ' + CFG.clearanceRedDays + ' days of surgery an open clearance step can stop the case going ahead.' : ''),
          'Owner completes it, or tells the surgeon so the date can be moved.', { taskId: t.id, opDate: pt.otDate }));
      }
    } else if (day >= 0 && t.due >= 0 && FOLLOW_KINDS[t.kind] && t.dueAt < now - CFG.followupOverdueDays * DAY) {
      var late = Math.round((now - t.dueAt) / DAY);
      out.push(flag('followup_missed', late >= CFG.followupRedDays ? 'red' : 'amber', pt, t.id, t.owner, t.dueAt,
        'Post-op step missed: ' + t.title,
        '"' + t.title + '" was due ' + dayStr(t.dueAt) + ' (' + late + ' days ago) and is still open. The patient is on post-op day ' + day + '.',
        'Contact the patient, complete or rebook the step, and record it.', { taskId: t.id, opDate: pt.otDate }));
    }
  });

  // ---- incomplete handoffs ----
  db.alerts.forEach(function (a) {
    var pt = byId[a.pid]; if (!pt || a.ackAt) return;
    var lim = (CFG.alertAckMin[a.cls] || CFG.alertAckMin.other) * 60000;
    if (now - a.at >= lim) {
      out.push(flag('handoff_incomplete', a.cls === 'EMERGENCY' || a.cls === 'SAME-DAY' ? 'red' : 'amber', pt, 'alert-' + a.id, 'clinician', a.at,
        'Alert nobody has acknowledged',
        'A ' + a.cls + ' alert was raised ' + when(a.at, now) + ' and no one has acknowledged it (target: ' + Math.round(lim / 60000) + ' min). Patient said: "' + String(a.text || '').slice(0, 120) + '"',
        'Acknowledge it and decide who calls the patient.', { alertId: a.id }));
    }
  });
  var lastStaff = {}; db.messages.forEach(function (m) { if (m.who === 'staff') lastStaff[m.pid] = Math.max(lastStaff[m.pid] || 0, m.at); });
  db.messages.forEach(function (m) {
    var pt = byId[m.pid]; if (!pt || !m.needsStaff || m.handled) return;
    if ((now - m.at) >= CFG.messageUnansweredH * HOUR && (lastStaff[m.pid] || 0) < m.at) {
      out.push(flag('handoff_incomplete', 'amber', pt, 'msg-' + m.id, 'clinic_coordinator', m.at,
        'Patient message with no staff reply',
        'The patient wrote ' + when(m.at, now) + ' and the message was passed to staff, but nobody has replied or marked it handled. "' + String(m.text || '').slice(0, 120) + '"',
        'Reply in the Inbox or mark it handled with a reason.', { messageId: m.id }));
    }
  });
  db.tasks.forEach(function (t) {
    var pt = byId[t.pid]; if (!pt || t.state !== 'open' || t.auto) return;
    if ((t.owner === 'surgeon' || t.owner === 'clinician') && t.dueAt < now - CFG.doctorTaskWaitH * HOUR && !(t.due < 0 && CLEARANCE_KINDS[t.kind])) {
      out.push(flag('handoff_incomplete', 'amber', pt, 'doc-' + t.id, t.owner, t.dueAt,
        'Waiting on a doctor: ' + t.title, 'This step belongs to a doctor and has been open ' + when(t.dueAt, now).replace(' ago', '') + ' past its due date. Nurses cannot close it.',
        'Doctor reviews and closes it, or hands it to someone named.', { taskId: t.id }));
    }
    if (/tell the patient the new operation date/i.test(t.title) && t.createdAt && now - t.createdAt >= CFG.tellPatientH * HOUR) {
      out.push(flag('handoff_incomplete', 'amber', pt, 'tell-' + t.id, t.owner, t.createdAt,
        'Patient not yet told about the new date', 'The operation was moved ' + when(t.createdAt, now) + ' and the task to tell the patient is still open.',
        'Call the patient, confirm they understood, and close the task.', { taskId: t.id }));
    }
  });

  // an abnormal result that raised a task, where nobody has recorded what was done (the alert may already be acknowledged)
  var dets = {}; (db.detections || []).forEach(function (d) { dets[d.id] = d; });
  var unackedDet = {}; db.alerts.forEach(function (a) { if (a.detId && !a.ackAt) unackedDet[a.detId] = 1; });
  db.tasks.forEach(function (t) {
    var pt = byId[t.pid]; if (!pt || t.state !== 'open' || !t.auto) return;
    var d = dets[t.detId] || {}, lvl = d.level === 'red' ? 'red' : 'amber', lim = CFG.abnormalH[lvl] * HOUR;
    if (unackedDet[t.detId] || now - t.createdAt < lim) return;   // an unacknowledged alert is already its own flag
    out.push(flag('handoff_incomplete', lvl, pt, 'abn-' + t.id, t.owner, t.createdAt,
      'Abnormal result not actioned',
      '"' + t.title.replace(/^Auto-detected: /, '') + '" was detected ' + when(t.createdAt, now) + '. No one has recorded what was done about it (target: ' + CFG.abnormalH[lvl] + ' h).',
      'Review the patient, record the action and the result on the task.', { taskId: t.id }));
  });

  // ---- longitudinal trends in the patient's own readings (post-op) ----
  var readings = db.readings || [];
  var TRENDS = [
    { p: 'temp', test: function (v) { return rising(v, 0.3) && v[v.length - 1] >= 37.8; }, msg: 'Temperature is climbing', unit: ' C', dec: 1 },
    { p: 'hr', test: function (v) { return rising(v, 4) && v[v.length - 1] >= 100; }, msg: 'Heart rate is climbing', unit: ' bpm', dec: 0 },
    { p: 'crp', test: function (v) { return rising(v, 1) && v[v.length - 1] >= 60 && v[v.length - 1] >= v[0] * 1.5; }, msg: 'CRP is rising', unit: ' mg/L', dec: 0 },
    { p: 'calf_diff', test: function (v) { return rising(v, 0.3) && v[v.length - 1] >= 2; }, msg: 'Calf swelling is increasing', unit: ' cm', dec: 1 },
    { p: 'pain', test: function (v) { return rising(v, 1) && v[v.length - 1] >= 6; }, msg: 'Pain score is rising', unit: '/10', dec: 0 }
  ];
  function rising(v, step) { if (v.length < 3) return false; var n = v.slice(-3); return n[1] - n[0] >= step * 0.5 && n[2] - n[1] >= step * 0.5 && n[2] - n[0] >= step; }
  pts.forEach(function (pt) {
    if (!pt.otDate) return;
    var ot = otMsOf(pt); if (now < ot) return;
    var mine = readings.filter(function (r) { return r.pid === pt.id && r.at >= ot - 12 * HOUR && r.at <= now && typeof r.value === 'number'; }).sort(function (a, b) { return a.at - b.at; });
    TRENDS.forEach(function (tr) {
      var rs = mine.filter(function (r) { return r.param === tr.p; }); if (rs.length < 3) return;
      var vals = rs.map(function (r) { return r.value; });
      if (!tr.test(vals)) return;
      var last3 = rs.slice(-3);
      out.push(flag('trend_worsening', 'amber', pt, tr.p, 'ward_nurse', last3[2].at,
        tr.msg + ' over the last 3 readings',
        tr.msg + ': ' + last3.map(function (r) { return r.value.toFixed(tr.dec) + tr.unit + ' (' + dayStr(r.at) + ')'; }).join(' → ') + '. Each reading may still be inside its own limit; the direction is the concern.',
        'Nurse rechecks and asks the surgeon to review if it keeps moving the same way.', { param: tr.p }));
    });
    // knee not bending: post-op day 10 or later and best flexion still under 60 degrees
    var fl = mine.filter(function (r) { return r.param === 'flexion'; });
    if (dayRel(ot, now) >= 10 && fl.length >= 2) {
      var best = Math.max.apply(null, fl.map(function (r) { return r.value; }));
      if (best < 60) out.push(flag('trend_worsening', 'amber', pt, 'flexion', 'physio', fl[fl.length - 1].at,
        'Knee bending not improving', 'On post-op day ' + dayRel(ot, now) + ' the best knee flexion recorded is ' + best + ' degrees (target 90 by 2 weeks), across ' + fl.length + ' readings.',
        'Physiotherapist reviews the plan and tells the surgeon.', { param: 'flexion' }));
    }
  });
  return out;
}

/* ---------- state: first seen, escalation, notifications, acknowledgement, closure ---------- */
function state(db) {
  db.monitor = db.monitor || { flags: {}, notifications: [] };
  db.monitor.flags = db.monitor.flags || {}; db.monitor.notifications = db.monitor.notifications || [];
  return db.monitor;
}
// Escalation is timed from the moment the monitor first told someone (or from when the cause began, if later), so that a
// backlog found on the first run does not alert the chief doctor about everything at once.
function levelFor(f, now, s) {
  // After "I have seen this" the clock restarts, so a flag that is seen but then left alone still moves up a level.
  var lim = CFG.escalateH[f.level] || CFG.escalateH.amber, age = (now - Math.max(f.since, s && s.firstSeen ? s.firstSeen : f.since, s && s.ackAt ? s.ackAt : 0)) / HOUR;
  return age >= lim[1] ? 2 : age >= lim[0] ? 1 : 0;
}
var LEVEL_TO = ['Owner', 'Doctor on duty', 'Chief doctor'];

function sync(db, now, opts) {
  now = now || Date.now(); opts = opts || {};
  var st = state(db), uid = opts.uid || function () { return Math.random().toString(36).slice(2, 10); };
  var found = scan(db, now), seen = {};
  found.forEach(function (f) {
    seen[f.id] = 1;
    var s = st.flags[f.id];
    if (!s || s.closedAt) {
      if (s && s.closedAt && s.closedBy !== 'system') {
        // closed by a person: stays closed unless the cause has clearly come back after the closure
        if (f.since <= s.closedAt) { return; }
      }
      s = st.flags[f.id] = { id: f.id, firstSeen: now, notified: [], history: [{ at: now, by: 'system', what: 'flag raised' }] };
    }
    s.level = f.level; s.since = f.since;
    var lv = levelFor(f, now, s);
    var top = s.notified.length ? Math.max.apply(null, s.notified) : -1;
    // announce each level once, in order; after "I have seen this" the clock restarts, so only a new, higher level is sent
    for (var i = top + 1; i <= lv; i++) {
      s.notified.push(i);
      st.notifications.push({ id: uid(), at: now, flagId: f.id, pid: f.pid, level: i, to: i === 0 ? f.owner : i === 1 ? 'doctor' : 'chief', toLabel: i === 0 ? (opts.owners && opts.owners[f.owner]) || f.owner : LEVEL_TO[i],
        text: (i ? 'ESCALATED to ' + LEVEL_TO[i] + ': ' : '') + f.title + ' (' + f.name + ', ' + f.rn + ')', read: false });
      s.history.push({ at: now, by: 'system', what: i === 0 ? 'notified ' + ((opts.owners && opts.owners[f.owner]) || f.owner) : 'escalated to ' + LEVEL_TO[i] });
    }
  });
  // anything we were tracking that no longer shows up has cleared by itself
  Object.keys(st.flags).forEach(function (id) {
    var s = st.flags[id];
    if (!seen[id] && !s.closedAt) { s.closedAt = now; s.closedBy = 'system'; s.closedReason = 'resolved'; s.closedNote = 'The cause is no longer present in the record.'; s.history.push({ at: now, by: 'system', what: 'closed: cause cleared' }); }
  });
  if (st.notifications.length > 500) st.notifications.splice(0, st.notifications.length - 500);
  Object.keys(st.flags).forEach(function (id) { var s = st.flags[id]; if (s.closedAt && now - s.closedAt > 30 * DAY) delete st.flags[id]; });   // keep the file small; the audit log keeps the record
  return found.filter(function (f) { var s = st.flags[f.id]; return s && !s.closedAt; }).map(function (f) { return merge(f, st.flags[f.id], now); });
}
function merge(f, s, now) {
  var lv = Math.max(levelFor(f, now, s), s.notified.length ? Math.max.apply(null, s.notified) : 0);   // never shown lower than already announced
  return Object.assign({}, f, { escalation: lv, escalationLabel: LEVEL_TO[lv],
    firstSeen: s.firstSeen, ackBy: s.ackBy || null, ackAt: s.ackAt || null, history: s.history });
}
function ack(db, id, by, now) {
  var s = state(db).flags[id]; if (!s || s.closedAt) return { error: 'not_found' };
  now = now || Date.now(); s.ackBy = by; s.ackAt = now; s.ackLevel = (s.notified.length ? Math.max.apply(null, s.notified) : 0); s.history.push({ at: now, by: by, what: 'acknowledged' });
  return { ok: true };
}
function close(db, id, by, reason, note, now) {
  var s = state(db).flags[id]; if (!s || s.closedAt) return { error: 'not_found' };
  if (!CLOSE_REASONS[reason]) return { error: 'reason_required', reasons: CLOSE_REASONS };
  note = String(note || '').trim().slice(0, 300);
  if ((reason === 'not_needed' || reason === 'patient_declined' || reason === 'duplicate') && note.length < 5) return { error: 'note_required' };
  now = now || Date.now(); s.closedAt = now; s.closedBy = by; s.closedReason = reason; s.closedNote = note; s.history.push({ at: now, by: by, what: 'closed: ' + CLOSE_REASONS[reason] + (note ? ' (' + note + ')' : '') });
  return { ok: true };
}
function closedRecent(db, n) {
  var st = state(db);
  return Object.keys(st.flags).map(function (k) { return st.flags[k]; }).filter(function (s) { return s.closedAt; }).sort(function (a, b) { return b.closedAt - a.closedAt; }).slice(0, n || 20);
}

module.exports = { CFG: CFG, CLOSE_REASONS: CLOSE_REASONS, scan: scan, sync: sync, ack: ack, close: close, state: state, closedRecent: closedRecent, levelFor: levelFor };

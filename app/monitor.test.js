'use strict';
/* Tests for app/monitor.js (the proactive status monitor). Run: node app/monitor.test.js */
var M = require('./monitor.js');
var pass = 0, fail = 0;
function ok(c, m) { if (c) pass++; else { fail++; console.log('FAIL ' + m); } }
var H = 3600 * 1000, D = 24 * H;
var NOW = new Date('2026-12-02T10:00:00').getTime();
function dstr(ms) { var d = new Date(ms); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function mkdb(opDays, tasks, extra) {
  var ot = NOW + opDays * D;
  var db = { patients: [{ id: 'p1', name: 'Tan M.', rn: 'RN1', active: true, otDate: dstr(ot) }], tasks: [], alerts: [], messages: [], readings: [], audit: [] };
  var otMs = new Date(dstr(ot) + 'T08:00:00').getTime();
  (tasks || []).forEach(function (t, i) { db.tasks.push(Object.assign({ id: 't' + i, pid: 'p1', state: 'open', createdAt: NOW - 20 * D, dueAt: otMs + t.due * D }, t)); });
  return Object.assign(db, extra || {});
}
function types(fl) { return fl.map(function (f) { return f.type; }); }

// 1. clearance delay: bloods open, operation in 2 days -> red, owner is the pre-op nurse, explanation names the step and the dates
var db = mkdb(2, [{ title: 'Pre-op bloods (Hb, HbA1c) reviewed', owner: 'preop_nurse', kind: 'screen', due: -14 }]);
var f = M.scan(db, NOW);
ok(f.length === 1 && f[0].type === 'clearance_delay', 'bloods overdue near surgery is flagged');
ok(f[0] && f[0].level === 'red', 'inside 3 days of surgery is red');
ok(f[0] && f[0].owner === 'preop_nurse', 'flag keeps the task owner');
ok(f[0] && /Pre-op bloods/.test(f[0].why) && /operation is on/.test(f[0].why) && /was due/.test(f[0].why), 'why quotes the step, its due date and the operation date');

// 2. no flag when done, or when far from surgery and not yet overdue
db = mkdb(2, [{ title: 'Pre-op bloods (Hb, HbA1c) reviewed', owner: 'preop_nurse', kind: 'screen', due: -14, state: 'done' }]);
ok(M.scan(db, NOW).length === 0, 'a done step is not flagged');
db = mkdb(30, [{ title: 'ECG and anaesthetic review', owner: 'preop_nurse', kind: 'appt', due: -10 }]);
ok(M.scan(db, NOW).length === 0, 'open step 30 days before surgery, not yet due, is not flagged');
db = mkdb(30, [{ title: 'Consent and surgical plan confirmed', owner: 'surgeon', kind: 'review', due: -33 }]);
ok(types(M.scan(db, NOW)).join() === 'clearance_delay', 'an overdue step is flagged even when surgery is far away');
db = mkdb(5, [{ title: 'Consent and surgical plan confirmed', owner: 'surgeon', kind: 'review', due: -14 }]);
ok(M.scan(db, NOW)[0].level === 'amber', '5 days before surgery is amber, not red');
db = mkdb(2, [{ title: 'Auto-detected: Hb low', owner: 'surgeon', kind: 'auto', auto: true, due: -14 }]);
f = M.scan(db, NOW);
ok(f.length === 1 && f[0].title === 'Abnormal result not actioned', 'an old auto-detected task is one "not actioned" flag, not a clearance flag');
db = mkdb(10, [{ title: 'Auto-detected: High fever after surgery', owner: 'surgeon', kind: 'auto', auto: true, due: 0, detId: 'd1', createdAt: NOW - 5 * H }], { detections: [{ id: 'd1', level: 'red' }], alerts: [{ id: 'a9', pid: 'p1', cls: 'SAME-DAY', detId: 'd1', at: NOW - 5 * H, ackAt: NOW - 4 * H }] });
f = M.scan(db, NOW);
ok(f.length === 1 && f[0].level === 'red' && /not actioned/.test(f[0].title), 'red abnormal result acknowledged but not actioned for 5 h is flagged red');
db.alerts[0].ackAt = null;
ok(M.scan(db, NOW).every(function (x) { return !/not actioned/.test(x.title); }), 'while its alert is unacknowledged, the alert flag stands alone (no double flag)');
db = mkdb(5, [{ title: 'Blood-thinner stop/restart plan told to patient', owner: 'preop_nurse', kind: 'med', due: -8 }]);
ok(types(M.scan(db, NOW)).join() === 'clearance_delay', 'the blood-thinner plan counts as a pre-op clearance step');

// 3. missed follow-up after surgery
db = mkdb(-5, [{ title: 'Follow-up visit booked and attended', owner: 'clinic_coordinator', kind: 'appt', due: -2 }]);
ok(M.scan(db, NOW).length === 0, 'a post-op step not yet due is fine');
db = mkdb(-20, [{ title: 'Follow-up visit booked and attended', owner: 'clinic_coordinator', kind: 'appt', due: 14 }]);
f = M.scan(db, NOW);
ok(f.length === 1 && f[0].type === 'followup_missed' && f[0].level === 'amber', 'follow-up 4 days late is an amber missed follow-up');
db = mkdb(-30, [{ title: 'Follow-up visit booked and attended', owner: 'clinic_coordinator', kind: 'appt', due: 14 }]);
ok(M.scan(db, NOW)[0].level === 'red', 'follow-up 14 days late is red');

// 4. incomplete handoffs
db = mkdb(10, [], { alerts: [{ id: 'a1', pid: 'p1', cls: 'EMERGENCY', text: 'chest pain', at: NOW - 20 * 60000 }] });
f = M.scan(db, NOW);
ok(f.length === 1 && f[0].type === 'handoff_incomplete' && f[0].level === 'red', 'emergency alert unacknowledged 20 min is red');
db.alerts[0].at = NOW - 5 * 60000; ok(M.scan(db, NOW).length === 0, 'emergency alert 5 min old is within target');
db.alerts[0].at = NOW - 20 * 60000; db.alerts[0].ackAt = NOW - 1000; ok(M.scan(db, NOW).length === 0, 'acknowledged alert is not flagged');
db = mkdb(10, [], { messages: [{ id: 'm1', pid: 'p1', who: 'patient', text: 'can I move my physio', at: NOW - 5 * H, needsStaff: true }] });
ok(types(M.scan(db, NOW)).join() === 'handoff_incomplete', 'patient message unanswered 5 h is flagged');
db.messages.push({ id: 'm2', pid: 'p1', who: 'staff', text: 'yes', at: NOW - 1 * H });
ok(M.scan(db, NOW).length === 0, 'a later staff reply clears it');
db = mkdb(10, [{ title: 'Review plan with surgeon', owner: 'surgeon', kind: 'call', due: 3, dueAt: NOW - 3 * D }]);
db.tasks[0].dueAt = NOW - 3 * D;
ok(M.scan(db, NOW).some(function (x) { return /Waiting on a doctor/.test(x.title); }), 'doctor-only task waiting 3 days is a handoff flag');
db = mkdb(10, [{ title: 'Tell the patient the new operation date (2026-12-12, was 2026-12-09)', owner: 'clinic_coordinator', kind: 'admin', due: 0, createdAt: NOW - 30 * H, dueAt: NOW - 30 * H }]);
ok(M.scan(db, NOW).some(function (x) { return /not yet told/.test(x.title); }), 'unannounced date change is flagged after 24 h');

// 5. trends over readings
function rd(param, vals, startDay) { return vals.map(function (v, i) { return { id: param + i, pid: 'p1', param: param, value: v, at: NOW - (vals.length - 1 - i) * D }; }); }
db = mkdb(-5, [], { readings: rd('temp', [37.2, 37.6, 38.0]) });
f = M.scan(db, NOW);
ok(f.length === 1 && f[0].type === 'trend_worsening' && /37\.2/.test(f[0].why) && /38\.0/.test(f[0].why), 'rising temperature across 3 readings is flagged and lists the values');
db = mkdb(-5, [], { readings: rd('temp', [37.2, 37.1, 37.3]) }); ok(M.scan(db, NOW).length === 0, 'flat temperature is not flagged');
db = mkdb(-5, [], { readings: rd('temp', [37.9, 38.2]) }); ok(M.scan(db, NOW).length === 0, 'two readings are not a trend');
db = mkdb(-5, [], { readings: rd('crp', [40, 70, 120]) }); ok(types(M.scan(db, NOW)).join() === 'trend_worsening', 'CRP rising 3x is flagged');
db = mkdb(-12, [], { readings: rd('flexion', [30, 40, 45]) }); ok(M.scan(db, NOW).some(function (x) { return /Knee bending/.test(x.title); }), 'knee under 60 degrees on day 12 is flagged');
db = mkdb(-12, [], { readings: rd('flexion', [30, 60, 85]) }); ok(M.scan(db, NOW).length === 0, 'knee that reached 85 is not flagged');
db = mkdb(3, [], { readings: rd('temp', [37.2, 37.6, 38.0]) }); ok(M.scan(db, NOW).length === 0, 'readings before the operation do not make a post-op trend');

// 6. every flag is explainable and owned
db = mkdb(2, [{ title: 'ECG and anaesthetic review', owner: 'preop_nurse', kind: 'appt', due: -10 }, { title: 'Consent and surgical plan confirmed', owner: 'surgeon', kind: 'review', due: -14 }],
  { alerts: [{ id: 'a1', pid: 'p1', cls: 'SAME-DAY', text: 'wound ooze', at: NOW - 3 * H }] });
f = M.scan(db, NOW);
var ids = {}; f.forEach(function (x) { ids[x.id] = 1; });
ok(f.length === 3 && Object.keys(ids).length === 3, 'three distinct flags with distinct ids');
ok(f.every(function (x) { return x.owner && x.why && x.why.length > 30 && x.next && x.title && x.since; }), 'every flag has an owner, a reason, a next step and a start time');

// 7. sync: notifications, escalation, acknowledgement, closure
var n = 0, uid = function () { return 'n' + (++n); };
var OW = { preop_nurse: 'Pre-op nurse', surgeon: 'Surgeon' };
db = mkdb(2, [{ title: 'ECG and anaesthetic review', owner: 'preop_nurse', kind: 'appt', due: -10 }]);
var live = M.sync(db, NOW, { uid: uid, owners: OW });
var st = M.state(db);
ok(live.length === 1 && st.notifications.length === 1 && st.notifications[0].to === 'preop_nurse' && st.notifications[0].level === 0, 'first sight notifies the owner');
M.sync(db, NOW + 1 * H, { uid: uid, owners: OW }); ok(st.notifications.length === 1, 'no repeat notification while nothing changes');
live = M.sync(db, NOW + 5 * H, { uid: uid, owners: OW });
ok(st.notifications.length === 2 && st.notifications[1].level === 1 && /ESCALATED/.test(st.notifications[1].text) && live[0].escalation >= 1, 'a red flag open for 4+ h escalates to the doctor');
live = M.sync(db, NOW + 30 * H, { uid: uid, owners: OW });
ok(st.notifications.length === 3 && st.notifications[2].to === 'chief', 'and to the chief doctor after 24 h');
ok(M.ack(db, live[0].id, 'Dr Demo', NOW + 31 * H).ok && M.sync(db, NOW + 31 * H, { uid: uid })[0].ackBy === 'Dr Demo', 'acknowledgement is recorded with the name');
// closure needs a reason, and a note for some reasons
var id = live[0].id;
ok(M.close(db, id, 'Dr Demo', '', '', NOW).error === 'reason_required', 'closing without a reason is refused');
ok(M.close(db, id, 'Dr Demo', 'made_up', '', NOW).error === 'reason_required', 'an unknown reason is refused');
ok(M.close(db, id, 'Dr Demo', 'not_needed', '', NOW).error === 'note_required', '"not needed" needs a note');
ok(M.close(db, id, 'Dr Demo', 'not_needed', 'patient had ECG at another hospital', NOW + 32 * H).ok, 'a reason plus a note closes it');
ok(M.sync(db, NOW + 33 * H, { uid: uid }).length === 0, 'a closed flag stays closed while the cause remains');
ok(M.state(db).flags[id].history.some(function (h) { return /closed/.test(h.what) && /Dr Demo/.test(h.by); }), 'the closure is in the flag history with who and why');
ok(M.closedRecent(db, 5).length === 1 && M.closedRecent(db, 5)[0].closedBy === 'Dr Demo', 'closed flags can be listed');

// 7b. "I have seen this" does not silence a flag for ever
db = mkdb(2, [{ title: 'ECG and anaesthetic review', owner: 'preop_nurse', kind: 'appt', due: -10 }]);
M.sync(db, NOW, { uid: uid, owners: OW }); var fid7 = M.scan(db, NOW)[0].id;
M.ack(db, fid7, 'Nurse A', NOW + H);
var nb = M.state(db).notifications.length;
M.sync(db, NOW + 3 * H, { uid: uid }); ok(M.state(db).notifications.length === nb, 'no escalation soon after it was seen');
var lv7 = M.sync(db, NOW + 6 * H, { uid: uid });
ok(M.state(db).notifications.length === nb + 1 && M.state(db).notifications[nb].to === 'doctor' && lv7[0].escalation === 1, 'seen but left alone for 4+ h (red): escalates to the doctor');

// 8. a flag clears by itself when the step is done, and comes back if it recurs
db = mkdb(2, [{ title: 'ECG and anaesthetic review', owner: 'preop_nurse', kind: 'appt', due: -10 }]);
M.sync(db, NOW, { uid: uid });
db.tasks[0].state = 'done';
ok(M.sync(db, NOW + H, { uid: uid }).length === 0, 'completing the step clears the flag');
var cl = M.closedRecent(db, 5)[0]; ok(cl && cl.closedBy === 'system' && cl.closedReason === 'resolved', 'self-cleared flag is closed by the system with a reason');
db.tasks[0].state = 'open';
ok(M.sync(db, NOW + 2 * H, { uid: uid }).length === 1, 'reopened step raises a fresh flag');

// 9. the seeded demo produces flags a person can read
var os = require('os'), fs = require('fs'), path = require('path');
var tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'periloop-mon-'));
process.env.PERILOOP_DATA = tmp;
var S = require('./server.js'); S.init();
var demo = M.scan(S.store.db, Date.now());
ok(S.store.db.patients.length >= 20, 'demo seeded (' + S.store.db.patients.length + ' patients)');
ok(demo.length >= 3, 'demo cases produce several flags (' + demo.length + ')');
ok(demo.every(function (x) { return x.owner && x.why && x.next; }), 'every demo flag has an owner, reason and next step');
var tcount = {}; demo.forEach(function (x) { tcount[x.type] = (tcount[x.type] || 0) + 1; });
console.log('  demo flags by type: ' + JSON.stringify(tcount));

// 10. over HTTP: login, role-focused list, acknowledge, closure rules, notifications
var http = require('http');
function call(port, method, url, body, cookie) {
  return new Promise(function (resolve) {
    var data = body ? JSON.stringify(body) : null;
    var req = http.request({ port: port, method: method, path: url, headers: Object.assign({ 'x-requested-with': 'periloop' }, data ? { 'content-type': 'application/json' } : {}, cookie ? { cookie: cookie } : {}) }, function (res) {
      var b = ''; res.on('data', function (c) { b += c; }); res.on('end', function () { var j = null; try { j = JSON.parse(b); } catch (e) { /* */ } resolve({ status: res.statusCode, json: j, cookie: (res.headers['set-cookie'] || [''])[0].split(';')[0] }); });
    });
    if (data) req.write(data); req.end();
  });
}
var srv = S.createServer();
srv.listen(0, async function () {
  var port = srv.address().port;
  var no = await call(port, 'GET', '/api/monitor');
  ok(no.status === 401, 'monitor needs a login');
  var ln = await call(port, 'POST', '/api/login', { username: 'nurse', password: 'nurse-demo-1' });
  var nc = ln.cookie; ok(!!nc, 'nurse logs in');
  var ld = await call(port, 'POST', '/api/login', { username: 'doctor', password: 'doctor-demo-1' });
  var dc = ld.cookie;
  var nm = await call(port, 'GET', '/api/monitor', null, nc), dm = await call(port, 'GET', '/api/monitor', null, dc);
  ok(nm.status === 200 && nm.json.flags.length > 0, 'nurse gets flags (' + (nm.json && nm.json.flags.length) + ')');
  var nurseOwn = nm.json.flags.filter(function (f) { return f.mine; });
  ok(nurseOwn.length > 0 && nurseOwn.every(function (f) { return f.owner !== 'surgeon' && f.owner !== 'clinician' || f.escalation >= 1; }), 'the nurse "mine" list holds nurse-owned flags');
  var docOwn = dm.json.flags.filter(function (f) { return f.mine; });
  ok(docOwn.every(function (f) { return f.owner === 'surgeon' || f.owner === 'clinician' || f.escalation >= 1 || f.level === 'red'; }), 'the doctor "mine" list holds doctor-owned, red or escalated flags');
  ok(dm.json.flags.filter(function (f) { return f.level === 'red'; }).every(function (f) { return f.mine; }), 'every red flag is on the doctor list');
  ok(nm.json.flags.every(function (f) { return f.why && f.next && f.ownerLabel; }), 'every flag over HTTP carries why, next step and owner label');
  var sm = await call(port, 'GET', '/api/summary', null, nc);
  ok(sm.json.flagsOpen === nm.json.flags.length, 'summary flag count matches the list');
  var fid = nm.json.flags[0].id;
  var a1 = await call(port, 'POST', '/api/monitor/' + encodeURIComponent(fid) + '/ack', {}, nc);
  ok(a1.status === 200, 'acknowledge works');
  var c0 = await call(port, 'POST', '/api/monitor/' + encodeURIComponent(fid) + '/close', {}, nc);
  ok(c0.status === 400 && c0.json.error === 'reason_required', 'close without a reason is refused over HTTP');
  var c1 = await call(port, 'POST', '/api/monitor/' + encodeURIComponent(fid) + '/close', { reason: 'not_needed', note: '' }, nc);
  ok(c1.status === 400 && c1.json.error === 'note_required', 'close "not needed" without a note is refused');
  var c2 = await call(port, 'POST', '/api/monitor/' + encodeURIComponent(fid) + '/close', { reason: 'done', note: 'completed this morning' }, nc);
  ok(c2.status === 200, 'close with a reason works');
  var after = await call(port, 'GET', '/api/monitor', null, nc);
  ok(after.json.flags.every(function (f) { return f.id !== fid; }) && after.json.closed.some(function (c) { return c.id === fid && c.closedBy === 'Nurse Demo' && /done|step/i.test(c.reason); }), 'closed flag leaves the list and appears in the closure log with who and why');
  ok(S.store.db.audit.some(function (x) { return /status flag close/.test(x.what); }), 'closure is in the audit log');
  var unk = await call(port, 'POST', '/api/monitor/nope/ack', {}, nc); ok(unk.status === 404, 'unknown flag is 404');
  var withTask = after.json.flags.find(function (f) { return f.taskId && f.owner !== 'surgeon' && f.owner !== 'clinician'; });
  if (withTask) {
    var e0 = await call(port, 'POST', '/api/monitor/' + encodeURIComponent(withTask.id) + '/close', { reason: 'done', note: '' }, nc);
    ok(e0.status === 400 && e0.json.error === 'evidence_required', '"done" on a checklist step needs a note as evidence');
    var e1 = await call(port, 'POST', '/api/monitor/' + encodeURIComponent(withTask.id) + '/close', { reason: 'done', note: 'physio seen today, plan restarted' }, nc);
    var tk = S.store.db.tasks.find(function (t) { return t.id === withTask.taskId; });
    ok(e1.status === 200 && tk.state === 'done' && /physio seen/.test(tk.evidence) && tk.doneBy === 'Nurse Demo', 'closing the flag as done also closes the checklist step, with the note as evidence');
  } else ok(false, 'demo has a nurse flag with a task');
  // a doctor-only step cannot be closed as done by a nurse through the flag either
  var fut = S.store.db.patients.filter(function (x) { return x.active && new Date(x.otDate + 'T08:00:00').getTime() > Date.now() + 36 * 3600 * 1000; })[0];
  var ot9 = new Date(fut.otDate + 'T08:00:00').getTime();
  S.store.db.tasks.push({ id: 'testdoc1', pid: fut.id, title: 'Consent and surgical plan confirmed', owner: 'surgeon', kind: 'review', due: -14, dueAt: Math.min(ot9 - 14 * D, Date.now() - 2 * D), state: 'open', createdAt: Date.now() - 20 * D });
  var dl = await call(port, 'GET', '/api/monitor', null, nc), dfl = dl.json.flags.find(function (f) { return f.taskId === 'testdoc1'; });
  ok(!!dfl && dfl.owner === 'surgeon', 'test doctor step is flagged');
  var dn = await call(port, 'POST', '/api/monitor/' + encodeURIComponent(dfl.id) + '/close', { reason: 'done', note: 'consent signed' }, nc);
  ok(dn.status === 403 && S.store.db.tasks.find(function (t) { return t.id === 'testdoc1'; }).state === 'open', 'a nurse cannot close a doctor-only step as done through its flag');
  var dd = await call(port, 'POST', '/api/monitor/' + encodeURIComponent(dfl.id) + '/close', { reason: 'done', note: 'consent signed' }, dc);
  ok(dd.status === 200 && S.store.db.tasks.find(function (t) { return t.id === 'testdoc1'; }).state === 'done', 'the doctor can');
  srv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nmonitor: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
});

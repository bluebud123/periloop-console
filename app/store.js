'use strict';
// Tiny JSON-file store. One file, written atomically (temp file, then rename). No dependencies.
// v9: encryption at rest. When PERILOOP_KEY is set, the file is AES-256-GCM encrypted (key derived with scrypt from the
// passphrase and a random salt kept in the file). GCM also detects tampering: a changed file will not open.
// A plain file is upgraded to an encrypted one on the next save once a key is set. An encrypted file with no key, or the
// wrong key, stops the server with a clear message instead of starting empty.
var fs = require('fs'), path = require('path'), crypto = require('crypto');

function deriveKey(pass, salt) { return crypto.scryptSync(String(pass), salt, 32, { N: 16384, r: 8, p: 1 }); }
function seal(obj, key, salt) {
  var iv = crypto.randomBytes(12);
  var c = crypto.createCipheriv('aes-256-gcm', key, iv);
  var data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return JSON.stringify({ enc: 'aes-256-gcm', v: 1, kdf: 'scrypt', salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') });
}
function unseal(wrapper, pass) {
  var salt = Buffer.from(wrapper.salt, 'base64'), key = deriveKey(pass, salt);
  var d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(wrapper.iv, 'base64'));
  d.setAuthTag(Buffer.from(wrapper.tag, 'base64'));
  var txt = Buffer.concat([d.update(Buffer.from(wrapper.data, 'base64')), d.final()]).toString('utf8');
  return { db: JSON.parse(txt), salt: salt, key: key };
}

function open(dir, opts) {
  opts = opts || {};
  var pass = opts.key !== undefined ? opts.key : process.env.PERILOOP_KEY;
  if (pass !== undefined && pass !== null && String(pass).length && String(pass).length < 16) throw new Error('PERILOOP_KEY must be at least 16 characters.');
  if (pass === '') pass = null;
  fs.mkdirSync(dir, { recursive: true });
  var file = path.join(dir, 'db.json');
  var db = null, salt = null, key = null, wasPlain = false;
  var raw = null; try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { raw = null; }
  if (raw) {
    var parsed = null; try { parsed = JSON.parse(raw); } catch (e) { parsed = null; }
    if (parsed && parsed.enc === 'aes-256-gcm') {
      if (!pass) throw new Error('The data file is encrypted. Set PERILOOP_KEY to the same passphrase used before to open it.');
      try { var u = unseal(parsed, pass); db = u.db; salt = u.salt; key = u.key; } catch (e) { throw new Error('The data file could not be decrypted: wrong PERILOOP_KEY, or the file was changed.'); }
    } else { db = parsed; wasPlain = !!parsed; }
  }
  if (pass && !salt) salt = crypto.randomBytes(16);
  if (pass && !key) key = deriveKey(pass, salt);   // derived once, not on every save
  function save() {
    var tmp = file + '.tmp';
    fs.writeFileSync(tmp, pass ? seal(db, key, salt) : JSON.stringify(db, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
    wasPlain = !pass;
  }
  return { get db() { return db; }, set db(v) { db = v; }, save: save, file: file, encrypted: !!pass, get upgradePending() { return !!pass && wasPlain; } };
}
module.exports = { open: open };

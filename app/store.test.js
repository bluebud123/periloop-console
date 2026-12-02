'use strict';
/* Tests for app/store.js encryption at rest. Run: node app/store.test.js */
var Store = require('./store.js'), fs = require('fs'), os = require('os'), path = require('path');
var pass = 0, fail = 0;
function ok(c, m) { if (c) pass++; else { fail++; console.log('FAIL ' + m); } }
function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'pl-store-')); }
var KEY = 'correct horse battery staple 42';
var SECRET = { patients: [{ name: 'Tan M.', rn: 'RN-SECRET-123' }] };

// plain (no key): readable JSON, same as before
var d1 = tmp(), s1 = Store.open(d1, { key: null }); s1.db = SECRET; s1.save();
ok(!s1.encrypted && /RN-SECRET-123/.test(fs.readFileSync(s1.file, 'utf8')), 'without a key the file is plain JSON');

// encrypted: the record number is not in the file, it reopens with the key
var d2 = tmp(), s2 = Store.open(d2, { key: KEY }); s2.db = SECRET; s2.save();
var raw = fs.readFileSync(s2.file, 'utf8');
ok(s2.encrypted && !/RN-SECRET-123|Tan M\./.test(raw) && JSON.parse(raw).enc === 'aes-256-gcm', 'with a key the file holds no readable patient data');
ok((fs.statSync(s2.file).mode & 0o077) === 0, 'the data file is readable by its owner only');
ok(Store.open(d2, { key: KEY }).db.patients[0].rn === 'RN-SECRET-123', 'reopens with the right key');
var e1 = ''; try { Store.open(d2, { key: 'a different passphrase!!' }); } catch (e) { e1 = e.message; }
ok(/could not be decrypted/.test(e1), 'the wrong key is refused, not silently started empty');
var e2 = ''; try { Store.open(d2, { key: null }); } catch (e) { e2 = e.message; }
ok(/encrypted\. Set PERILOOP_KEY/.test(e2), 'no key on an encrypted file is refused with a clear message');

// tampering is detected
var w = JSON.parse(raw), b = Buffer.from(w.data, 'base64'); b[5] ^= 1; w.data = b.toString('base64'); fs.writeFileSync(s2.file, JSON.stringify(w));
var e3 = ''; try { Store.open(d2, { key: KEY }); } catch (e) { e3 = e.message; }
ok(/could not be decrypted/.test(e3), 'a changed byte in the file is detected');

// upgrade: a plain file becomes encrypted on the next save once a key is set
var s3 = Store.open(d1, { key: KEY });
ok(s3.db.patients[0].rn === 'RN-SECRET-123' && s3.upgradePending, 'a plain file opens with a key and is marked for upgrade');
s3.save();
ok(!/RN-SECRET-123/.test(fs.readFileSync(s3.file, 'utf8')) && !s3.upgradePending, 'after one save it is encrypted');
ok(Store.open(d1, { key: KEY }).db.patients[0].rn === 'RN-SECRET-123', 'and reopens');

// a short key is refused
var e4 = ''; try { Store.open(tmp(), { key: 'short' }); } catch (e) { e4 = e.message; }
ok(/at least 16/.test(e4), 'a key under 16 characters is refused');

// each save uses a fresh IV
var d5 = tmp(), s5 = Store.open(d5, { key: KEY }); s5.db = SECRET; s5.save(); var iv1 = JSON.parse(fs.readFileSync(s5.file, 'utf8')).iv; s5.save(); var iv2 = JSON.parse(fs.readFileSync(s5.file, 'utf8')).iv;
ok(iv1 !== iv2, 'every save uses a new IV');

console.log('store: ' + pass + ' PASS, ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);

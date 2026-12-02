'use strict';
/* End-to-end check of v9 encryption: the real server, started with PERILOOP_KEY and a TLS certificate.
 * Run: node app/security.test.js   (needs openssl to make a throwaway self-signed certificate) */
var cp = require('child_process'), fs = require('fs'), os = require('os'), path = require('path'), https = require('https');
var pass = 0, fail = 0;
function ok(c, m) { if (c) pass++; else { fail++; console.log('FAIL ' + m); } }
var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-sec-'));
try { cp.execSync('openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 1 -subj /CN=localhost 2>/dev/null', { cwd: dir }); }
catch (e) { console.log('security: SKIPPED (openssl not available)'); process.exit(0); }
var PORT = 8000 + Math.floor(Math.random() * 900);
var env = Object.assign({}, process.env, { PORT: String(PORT), PERILOOP_DATA: path.join(dir, 'data'), PERILOOP_KEY: 'test passphrase for periloop v9', PERILOOP_TLS_CERT: path.join(dir, 'cert.pem'), PERILOOP_TLS_KEY: path.join(dir, 'key.pem') });
var srv = cp.spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: env });
var log = ''; srv.stdout.on('data', function (d) { log += d; }); srv.stderr.on('data', function (d) { log += d; });
function req(method, p, body, cookie) {
  return new Promise(function (resolve) {
    var data = body ? JSON.stringify(body) : null;
    var r = https.request({ host: 'localhost', port: PORT, method: method, path: p, rejectUnauthorized: false, headers: Object.assign({ 'x-requested-with': 'periloop' }, data ? { 'content-type': 'application/json' } : {}, cookie ? { cookie: cookie } : {}) }, function (res) {
      var b = ''; res.on('data', function (c) { b += c; }); res.on('end', function () { var j = null; try { j = JSON.parse(b); } catch (e) { /* */ } resolve({ status: res.statusCode, json: j, setCookie: (res.headers['set-cookie'] || [''])[0] }); });
    });
    r.on('error', function (e) { resolve({ status: 0, error: e.message }); });
    if (data) r.write(data); r.end();
  });
}
setTimeout(async function () {
  var h = await req('GET', '/healthz');
  ok(h.status === 200, 'server answers over HTTPS');
  var l = await req('POST', '/api/login', { username: 'nurse', password: 'nurse-demo-1' });
  ok(l.status === 200 && /; Secure/.test(l.setCookie) && /HttpOnly/.test(l.setCookie), 'session cookie is Secure and HttpOnly over HTTPS');
  var sm = await req('GET', '/api/summary', null, l.setCookie.split(';')[0]);
  ok(sm.json && sm.json.encrypted === true && sm.json.https === true, 'summary reports encrypted storage and HTTPS');
  var raw = fs.readFileSync(path.join(dir, 'data', 'db.json'), 'utf8');
  ok(JSON.parse(raw).enc === 'aes-256-gcm' && !/FIC-TKR|nurse-demo|Fict /.test(raw), 'data file on disk is encrypted (no demo names or record numbers readable)');
  ok(/encrypted, AES-256-GCM/.test(log) && /HTTPS: on/.test(log), 'startup log says storage is encrypted and HTTPS is on');
  srv.kill();
  // restarting with the wrong key must refuse to start rather than lose data
  var bad = cp.spawnSync(process.execPath, [path.join(__dirname, 'server.js')], { env: Object.assign({}, env, { PERILOOP_KEY: 'the wrong passphrase entirely' }), timeout: 8000 });
  ok(bad.status !== 0 && /could not be decrypted/.test(String(bad.stderr) + String(bad.stdout)), 'restart with the wrong key stops with a clear message');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('security: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
}, 3000);

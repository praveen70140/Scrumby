const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('./node_modules/typescript');

function setup(initialToken, reset = false) {
  const contexts = new Map();
  const timers = new Set();
  let storedToken = initialToken;
  let apiToken;
  let changes = 0;
  let now = Date.now();
  class EventEmitter {
    event = () => ({ dispose() {} });
    fire() { changes++; }
    dispose() {}
  }
  const overrides = {
    vscode: {
      EventEmitter,
      commands: { async executeCommand(command, key, value) {
        assert.equal(command, 'setContext');
        contexts.set(key, value);
      } },
    },
    fs: { existsSync: () => reset, unlinkSync: () => { reset = false; } },
    '../utils/Paths': { Paths: { getBaseDir: () => '/unused' } },
  };
  const js = ts.transpileModule(fs.readFileSync(path.join(__dirname, 'src/api/Auth.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext('(function(require,module,exports){' + js + '\n})', {
    Buffer, console, Date: { now: () => now },
    setTimeout(callback) { const timer = { callback }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  })(name => overrides[name] ?? require(name), module, module.exports);
  const auth = new module.exports.Auth({
    async get() { return storedToken; },
    async store(key, value) { storedToken = value; },
    async delete() { storedToken = undefined; },
  }, { setToken(value) { apiToken = value; } });
  return { auth, contexts, timers, advance(ms) { now += ms; },
    get apiToken() { return apiToken; }, get changes() { return changes; } };
}

function token(role, exp = Math.floor(Date.now() / 1000) + 3600) {
  return 'header.' + Buffer.from(JSON.stringify({ role, exp })).toString('base64url') + '.signature';
}

test('signed-out activation clears sidebar role and authentication state', async () => {
  const s = setup();
  await s.auth.init();
  assert.equal(s.contexts.get('scrim.isLoggedIn'), false);
  assert.equal(s.contexts.get('scrim.userRole'), undefined);
  assert.equal(s.timers.size, 0);
});

for (const role of ['student', 'teacher']) {
  test(`restores a ${role} session and switches roles on login`, async () => {
    const saved = token(role);
    const s = setup(saved);
    await s.auth.init();
    assert.equal(s.apiToken, saved);
    assert.equal(s.contexts.get('scrim.isLoggedIn'), true);
    assert.equal(s.contexts.get('scrim.userRole'), role);
    assert.equal(await s.auth.isLoggedIn(), true);
    await s.auth.setToken(token(role === 'student' ? 'teacher' : 'student'));
    assert.equal(s.contexts.get('scrim.userRole'), role === 'student' ? 'teacher' : 'student');
    assert.equal(s.timers.size, 1);
    await s.auth.clearToken();
    assert.equal(s.contexts.get('scrim.isLoggedIn'), false);
    assert.equal(s.contexts.get('scrim.userRole'), undefined);
    assert.equal(s.apiToken, undefined);
    assert.equal(s.timers.size, 0);
    assert.equal(s.changes, 3);
  });
}

for (const saved of ['invalid', token('teacher', 1), token('student', 'invalid')]) {
  test(`rejects malformed or expired sessions: ${saved}`, async () => {
    const s = setup(saved);
    await s.auth.init();
    assert.equal(await s.auth.isLoggedIn(), false);
    assert.equal(s.contexts.get('scrim.isLoggedIn'), false);
    await assert.rejects(s.auth.setToken(saved), /Invalid or expired session/);
  });
}

test('reset marker clears a stored teacher session', async () => {
  const s = setup(token('teacher'), true);
  await s.auth.init();
  assert.equal(s.contexts.get('scrim.isLoggedIn'), false);
  assert.equal(await s.auth.getToken(), undefined);
});

test('session expiry automatically restores the signed-out sidebar', async () => {
  const s = setup(token('student'));
  await s.auth.init();
  const timer = [...s.timers][0];
  s.advance(3601 * 1000);
  timer.callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.contexts.get('scrim.isLoggedIn'), false);
  assert.equal(s.contexts.get('scrim.userRole'), undefined);
  assert.equal(s.apiToken, undefined);
  assert.equal(s.timers.size, 0);
});

test('disposing authentication cancels the session timer', async () => {
  const s = setup(token('teacher'));
  await s.auth.init();
  s.auth.dispose();
  assert.equal(s.timers.size, 0);
});

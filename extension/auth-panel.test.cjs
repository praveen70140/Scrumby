const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('./node_modules/typescript');

function setup(overrides = {}) {
  const panels = [], calls = [], sessions = [];
  const vscode = {
    ViewColumn: { One: 1 },
    window: {
      showInformationMessage() {},
      createWebviewPanel(type, title, column, options) {
        const panel = { title, options, disposed: false, messages: [], reveal() {},
          onDidDispose(fn) { this.onDispose = fn; },
          dispose() { this.disposed = true; this.onDispose(); },
          webview: {
            html: '',
            onDidReceiveMessage(fn) { panel.receive = fn; return { dispose() {} }; },
            async postMessage(message) { panel.messages.push(message); },
          },
        };
        panels.push(panel);
        return panel;
      },
    },
  };
  const js = ts.transpileModule(fs.readFileSync(path.join(__dirname, 'src/ui/AuthPanel.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext('(function(require,module,exports){' + js + '\n})', { Buffer, console, Error })(
    name => name === 'vscode' ? vscode : require(name), module, module.exports);
  const api = {
    async register(...args) { calls.push(['register', ...args]); return { token: 'session' }; },
    async login(...args) { calls.push(['login', ...args]); return { token: 'session' }; },
    ...overrides,
  };
  const auth = new module.exports.AuthPanel(api, { async setToken(value) { sessions.push(value); } }, Promise.resolve());
  return { auth, panels, calls, sessions };
}
const signup = { type: 'submit', email: 'learner@example.com', username: 'learner', password: 'password123', confirmPassword: 'password123', role: 'student' };

test('signup renders all fields, accessible radio cards, and a restricted CSP', () => {
  const s = setup(); s.auth.show('signup');
  const html = s.panels[0].webview.html;
  for (const field of ['email', 'username', 'password', 'confirmPassword']) assert.ok(html.includes(`id="${field}"`));
  assert.equal((html.match(/type="radio" name="role"/g) || []).length, 2);
  assert.ok(html.includes('value="student"'));
  assert.ok(html.includes('value="teacher"'));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(!html.includes("'unsafe-inline'"));
  assert.ok(html.includes('role="alert"'));
  new vm.Script(html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]);
});

for (const role of ['student', 'teacher']) {
  test(`signup sends only the selected ${role} role and stores the session`, async () => {
    const s = setup(); s.auth.show('signup');
    await s.panels[0].receive({ ...signup, email: ' learner@example.com ', role });
    assert.deepEqual(s.calls, [['register', 'learner@example.com', 'learner', 'password123', role]]);
    assert.deepEqual(s.sessions, ['session']);
    assert.equal(s.panels[0].disposed, true);
  });
}

test('invalid signup fields and mismatched passwords never reach the API', async () => {
  const s = setup(); s.auth.show('signup');
  const panel = s.panels[0];
  await panel.receive({ ...signup, email: 'bad', username: 'x', password: 'short', confirmPassword: 'different', role: 'admin' });
  assert.equal(s.calls.length, 0);
  assert.deepEqual(Object.keys(panel.messages[0].errors).sort(), ['confirmPassword', 'email', 'password', 'role', 'username']);
  assert.equal(panel.disposed, false);
});

test('login uses a trimmed email or username and preserves the password', async () => {
  const s = setup(); s.auth.show('login');
  assert.ok(s.panels[0].webview.html.includes('Email or username'));
  await s.panels[0].receive({ type: 'submit', identifier: ' learner ', password: ' password123 ' });
  assert.deepEqual(s.calls, [['login', 'learner', ' password123 ']]);
});

test('server errors stay in the form and allow retry', async () => {
  let attempt = 0;
  const s = setup({ async login() { if (!attempt++) throw new Error('Incorrect email, username, or password.'); return { token: 'retry' }; } });
  s.auth.show('login');
  const panel = s.panels[0];
  const message = { type: 'submit', identifier: 'learner', password: 'bad' };
  await panel.receive(message);
  assert.equal(panel.messages[0].message, 'Incorrect email, username, or password.');
  assert.equal(panel.disposed, false);
  await panel.receive(message);
  assert.deepEqual(s.sessions, ['retry']);
});

test('repeated submissions are ignored while a request is pending', async () => {
  let resolve;
  let requests = 0;
  const pending = new Promise(r => { resolve = r; });
  const s = setup({ async register() { requests++; return pending; } });
  s.auth.show('signup');
  const first = s.panels[0].receive(signup);
  await s.panels[0].receive(signup);
  assert.equal(requests, 1);
  resolve({ token: 'session' });
  await first;
});

test('switching form modes reuses the panel', async () => {
  const s = setup(); s.auth.show('signup');
  await s.panels[0].receive({ type: 'switch' });
  assert.equal(s.panels.length, 1);
  assert.equal(s.panels[0].title, 'Scrimba: Login');
});

test('closing and reopening while submitting gives a recoverable pending message', async () => {
  let resolve;
  const s = setup({ async register() { return new Promise(r => { resolve = r; }); } });
  s.auth.show('signup');
  const first = s.panels[0].receive(signup);
  await Promise.resolve();
  s.panels[0].dispose();
  s.auth.show('login');
  await s.panels[1].receive({ type: 'submit', identifier: 'learner', password: 'password123' });
  assert.match(s.panels[1].messages[0].message, /in progress/);
  resolve({ token: 'session' });
  await first;
  assert.equal(s.panels[1].disposed, true);
});

test('webview validates confirmation, blocks double clicks, and recovers after server errors', () => {
  const s = setup(); s.auth.show('signup');
  const elements = new Map();
  for (const id of ['account-form', 'submit', 'switch', 'form-error', ...['email', 'username', 'password', 'confirmPassword', 'role'].flatMap(name => [name, name + '-error'])]) {
    elements.set(id, { id, attributes: {}, textContent: '', hidden: false, disabled: false, listeners: {},
      addEventListener(type, fn) { this.listeners[type] = fn; },
      setAttribute(key, value) { this.attributes[key] = value; },
      removeAttribute(key) { delete this.attributes[key]; }, focus() {},
    });
  }
  const inputs = ['email', 'username', 'password', 'confirmPassword'].map(id => elements.get(id));
  const form = elements.get('account-form');
  form.querySelectorAll = () => inputs;
  form.querySelector = () => inputs.find(input => input.attributes['aria-invalid'] === 'true');
  const submitted = [], listeners = {};
  let data = { ...signup, confirmPassword: 'different' };
  vm.runInNewContext(s.panels[0].webview.html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1], {
    acquireVsCodeApi: () => ({ postMessage(message) { submitted.push(message); } }),
    document: { getElementById: id => elements.get(id), querySelectorAll: () => [...elements.values()].filter(e => e.id.endsWith('-error')) },
    window: { addEventListener(type, fn) { listeners[type] = fn; } },
    FormData: class { constructor() { return Object.entries(data); } }, TextEncoder,
  });
  const submit = () => form.listeners.submit({ preventDefault() {} });
  submit();
  assert.equal(submitted.length, 0);
  assert.equal(elements.get('confirmPassword-error').textContent, 'Passwords do not match.');
  data.confirmPassword = data.password;
  submit(); submit();
  assert.equal(submitted.length, 1);
  assert.equal(elements.get('submit').disabled, true);
  assert.equal(submitted[0].role, 'student');
  listeners.message({ data: { type: 'error', message: 'Account already exists.', errors: {} } });
  assert.equal(elements.get('submit').disabled, false);
  assert.equal(elements.get('form-error').textContent, 'Account already exists.');
  submit();
  assert.equal(submitted.length, 2);
});

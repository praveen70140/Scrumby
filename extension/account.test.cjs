const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('./node_modules/typescript');

function setup(overrides = {}, role = 'student') {
  const panels = [], calls = [], listeners = new Set();
  let token = 'original';
  const user = { id: '1', username: 'learner', email: 'learner@example.com', role };
  const auth = {
    onDidChange(fn) { listeners.add(fn); return { dispose() { listeners.delete(fn); } }; },
    async getToken() { return token; },
    async setToken(value) { token = value; for (const listener of listeners) listener(); },
    async clearToken() { token = undefined; for (const listener of listeners) listener(); },
  };
  function webview() {
    return { html: '', options: {}, messages: [],
      onDidReceiveMessage(fn) { this.receive = fn; return { dispose() {} }; },
      async postMessage(message) { this.messages.push(message); },
    };
  }
  const vscode = {
    ViewColumn: { One: 1 },
    commands: { async executeCommand(command) { calls.push(['command', command]); } },
    window: {
      showInformationMessage() {}, showErrorMessage() {},
      createWebviewPanel() {
        const panel = { webview: webview(), disposed: false, reveal() {},
          onDidDispose(fn) { this.onDispose = fn; },
          dispose() { this.disposed = true; this.onDispose(); },
        };
        panels.push(panel); return panel;
      },
    },
  };
  const api = {
    async getAccount() { calls.push(['get']); return { ...user }; },
    async updateAccount(changes) {
      calls.push(['update', changes]);
      Object.assign(user, Object.fromEntries(Object.entries(changes).filter(([key]) => ['username', 'email'].includes(key))));
      return { token: 'updated', user: { ...user } };
    },
    async deleteAccount(password) { calls.push(['delete', password]); return { success: true }; },
    ...overrides,
  };
  function load(file) {
    const js = ts.transpileModule(fs.readFileSync(path.join(__dirname, 'src/ui', file + '.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const module = { exports: {} };
    vm.runInNewContext('(function(require,module,exports){' + js + '\n})', { Buffer, console, Error })(
      name => name === 'vscode' ? vscode : name === './AccountHtml' ? load('AccountHtml') : require(name), module, module.exports);
    return module.exports;
  }
  const { MyAccountViewProvider } = load('MyAccountView');
  const { ManageAccountPanel } = load('ManageAccountPanel');
  const view = { visible: true, webview: webview(), onDidChangeVisibility() { return { dispose() {} }; }, onDidDispose() {} };
  return { auth, api, panels, calls, user, view,
    sidebar: new MyAccountViewProvider(api, auth), manage: new ManageAccountPanel(api, auth, Promise.resolve()),
    get token() { return token; },
  };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

for (const role of ['student', 'teacher']) {
  test(`${role} account card shows the role icon, username, and working actions`, async () => {
    const s = setup({}, role);
    s.sidebar.resolveWebviewView(s.view); await settle();
    const html = s.view.webview.html;
    assert.ok(html.includes('<svg'));
    assert.ok(html.includes('<strong>learner</strong>'));
    assert.ok(html.includes(`<span>${role === 'student' ? 'Student' : 'Teacher'}</span>`));
    assert.ok(html.includes('Manage Account'));
    assert.ok(html.includes('Log Out'));
    await s.view.webview.receive({ type: 'manage' });
    await s.view.webview.receive({ type: 'logout' });
    assert.deepEqual(s.calls.filter(call => call[0] === 'command'), [['command', 'scrim.manageAccount'], ['command', 'scrim.logout']]);
  });
}

test('account view escapes user text and offers retry/logout on loading errors', async () => {
  const s = setup(); s.user.username = '<script>bad()</script>';
  s.sidebar.resolveWebviewView(s.view); await settle();
  assert.ok(s.view.webview.html.includes('&lt;script&gt;'));
  s.api.getAccount = async () => { throw new Error('Server unavailable'); };
  await s.sidebar.refresh();
  assert.ok(s.view.webview.html.includes('Server unavailable'));
  assert.ok(s.view.webview.html.includes('id="retry"'));
  assert.ok(s.view.webview.html.includes('Log Out'));
});

test('logout clears the sidebar card even while its profile request is pending', async () => {
  let resolve;
  const s = setup({ getAccount() { return new Promise(r => { resolve = r; }); } });
  s.sidebar.resolveWebviewView(s.view); await settle();
  await s.auth.clearToken();
  resolve(s.user); await settle();
  assert.ok(!s.view.webview.html.includes('<strong>learner</strong>'));
  assert.ok(s.view.webview.html.includes('Please log in'));
});

test('management shows account details, password and deletion forms with valid scripts', async () => {
  const s = setup({}, 'teacher'); await s.manage.show();
  const html = s.panels[0].webview.html;
  for (const id of ['profile-username', 'profile-email', 'password-newPassword', 'password-confirmPassword', 'delete-confirmation']) assert.ok(html.includes(`id="${id}"`));
  assert.ok(html.includes('Your courses and lessons'));
  assert.ok(html.includes("default-src 'none'"));
  new vm.Script(html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]);
  await s.manage.show();
  assert.equal(s.panels.length, 1);
});

test('profile saves update the session and refresh the sidebar without closing management', async () => {
  const s = setup(); s.sidebar.resolveWebviewView(s.view); await settle();
  await s.manage.show(); const panel = s.panels[0];
  await panel.webview.receive({ type: 'profile', username: ' renamed ', email: ' new@example.com ', currentPassword: 'password123', role: 'teacher' });
  await settle();
  const changes = s.calls.find(call => call[0] === 'update')[1];
  assert.deepEqual(Object.keys(changes).sort(), ['currentPassword', 'email', 'username']);
  assert.equal(changes.username, 'renamed');
  assert.equal(s.token, 'updated');
  assert.equal(panel.disposed, false);
  assert.ok(s.view.webview.html.includes('<strong>renamed</strong>'));
  assert.equal(panel.webview.messages.at(-1).ok, true);
});

test('password mismatch and missing deletion confirmation never reach the backend', async () => {
  const s = setup(); await s.manage.show(); const panel = s.panels[0];
  await panel.webview.receive({ type: 'password', currentPassword: 'password123', newPassword: 'newpassword123', confirmPassword: 'different' });
  assert.equal(panel.webview.messages.at(-1).errors.confirmPassword, 'Passwords do not match.');
  await panel.webview.receive({ type: 'delete', currentPassword: 'password123' });
  assert.equal(panel.webview.messages.at(-1).errors.confirmation, 'Type DELETE to confirm.');
  assert.equal(s.calls.filter(call => ['update', 'delete'].includes(call[0])).length, 0);
});

test('valid password changes exclude the confirmation field from the API', async () => {
  const s = setup(); await s.manage.show();
  await s.panels[0].webview.receive({ type: 'password', currentPassword: 'password123', newPassword: 'newpassword123', confirmPassword: 'newpassword123' });
  const changes = s.calls.find(call => call[0] === 'update')[1];
  assert.deepEqual(Object.keys(changes).sort(), ['currentPassword', 'newPassword']);
  assert.equal(s.panels[0].webview.messages.at(-1).message, 'Password changed.');
});

test('confirmed deletion clears credentials and closes the management webview', async () => {
  const s = setup(); await s.manage.show();
  await s.panels[0].webview.receive({ type: 'delete', currentPassword: 'password123', confirmation: 'DELETE' });
  assert.equal(s.token, undefined);
  assert.equal(s.panels[0].disposed, true);
  assert.deepEqual(s.calls.find(call => call[0] === 'delete'), ['delete', 'password123']);
});

test('errors remain in the form and allow another submission', async () => {
  let attempt = 0;
  const s = setup({ async updateAccount() { if (!attempt++) throw new Error('Current password is incorrect.'); return { token: 'updated', user: s.user }; } });
  await s.manage.show(); const panel = s.panels[0];
  const message = { type: 'profile', username: 'learner', email: 'learner@example.com', currentPassword: 'password123' };
  await panel.webview.receive(message);
  assert.equal(panel.webview.messages.at(-1).message, 'Current password is incorrect.');
  assert.equal(panel.disposed, false);
  await panel.webview.receive(message);
  assert.equal(panel.webview.messages.at(-1).ok, true);
});

test('logging out during a pending update closes management and cannot restore the old session', async () => {
  let resolve;
  const s = setup({ async updateAccount() { return new Promise(r => { resolve = r; }); } });
  await s.manage.show(); const panel = s.panels[0];
  const pending = panel.webview.receive({ type: 'profile', username: 'learner', email: 'learner@example.com', currentPassword: 'password123' });
  await Promise.resolve();
  await s.auth.clearToken(); await settle();
  assert.equal(panel.disposed, true);
  resolve({ token: 'updated', user: s.user }); await pending;
  assert.equal(s.token, undefined);
});

test('Scrumby uses one navigation view and exposes account management from its footer', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  const views = manifest.contributes.views['scrim-sidebar'];
  assert.deepEqual(views, [{ id: 'scrim.home', name: 'Scrumby', type: 'webview' }]);
  const sidebar = fs.readFileSync(path.join(__dirname, 'media/experience/sidebar.js'), 'utf8');
  assert.match(sidebar, /Account & settings/);
});

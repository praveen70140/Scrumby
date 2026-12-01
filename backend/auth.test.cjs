const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('./node_modules/typescript');

function setup(options = {}) {
  const users = [];
  const payloads = [];
  const db = { user: {
    async findMany() { return users.map(({ id, email, username, role }) => ({ id, email, username, role })); },
    async findUnique({ where }) { const user = users.find(u => u.id === where.id); return user ? { id: user.id, email: user.email, username: user.username, role: user.role } : null; },
    async findFirst({ where }) {
      if (options.unavailable) throw new Error('database unavailable');
      return users.find(user => where.OR.some(clause => Object.entries(clause).every(([key, value]) => user[key] === value)));
    },
    async create({ data }) {
      if (options.conflict) throw { code: 'P2002' };
      const user = { id: String(users.length + 1), ...data };
      users.push(user);
      return user;
    },
  } };
  const overrides = {
    '../db': { db },
    bcryptjs: { async hash(password) { return 'hashed:' + password; }, async compare(password, hash) { return hash === 'hashed:' + password; } },
    jsonwebtoken: { sign(payload) { payloads.push(payload); return 'signed-session'; } },
    '../middleware/auth': { authMiddleware: async (c, next) => next() },
  };
  const js = ts.transpileModule(fs.readFileSync(path.join(__dirname, 'src/routes/auth.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext('(function(require,module,exports){' + js + '\n})', {
    Buffer, console, process: { env: { JWT_SECRET: options.noSecret ? undefined : 'test-secret', SCRIM_DEV_AUTH: options.devAuth, NODE_ENV: options.nodeEnv } },
  })(name => overrides[name] ?? require(name), module, module.exports);
  async function request(route, body) {
    const response = await module.exports.authRouter.request(route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  return { request, users, payloads, router: module.exports.authRouter };
}
const account = { email: 'learner@example.com', username: 'learner', password: 'password123', role: 'student' };

for (const role of ['student', 'teacher']) {
  test(`registration persists one ${role} role and includes it in the session`, async () => {
    const s = setup();
    const result = await s.request('/register', { ...account, role });
    assert.equal(result.status, 200);
    assert.equal(s.users[0].role, role);
    assert.equal(s.payloads[0].role, role);
    assert.equal(result.body.user.role, role);
    assert.equal(result.body.user.password_hash, undefined);
  });
}

test('registration rejects invalid fields and privileged or multiple roles', async () => {
  const s = setup();
  for (const patch of [{ email: 'invalid' }, { username: 'a@b' }, { password: 'short' }, { password: '🔒'.repeat(30) }, { role: 'admin' }, { role: ['student', 'teacher'] }]) {
    assert.equal((await s.request('/register', { ...account, ...patch })).status, 400);
  }
  assert.equal(s.users.length, 0);
});

test('duplicate email and username return a useful conflict response', async () => {
  const s = setup(); await s.request('/register', account);
  for (const patch of [{ username: 'another' }, { email: 'other@example.com' }]) {
    const result = await s.request('/register', { ...account, ...patch });
    assert.equal(result.status, 409);
    assert.match(result.body.error, /already exists/);
  }
  const race = setup({ conflict: true });
  assert.equal((await race.request('/register', account)).status, 409);
});

test('login accepts email, username, and the legacy email field', async () => {
  const s = setup(); await s.request('/register', { ...account, role: 'teacher' });
  for (const fields of [{ identifier: account.email }, { identifier: account.username }, { email: account.email }]) {
    const result = await s.request('/login', { ...fields, password: account.password });
    assert.equal(result.status, 200);
    assert.equal(result.body.user.role, 'teacher');
  }
});

test('incorrect credentials have a generic error and never issue a session', async () => {
  const s = setup(); await s.request('/register', account);
  for (const fields of [{ identifier: 'missing', password: account.password }, { identifier: account.username, password: 'wrong' }]) {
    const result = await s.request('/login', fields);
    assert.equal(result.status, 401);
    assert.equal(result.body.error, 'Incorrect email, username, or password.');
  }
  assert.equal(s.payloads.length, 1);
});

test('invalid JSON and field types produce 400 responses', async () => {
  const s = setup();
  for (const route of ['/register', '/login']) {
    const response = await s.router.request(route, { method: 'POST', body: '{invalid' });
    assert.equal(response.status, 400);
    assert.equal((await s.request(route, { email: {}, password: [] })).status, 400);
  }
});

test('server failures return retryable messages and missing secrets prevent writes', async () => {
  const s = setup({ unavailable: true });
  assert.equal((await s.request('/register', account)).status, 500);
  assert.equal((await s.request('/login', { identifier: account.email, password: account.password })).status, 500);
  const missing = setup({ noSecret: true });
  assert.equal((await missing.request('/register', account)).status, 500);
  assert.equal(missing.users.length, 0);
});

for (const options of [{ devAuth: 'false' }, { nodeEnv: 'production' }, { devAuth: 'true', nodeEnv: 'production' }]) {
  test(`development auth is hidden when disabled: ${JSON.stringify(options)}`, async () => {
    const s = setup(options);
    assert.equal((await s.router.request('/dev/users')).status, 404);
    assert.equal((await s.request('/dev/login', { userId: '1' })).status, 404);
    assert.equal(s.payloads.length, 0);
  });
}
test('development auth lists safe account fields and issues a marked session for the selected role', async () => {
  const s = setup({ nodeEnv: 'development' });
  await s.request('/register', { ...account, role: 'teacher' });
  const response = await s.router.request('/dev/users');
  const users = await response.json();
  assert.equal(response.status, 200);
  assert.equal(users[0].password_hash, undefined);
  assert.equal(users[0].role, 'teacher');
  assert.equal((await s.request('/dev/login', {})).status, 400);
  assert.equal((await s.request('/dev/login', { userId: 'missing' })).status, 404);
  const login = await s.request('/dev/login', { userId: users[0].id });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.password_hash, undefined);
  assert.equal(s.payloads.at(-1).development, true);
  assert.equal(s.payloads.at(-1).role, 'teacher');
});

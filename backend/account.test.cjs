const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('./node_modules/typescript');

function setup(options = {}) {
  let state = {
    users: [
      { id: '1', username: 'teacher', email: 'teacher@example.com', role: options.role || 'teacher', password_hash: 'hash:password123' },
      { id: '2', username: 'student', email: 'student@example.com', role: 'student', password_hash: 'hash:studentpass' },
    ],
    courses: [{ id: 'owned', author_id: '1' }, { id: 'other', author_id: '2' }],
    lessons: [{ id: 'owned-lesson', course_id: 'owned' }, { id: 'other-lesson', course_id: 'other' }],
    enrollments: [{ user_id: '1', course_id: 'other' }, { user_id: '2', course_id: 'owned' }, { user_id: '2', course_id: 'other' }],
    progress: [{ user_id: '1', lesson_id: 'other-lesson' }, { user_id: '2', lesson_id: 'owned-lesson' }, { user_id: '2', lesson_id: 'other-lesson' }],
  };
  const trace = [];
  const signed = [];
  const db = {
    user: {
      async findUnique({ where, select }) {
        if (options.unavailable) throw new Error('Database offline');
        const user = state.users.find(user => user.id === where.id);
        return user ? (select ? Object.fromEntries(Object.keys(select).map(key => [key, user[key]])) : { ...user }) : null;
      },
      async update({ where, data }) {
        if (state.users.some(user => user.id !== where.id && (user.username === data.username || user.email === data.email))) throw { code: 'P2002' };
        const user = state.users.find(user => user.id === where.id);
        Object.assign(user, data);
        return { ...user };
      },
      async delete({ where }) { trace.push('user'); state.users = state.users.filter(user => user.id !== where.id); },
    },
    progress: { async deleteMany({ where }) {
      trace.push('progress');
      const own = where.OR[0].user_id;
      const author = where.OR[1].lesson.course.author_id;
      state.progress = state.progress.filter(row => row.user_id !== own && !state.lessons.some(lesson => lesson.id === row.lesson_id && state.courses.some(course => course.id === lesson.course_id && course.author_id === author)));
    } },
    enrollment: { async deleteMany({ where }) {
      trace.push('enrollment');
      state.enrollments = state.enrollments.filter(row => row.user_id !== where.OR[0].user_id && !state.courses.some(course => course.id === row.course_id && course.author_id === where.OR[1].course.author_id));
    } },
    course: { async deleteMany({ where }) {
      trace.push('course');
      const ids = state.courses.filter(course => course.author_id === where.author_id).map(course => course.id);
      state.lessons = state.lessons.filter(lesson => !ids.includes(lesson.course_id));
      state.courses = state.courses.filter(course => !ids.includes(course.id));
      if (options.deleteFailure) throw new Error('Deletion failed');
    } },
    async $transaction(callback) {
      const before = structuredClone(state);
      try { return await callback(db); } catch (error) { state = before; throw error; }
    },
  };
  const jwt = {
    verify(token) { if (!/^session-[12]$/.test(token)) throw new Error('Invalid token'); return { sub: token.slice(-1), role: 'stale-role', email: 'stale@example.com', development: options.developmentSession }; },
    sign(payload) { signed.push(payload); return 'updated-session'; },
  };
  const overrides = {
    '../db': { db },
    jsonwebtoken: jwt,
    bcryptjs: { async compare(password, hash) { return hash === 'hash:' + password; }, async hash(password) { return 'hash:' + password; } },
  };
  function load(file) {
    const js = ts.transpileModule(fs.readFileSync(path.join(__dirname, 'src', file), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const module = { exports: {} };
    vm.runInNewContext('(function(require,module,exports){' + js + '\n})', { Buffer, console, process: { env: { JWT_SECRET: 'secret', NODE_ENV: options.nodeEnv, SCRIM_DEV_AUTH: options.devAuth } } })(
      name => overrides[name] ?? require(name), module, module.exports);
    return module.exports;
  }
  overrides['../middleware/auth'] = load('middleware/auth.ts');
  const { authRouter } = load('routes/auth.ts');
  async function request(method, body, token = 'session-1') {
    const response = await authRouter.request('/me', {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }
  return { request, trace, signed, get state() { return state; } };
}

test('account read and changes require a valid session', async () => {
  const s = setup();
  for (const method of ['GET', 'PATCH', 'DELETE']) {
    assert.equal((await s.request(method, undefined, '')).status, 401);
    assert.equal((await s.request(method, undefined, 'invalid')).status, 401);
  }
  const profile = await s.request('GET');
  assert.equal(profile.body.username, 'teacher');
  assert.equal(profile.body.password_hash, undefined);
});

for (const role of ['student', 'teacher']) {
  test(`${role} can update their own username and email without changing roles`, async () => {
    const s = setup({ role });
    const result = await s.request('PATCH', { username: 'renamed', email: 'new@example.com', currentPassword: 'password123', role: 'admin', id: '2' });
    assert.equal(result.status, 200);
    assert.equal(result.body.user.username, 'renamed');
    assert.equal(result.body.user.email, 'new@example.com');
    assert.equal(result.body.user.role, role);
    assert.equal(result.body.user.password_hash, undefined);
    assert.equal(s.state.users[1].username, 'student');
    assert.equal(s.signed[0].email, 'new@example.com');
    assert.equal(s.signed[0].role, role);
  });
}

test('incorrect current passwords prevent profile updates and deletion', async () => {
  const s = setup(); const before = structuredClone(s.state);
  assert.equal((await s.request('PATCH', { username: 'renamed', currentPassword: 'wrong' })).status, 403);
  assert.equal((await s.request('DELETE', { currentPassword: 'wrong', confirmation: 'DELETE' })).status, 403);
  assert.deepEqual(s.state, before);
});

test('invalid profile and password values and missing confirmation are rejected', async () => {
  const s = setup();
  for (const patch of [{ username: '!' }, { email: 'bad' }, { newPassword: 'short' }, { newPassword: '🔒'.repeat(30) }, { role: 'teacher' }]) {
    assert.equal((await s.request('PATCH', { currentPassword: 'password123', ...patch })).status, 400);
  }
  assert.equal((await s.request('DELETE', { currentPassword: 'password123' })).status, 400);
  assert.equal(s.state.users.length, 2);
});

test('duplicate usernames and emails do not overwrite existing accounts', async () => {
  const s = setup();
  for (const patch of [{ username: 'student' }, { email: 'student@example.com' }]) {
    const result = await s.request('PATCH', { ...patch, currentPassword: 'password123' });
    assert.equal(result.status, 409);
    assert.match(result.body.error, /already exists/);
  }
  assert.equal(s.state.users[0].username, 'teacher');
});

test('password updates store a hash and require the new password afterward', async () => {
  const s = setup();
  assert.equal((await s.request('PATCH', { currentPassword: 'password123', newPassword: 'newpassword123' })).status, 200);
  assert.equal(s.state.users[0].password_hash, 'hash:newpassword123');
  assert.equal((await s.request('PATCH', { currentPassword: 'password123', username: 'renamed' })).status, 403);
  assert.equal((await s.request('PATCH', { currentPassword: 'newpassword123', username: 'renamed' })).status, 200);
});

test('deletion removes dependent data atomically and rejects the deleted session', async () => {
  const s = setup();
  assert.equal((await s.request('DELETE', { currentPassword: 'password123', confirmation: 'DELETE' })).status, 200);
  assert.deepEqual(s.trace, ['progress', 'enrollment', 'course', 'user']);
  assert.deepEqual(s.state.users.map(user => user.id), ['2']);
  assert.deepEqual(s.state.courses, [{ id: 'other', author_id: '2' }]);
  assert.deepEqual(s.state.lessons, [{ id: 'other-lesson', course_id: 'other' }]);
  assert.deepEqual(s.state.progress, [{ user_id: '2', lesson_id: 'other-lesson' }]);
  assert.deepEqual(s.state.enrollments, [{ user_id: '2', course_id: 'other' }]);
  assert.equal((await s.request('GET')).status, 401);
});

test('a failed deletion rolls back dependent changes', async () => {
  const s = setup({ deleteFailure: true }); const before = structuredClone(s.state);
  assert.equal((await s.request('DELETE', { currentPassword: 'password123', confirmation: 'DELETE' })).status, 500);
  assert.deepEqual(s.state, before);
});

test('database outages are retryable errors instead of invalid sessions', async () => {
  const s = setup({ unavailable: true });
  assert.equal((await s.request('GET')).status, 503);
});

test('development sessions are rejected after the flag is disabled or production is enabled', async () => {
  for (const options of [{ devAuth: 'false' }, { nodeEnv: 'production' }, { devAuth: 'true', nodeEnv: 'production' }]) {
    const s = setup({ ...options, developmentSession: true });
    assert.equal((await s.request('GET')).status, 401);
  }
  const enabled = setup({ developmentSession: true, nodeEnv: 'development' });
  assert.equal((await enabled.request('GET')).status, 200);
  assert.equal((await setup({ nodeEnv: 'production' }).request('GET')).status, 200);
});

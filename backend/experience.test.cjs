const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('./node_modules/typescript');
function setup() {
  const revisions = [], objects = new Map(), puts = [];
  const course = { id: 'course', author_id: 'teacher', published: true };
  const lesson = { id: 'lesson', course_id: 'course', title: 'Buttons', published: true, published_revision: 'old', scrim_key: 'old/lesson.scrim', screen_key: 'old/screen.mp4', course };
  const db = {
    lesson: { async findUnique() { return { ...lesson, course: { ...course } }; }, async update({ data }) { Object.assign(lesson, data); return lesson; }, async delete() {} },
    course: { async update({ data }) { Object.assign(course, data); } },
    enrollment: { async findUnique({ where }) { return where.user_id_course_id.user_id === 'student' ? {} : null; } },
    progress: { async deleteMany() {} },
    lessonRevision: {
      async findUnique({ where }) { return revisions.find(r => r.lesson_id === where.lesson_id_revision.lesson_id && r.revision === where.lesson_id_revision.revision); },
      async upsert({ create }) { let revision = revisions.find(r => r.lesson_id === create.lesson_id && r.revision === create.revision); if (!revision) { revision = { ...create, id: 'revision-' + revisions.length, published: false }; revisions.push(revision); } return { ...revision, assets: JSON.parse(JSON.stringify(revision.assets), (key, value) => value) }; },
      async update({ where, data }) { Object.assign(revisions.find(r => r.id === where.id), data); }
    },
    async $transaction(callback) { return callback(db); }
  };
  const dependencies = {
    '../db': { db },
    '../middleware/auth': { authMiddleware: async (c, next) => { const sub = c.req.header('Authorization'); if (!sub) return c.json({ error: 'Sign in' }, 401); c.set('user', { sub }); return next(); } },
    '../s3': { async objectSize(key) { return objects.get(key); }, async getPresignedGetUrl(key) { return 'get:' + key; }, async getPresignedPutUrl(key, type, expiry, immutable) { puts.push({ key, type, immutable }); return 'put:' + key; } },
  };
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, 'src/routes/lessons.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} };
  vm.runInNewContext('(function(require,module,exports){' + code + '\n})', { console })(name => dependencies[name] ?? require(name), module, module.exports);
  async function request(endpoint, body, user = 'teacher', method = 'POST') {
    const response = await module.exports.lessonsRouter.request('/lesson/' + endpoint, { method, headers: { Authorization: user, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  }
  return { request, lesson, course, revisions, objects, puts };
}
const manifest = { revision: 'a'.repeat(64), assets: [{ kind: 'scrim', size: 100 }, { kind: 'screen', size: 500 }], durationMs: 60000, hasChallenge: true };

test('uploads cannot change the active recording until all assets are verified', async () => {
  const s = setup();
  const prepared = await s.request('upload-urls', manifest);
  assert.equal(prepared.status, 200);
  assert.equal(s.lesson.scrim_key, 'old/lesson.scrim');
  assert.equal(s.puts.every(put => put.immutable), true);
  const incomplete = await s.request('publish', { revision: manifest.revision });
  assert.equal(incomplete.status, 409);
  assert.equal(s.lesson.published_revision, 'old');
  for (const asset of s.revisions[0].assets) s.objects.set(asset.key, asset.size);
  const published = await s.request('publish', { revision: manifest.revision });
  assert.equal(published.status, 200);
  assert.equal(s.lesson.published_revision, manifest.revision);
  assert.equal(s.lesson.duration_ms, 60000);
  assert.equal(s.lesson.has_challenge, true);
  assert.equal(s.lesson.audio_key, null);
  assert.match(s.lesson.scrim_key, /revisions/);
});
test('retry reuses verified uploads and never issues overwrite URLs for a published revision', async () => {
  const s = setup();
  await s.request('upload-urls', manifest);
  for (const asset of s.revisions[0].assets) s.objects.set(asset.key, asset.size);
  await s.request('publish', { revision: manifest.revision });
  s.puts.length = 0;
  const retried = await s.request('upload-urls', manifest);
  assert.equal(retried.status, 200);
  assert.deepEqual(retried.body.uploaded, ['scrim', 'screen']);
  assert.equal(s.puts.length, 0);
  s.objects.clear();
  assert.equal((await s.request('upload-urls', manifest)).status, 409);
});
test('publication requires ownership, a valid manifest, and a known revision', async () => {
  const s = setup();
  assert.equal((await s.request('upload-urls', manifest, 'student')).status, 403);
  assert.equal((await s.request('publish', { revision: manifest.revision }, 'student')).status, 403);
  assert.equal((await s.request('upload-urls', { ...manifest, assets: [{ kind: 'scrim', size: 100 }] })).status, 400);
  assert.equal((await s.request('publish', { revision: manifest.revision })).status, 409);
});
test('students cannot download unpublished recordings, and absent audio stays absent', async () => {
  const s = setup();
  s.lesson.video_key = 'camera.mp4';
  const result = await s.request('download', undefined, 'student', 'GET');
  assert.equal(result.status, 200);
  assert.equal(result.body.audio_url, null);
  s.lesson.published = false;
  assert.equal((await s.request('download', undefined, 'student', 'GET')).status, 404);
  assert.equal((await s.request('download', undefined, 'teacher', 'GET')).status, 200);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('./node_modules/typescript');

function documentRuntime(filename) {
  const events = new Map(), appEvents = new Map(), messages = [];
  const app = { innerHTML: '', querySelector() { return undefined; }, querySelectorAll() { return []; },
    setAttribute() {}, addEventListener(name, handler) { appEvents.set(name, handler); } };
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { id, hidden: true, dataset: {}, style: {}, value: '', currentTime: 0, readyState: 0, volume: 1, paused: true,
      appendChild() {}, replaceChildren() {}, setAttribute() {}, addEventListener() {}, querySelector() { return undefined; },
      focus() {}, scrollIntoView() {}, play() { return Promise.resolve(); }, pause() {} });
    return nodes.get(id);
  }
  const context = vm.createContext({ console, setTimeout, clearTimeout, FormData: class {},
    acquireVsCodeApi: () => ({ getState() { return {}; }, setState() {}, postMessage(message) { messages.push(message); } }),
    document: { getElementById: id => id === 'app' ? app : node(id), createElement: () => node(Math.random()), querySelector: () => node('selected') },
    window: { scrollY: 0, scrollTo() {}, addEventListener(name, handler) { events.set(name, handler); } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, filename), 'utf8'), context);
  return { app, appEvents, messages, context, node, send(message) { events.get('message')({ data: message }); } };
}
const teacher = { id: 'teacher', username: 'Teacher', email: 'teacher@example.com', role: 'teacher' };
const student = { ...teacher, id: 'student', role: 'student' };
const course = { id: 'course', title: 'JavaScript', description: 'Build a soundboard', tags: ['web'], level: 'beginner', lessons: [
  { id: 'lesson', title: 'Buttons', courseId: 'course', ready: true, recorded: true, environmentReady: true, published: false, recording: { phase: 'ready', durationMs: 60000 } }
] };
const status = { recordingPhase: 'idle', lesson: { id: 'lesson', courseId: 'course', title: 'Buttons' }, elapsedMs: 7000, recordingStartedAt: 1234 };
const fixture = profile => ({ profile, courses: [course], catalog: [course], enrollments: [], recent: [{ lessonId: 'lesson', courseId: 'course', title: 'Buttons', positionMs: 8000 }],
  workspaces: [{ id: 'workspace', lessonId: 'lesson', label: 'My first attempt', lessonTitle: 'Buttons', courseTitle: 'JavaScript', timestampMs: 8000, screenStartMs: 0 }], status, errors: [], trusted: true });

test('all student and teacher screens render with their contextual primary action', () => {
  const runtime = documentRuntime('media/experience/experience.js');
  assert.match(runtime.app.innerHTML, /Sign in/);
  for (const [profile, pages] of [[student, ['learn', 'browse', 'workspaces', 'course', 'settings']], [teacher, ['studio', 'courses', 'course', 'lesson', 'record', 'new-course', 'new-lesson', 'settings']]]) {
    for (const page of pages) {
      runtime.send({ type: 'data', data: fixture(profile), route: { page, courseId: 'course', lessonId: 'lesson' } });
      assert.match(runtime.app.innerHTML, /<main/);
      assert.doesNotMatch(runtime.app.innerHTML, /undefined|NaN/);
    }
  }
  runtime.send({ type: 'data', data: { ...fixture(teacher), status: { ...status, recording: true, recordingPhase: 'recording' } }, route: { page: 'challenge', markerTimeMs: 3500, recordingStartedAt: 1234 } });
  assert.match(runtime.app.innerHTML, /value="3500"/);
  runtime.send({ type: 'status', status: { ...status, recording: true, recordingPhase: 'recording', elapsedMs: 12000 } });
  assert.match(runtime.app.innerHTML, /value="3500"/);
});
test('user-provided titles, labels, and tags are escaped on every screen', () => {
  const runtime = documentRuntime('media/experience/experience.js');
  const evil = '<img src=x onerror="alert(1)">';
  const value = fixture(teacher);
  value.courses[0] = { ...course, title: evil, tags: [evil], description: evil };
  runtime.send({ type: 'data', data: value, route: { page: 'courses' } });
  assert.doesNotMatch(runtime.app.innerHTML, /<img/);
  assert.match(runtime.app.innerHTML, /&lt;img/);
});
test('account changes clear persisted form and navigation state', () => {
  const runtime = documentRuntime('media/experience/experience.js');
  runtime.send({ type: 'data', data: fixture(teacher), route: { page: 'new-course' } });
  runtime.send({ type: 'reset' });
  assert.match(runtime.app.innerHTML, /Sign in/);
  assert.equal(vm.runInContext('Object.keys(drafts).length', runtime.context), 0);
  assert.equal(vm.runInContext('history.length', runtime.context), 0);
});
test('sidebar renders compact navigation and never inserts account markup as HTML', () => {
  const runtime = documentRuntime('media/experience/sidebar.js');
  runtime.send({ type: 'state', profile: { ...teacher, username: '<script>bad()</script>' }, status });
  assert.match(runtime.app.innerHTML, /Your courses/);
  assert.match(runtime.app.innerHTML, /Account & settings/);
  assert.doesNotMatch(runtime.app.innerHTML, /<script>/);
});
function loadTs(filename, dependencies = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, 'src', filename), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, require: name => dependencies[name] ?? require(name), console, setInterval: () => 1, clearInterval() {}, setTimeout, clearTimeout, Buffer, process, __dirname });
  return module.exports;
}
test('recent learning uses elapsed video time and cannot leak sessions across accounts', async () => {
  const values = new Map();
  const context = { globalState: { get(key, fallback) { return values.get(key) ?? fallback; }, async update(key, value) { values.set(key, value); } } };
  const session = { lessonMeta: { id: 'lesson', courseId: 'course', title: 'Buttons', durationMs: 60000, screenStartMs: 1700000000000 }, lessonDir: '/lesson', currentTimeMs: 1700000008000, isRecording: false };
  const { RecentLearning } = loadTs('experience/RecentLearning.ts', { vscode: {} });
  const recent = new RecentLearning(context, session);
  recent.setAccount('first'); recent.track(); await recent.save();
  assert.equal(recent.list()[0].positionMs, 8000);
  recent.setAccount('second'); await recent.save();
  assert.equal(recent.list().length, 0);
  recent.setAccount('first'); assert.equal(recent.list()[0].title, 'Buttons');
  recent.dispose();
});

test('the real lesson player script initializes and displays inline check and completion feedback', () => {
  const { PlayerPanel } = loadTs('ui/PlayerPanel.ts', {
    vscode: {}, '../player/LocalServer': { LocalServer: class {} }, '../core/ScrimSession': { ScrimSession: { formatTime: () => '0:00' } },
    '../experience/Html': { escapeHtml: value => String(value ?? '') }, '../utils/Paths': {},
  });
  const session = { lessonMeta: { title: 'Buttons', durationMs: 60000, screenStartMs: 1700000000000 }, currentTimeMs: 1700000008000, playerState: 'PAUSED', events: [{ type: 'chapter', t: 1000, title: 'Start here' }] };
  const panel = new PlayerPanel({}, session, {});
  panel.panel = { webview: { cspSource: 'test' } };
  const html = panel.getHtml(4321, '/recording', []);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  let message;
  const nodes = new Map();
  function element(id) {
    if (!nodes.has(id)) nodes.set(id, { hidden: true, textContent: '', innerText: '', value: '', style: {}, dataset: {}, readyState: 0, currentTime: 0, volume: 1,
      addEventListener() {}, appendChild() {}, replaceChildren() {}, setAttribute() {}, querySelector() {}, classList: { add() {}, remove() {} }, play() { return Promise.resolve(); }, pause() {} });
    return nodes.get(id);
  }
  const messages = [];
  vm.runInNewContext(script, { console, setTimeout, clearTimeout, acquireVsCodeApi: () => ({ getState: () => ({}), setState() {}, postMessage: m => messages.push(m) }),
    document: { getElementById: element, createElement: () => element('new-' + nodes.size), querySelector: () => element('hint-text') },
    window: { addEventListener(name, fn) { if (name === 'message') message = fn; } } });
  assert.equal(messages.at(-1).command, 'ready');
  message({ data: { command: 'challengeResult', passed: false, category: 'environment', output: 'Nix is unavailable' } });
  assert.equal(element('challengeFeedback').hidden, false);
  assert.match(element('challengeSummary').textContent, /Couldn’t run/);
  assert.equal(element('challengeResult').textContent, 'Nix is unavailable');
  message({ data: { command: 'challengeCompleted', skipped: false } });
  assert.equal(element('continueChallenge').hidden, false);
  message({ data: { command: 'context', workspace: 'My first attempt', originMs: 1700000005000 } });
  assert.equal(element('workspaceName').textContent, 'My first attempt');
  assert.match(element('workspaceOrigin').textContent, /0:05/);
});

test('recording setup has an explicit location, separate preparation, and a custom flake option', () => {
  const runtime = documentRuntime('media/experience/experience.js');
  runtime.send({ type: 'data', data: fixture(teacher), route: { page: 'record', courseId: 'course', lessonId: 'lesson' } });
  assert.doesNotMatch(runtime.app.innerHTML, /TEACHER STUDIO|global-nav|identity-chip/);
  assert.match(runtime.app.innerHTML, /aria-label="You are here"/);
  assert.match(runtime.app.innerHTML, /aria-current="page">Recording setup/);
  assert.match(runtime.app.innerHTML, /Prepare environment/);
  assert.match(runtime.app.innerHTML, /Edit flake.nix/);
  assert.doesNotMatch(runtime.app.innerHTML, /Working…|chapter/i);
  runtime.send({ type: 'data', data: fixture(teacher), route: { page: 'new-lesson', courseId: 'course' } });
  assert.match(runtime.app.innerHTML, /Custom Nix flake/);
  assert.match(runtime.app.innerHTML, /name="customFlake"/);
  runtime.send({ type: 'data', data: { ...fixture(teacher), status: { ...status, recording: true, recordingPhase: 'recording' } }, route: { page: 'record', courseId: 'course', lessonId: 'lesson' } });
  assert.match(runtime.app.innerHTML, /Add challenge/);
  assert.doesNotMatch(runtime.app.innerHTML, /chapter/i);
});
test('environment output is escaped and only displayed for the current lesson', () => {
  const runtime = documentRuntime('media/experience/experience.js');
  const value = fixture(teacher);
  value.status = { ...status, environment: { folder: '/courses/course/lesson/starter', phase: 'Building development shell', log: '<script>oops</script>\nerror: failed', running: true } };
  runtime.send({ type: 'data', data: value, route: { page: 'record', courseId: 'course', lessonId: 'lesson' } });
  assert.match(runtime.app.innerHTML, /LIVE ENVIRONMENT LOG/);
  assert.match(runtime.app.innerHTML, /&lt;script&gt;oops/);
  assert.match(runtime.app.innerHTML, /Copy full log/);
  assert.doesNotMatch(runtime.app.innerHTML, /<script>/);
  value.status.environment.folder = '/courses/other/lesson/starter';
  runtime.send({ type: 'data', data: value, route: { page: 'record', courseId: 'course', lessonId: 'lesson' } });
  assert.doesNotMatch(runtime.app.innerHTML, /LIVE ENVIRONMENT LOG/);
});
test('development account selection is available while signed out and follows the actual sidebar route', () => {
  const development = { enabled: true, users: [teacher, student], error: '' };
  const runtime = documentRuntime('media/experience/experience.js');
  runtime.send({ type: 'data', data: { development }, route: { page: 'learn' } });
  assert.doesNotMatch(runtime.app.innerHTML, /Development · passwordless|Switch account/);
  const sidebar = documentRuntime('media/experience/sidebar.js');
  sidebar.send({ type: 'state', profile: teacher, status, development });
  assert.match(sidebar.app.innerHTML, /Development · passwordless/);
  assert.match(sidebar.app.innerHTML, /value="student"/);
  sidebar.send({ type: 'state', profile: teacher, status, development, route: { page: 'record' } });
  assert.match(sidebar.app.innerHTML, /data-page="courses" aria-current="page"/);
  sidebar.send({ type: 'state', profile: teacher, status, development, route: { page: 'workspaces' } });
  assert.match(sidebar.app.innerHTML, /data-page="workspaces" aria-current="page"/);
});

test('sidebar clicks navigate to the selected destination even when host state has a different active section', () => {
  const runtime = documentRuntime('media/experience/sidebar.js');
  runtime.send({ type: 'state', profile: teacher, status, route: { page: 'studio' } });
  runtime.appEvents.get('click')({ target: { closest() { return { dataset: { page: 'workspaces' } }; } } });
  assert.equal(runtime.messages.at(-1).route.page, 'workspaces');
  assert.match(runtime.app.innerHTML, /data-page="workspaces" aria-current="page"/);
});

function hostExperience({ enabled = true, environment, beforeSwitch = async () => {}, request = async () => ({ token: 'development-token' }), workspace = {} } = {}) {
  class Emitter { event() { return { dispose() {} }; } fire() {} dispose() {} }
  let configEnabled = enabled;
  const values = new Map(), tokens = [];
  const { ExperiencePanel } = loadTs('experience/ExperiencePanel.ts', {
    vscode: { EventEmitter: Emitter, workspace: { getConfiguration() { return { get() { return configEnabled; } }; } } },
    '../workspace/CourseEnvironment': {},
    '../workspace/EnvironmentTask': { environmentState: () => environment, onEnvironmentChange: () => () => {} },
    '../workspace/WorkspaceManager': { WorkspaceManager: workspace },
    '../utils/Paths': { Paths: { getLessonDir: () => '/unused' } },
    './Html': {}, './RecentLearning': {},
    './Library': { exists: async () => false, writeJson: async () => {} },
  });
  const context = { globalState: { get: key => values.get(key), async update(key, value) { values.set(key, value); } } };
  const session = { recordingPhase: 'idle' };
  const instance = new ExperiencePanel(context, { request }, { onDidChange: () => ({ dispose() {} }), async setToken(token) { tokens.push(token); } }, Promise.resolve(), session, {}, undefined, beforeSwitch);
  let refreshed = 0;
  instance.refresh = async () => { refreshed++; };
  return { instance, session, tokens, setEnabled(value) { configEnabled = value; }, get refreshed() { return refreshed; } };
}
test('development switching guards active work and saves session state before changing authentication', async () => {
  const order = [];
  const host = hostExperience({ beforeSwitch: async () => { order.push('saved'); }, request: async (method, route, body, authenticated) => {
    assert.equal(method, 'POST'); assert.equal(route, '/auth/dev/login'); assert.equal(body.userId, 'student'); assert.equal(authenticated, false);
    order.push('requested'); return { token: 'selected-user' };
  } });
  host.session.recordingPhase = 'recording';
  await assert.rejects(host.instance.switchDevelopmentAccount('student'), /Finish the current operation/);
  host.session.recordingPhase = 'idle';
  host.setEnabled(false);
  await assert.rejects(host.instance.switchDevelopmentAccount('student'), /Enable scrim.developmentAuth/);
  assert.equal(order.length, 0);
  host.setEnabled(true);
  await host.instance.switchDevelopmentAccount('student');
  assert.deepEqual(order, ['requested', 'saved']);
  assert.deepEqual(host.tokens, ['selected-user']);
  assert.equal(host.refreshed, 1);
  assert.equal(host.instance.currentRoute().page, 'learn');
  const preparing = hostExperience({ environment: { running: true } });
  await assert.rejects(preparing.instance.switchDevelopmentAccount('teacher'), /Finish the current operation/);
  host.instance.dispose(); preparing.instance.dispose();
});

test('custom runtime creation writes the supplied flake and rejects an empty flake before creating a lesson', async () => {
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'scrimba-custom-runtime-'));
  let creates = 0;
  const host = hostExperience({ workspace: { async createStarterWorkspace() { return { fsPath: folder }; } } });
  host.instance.identity = async () => teacher;
  host.instance.data = { courses: [course] };
  host.instance.api.createLesson = async () => { creates++; return { id: 'custom-lesson' }; };
  const flake = '{ outputs = { self }: { devShells.x86_64-linux.default = import ./shell.nix; }; }';
  try {
    await host.instance.handle({ type: 'action', action: 'create-lesson', values: { courseId: 'course', title: 'Custom toolchain', template: 'custom', customFlake: '' } });
    assert.equal(creates, 0);
    await host.instance.handle({ type: 'action', action: 'create-lesson', values: { courseId: 'course', title: 'Custom toolchain', template: 'custom', customFlake: flake } });
    assert.equal(creates, 1);
    assert.equal(fs.readFileSync(path.join(folder, 'flake.nix'), 'utf8'), flake + '\n');
    assert.equal(host.instance.currentRoute().page, 'lesson');
    fs.writeFileSync(path.join(folder, 'flake.nix'), '# teacher edits kept\n' + flake);
    await host.instance.handle({ type: 'action', action: 'create-lesson', values: { courseId: 'course', title: 'Retry', template: 'custom', customFlake: flake } });
    assert.match(fs.readFileSync(path.join(folder, 'flake.nix'), 'utf8'), /teacher edits kept/);
  } finally { host.instance.dispose(); fs.rmSync(folder, { recursive: true, force: true }); }
});

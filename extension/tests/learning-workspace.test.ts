import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { gzipSync } from 'zlib';
import { Script } from 'vm';
import { parse } from 'jsonc-parser';

class Emitter {
  listeners = new Set<(value: any) => void>();
  event = (listener: (value: any) => void) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
  fire(value: any) { for (const listener of this.listeners) listener(value); }
  dispose() { this.listeners.clear(); }
}
const uri = (filename: string): any => ({ fsPath: filename, scheme: 'file' });
let settings: Record<string, any>;
let commands: any[];
let terminals: any[];
let authorInputs: Array<string | undefined>;
let authorSkip: string | undefined;
let authorAction: string | undefined;
let authorMessages: string[];
let onAuthorPrompt: (() => void) | undefined;
const folderChanges = new Emitter();
const workspace: any = {
  isTrusted: true, workspaceFolders: [], workspaceFile: undefined,
  onDidGrantWorkspaceTrust: new Emitter().event,
  onDidChangeWorkspaceFolders: folderChanges.event,
  fs: {
    createDirectory: (u: any) => fs.mkdir(u.fsPath, { recursive: true }),
    writeFile: (u: any, data: Uint8Array) => fs.writeFile(u.fsPath, data),
  },
  getConfiguration: () => ({
    inspect: (key: string) => ({ workspaceValue: settings[key] }),
    update: async (key: string, value: any) => { settings[key] = value; },
  }),
  updateWorkspaceFolders: (start: number, count: number, ...folders: any[]) => {
    workspace.workspaceFolders.splice(start, count, ...folders);
    queueMicrotask(() => folderChanges.fire({}));
    return true;
  },
};
mock.module('vscode', () => ({
  EventEmitter: Emitter,
  Uri: { file: uri, joinPath: (u: any, ...parts: string[]) => uri(path.join(u.fsPath, ...parts)) },
  ViewColumn: { One: 1, Two: 2 }, ConfigurationTarget: { Workspace: 2 }, ProgressLocation: { Notification: 15 },
  workspace,
  commands: { executeCommand: async (...args: any[]) => { commands.push(args); } },
  window: {
    get terminals() { return terminals; },
    createTerminal: (options: any) => { const t = { creationOptions: options, show() {} }; terminals.push(t); return t; },
    showTextDocument: async () => {},
    showInputBox: async () => { onAuthorPrompt?.(); return authorInputs.shift(); },
    showQuickPick: async () => authorSkip,
    showInformationMessage: async (message: string) => { authorMessages.push(message); return undefined; },
    showWarningMessage: async (message: string) => { authorMessages.push(message); return authorAction; },
    showErrorMessage: async () => undefined,
    withProgress: async (_options: any, fn: () => any) => fn(),
  },
}));
const { Paths } = await import('../src/utils/Paths');
const { ScrimSession } = await import('../src/core/ScrimSession');
const { StateManager } = await import('../src/core/StateManager');
const { Player } = await import('../src/player/Player');
const { PlayerPanel } = await import('../src/ui/PlayerPanel');
const { LearningWorkspace } = await import('../src/workspace/LearningWorkspace');
const { WorkspaceManager } = await import('../src/workspace/WorkspaceManager');
const { ChallengeRunner } = await import('../src/challenge/ChallengeRunner');
const { courseSettings, developArgs, mergeCourseSettings } = await import('../src/workspace/CourseEnvironment');

let root: string;
let cleanup: Array<() => void | Promise<void>>;
const realBase = Paths.getBaseDir;
const panel = () => ({
  show: mock(async () => {}), seekVideo: mock(() => {}), pauseVideo: mock(() => {}),
  playVideo: mock(() => {}), showChallenge: mock(() => {}), showChallengeResult: mock(() => {}),
  addWorkspaceSnapshot: mock(() => {}), dispose() {},
});
async function makePlayer() {
  const session = new ScrimSession();
  const context: any = { subscriptions: [], extensionPath: root };
  const player = new Player(context, session, new StateManager(session));
  const view = panel();
  player.setPlayerPanel(view as any);
  const learning = new LearningWorkspace(context, session, player, view as any);
  cleanup.push(async () => { await learning.persist(); learning.dispose(); player.dispose(); for (const d of context.subscriptions) d.dispose(); });
  return { session, player, view, learning };
}
async function lesson() {
  const folder = path.join(root, 'recording');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'lesson.scrim'), gzipSync(JSON.stringify({
    version: 2, meta: { id: 'lesson-test', courseId: 'course-test', title: 'Example', duration_ms: 60000 },
    workspace: { files: { 'index.js': 'before', 'flake.nix': '{}', 'flake.lock': '{}' } },
    media: { screen: { file: 'screen.mp4', duration_ms: 60000, start_time_ms: 1700000000000 } },
    events: [{ type: 'edit', t: 5000, path: 'index.js', range: [[0, 0], [0, 6]], text: 'after' }],
  })));
  return folder;
}
async function snapshot(folder: string, id = 'snapshot_one', time = 1700000006000) {
  return WorkspaceManager.createFork('lesson-test', id, { 'index.js': 'student edit', 'flake.nix': '{}' }, time, { lessonPath: folder });
}
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'scrim workspace '));
  Paths.getBaseDir = () => root;
  cleanup = []; settings = {}; commands = []; terminals = [];
  authorInputs = []; authorMessages = []; authorSkip = undefined; authorAction = undefined; onAuthorPrompt = undefined;
  workspace.isTrusted = true; workspace.workspaceFolders = []; workspace.workspaceFile = undefined;
});
afterEach(async () => {
  for (const dispose of cleanup.reverse()) await dispose();
  // Flush pending atomic writes before deleting the fixture.
  await new Promise(resolve => setImmediate(resolve));
  Paths.getBaseDir = realBase;
  await fs.rm(root, { recursive: true, force: true });
});

describe('course settings', () => {
  test('preserves comments, other profiles, and settings in JSONC', () => {
    const text = '{\n// keep this comment\n"files.exclude": {"build": true}, "editor.fontSize": 17, "terminal.integrated.profiles.linux": { "custom": {"path":"fish"} },\n}';
    const updated = mergeCourseSettings(text, courseSettings('/tmp/student fork', 'Snapshot at 0:05'));
    const value = parse(updated);
    expect(updated).toContain('// keep this comment');
    expect(value['editor.fontSize']).toBe(17);
    expect(value['terminal.integrated.profiles.linux'].custom.path).toBe('fish');
    expect(value['terminal.integrated.defaultProfile.linux']).toContain('student fork');
    expect(developArgs('/tmp/student fork')).toContain('path:/tmp/student%20fork');
    expect(developArgs('/tmp/student fork')).toContain('--no-update-lock-file');
  });
  test('refuses to overwrite malformed settings', () => {
    expect(() => mergeCourseSettings('{ invalid', courseSettings('/tmp/fork', 'Snapshot'))).toThrow();
  });
  test('merges profiles inside a code-workspace settings object', () => {
    const updated = mergeCourseSettings('{"folders":[],"settings":{"editor.tabSize":4}}', courseSettings('/tmp/fork', 'Snapshot'), ['settings']);
    expect(parse(updated).settings['editor.tabSize']).toBe(4);
  });
});

async function savedSession(forkPath: string) {
  const { createHash } = await import('node:crypto');
  const key = createHash('sha256').update(path.resolve(forkPath)).digest('hex');
  return JSON.parse(await fs.readFile(path.join(root, 'sessions', `${key}.json`), 'utf8'));
}

test('first fork opens the actual folder in the same window with external paused state', async () => {
  const folder = await lesson(); const fork = await snapshot(folder);
  const { session, learning } = await makePlayer();
  await learning.openFork(fork);
  expect(commands.at(-1)).toEqual(['vscode.openFolder', fork, { forceNewWindow: false }]);
  const state = await savedSession(fork.fsPath);
  expect(state.currentTimeMs).toBe(1700000006000);
  expect(state.activeFork.forkPath).toBe(fork.fsPath);
  expect(session.playerState).toBe('PAUSED');
  expect(await fs.access(path.join(Paths.getLessonWorkspaceDir('lesson-test'), 'lesson.code-workspace')).then(() => true, () => false)).toBe(false);
  expect(await fs.access(path.join(fork.fsPath, '.scrim-session.json')).then(() => true, () => false)).toBe(false);
});

test('reopening a folder restores playback separately from the fork timestamp', async () => {
  const folder = await lesson(); const fork = await snapshot(folder);
  const first = await makePlayer(); await first.learning.openFork(fork);
  first.player.restorePosition(1700000019000, ['completed-checkpoint']); await first.learning.persist();
  workspace.workspaceFolders = [{ uri: fork }];
  const before = commands.length;
  const second = await makePlayer(); await second.learning.restore();
  expect(commands.length).toBe(before);
  expect(second.session.currentTimeMs).toBe(1700000019000);
  expect(second.session.activeFork?.timestampMs).toBe(1700000006000);
  expect(second.player.getHandledChallenges()).toEqual(['completed-checkpoint']);
  expect(second.session.playerState).toBe('PAUSED');
  expect(second.view.show).toHaveBeenCalledWith(folder);
  expect(second.view.playVideo).not.toHaveBeenCalled();
});

test('continuing a saved workspace restores its last position while ordinary opening uses its origin', async () => {
  const folder = await lesson(); const fork = await snapshot(folder);
  const first = await makePlayer(); await first.learning.openFork(fork);
  first.player.restorePosition(1700000023000, ['previous-checkpoint']); await first.learning.persist();
  const second = await makePlayer(); await second.learning.openFork(fork, false, true);
  expect(second.session.currentTimeMs).toBe(1700000023000);
  expect(second.session.activeFork?.timestampMs).toBe(1700000006000);
  expect(second.player.getHandledChallenges()).toEqual(['previous-checkpoint']);
  await second.learning.openFork(fork);
  expect(second.session.currentTimeMs).toBe(1700000006000);
});

test('switching folders persists each fork, restores video after reload, and preserves edits', async () => {
  const folder = await lesson(); const firstFork = await snapshot(folder);
  const first = await makePlayer(); await first.learning.openFork(firstFork);
  workspace.workspaceFolders = [{ uri: firstFork }];
  first.session.currentTimeMs = 1700000020000;
  const secondFork = await snapshot(folder, 'snapshot_two', 1700000010000);
  await first.learning.openFork(secondFork);
  expect(commands.at(-1)).toEqual(['vscode.openFolder', secondFork, { forceNewWindow: false }]);
  expect((await savedSession(firstFork.fsPath)).currentTimeMs).toBe(1700000020000);
  expect(await fs.readFile(path.join(firstFork.fsPath, 'index.js'), 'utf8')).toBe('student edit');
  workspace.workspaceFolders = [{ uri: secondFork }];
  const second = await makePlayer(); await second.learning.restore();
  expect(second.session.currentTimeMs).toBe(1700000010000);
  expect(second.view.show).toHaveBeenCalledWith(folder);
  const config = parse(await fs.readFile(path.join(secondFork.fsPath, '.vscode/settings.json'), 'utf8'));
  expect(config['terminal.integrated.cwd']).toBe(secondFork.fsPath);
});

test('legacy multi-root sessions migrate to the real folder without losing progress or edits', async () => {
  const folder = await lesson(); const fork = await snapshot(folder);
  const first = await makePlayer(); await first.learning.openFork(fork);
  const state = await savedSession(fork.fsPath);
  state.currentTimeMs = 1700000022000;
  const anchor = path.join(root, 'old-session'); await fs.mkdir(anchor);
  await fs.writeFile(path.join(anchor, '.scrim-session.json'), JSON.stringify(state));
  workspace.workspaceFolders = [{ uri: uri(anchor) }, { uri: fork }];
  workspace.workspaceFile = uri(path.join(root, 'lesson.code-workspace'));
  const second = await makePlayer(); await second.learning.restore();
  expect(commands.at(-1)).toEqual(['vscode.openFolder', fork, { forceNewWindow: false }]);
  expect((await savedSession(fork.fsPath)).currentTimeMs).toBe(1700000022000);
  expect(await fs.readFile(path.join(fork.fsPath, 'index.js'), 'utf8')).toBe('student edit');
});

test('separate-window action opens the folder directly and leaves current playback alone', async () => {
  const folder = await lesson(); const fork = await snapshot(folder);
  const first = await makePlayer(); await first.learning.openFork(fork);
  first.session.currentTimeMs = 1700000022000;
  await first.learning.openFork(fork, true);
  expect(commands.at(-1)).toEqual(['vscode.openFolder', fork, { forceNewWindow: true }]);
  expect(first.session.currentTimeMs).toBe(1700000022000);
  expect((await savedSession(fork.fsPath)).currentTimeMs).toBe(1700000022000);
});

test('teacher opens only the starter folder and configures its own terminal', async () => {
  const starter = path.join(root, 'starter'); await fs.mkdir(starter);
  await fs.writeFile(path.join(starter, 'flake.nix'), '{}');
  await fs.writeFile(path.join(starter, 'flake.lock'), '{}');
  workspace.workspaceFolders = [{ uri: uri('/other/project') }];
  const { learning } = await makePlayer();
  expect(await learning.openTeacherFolder(uri(starter), 'Go lesson')).toBe(false);
  expect(commands.at(-1)).toEqual(['vscode.openFolder', uri(starter), { forceNewWindow: false }]);
  const config = parse(await fs.readFile(path.join(starter, '.vscode/settings.json'), 'utf8'));
  expect(config['terminal.integrated.cwd']).toBe(starter);
  workspace.workspaceFolders = [{ uri: uri(starter) }];
  const before = commands.length;
  expect(await learning.openTeacherFolder(uri(starter), 'Go lesson')).toBe(true);
  expect(commands.length).toBe(before);
});

test('fork hydrates the exact relative video time and stores lesson context', async () => {
  const folder = await lesson(); const { session, player } = await makePlayer();
  await player.loadLesson(path.join(folder, 'lesson.scrim'));
  session.currentTimeMs = 1700000006000;
  player.play(); await player.fork();
  const fork = session.activeFork!;
  expect(await fs.readFile(path.join(fork.forkPath, 'index.js'), 'utf8')).toBe('after');
  const meta = JSON.parse(await fs.readFile(path.join(fork.forkPath, '.scrim-workspace.json'), 'utf8'));
  expect(meta.lesson_path).toBe(folder);
  expect(meta.environment_locked).toBe(true);
});

test('challenge runner fails rather than passing through host tools for unlocked lessons', async () => {
  const folder = await lesson(); const fork = await snapshot(folder);
  const result = await new ChallengeRunner().runChallenge('exit 0', fork.fsPath);
  expect(result.passed).toBe(false);
  expect(result.output).toContain('flake.lock');
});

test('untrusted workspaces do not restore or launch course code', async () => {
  const folder = await lesson(); const fork = await snapshot(folder);
  const { learning } = await makePlayer(); workspace.isTrusted = false;
  await learning.openFork(fork); await learning.restore();
  expect(commands).toEqual([]); expect(terminals).toEqual([]);
});

test('generated player script parses and restores paused playback after media metadata', async () => {
  const { session, player } = await makePlayer();
  const view = new PlayerPanel({ extensionPath: root } as any, session, player);
  (view as any).panel = { webview: { cspSource: 'test' } };
  const html = (view as any).getHtml(4321, root, []);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  expect(() => new Script(script)).not.toThrow();
  expect(script).toContain('let shouldPlay = false');
  expect(script).toContain("vid.addEventListener('loadedmetadata', applyPlayback)");
  expect(html).toContain('id="challengePanel"');
});

test('challenge checkpoints snap to exact event time and allow editing without modal prompts', async () => {
  const folder = await lesson(); const { session, player, learning, view } = await makePlayer();
  await player.loadLesson(path.join(folder, 'lesson.scrim'));
  session.events.push({ type: 'challenge', t: 5000, id: 'checkpoint', prompt: 'Try it', allow_skip: false });
  player.play(); player.updateTime(1700000005500);
  // Challenge creation is intentionally asynchronous; wait for saved workspace creation.
  for (let attempt = 0; attempt < 50 && !commands.length; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(session.activeFork?.timestampMs).toBe(1700000005000);
  expect(view.seekVideo).toHaveBeenCalledWith(1700000005000);
  expect(session.activeFork?.challengeId).toBe('checkpoint');
  await player.showActiveChallenge();
  player.play(); expect(session.playerState).toBe('CHALLENGE');
  await player.completeChallenge();
  expect(session.playerState).toBe('PAUSED');
  player.play();
  expect(session.playerState).toBe('PLAYING');
  const data = JSON.parse(await fs.readFile(path.join(session.activeFork!.forkPath, '.scrim-challenge.json'), 'utf8'));
  expect(data.completed).toBe(true);
  await learning.persist();
});

test('Nix subprocess receives the explicit encoded fork and read-only lock arguments', async () => {
  const folder = path.join(root, 'fork with # characters');
  const tools = path.join(root, 'tools');
  await fs.mkdir(folder); await fs.mkdir(tools);
  await fs.writeFile(path.join(folder, 'flake.nix'), '{}');
  await fs.writeFile(path.join(folder, 'flake.lock'), '{}');
  const argsFile = path.join(root, 'nix-args');
  const script = `#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nif [ "$3" = "store" ]; then exit 0; fi\nprintf '%s\\n' "$@" > "$SCRIM_TEST_ARGS"\nprintf 'ENVIRONMENT_EXECUTED'\n`;
  await fs.writeFile(path.join(tools, 'nix'), script, { mode: 0o755 });
  const oldPath = process.env.PATH;
  const oldArgs = process.env.SCRIM_TEST_ARGS;
  process.env.PATH = tools + path.delimiter + oldPath;
  process.env.SCRIM_TEST_ARGS = argsFile;
  try {
    const result = await new ChallengeRunner().runChallenge('printf hello', folder);
    expect(result.passed).toBe(true);
    const args = await fs.readFile(argsFile, 'utf8');
    expect(args).toContain('fork%20with%20%23%20characters');
    expect(args).toContain('--no-update-lock-file\n--command\nsh\n-c\nprintf hello');
  } finally {
    process.env.PATH = oldPath;
    if (oldArgs === undefined) delete process.env.SCRIM_TEST_ARGS;
    else process.env.SCRIM_TEST_ARGS = oldArgs;
  }
});

test('terminal launcher keeps missing lockfile errors explicit and never opens a host shell', async () => {
  const { configureCourseFolder, terminalLaunch } = await import('../src/workspace/CourseEnvironment');
  const { promisify } = await import('node:util');
  const { execFile } = await import('node:child_process');
  const tools = path.join(root, 'bin');
  const fork = path.join(root, 'fork # with spaces');
  await fs.mkdir(tools); await fs.mkdir(fork);
  await fs.writeFile(path.join(tools, 'nix'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await fs.writeFile(path.join(fork, 'flake.nix'), '{}');
  await configureCourseFolder(fork, 'Snapshot');
  const launch = terminalLaunch(fork);
  let failure: any;
  try { await promisify(execFile)(launch.path, launch.args, { env: { ...process.env, PATH: tools }, timeout: 3000 }); }
  catch (error) { failure = error; }
  expect(failure?.code).toBe(1);
  expect(failure?.stderr).toContain('no flake.lock');
  expect(failure?.stderr).toContain('Scrim: Open Course Terminal');
});

test('terminal launcher preserves the Nix error when develop fails', async () => {
  const { configureCourseFolder, terminalLaunch } = await import('../src/workspace/CourseEnvironment');
  const { promisify } = await import('node:util');
  const { execFile } = await import('node:child_process');
  const tools = path.join(root, 'bin');
  const fork = path.join(root, 'fork');
  await fs.mkdir(tools); await fs.mkdir(fork);
  await fs.writeFile(path.join(tools, 'nix'), '#!/bin/sh\nif [ "$3" = "store" ]; then exit 0; fi\necho "fixture evaluation failed" >&2\nexit 7\n', { mode: 0o755 });
  await fs.writeFile(path.join(fork, 'flake.nix'), '{}');
  await fs.writeFile(path.join(fork, 'flake.lock'), '{}');
  await configureCourseFolder(fork, 'Snapshot');
  const launch = terminalLaunch(fork);
  let failure: any;
  try { await promisify(execFile)(launch.path, launch.args, { env: { ...process.env, PATH: tools }, timeout: 3000 }); }
  catch (error) { failure = error; }
  expect(failure?.stderr).toContain('fixture evaluation failed');
  expect(failure?.stderr).toContain('Nix exited with status 7');
});

test('restored forks preserve remote media offsets and guard media before it is ready', async () => {
  const folder = await lesson();
  const { gunzipSync } = await import('node:zlib');
  const filename = path.join(folder, 'lesson.scrim');
  const recording = JSON.parse(gunzipSync(await fs.readFile(filename)).toString());
  recording.media.audio = { file: 'audio.ogg', duration_ms: 60000, start_time_ms: 1699999998000 };
  recording.media.webcam = { file: 'webcam.mp4', duration_ms: 60000, start_time_ms: 1700000001000 };
  await fs.writeFile(filename, gzipSync(JSON.stringify(recording)));
  const { session, player } = await makePlayer();
  await player.loadLesson(filename);
  player.restorePosition(1700000016000);
  expect(session.lessonMeta.audioOffsetMs).toBe(2000);
  expect(session.lessonMeta.webcamOffsetMs).toBe(-1000);
  const view = new PlayerPanel({ extensionPath: root } as any, session, player);
  (view as any).panel = { webview: { cspSource: 'test' } };
  const html = (view as any).getHtml(4321, root, []);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const sync = script.match(/function updateSync\(\) \{([\s\S]*?)\n          \}/)[1];
  const { runInNewContext } = await import('node:vm');
  const video = { currentTime: 16 };
  const audio = { currentTime: 0, readyState: 0 };
  const webcam = { currentTime: 0, readyState: 0 };
  runInNewContext(sync, { vid: video, audio, webcam });
  expect(audio.currentTime).toBe(0);
  expect(webcam.currentTime).toBe(0);
  audio.readyState = webcam.readyState = 1;
  runInNewContext(sync, { vid: video, audio, webcam });
  expect(audio.currentTime).toBe(18);
  expect(webcam.currentTime).toBe(15);
});

test('course folder hides only internal metadata and preserves user exclusions', async () => {
  const { configureCourseFolder } = await import('../src/workspace/CourseEnvironment');
  const folder = path.join(root, 'project'); await fs.mkdir(path.join(folder, '.vscode'), { recursive: true });
  await fs.writeFile(path.join(folder, 'flake.nix'), '{}');
  await fs.writeFile(path.join(folder, '.vscode/settings.json'), '{// keep\n"files.exclude":{"dist":true},"editor.tabSize":4}');
  await configureCourseFolder(folder, 'Example');
  const text = await fs.readFile(path.join(folder, '.vscode/settings.json'), 'utf8');
  const settings = parse(text);
  expect(text).toContain('// keep');
  expect(settings['files.exclude'].dist).toBe(true);
  expect(settings['files.exclude']['.fork-meta.json']).toBe(true);
  expect(settings['files.exclude']['flake.nix']).toBeUndefined();
  expect(settings['editor.tabSize']).toBe(4);
});

test('teacher folder restoration removes a legacy multi-root wrapper', async () => {
  const lessonFolder = path.join(root, 'teacher-lesson');
  const starter = path.join(lessonFolder, 'starter');
  await fs.mkdir(starter, { recursive: true });
  await fs.writeFile(path.join(lessonFolder, 'lesson.json'), '{"title":"Go lesson"}');
  await fs.writeFile(path.join(starter, 'flake.nix'), '{}');
  await fs.writeFile(path.join(starter, 'flake.lock'), '{}');
  workspace.workspaceFolders = [{ uri: uri('/other/project') }, { uri: uri(starter) }];
  workspace.workspaceFile = uri('/old/workspace.code-workspace');
  const { learning } = await makePlayer(); await learning.restore();
  expect(commands.at(-1)).toEqual(['vscode.openFolder', uri(starter), { forceNewWindow: false }]);
});

test('legacy folders without a flake still hide metadata without configuring a broken terminal', async () => {
  const { configureCourseFolder } = await import('../src/workspace/CourseEnvironment');
  const folder = path.join(root, 'old-project'); await fs.mkdir(folder);
  await configureCourseFolder(folder, 'Old lesson');
  const settings = parse(await fs.readFile(path.join(folder, '.vscode/settings.json'), 'utf8'));
  expect(settings['files.exclude']['.scrim-workspace.json']).toBe(true);
  expect(settings['terminal.integrated.defaultProfile.linux']).toBeUndefined();
});

test('teacher preparation rejects a locked flake whose development shell cannot build', async () => {
  const { prepareCourseEnvironment } = await import('../src/workspace/CourseEnvironment');
  const tools = path.join(root, 'tools'); const folder = path.join(root, 'teacher');
  await fs.mkdir(tools); await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'flake.nix'), '{}');
  await fs.writeFile(path.join(tools, 'nix'), '#!/bin/sh\nif [ "$3" = "flake" ]; then exit 0; fi\nprintf "%s\\n" "$@" > "$SCRIM_TEST_ARGS"\necho "attribute go_1_22 missing" >&2\nexit 1\n', { mode: 0o755 });
  const oldPath = process.env.PATH; const oldArgs = process.env.SCRIM_TEST_ARGS;
  process.env.PATH = tools; process.env.SCRIM_TEST_ARGS = path.join(root, 'args');
  try {
    await expect(prepareCourseEnvironment(folder)).rejects.toThrow('attribute go_1_22 missing');
    expect(await fs.readFile(path.join(root, 'args'), 'utf8')).toContain('--no-update-lock-file\n--command\ntrue');
  } finally {
    process.env.PATH = oldPath;
    if (oldArgs === undefined) delete process.env.SCRIM_TEST_ARGS; else process.env.SCRIM_TEST_ARGS = oldArgs;
  }
});

test('a new teacher folder resolves and validates its environment before opening and leaves an existing lock alone', async () => {
  const tools = path.join(root, 'tools'); const folder = path.join(root, 'starter');
  await fs.mkdir(tools); await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'flake.nix'), '{}');
  await fs.writeFile(path.join(tools, 'nix'), '#!/bin/sh\nprintf "%s\\n" "$3" >> "$SCRIM_TEST_ARGS"\nexit 0\n', { mode: 0o755 });
  const oldPath = process.env.PATH; const oldArgs = process.env.SCRIM_TEST_ARGS;
  process.env.PATH = tools; process.env.SCRIM_TEST_ARGS = path.join(root, 'calls');
  try {
    const { learning } = await makePlayer();
    await learning.openTeacherFolder(uri(folder), 'New lesson');
    expect(await fs.readFile(path.join(root, 'calls'), 'utf8')).toBe('flake\ndevelop\n');
    const lock = await fs.readFile(path.join(folder, 'flake.lock'), 'utf8');
    expect(JSON.parse(lock).version).toBe(7);
    expect(commands.at(-1)).toEqual(['vscode.openFolder', uri(folder), { forceNewWindow: false }]);
    await learning.openTeacherFolder(uri(folder), 'New lesson');
    expect(await fs.readFile(path.join(folder, 'flake.lock'), 'utf8')).toBe(lock);
    expect(await fs.readFile(path.join(root, 'calls'), 'utf8')).toBe('flake\ndevelop\n');
  } finally {
    process.env.PATH = oldPath;
    if (oldArgs === undefined) delete process.env.SCRIM_TEST_ARGS; else process.env.SCRIM_TEST_ARGS = oldArgs;
  }
});

describe('challenge authoring command', () => {
  test('explains an inactive recording and offers to start one without creating a checkpoint', async () => {
    const { addChallengeHere } = await import('../src/recorder/ChallengeAuthoring');
    authorAction = 'Start Recording';
    await addChallengeHere(() => undefined);
    expect(authorMessages[0]).toContain('red REC timer');
    expect(commands).toEqual([['scrim.startRecording']]);
  });

  test('adds an automatic challenge and confirms it was saved', async () => {
    const { addChallengeHere } = await import('../src/recorder/ChallengeAuthoring');
    const recorder = { addChallenge: mock(() => {}) };
    authorInputs = ['  Implement Add  ', 'go test -run TestAdd .', 'Return a + b'];
    authorSkip = 'No, require completion';
    await addChallengeHere(() => recorder);
    expect(recorder.addChallenge).toHaveBeenCalledTimes(1);
    expect(recorder.addChallenge.mock.calls[0].slice(1)).toEqual(['Implement Add', 'go test -run TestAdd .', 'Return a + b', false]);
    expect(authorMessages.at(-1)).toContain('Challenge added');
  });

  test('empty optional fields create a manual, skippable challenge', async () => {
    const { addChallengeHere } = await import('../src/recorder/ChallengeAuthoring');
    const recorder = { addChallenge: mock(() => {}) };
    authorInputs = ['Explain the output', '', '']; authorSkip = 'Yes, allow skipping';
    await addChallengeHere(() => recorder);
    expect(recorder.addChallenge.mock.calls[0].slice(1)).toEqual(['Explain the output', '', '', true]);
  });

  test('cancelling any prompt never creates a challenge', async () => {
    const { addChallengeHere } = await import('../src/recorder/ChallengeAuthoring');
    for (const inputs of [[undefined], ['Task', undefined], ['Task', '', undefined], ['Task', '', '']]) {
      const recorder = { addChallenge: mock(() => {}) };
      authorInputs = inputs; authorSkip = undefined;
      await addChallengeHere(() => recorder);
      expect(recorder.addChallenge).not.toHaveBeenCalled();
    }
  });

  test('a stopped recording cannot receive the pending checkpoint', async () => {
    const { addChallengeHere } = await import('../src/recorder/ChallengeAuthoring');
    const recorder = { addChallenge: mock(() => {}) };
    let active: typeof recorder | undefined = recorder;
    onAuthorPrompt = () => { active = undefined; };
    authorInputs = ['Task', '', '']; authorSkip = 'No, require completion';
    await addChallengeHere(() => active);
    expect(recorder.addChallenge).not.toHaveBeenCalled();
    expect(authorMessages.at(-1)).toContain('recording ended or changed');
  });
});

test('Nix preparation streams both outputs before completion and keeps the full log', async () => {
  const { prepareCourseEnvironment } = await import('../src/workspace/CourseEnvironment');
  const { onEnvironmentChange, environmentLogPath, environmentState } = await import('../src/workspace/EnvironmentTask');
  const folder = path.join(root, 'streaming'); const tools = path.join(root, 'tools');
  await fs.mkdir(folder); await fs.mkdir(tools);
  await fs.writeFile(path.join(folder, 'flake.nix'), '{}');
  await fs.writeFile(path.join(tools, 'nix'), '#!/bin/sh\nprintf "stdout progress\\n"\nprintf "stderr diagnostic\\n" >&2\n', { mode: 0o755 });
  const previous = process.env.PATH; process.env.PATH = tools;
  const updates: Array<{ running: boolean; log: string }> = [];
  const unsubscribe = onEnvironmentChange(state => updates.push(state));
  try {
    await prepareCourseEnvironment(folder);
    expect(updates.some(s => s.running && s.log.includes('stdout progress'))).toBe(true);
    expect(updates.some(s => s.running && s.log.includes('stderr diagnostic'))).toBe(true);
    const log = await fs.readFile(environmentLogPath(folder), 'utf8');
    expect(log).toContain('stdout progress'); expect(log).toContain('stderr diagnostic');
    expect(log).toContain('Locked development shell verified');
    expect(environmentState()?.phase).toBe('Environment ready');
    expect(environmentState()?.running).toBe(false);
  } finally { unsubscribe(); process.env.PATH = previous; }
});

test('environment preparation can be cancelled and a concurrent preparation is rejected', async () => {
  const { runEnvironment, cancelEnvironment, onEnvironmentChange, environmentState } = await import('../src/workspace/EnvironmentTask');
  const folder = path.join(root, 'cancel'); const tools = path.join(root, 'tools');
  await fs.mkdir(folder); await fs.mkdir(tools);
  await fs.writeFile(path.join(tools, 'nix'), '#!/bin/sh\necho waiting\nwhile :; do :; done\n', { mode: 0o755 });
  const previous = process.env.PATH; process.env.PATH = tools;
  let sawOutput!: () => void;
  const output = new Promise<void>(resolve => { sawOutput = resolve; });
  const unsubscribe = onEnvironmentChange(state => { if (state.log.includes('waiting')) sawOutput(); });
  try {
    const pending = runEnvironment(folder, run => run([], 'Test shell', 2000));
    await output;
    await expect(runEnvironment(folder, async () => {})).rejects.toThrow('already being prepared');
    cancelEnvironment();
    await expect(pending).rejects.toThrow('cancelled');
    expect(environmentState()?.running).toBe(false);
    expect(environmentState()?.phase).toBe('Cancelled');
  } finally { unsubscribe(); process.env.PATH = previous; }
});

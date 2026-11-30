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
    showTextDocument: async () => {}, showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined, showErrorMessage: async () => undefined,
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
    const text = '{\n// keep this comment\n"editor.fontSize": 17, "terminal.integrated.profiles.linux": { "custom": {"path":"fish"} },\n}';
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

test('first fork opens a saved workspace in the same window, with paused video state', async () => {
  const folder = await lesson(); const fork = await snapshot(folder);
  const { session, learning } = await makePlayer();
  await learning.openFork(fork);
  expect(commands.at(-1)[0]).toBe('vscode.openFolder');
  expect(commands.at(-1)[2]).toEqual({ forceNewWindow: false });
  const savedWorkspace = JSON.parse(await fs.readFile(commands.at(-1)[1].fsPath, 'utf8'));
  expect(savedWorkspace.folders[1].path).toBe(fork.fsPath);
  expect(savedWorkspace.settings['terminal.integrated.cwd']).toBe(fork.fsPath);
  const state = JSON.parse(await fs.readFile(path.join(savedWorkspace.folders[0].path, '.scrim-session.json'), 'utf8'));
  expect(state.currentTimeMs).toBe(1700000006000);
  expect(state.activeFork.forkPath).toBe(fork.fsPath);
  expect(session.playerState).toBe('PAUSED');
});

test('reopening restores playback separately from the fork timestamp', async () => {
  const folder = await lesson(); const fork = await snapshot(folder);
  const first = await makePlayer(); await first.learning.openFork(fork);
  first.session.currentTimeMs = 1700000019000; await first.learning.persist();
  const workspaceFile = commands.at(-1)[1];
  const data = JSON.parse(await fs.readFile(workspaceFile.fsPath, 'utf8'));
  workspace.workspaceFile = workspaceFile;
  workspace.workspaceFolders = data.folders.map((f: any) => ({ uri: uri(f.path) }));
  const second = await makePlayer(); await second.learning.restore();
  expect(second.session.currentTimeMs).toBe(1700000019000);
  expect(second.session.activeFork?.timestampMs).toBe(1700000006000);
  expect(second.session.playerState).toBe('PAUSED');
  expect(second.view.show).toHaveBeenCalledWith(folder);
  expect(second.view.playVideo).not.toHaveBeenCalled();
});

test('switching forks preserves edits and anchor, selects the new Nix path, and keeps the player', async () => {
  const folder = await lesson(); const firstFork = await snapshot(folder);
  const { session, learning, view } = await makePlayer(); await learning.openFork(firstFork);
  const workspaceFile = commands.at(-1)[1];
  const data = JSON.parse(await fs.readFile(workspaceFile.fsPath, 'utf8'));
  workspace.workspaceFile = workspaceFile;
  workspace.workspaceFolders = data.folders.map((f: any) => ({ uri: uri(f.path) }));
  const anchor = workspace.workspaceFolders[0];
  settings['terminal.integrated.profiles.linux'] = { fish: { path: 'fish' } };
  const secondFork = await snapshot(folder, 'snapshot_two', 1700000010000);
  const openCount = commands.length;
  await learning.openFork(secondFork);
  expect(commands.length).toBe(openCount);
  expect(workspace.workspaceFolders[0]).toBe(anchor);
  expect(workspace.workspaceFolders[1].uri.fsPath).toBe(secondFork.fsPath);
  expect(session.currentTimeMs).toBe(1700000010000);
  expect(await fs.readFile(path.join(firstFork.fsPath, 'index.js'), 'utf8')).toBe('student edit');
  expect(settings['terminal.integrated.cwd']).toBe(secondFork.fsPath);
  expect(settings['terminal.integrated.profiles.linux'].fish.path).toBe('fish');
  expect(view.show).toHaveBeenCalledWith(folder);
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

test('separate-window action saves independent state without replacing the current fork', async () => {
  const folder = await lesson(); const fork = await snapshot(folder);
  const { session, learning } = await makePlayer(); await learning.openFork(fork);
  const originalFork = session.activeFork;
  session.currentTimeMs = 1700000020000;
  await learning.openFork(fork, true);
  expect(session.activeFork).toBe(originalFork);
  expect(session.currentTimeMs).toBe(1700000020000);
  expect(commands.at(-1)[2]).toEqual({ forceNewWindow: true });
  expect(commands.at(-1)[1].fsPath).toContain(path.join('windows', 'snapshot_one'));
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

import * as vscode from 'vscode';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Player } from '../player/Player';
import { PlayerPanel } from '../ui/PlayerPanel';
import { ForkInfo, ScrimSession } from '../core/ScrimSession';
import { Paths } from '../utils/Paths';
import { WorkspaceManager } from './WorkspaceManager';
import { configureCourseFolder, hasFile, prepareCourseEnvironment } from './CourseEnvironment';
import { NixManager } from './NixManager';
import { ensureSnapshotParentTrust } from './WorkspaceTrust';

interface SavedLesson {
  version: 1;
  lessonPath: string;
  currentTimeMs: number;
  activeFork: ForkInfo;
  handledChallenges: string[];
}

/** Opens the actual project folder and restores playback across extension host reloads. */
export class LearningWorkspace implements vscode.Disposable {
  private stateFile?: string;
  private lastSaved = '';
  private writes: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval>;
  private opening = false;
  private previousDirectory?: string;
  private readonly previousDirectoryKey = 'scrim.previousDirectory';
  private readonly nix = new NixManager();

  constructor(private context: vscode.ExtensionContext, private session: ScrimSession,
    private player: Player, private panel: PlayerPanel) {
    player.setForkOpener(uri => this.openFork(uri));
    this.timer = setInterval(() => { void this.persist().catch(e => console.error('[Lesson session]', e)); }, 1000);
    context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void this.restore().catch(e => vscode.window.showErrorMessage(`Could not restore lesson: ${e.message}`));
    }));
  }

  public async returnToPreviousDirectory(): Promise<void> {
    const target = this.previousDirectory ?? this.context.globalState.get<string>(this.previousDirectoryKey);
    if (!target) { await vscode.commands.executeCommand('scrim.home'); return; }
    this.previousDirectory = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    await this.context.globalState.update(this.previousDirectoryKey, undefined);
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target), { forceNewWindow: false });
  }

  public async openTerminal(): Promise<void> {
    if (this.session.activeFork) await this.nix.activate(this.session.activeFork.forkPath);
    else if (vscode.workspace.workspaceFolders?.length === 1) {
      const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
      if (path.basename(folder) === 'starter' && await hasFile(path.join(folder, '..', 'lesson.json'))) {
        await this.prepareTeacherFolder(folder);
      }
      await this.nix.activate(folder);
    }
    else vscode.window.showInformationMessage('Open a lesson project folder first.');
  }

  public async openFork(uri: vscode.Uri, separateWindow = false, resume = false): Promise<void> {
    if (this.opening) return;
    if (!await ensureSnapshotParentTrust()) return;
    this.opening = true;
    try {
      await this.persist();
      if (separateWindow) { await this.openSeparateFork(uri); return; }
      const currentDirectory = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (currentDirectory && currentDirectory !== uri.fsPath) { this.previousDirectory = currentDirectory; await this.context.globalState.update(this.previousDirectoryKey, currentDirectory); }
      const meta = await this.readMetadata(uri.fsPath);
      const lessonPath = await this.findLesson(meta);
      if (this.session.lessonDir !== lessonPath) await this.player.loadLesson(path.join(lessonPath, 'lesson.scrim'));
      const fork: ForkInfo = {
        forkId: path.basename(uri.fsPath), forkPath: uri.fsPath,
        timestampMs: Number(meta.timestamp_ms), label: meta.label || `Snapshot ${path.basename(uri.fsPath)}`,
        kind: 'workspace-snapshot', challengeId: meta.challenge_id ?? undefined,
      };
      this.session.activeFork = fork;
      const saved = resume ? await fs.readFile(this.sessionFile(uri.fsPath), 'utf8').then(text => JSON.parse(text)).catch(() => undefined) : undefined;
      this.player.restorePosition(saved?.currentTimeMs ?? fork.timestampMs, saved?.handledChallenges);
      await configureCourseFolder(uri.fsPath, fork.label);
      this.stateFile = this.sessionFile(uri.fsPath);
      this.lastSaved = '';
      await this.persist();
      if (!this.isOpenFolder(uri.fsPath)) {
        await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: false });
        return;
      }
      await this.showSession();
    } finally { this.opening = false; }
  }

  private isOpenFolder(folder: string): boolean {
    return !vscode.workspace.workspaceFile && vscode.workspace.workspaceFolders?.length === 1 &&
      vscode.workspace.workspaceFolders[0].uri.fsPath === folder;
  }

  private sessionFile(folder: string): string {
    const key = createHash('sha256').update(path.resolve(folder)).digest('hex');
    return path.join(Paths.getBaseDir(), 'sessions', `${key}.json`);
  }

  /** Return false when opening the folder will restart the extension host. */
  public async openTeacherFolder(uri: vscode.Uri, label: string): Promise<boolean> {
    await this.persist();
    await this.prepareTeacherFolder(uri.fsPath);
    await configureCourseFolder(uri.fsPath, label);
    if (!this.isOpenFolder(uri.fsPath)) {
      await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: false });
      return false;
    }
    return true;
  }

  private async prepareTeacherFolder(folder: string): Promise<void> {
    if (!vscode.workspace.isTrusted || !await hasFile(path.join(folder, 'flake.nix')) ||
      await hasFile(path.join(folder, 'flake.lock'))) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Preparing teacher course environment...' },
      () => prepareCourseEnvironment(folder));
  }

  private async openSeparateFork(uri: vscode.Uri): Promise<void> {
    const meta = await this.readMetadata(uri.fsPath);
    const lessonPath = await this.findLesson(meta);
    const fork: ForkInfo = {
      forkId: path.basename(uri.fsPath), forkPath: uri.fsPath, timestampMs: meta.timestamp_ms,
      label: meta.label || path.basename(uri.fsPath), kind: 'workspace-snapshot', challengeId: meta.challenge_id ?? undefined,
    };
    await configureCourseFolder(uri.fsPath, fork.label);
    const currentDirectory = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (currentDirectory && currentDirectory !== uri.fsPath) await this.context.globalState.update(this.previousDirectoryKey, currentDirectory);
    const state: SavedLesson = { version: 1, lessonPath, currentTimeMs: fork.timestampMs, activeFork: fork, handledChallenges: [] };
    const filename = this.sessionFile(uri.fsPath);
    // An already-open snapshot must not have its saved progress reset by a new window.
    if (!(await hasFile(filename))) {
      await fs.mkdir(path.dirname(filename), { recursive: true });
      await fs.writeFile(filename, JSON.stringify(state, null, 2));
    }
    await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
  }

  public async restore(): Promise<void> {
    if (!vscode.workspace.isTrusted) return;
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const external = this.sessionFile(folder.uri.fsPath);
      const legacy = path.join(folder.uri.fsPath, '.scrim-session.json');
      const stateFile = await hasFile(external) ? external : legacy;
      if (!(await hasFile(stateFile))) continue;
      const state: SavedLesson = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      if (state.version !== 1 || !state.activeFork || !Number.isFinite(state.currentTimeMs) ||
        typeof state.lessonPath !== 'string' || typeof state.activeFork.forkPath !== 'string' ||
        !Number.isFinite(state.activeFork.timestampMs) || !Array.isArray(state.handledChallenges)) {
        throw new Error('Invalid saved lesson session.');
      }
      if (stateFile === external && state.activeFork.forkPath !== folder.uri.fsPath) {
        throw new Error('Saved lesson session does not match the open folder.');
      }
      await this.player.loadLesson(path.join(state.lessonPath, 'lesson.scrim'));
      await this.readMetadata(state.activeFork.forkPath);
      this.session.activeFork = state.activeFork;
      this.player.restorePosition(state.currentTimeMs, state.handledChallenges);
      this.stateFile = this.sessionFile(state.activeFork.forkPath);
      await this.persist();
      if (!this.isOpenFolder(state.activeFork.forkPath)) {
        await configureCourseFolder(state.activeFork.forkPath, state.activeFork.label);
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(state.activeFork.forkPath), { forceNewWindow: false });
        return;
      }
      await this.showSession();
      return;
    }
    // Opening a standalone snapshot also restores its original video context.
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (await hasFile(path.join(folder.uri.fsPath, '.scrim-workspace.json')) ||
        await hasFile(path.join(folder.uri.fsPath, '.fork-meta.json'))) {
        await this.openFork(folder.uri);
        return;
      }
    }
    for (const { uri: folder } of vscode.workspace.workspaceFolders ?? []) {
      if (path.basename(folder.fsPath) !== 'starter' || !await hasFile(path.join(folder.fsPath, '..', 'lesson.json'))) continue;
      const meta = JSON.parse(await fs.readFile(path.join(folder.fsPath, '..', 'lesson.json'), 'utf8'));
      if (!await this.openTeacherFolder(folder, meta.title || 'Teacher workspace')) return;
      await this.showProjectFile(folder.fsPath);
      return;
    }
  }

  private async showSession(): Promise<void> {
    const fork = this.session.activeFork!;
    await configureCourseFolder(fork.forkPath, fork.label);
    await this.panel.show(this.session.lessonDir);
    this.panel.seekVideo(this.session.currentTimeMs);
    this.panel.pauseVideo();
    await this.showProjectFile(fork.forkPath);
    await this.player.showActiveChallenge();
    for (const name of ['.fork-meta.json', '.scrim-workspace.json']) {
      const file = path.join(fork.forkPath, name);
      try {
        const metadata = JSON.parse(await fs.readFile(file, 'utf8'));
        await fs.writeFile(file, JSON.stringify({ ...metadata, last_opened_at: new Date().toISOString() }, null, 2));
      } catch (error) { console.warn('[Workspace last opened]', error); }
    }
    await this.openTerminal();
  }

  private async showProjectFile(folder: string): Promise<void> {
    const entries = await fs.readdir(folder, { withFileTypes: true });
    const files = entries.filter(entry => entry.isFile()).map(entry => entry.name);
    const preferred = ['CHALLENGE.md', 'index.js', 'index.ts', 'main.py', 'main.rs', 'main.go', 'main.js'];
    const filename = preferred.find(name => files.includes(name)) ?? files.find(name => !name.startsWith('.') && name !== 'flake.nix' && name !== 'flake.lock');
    if (filename) {
      await vscode.window.showTextDocument(vscode.Uri.file(path.join(folder, filename)), { viewColumn: vscode.ViewColumn.One, preview: false, preserveFocus: true });
    }
  }

  public persist(): Promise<void> {
    if (!this.stateFile || !this.session.activeFork || !this.session.lessonDir ||
      this.stateFile !== this.sessionFile(this.session.activeFork.forkPath)) return this.writes;
    const state: SavedLesson = {
      version: 1, lessonPath: this.session.lessonDir,
      currentTimeMs: this.session.currentTimeMs, activeFork: this.session.activeFork,
      handledChallenges: this.player.getHandledChallenges(),
    };
    const text = JSON.stringify(state, null, 2);
    if (text === this.lastSaved) return this.writes;
    this.lastSaved = text;
    const filename = this.stateFile;
    this.writes = this.writes.catch(() => {}).then(async () => {
      const temporary = `${filename}.${randomUUID()}.tmp`;
      try {
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(temporary, text);
        await fs.rename(temporary, filename);
      } finally { await fs.rm(temporary, { force: true }); }
    }).catch(error => { this.lastSaved = ''; throw error; });
    return this.writes;
  }

  private async readMetadata(forkPath: string): Promise<any> {
    const filename = await hasFile(path.join(forkPath, '.scrim-workspace.json')) ? '.scrim-workspace.json' : '.fork-meta.json';
    const meta = JSON.parse(await fs.readFile(path.join(forkPath, filename), 'utf8'));
    if (typeof meta.lesson_id !== 'string' || !/^[\w-]+$/.test(meta.lesson_id) ||
      !Number.isFinite(meta.timestamp_ms) || meta.timestamp_ms < 0) throw new Error('Invalid snapshot metadata.');
    return meta;
  }

  private async findLesson(meta: any): Promise<string> {
    const candidates = [meta.lesson_path, this.session.lessonMeta.id === meta.lesson_id ? this.session.lessonDir : undefined,
      Paths.getCacheDir(meta.lesson_id), meta.course_id ? Paths.getLessonDir(meta.course_id, meta.lesson_id) : undefined];
    try {
      for (const course of await fs.readdir(Paths.getCoursesDir(), { withFileTypes: true })) {
        if (course.isDirectory()) candidates.push(Paths.getLessonDir(course.name, meta.lesson_id));
      }
    } catch { /* no local teacher courses */ }
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && await hasFile(path.join(candidate, 'lesson.scrim'))) return candidate;
    }
    throw new Error('The recording for this snapshot is unavailable. Open or download its lesson, then reopen the snapshot.');
  }

  public async initializeGit(): Promise<void> {
    if (!vscode.workspace.isTrusted || !this.session.activeFork) return;
    await WorkspaceManager.initializeGit(vscode.Uri.file(this.session.activeFork.forkPath));
    vscode.window.showInformationMessage('Git initialized in the active snapshot.');
  }

  public dispose(): void { clearInterval(this.timer); void this.persist().catch(console.error); this.nix.dispose(); }
}

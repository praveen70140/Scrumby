import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { Player } from '../player/Player';
import { PlayerPanel } from '../ui/PlayerPanel';
import { ForkInfo, ScrimSession } from '../core/ScrimSession';
import { Paths } from '../utils/Paths';
import { WorkspaceManager } from './WorkspaceManager';
import { configureCourseFolder, courseSettings, hasFile, mergeCourseSettings } from './CourseEnvironment';
import { NixManager } from './NixManager';

interface SavedLesson {
  version: 1;
  lessonPath: string;
  currentTimeMs: number;
  activeFork: ForkInfo;
  handledChallenges: string[];
}

/** Owns workspace transitions; the anchor folder never changes when switching forks. */
export class LearningWorkspace implements vscode.Disposable {
  private stateFile?: string;
  private lastSaved = '';
  private writes: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval>;
  private opening = false;
  private readonly nix = new NixManager();

  constructor(private context: vscode.ExtensionContext, private session: ScrimSession,
    private player: Player, private panel: PlayerPanel) {
    player.setForkOpener(uri => this.openFork(uri));
    this.timer = setInterval(() => { void this.persist().catch(e => console.error('[Lesson session]', e)); }, 1000);
    context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void this.restore().catch(e => vscode.window.showErrorMessage(`Could not restore lesson: ${e.message}`));
    }));
  }

  public async openTerminal(): Promise<void> {
    if (this.session.activeFork) await this.nix.activate(this.session.activeFork.forkPath);
    else vscode.window.showInformationMessage('Open or create a lesson snapshot first.');
  }

  public async openFork(uri: vscode.Uri, separateWindow = false): Promise<void> {
    if (this.opening) return;
    if (!vscode.workspace.isTrusted) {
      vscode.window.showInformationMessage('Trust this workspace before opening a course environment.');
      return;
    }
    this.opening = true;
    try {
      await this.persist();
      if (separateWindow) { await this.openSeparateFork(uri); return; }
      const meta = await this.readMetadata(uri.fsPath);
      const lessonPath = await this.findLesson(meta);
      if (this.session.lessonDir !== lessonPath) await this.player.loadLesson(path.join(lessonPath, 'lesson.scrim'));
      const fork: ForkInfo = {
        forkId: path.basename(uri.fsPath), forkPath: uri.fsPath,
        timestampMs: Number(meta.timestamp_ms), label: meta.label || `Snapshot ${path.basename(uri.fsPath)}`,
        kind: 'workspace-snapshot', challengeId: meta.challenge_id ?? undefined,
      };
      this.session.activeFork = fork;
      this.player.restorePosition(fork.timestampMs);
      await configureCourseFolder(uri.fsPath, fork.label);
      const base = Paths.getLessonWorkspaceDir(this.session.lessonMeta.id);
      const currentFile = vscode.workspace.workspaceFile?.fsPath;
      const currentAnchor = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const sameWorkspace = !!currentFile?.startsWith(base + path.sep) && !!currentAnchor &&
        await hasFile(path.join(currentAnchor, '.scrim-session.json'));
      const anchor = sameWorkspace ? currentAnchor! : path.join(base, '.session');
      const workspaceFile = sameWorkspace ? currentFile! : path.join(base, 'lesson.code-workspace');
      this.stateFile = path.join(anchor, '.scrim-session.json');
      this.lastSaved = '';
      await fs.mkdir(anchor, { recursive: true });
      await this.persist();
      const settings = courseSettings(uri.fsPath, fork.label);
      if (!sameWorkspace) {
        await this.writeWorkspaceFile(workspaceFile, anchor, fork);
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(workspaceFile), { forceNewWindow: false });
        return;
      }
      // Workspace-level settings apply to + terminals even in a multi-root window.
      const config = vscode.workspace.getConfiguration();
      for (const [key, value] of Object.entries(settings)) {
        const updated = key.startsWith('terminal.integrated.profiles.')
          ? { ...config.inspect<Record<string, unknown>>(key)?.workspaceValue, ...(value as object) } : value;
        await config.update(key, updated, vscode.ConfigurationTarget.Workspace);
      }
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (folders[1]?.uri.fsPath !== uri.fsPath) {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => { subscription.dispose(); reject(new Error('Timed out switching the active snapshot.')); }, 10000);
          const subscription = vscode.workspace.onDidChangeWorkspaceFolders(() => {
            clearTimeout(timeout); subscription.dispose(); resolve();
          });
          if (!vscode.workspace.updateWorkspaceFolders(1, Math.max(0, folders.length - 1), { uri, name: fork.label })) {
            clearTimeout(timeout); subscription.dispose(); reject(new Error('Could not switch the active snapshot.'));
          }
        });
      }
      await this.showSession();
    } finally { this.opening = false; }
  }

  private async writeWorkspaceFile(filename: string, anchor: string, fork: ForkInfo): Promise<void> {
    const original = await hasFile(filename) ? await fs.readFile(filename, 'utf8') : '{}';
    let text = mergeCourseSettings(original, courseSettings(fork.forkPath, fork.label), ['settings']);
    text = applyEdits(text, modify(text, ['folders'], [
      { path: anchor, name: 'Lesson session' }, { path: fork.forkPath, name: fork.label },
    ], { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
    const recommendations = parse(text).extensions?.recommendations ?? [];
    text = applyEdits(text, modify(text, ['extensions', 'recommendations'],
      [...new Set([...recommendations, 'scrimba.scrimba-clone'])], { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
    await fs.writeFile(filename, text);
  }

  private async openSeparateFork(uri: vscode.Uri): Promise<void> {
    const meta = await this.readMetadata(uri.fsPath);
    const lessonPath = await this.findLesson(meta);
    const base = path.join(Paths.getLessonWorkspaceDir(meta.lesson_id), 'windows', path.basename(uri.fsPath));
    const anchor = path.join(base, '.session');
    await fs.mkdir(anchor, { recursive: true });
    const fork: ForkInfo = {
      forkId: path.basename(uri.fsPath), forkPath: uri.fsPath, timestampMs: meta.timestamp_ms,
      label: meta.label || path.basename(uri.fsPath), kind: 'workspace-snapshot', challengeId: meta.challenge_id ?? undefined,
    };
    await configureCourseFolder(uri.fsPath, fork.label);
    const state: SavedLesson = { version: 1, lessonPath, currentTimeMs: fork.timestampMs, activeFork: fork, handledChallenges: [] };
    await fs.writeFile(path.join(anchor, '.scrim-session.json'), JSON.stringify(state, null, 2));
    const filename = path.join(base, 'lesson.code-workspace');
    await this.writeWorkspaceFile(filename, anchor, fork);
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(filename), { forceNewWindow: true });
  }

  public async restore(): Promise<void> {
    if (!vscode.workspace.isTrusted) return;
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const stateFile = path.join(folder.uri.fsPath, '.scrim-session.json');
      if (await hasFile(stateFile)) {
        const state: SavedLesson = JSON.parse(await fs.readFile(stateFile, 'utf8'));
        if (state.version !== 1 || !state.activeFork || !Number.isFinite(state.currentTimeMs) ||
          typeof state.lessonPath !== 'string' || typeof state.activeFork.forkPath !== 'string' ||
          !Number.isFinite(state.activeFork.timestampMs) || !Array.isArray(state.handledChallenges)) {
          throw new Error('Invalid saved lesson session.');
        }
        await this.player.loadLesson(path.join(state.lessonPath, 'lesson.scrim'));
        await this.readMetadata(state.activeFork.forkPath);
        this.session.activeFork = state.activeFork;
        this.player.restorePosition(state.currentTimeMs, state.handledChallenges);
        this.stateFile = stateFile;
        await this.showSession();
        return;
      }
    }
    // Opening a standalone snapshot also restores its original video context.
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (await hasFile(path.join(folder.uri.fsPath, '.scrim-workspace.json')) ||
        await hasFile(path.join(folder.uri.fsPath, '.fork-meta.json'))) {
        await this.openFork(folder.uri);
        return;
      }
    }
  }

  private async showSession(): Promise<void> {
    const fork = this.session.activeFork!;
    await configureCourseFolder(fork.forkPath, fork.label);
    const config = vscode.workspace.getConfiguration();
    for (const [key, value] of Object.entries(courseSettings(fork.forkPath, fork.label))) {
      const updated = key.startsWith('terminal.integrated.profiles.')
        ? { ...config.inspect<Record<string, unknown>>(key)?.workspaceValue, ...(value as object) } : value;
      await config.update(key, updated, vscode.ConfigurationTarget.Workspace);
    }
    await this.panel.show(this.session.lessonDir);
    this.panel.seekVideo(this.session.currentTimeMs);
    this.panel.pauseVideo();
    const files = await fs.readdir(fork.forkPath);
    const preferred = ['CHALLENGE.md', 'index.js', 'index.ts', 'main.py', 'main.rs', 'main.go', 'main.js'];
    const filename = preferred.find(name => files.includes(name)) ?? files.find(name => !name.startsWith('.') && name !== 'flake.nix' && name !== 'flake.lock');
    if (filename && await hasFile(path.join(fork.forkPath, filename))) {
      await vscode.window.showTextDocument(vscode.Uri.file(path.join(fork.forkPath, filename)), { viewColumn: vscode.ViewColumn.One, preview: false, preserveFocus: true });
    }
    await this.player.showActiveChallenge();
    await this.openTerminal();
  }

  public persist(): Promise<void> {
    if (!this.stateFile || !this.session.activeFork || !this.session.lessonDir ||
      !this.stateFile.startsWith(Paths.getLessonWorkspaceDir(this.session.lessonMeta.id) + path.sep)) return this.writes;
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

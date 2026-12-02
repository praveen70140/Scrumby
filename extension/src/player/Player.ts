import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';
import { ChallengeRunner } from '../challenge/ChallengeRunner';
import { ScrimSession } from '../core/ScrimSession';
import { StateManager } from '../core/StateManager';
import { ForkManager } from './ForkManager';
import { ScrimReader } from '../utils/ScrimReader';
import { PlayerPanel } from '../ui/PlayerPanel';
import { ensureSnapshotParentTrust } from '../workspace/WorkspaceTrust';

/**
 * The main Player Engine for Video-Only playback.
 * Orchestrates HTML5 video syncing and on-demand forking.
 */
export class Player implements vscode.Disposable {
  private forkManager: ForkManager;
  private playerPanel?: PlayerPanel;
  private activeChallenge: any;
  private checking = false;
  private forking = false;
  private handledChallenges = new Set<string>();
  private lessonGeneration = 0;
  private transitionSubscription: vscode.Disposable;

  constructor(
    private context: vscode.ExtensionContext,
    private session: ScrimSession,
    private stateManager: StateManager
  ) {
    this.forkManager = new ForkManager(this.session, this.context);
    this.transitionSubscription = this.stateManager.onDidTransition(e => this.handleStateTransition(e.from, e.to));
  }

  public setForkOpener(open: (uri: vscode.Uri) => Promise<void>): void { this.forkManager.openFork = open; }

  public getHandledChallenges(): string[] { return [...this.handledChallenges]; }

  public restorePosition(timeMs: number, handled?: string[]): void {
    const start = this.session.lessonMeta.screenStartMs || 0;
    this.session.currentTimeMs = Math.max(start, Math.min(timeMs, start + (this.session.lessonMeta.durationMs || Number.MAX_SAFE_INTEGER)));
    this.handledChallenges = new Set(handled ?? this.session.events.filter(e => e.type === 'challenge' && this.normalizeEventTime(e.t) <= timeMs - start).map(e => (e as any).id));
    this.activeChallenge = undefined;
    this.stateManager.reset('PAUSED');
    this.playerPanel?.seekVideo(this.session.currentTimeMs);
  }

  public setPlayerPanel(panel: PlayerPanel) {
    this.playerPanel = panel;
  }

  /**
   * Loads a lesson into the player:
   * 1. Reads lesson.scrim from the given path
   * 2. Sets state to IDLE
   */
  public async loadLesson(scrimFilePath: string): Promise<void> {
    const data = await ScrimReader.read(scrimFilePath);
    
    this.session.lessonDir = path.dirname(scrimFilePath);
    this.activeChallenge = undefined;
    this.playerPanel?.showChallenge(undefined);
    this.lessonGeneration++;
    this.handledChallenges.clear();
    this.session.activeFork = null;
    this.session.events = data.events;
    this.session.initialFiles = data.workspace.files;
    this.session.lessonMeta = {
      id: data.meta.id,
      courseId: data.meta.courseId || '',
      title: data.meta.title,
      durationMs: data.meta.duration_ms ?? data.media?.screen?.duration_ms ?? 0,
      hasAudio: !!data.media?.audio,
      hasWebcam: !!data.media?.webcam,
      screenStartMs: data.media?.screen?.start_time_ms,
      audioOffsetMs: (data.media?.screen?.start_time_ms ?? 0) - (data.media?.audio?.start_time_ms ?? data.media?.screen?.start_time_ms ?? 0),
      webcamOffsetMs: (data.media?.screen?.start_time_ms ?? 0) - (data.media?.webcam?.start_time_ms ?? data.media?.screen?.start_time_ms ?? 0),
    };
    this.session.currentTimeMs = this.session.lessonMeta.screenStartMs || 0;

    this.stateManager.reset();
  }

  public play(): void {
    if (this.activeChallenge) {
      this.playerPanel?.pauseVideo();
      return;
    }
    if (this.stateManager.canTransition('PLAYING')) {
      this.stateManager.transition('PLAYING');
    }
  }

  public pause(): void {
    if (this.stateManager.canTransition('PAUSED')) {
      this.stateManager.transition('PAUSED');
    }
  }

  public updateTime(timeMs: number): void {
    const oldTime = this.session.currentTimeMs;
    this.session.currentTimeMs = timeMs;

    if (this.session.playerState !== 'PLAYING') return;
    const startTimeMs = this.session.lessonMeta.screenStartMs || 0;
    const oldRelativeMs = Math.max(0, oldTime - startTimeMs);
    const relativeMs = Math.max(0, timeMs - startTimeMs);
    for (const event of this.session.events) {
      if (event.type !== 'challenge' || this.handledChallenges.has(event.id)) continue;
      const eventTimeMs = this.normalizeEventTime(event.t);
      if (oldRelativeMs <= eventTimeMs && relativeMs >= eventTimeMs && relativeMs > oldRelativeMs && this.stateManager.canTransition('CHALLENGE')) {
        this.handledChallenges.add(event.id);
        this.session.currentTimeMs = startTimeMs + eventTimeMs;
        this.playerPanel?.seekVideo(this.session.currentTimeMs);
        this.stateManager.transition('CHALLENGE');
        void this.handleChallenge(event).catch(error => {
          console.error('[Player] Challenge failed to open:', error);
          vscode.window.showErrorMessage(`Could not open challenge workspace: ${error?.message ?? error}`);
          this.handledChallenges.delete(event.id);
          this.stateManager.reset('PAUSED');
        });
        break;
      }
    }
  }

  private normalizeEventTime(timeMs: number): number {
    const absoluteThreshold = 1_000_000_000_000;
    if (timeMs >= absoluteThreshold) {
      const absoluteEvents = this.session.events.map(e => e.t).filter(t => t >= absoluteThreshold);
      const base = absoluteEvents.length ? Math.min(...absoluteEvents) : timeMs;
      return Math.max(0, timeMs - base);
    }
    return Math.max(0, timeMs);
  }

  private async handleChallenge(event: any) {
    const generation = this.lessonGeneration;
    const challenge = {
      id: event.id,
      prompt: event.prompt,
      hint: event.hint,
      testCmd: event.test_cmd,
      allowSkip: event.allow_skip ?? false,
      timeLimitS: event.time_limit_s ?? undefined,
    };
    // A challenge is a checkpoint: create its editable workspace automatically.
    await this.forkManager.createFork(challenge);
    if (generation !== this.lessonGeneration) return;
    this.notifyWorkspaceSnapshot();
    await this.showActiveChallenge();
  }

  public async showActiveChallenge(): Promise<void> {
    this.activeChallenge = undefined;
    const fork = this.session.activeFork;
    let savedChallenge: any;
    if (fork?.challengeId) {
      const challenge = JSON.parse(await fs.readFile(path.join(fork.forkPath, '.scrim-challenge.json'), 'utf8'));
      savedChallenge = challenge;
      if (!challenge.completed) {
        this.activeChallenge = challenge;
        if (this.stateManager.canTransition('CHALLENGE')) this.stateManager.transition('CHALLENGE');
      }
    }
    this.playerPanel?.showChallenge(this.activeChallenge);
    if (savedChallenge?.lastResult) this.playerPanel?.showChallengeResult(savedChallenge.lastResult.passed, savedChallenge.lastResult.output, savedChallenge.lastResult.category);
    if (savedChallenge?.completed) this.playerPanel?.showChallengeCompletion?.(savedChallenge.outcome === 'skipped');
  }

  public async checkChallenge(): Promise<void> {
    if (!vscode.workspace.isTrusted || this.checking) return;
    const fork = this.session.activeFork;
    const challenge = this.activeChallenge;
    if (!fork || !challenge) { vscode.window.showInformationMessage('No active challenge.'); return; }
    if (!challenge.test_cmd) { await this.completeChallenge(); return; }
    this.checking = true;
    this.playerPanel?.showChecking?.(true);
    try {
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking challenge in its course environment...' },
        () => new ChallengeRunner().runChallenge(challenge.test_cmd, fork.forkPath, challenge.time_limit_s == null ? 30000 : challenge.time_limit_s * 1000));
      // A long-running check must never complete a different snapshot.
      if (this.session.activeFork?.forkPath !== fork.forkPath) return;
      this.activeChallenge.lastResult = { ...result, output: result.output.slice(-32768), checkedAt: Date.now() };
      await fs.writeFile(path.join(fork.forkPath, '.scrim-challenge.json'), JSON.stringify(this.activeChallenge, null, 2));
      this.playerPanel?.showChallengeResult(result.passed, result.output, result.category);
      if (result.passed) await this.finishChallenge();
    } finally { this.checking = false; this.playerPanel?.showChecking?.(false); }
  }

  public async completeChallenge(skip = false): Promise<void> {
    if (!vscode.workspace.isTrusted || !this.activeChallenge) return;
    if (skip ? !this.activeChallenge.allow_skip : !!this.activeChallenge.test_cmd) return;
    await this.finishChallenge(skip);
  }

  private async finishChallenge(skipped = false): Promise<void> {
    if (!this.session.activeFork || !this.activeChallenge) return;
    const filename = path.join(this.session.activeFork.forkPath, '.scrim-challenge.json');
    await fs.writeFile(filename, JSON.stringify({ ...this.activeChallenge, completed: true, outcome: skipped ? 'skipped' : 'completed' }, null, 2));
    this.activeChallenge = undefined;
    this.playerPanel?.showChallenge(undefined);
    this.stateManager.reset('PAUSED');
    this.playerPanel?.showChallengeCompletion?.(skipped);
  }

  public seekTo(timeMs: number): void {
    this.session.currentTimeMs = timeMs;
    // Tell the Webviews to seek their HTML5 <video> elements
    if (this.playerPanel) {
      this.playerPanel.seekVideo(timeMs);
    }
  }

  public async fork(): Promise<void> {
    if (this.forking) return;
    if (!await ensureSnapshotParentTrust()) return;
    if (!this.session.lessonDir) throw new Error('Open a lesson before creating a workspace.');
    this.forking = true;
    try {
      if (this.session.playerState === 'PLAYING') this.pause();
      if (this.stateManager.canTransition('FORKED')) {
        this.stateManager.transition('FORKED');
        await this.forkManager.createFork();
        this.notifyWorkspaceSnapshot();
      }
    } catch (error) { this.stateManager.reset('PAUSED'); throw error; }
    finally { this.forking = false; }
  }

  private notifyWorkspaceSnapshot(): void {
    const snapshot = this.session.activeFork;
    if (!snapshot) return;
    this.playerPanel?.addWorkspaceSnapshot({
      id: snapshot.forkId,
      t: snapshot.timestampMs,
      label: snapshot.label,
    });
  }

  private handleStateTransition(from: string, to: string): void {
    if (to === 'PLAYING') {
      if (this.playerPanel) this.playerPanel.playVideo();
    } else if (to === 'IDLE' || to === 'PAUSED' || to === 'FORKED' || to === 'CHALLENGE') {
      if (this.playerPanel) this.playerPanel.pauseVideo();
    }
  }

  public dispose() {
    this.transitionSubscription.dispose();
    this.playerPanel?.dispose();
  }
}

import * as vscode from 'vscode';
import { ScrimSession } from '../core/ScrimSession';

export interface RecentLesson {
  lessonId: string; courseId: string; title: string; positionMs: number; durationMs: number;
  lessonDir: string; workspacePath?: string; updatedAt: number;
}

/** Device-local viewing history is independent of snapshot sessions and course completion. */
export class RecentLearning implements vscode.Disposable {
  private timer: ReturnType<typeof setInterval>;
  private writes: Promise<void> = Promise.resolve();
  private accountId?: string;
  private trackedSession?: string;
  constructor(private context: vscode.ExtensionContext, private session: ScrimSession) {
    this.timer = setInterval(() => { void this.save().catch(console.error); }, 2000);
  }
  setAccount(id?: string): void {
    if (id !== this.accountId) this.trackedSession = undefined;
    this.accountId = id;
    if (id && this.list().some(r => r.lessonId === this.session.lessonMeta.id && r.lessonDir === this.session.lessonDir)) this.track();
  }
  track(): void { this.trackedSession = `${this.accountId}:${this.session.lessonDir}:${this.session.lessonMeta.id}`; }
  private get key(): string { return `experience.recent.${this.accountId ?? 'signed-out'}`; }
  list(): RecentLesson[] { return this.accountId ? this.context.globalState.get<RecentLesson[]>(this.key, []) : []; }
  save(): Promise<void> {
    if (this.trackedSession !== `${this.accountId}:${this.session.lessonDir}:${this.session.lessonMeta.id}` || !this.accountId || !this.session.lessonMeta.id || !this.session.lessonDir || this.session.isRecording) return this.writes;
    const meta = this.session.lessonMeta;
    const entry: RecentLesson = { lessonId: meta.id, courseId: meta.courseId, title: meta.title,
      positionMs: Math.max(0, this.session.currentTimeMs - (meta.screenStartMs || 0)), durationMs: meta.durationMs, lessonDir: this.session.lessonDir,
      workspacePath: this.session.activeFork?.forkPath, updatedAt: Date.now() };
    const key = this.key;
    this.writes = this.writes.catch(() => {}).then(async () => {
      const entries = this.context.globalState.get<RecentLesson[]>(key, []);
      await this.context.globalState.update(key, [entry, ...entries.filter(e => e.lessonId !== entry.lessonId)].slice(0, 30));
    });
    return this.writes;
  }
  dispose(): void { clearInterval(this.timer); void this.save().catch(console.error); }
}

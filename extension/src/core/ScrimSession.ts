import { ScrimEvent } from '@scrimba-clone/shared';

export type PlayerState = 'IDLE' | 'PLAYING' | 'PAUSED' | 'FORKED' | 'CHALLENGE';

export interface LessonMeta {
  id: string;
  courseId: string;
  title: string;
  durationMs: number;
  screenStartMs?: number;
  audioOffsetMs?: number;
  webcamOffsetMs?: number;
  hasAudio?: boolean;
  hasWebcam?: boolean;
}

export interface ForkInfo {
  forkId: string;
  timestampMs: number;
  label: string;
  forkPath: string;
  kind?: 'workspace-snapshot';
  challengeId?: string;
}

/**
 * ScrimSession holds ALL mutable state for a single active lesson session.
 * It is the single source of truth — nothing else stores lesson state.
 */
export class ScrimSession {
  // ── Lesson identity ──────────────────────────────────────────────────────
  public lessonMeta: LessonMeta;

  // ── Playback state ───────────────────────────────────────────────────────
  public playerState: PlayerState = 'IDLE';
  public currentTimeMs: number = 0;

  // ── Recorded events (loaded from .scrim file) ────────────────────────────
  public events: ScrimEvent[] = [];
  public initialFiles: Record<string, string> = {};

  // ── Workspace paths ──────────────────────────────────────────────────────
  public teacherDir: string = '';        // readonly teacher playback folder
  public lessonDir: string = '';         // active media/scrim file dir
  public activeFork: ForkInfo | null = null;  // currently open fork, if any

  // ── Recording state (used in teacher mode) ────────────────────────────────
  public recordingPhase: 'idle' | 'preparing' | 'awaiting capture' | 'recording' | 'saving' | 'processing' | 'ready' | 'failed' = 'idle';
  public isRecording: boolean = false;
  public recordingStartMs: number = 0;
  public recordingCaptureStartMs: number = 0;
  public recordingDurationMs: number = 0;
  public recordedEvents: ScrimEvent[] = [];

  constructor(meta?: LessonMeta) {
    this.lessonMeta = meta || { id: '', courseId: '', title: '', durationMs: 0 };
  }

  /** Returns elapsed time since recording started */
  public get recordingElapsedMs(): number {
    if (!this.isRecording) return this.recordingDurationMs;
    return Date.now() - (this.recordingCaptureStartMs || this.recordingStartMs);
  }

  /** Returns a human-readable label like "1:24" for a given ms value */
  public static formatTime(ms: number): string {
    const totalSeconds = Math.floor(ms / 1000);
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }
}

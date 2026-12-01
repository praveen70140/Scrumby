import { prepareCourseEnvironment } from '../workspace/CourseEnvironment';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';
import { ScrimSession } from '../core/ScrimSession';
import { ScreenCapture } from './ScreenCapture';
import { EventCapture } from './EventCapture';
import { ScrimWriter } from './ScrimWriter';
import { writeJson, readJson } from '../experience/Library';
import { randomUUID } from 'crypto';
import { StateHydrator } from '../player/StateHydrator';

/**
 * Recorder orchestrates a complete recording session:
 *   start() → captures audio, webcam, browser screen, and VS Code events
 *   addChapter() / addChallenge() → inserts markers into the event log
 *   stop() → finalizes all streams and writes lesson.scrim + media files
 */
export class Recorder {
  private screenCapture = new ScreenCapture();
  private eventCapture: EventCapture;
  private session: ScrimSession;
  private lessonDir: string;
  private stopping = false;

  constructor(session: ScrimSession, lessonDir: string) {
    this.session = session;
    this.lessonDir = lessonDir;
    this.eventCapture = new EventCapture(session, path.join(lessonDir, 'starter'));
  }

  private initialFiles: Record<string, string> = {};

  public async start(context: vscode.ExtensionContext): Promise<void> {
    if (this.stopping) throw new Error('Recording setup was cancelled.');
    // Snapshot starter files in memory at the exact moment recording starts
    this.initialFiles = {};
    const starterDir = path.join(this.lessonDir, 'starter');
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Preparing locked course environment...' }, () => prepareCourseEnvironment(starterDir));
    const readDirRecursive = async (dir: string, baseDir: string) => {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await readDirRecursive(fullPath, baseDir);
          } else {
            const relPath = path.relative(baseDir, fullPath);
            try {
              const content = await fs.readFile(fullPath, 'utf-8');
              this.initialFiles[relPath] = content;
            } catch (e) {
              console.warn(`[Recorder] Failed to read ${fullPath}:`, e);
            }
          }
        }
      } catch (e) {
        console.warn(`[Recorder] Failed to read dir ${dir}:`, e);
      }
    };
    
    await readDirRecursive(starterDir, starterDir);
    if (this.stopping) throw new Error('Recording setup was cancelled.');

    this.session.recordingPhase = 'awaiting capture';
    // Keep code-event capture across the permission handoff. Only the actual
    // browser start acknowledgement makes the visible session "recording".
    this.session.recordingCaptureStartMs = 0;
    this.session.recordingDurationMs = 0;
    this.session.recordingStartMs = Date.now();
    this.session.recordedEvents = [];
    this.eventCapture.start(context);
    const startedAt = await this.screenCapture.start(this.lessonDir);
    if (this.stopping) throw new Error('Recording setup was cancelled.');
    this.session.recordingCaptureStartMs = startedAt;
    this.session.isRecording = true;
    this.session.recordingPhase = 'recording';
  }

  public addChapter(title: string, timestampMs?: number): void {
    const t = (timestampMs ?? this.session.recordingElapsedMs) + (this.session.recordingCaptureStartMs - this.session.recordingStartMs);
    this.session.recordedEvents.push({ t, type: 'chapter', title, description: '' });
  }

  public addChallenge(id: string, prompt: string, testCmd: string, hint: string = '', allowSkip: boolean = false, timestampMs?: number, timeLimitS: number = 30): void {
    const t = (timestampMs ?? this.session.recordingElapsedMs) + (this.session.recordingCaptureStartMs - this.session.recordingStartMs);
    this.session.recordedEvents.push({ t, type: 'challenge', id, prompt, hint, test_cmd: testCmd, time_limit_s: timeLimitS, allow_skip: allowSkip });
  }

  public async stop(): Promise<any> {
    this.session.recordingDurationMs = this.session.recordingElapsedMs;
    this.session.isRecording = false;
    this.session.recordingPhase = 'saving';
    this.stopping = true;
    try {
      // The browser flushes all three recorders before files are finalized.
      await this.screenCapture.stop();
    } finally {
      await this.eventCapture.stop();
      this.session.isRecording = false;
    }
    const screenStart = this.screenCapture.startTimeMs;
    if (!screenStart) throw new Error('No screen recording was started.');
    const duration = this.screenCapture.durationMs;
    const shiftMs = this.session.recordingStartMs - screenStart;
    const allEvents = this.session.recordedEvents
      .map(event => ({ ...event, t: event.t + shiftMs }))
      .filter(event => event.t >= 0 && event.t <= duration);
    // Edits made while the browser picker was open belong in the initial state.
    const starterFiles = StateHydrator.hydrate(this.initialFiles,
      this.session.recordedEvents.filter(event => event.t + shiftMs < 0), Infinity);

    const lessonId = this.session.lessonMeta?.id || path.basename(this.lessonDir) || 'unknown';
    const lessonTitle = this.session.lessonMeta?.title || lessonId;
    const courseId = path.basename(path.dirname(this.lessonDir));

    await ScrimWriter.write(path.join(this.lessonDir, 'lesson.scrim'), {
      version: 2,
      meta: {
        id: lessonId,
        courseId: courseId,
        title: lessonTitle,
        duration_ms: duration,
        language_hint: (this.session as any).lessonMeta?.languageHint || 'javascript',
        runtime_hint: (this.session as any).lessonMeta?.runtimeHint || 'node >= 20',
      },
      workspace: { files: starterFiles },
      media: {
        ...(this.screenCapture.hasAudio ? { audio: { file: 'audio.ogg', duration_ms: duration, start_time_ms: screenStart } } : {}),
        ...(this.screenCapture.hasVideo ? { webcam: { file: 'webcam.mp4', duration_ms: duration, start_time_ms: screenStart } } : {}),
        screen: { file: 'screen.mp4', duration_ms: duration, start_time_ms: screenStart },
      },
      events: allEvents,
    });

    this.session.recordingPhase = 'processing';
    const statePath = path.join(this.lessonDir, 'recording-state.json');
    const previous = await readJson(statePath) ?? {};
    const state = { ...previous, phase: 'processing', revision: randomUUID(), durationMs: duration,
      eventCount: allEvents.length, hasAudio: this.screenCapture.hasAudio, hasVideo: this.screenCapture.hasVideo };
    await writeJson(statePath, state);
    const { FfmpegConverter } = await import('../utils/FfmpegConverter');
    try {
      await FfmpegConverter.startBackgroundTranscode(path.join(this.lessonDir, 'screen.webm'), path.join(this.lessonDir, 'screen.mp4'));
      this.session.recordingPhase = 'ready';
      await writeJson(statePath, { ...state, phase: 'ready' });
    } catch (error: any) {
      this.session.recordingPhase = 'failed';
      await writeJson(statePath, { ...state, phase: 'failed', error: 'Media processing failed: ' + error.message });
      throw error;
    }

    return {
      durationMs: duration,
      eventCount: allEvents.length,
      hasAudio: this.screenCapture.hasAudio,
      hasScreen: true
    };
  }

  public dispose(): void {
    void this.eventCapture.stop().catch(console.error);
    if (this.session.recordingPhase === 'awaiting capture') void this.screenCapture.stop().catch(console.error);
  }
}

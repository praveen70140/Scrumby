import { prepareCourseEnvironment } from '../workspace/CourseEnvironment';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';
import { ScrimSession } from '../core/ScrimSession';
import { ScreenCapture } from './ScreenCapture';
import { EventCapture } from './EventCapture';
import { ScrimWriter } from './ScrimWriter';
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
  private statusBar: vscode.StatusBarItem;
  private ticker: NodeJS.Timeout | undefined;
  private stopping = false;

  constructor(session: ScrimSession, lessonDir: string) {
    this.session = session;
    this.lessonDir = lessonDir;
    this.eventCapture = new EventCapture(session, path.join(lessonDir, 'starter'));
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  }

  private initialFiles: Record<string, string> = {};

  public async start(context: vscode.ExtensionContext): Promise<void> {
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

    // The browser owns the microphone and camera as well as their previews.
    // Do not await the picker: code events can be captured while it is open.
    void this.screenCapture.start(this.lessonDir).catch(error => {
      if (!this.stopping) vscode.window.showErrorMessage('Browser capture failed: ' + error.message);
    });

    // Start VS Code event capture
    this.session.isRecording = true;
    this.session.recordingStartMs = Date.now(); // absolute time we consider the lesson started
    this.session.recordedEvents = [];
    this.eventCapture.start(context);

    // Status bar ticker
    this.statusBar.show();
    this.ticker = setInterval(() => {
      const elapsed = ScrimSession.formatTime(this.session.recordingElapsedMs);
      this.statusBar.text = `🔴 REC ${elapsed}`;
      this.statusBar.tooltip = 'Click to stop recording';
      this.statusBar.command = 'scrim.stopRecording';
    }, 1000);
  }

  public addChapter(title: string): void {
    const t = this.session.recordingElapsedMs;
    this.session.recordedEvents.push({ t, type: 'chapter', title, description: '' });
  }

  public addChallenge(id: string, prompt: string, testCmd: string, hint: string = '', allowSkip: boolean = false): void {
    const t = this.session.recordingElapsedMs;
    this.session.recordedEvents.push({ t, type: 'challenge', id, prompt, hint, test_cmd: testCmd, time_limit_s: null, allow_skip: allowSkip });
  }

  public async stop(): Promise<any> {
    // Stop ticker
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = undefined;
    }
    this.statusBar.text = '🟡 Processing...';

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

    this.statusBar.text = '🟢 Done';
    setTimeout(() => this.statusBar.hide(), 3000);

    if (screenStart) {
      const webmPath = path.join(this.lessonDir, 'screen.webm');
      const mp4Path = path.join(this.lessonDir, 'screen.mp4');
      const { FfmpegConverter } = require('../utils/FfmpegConverter');
      FfmpegConverter.startBackgroundTranscode(webmPath, mp4Path).catch((e: any) => {
        console.error('Failed to transcode screen.webm in background:', e);
      });
    }

    return {
      durationMs: duration,
      eventCount: allEvents.length,
      hasAudio: this.screenCapture.hasAudio,
      hasScreen: true
    };
  }

  public dispose(): void {
    this.statusBar.dispose();
    if (this.ticker) { clearInterval(this.ticker); }
  }
}

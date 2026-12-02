import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as http from 'http';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { finished } from 'stream/promises';
import { capturePage } from './CapturePage';

const run = promisify(execFile);
type MediaKind = 'screen' | 'webcam' | 'audio';

/** Owns browser capture, uploads, and final media conversion. */
export class ScreenCapture {
  private server?: http.Server;
  private streams = new Map<MediaKind, fs.WriteStream>();
  private controls = new Set<http.ServerResponse>();
  private startedAt?: number;
  private stoppedAt?: number;
  private captureFinished = false;
  private captureError?: Error;
  private resolveFinished?: () => void;
  private rejectStart?: (error: Error) => void;
  private finishedPromise?: Promise<void>;
  private stopPromise?: Promise<void>;
  private preparing?: Promise<void>;
  private outputDir = '';
  private stopping = false;
  private disconnected?: ReturnType<typeof setTimeout>;
  public hasAudio = false;
  public hasVideo = false;

  public get startTimeMs(): number | undefined { return this.startedAt; }
  public get durationMs(): number { return this.startedAt ? Math.max(0, Math.round((this.stoppedAt ?? Date.now()) - this.startedAt)) : 0; }
  public get isRecording(): boolean { return !!this.startedAt && !this.captureFinished; }

  public async start(outputDir: string): Promise<number> {
    this.outputDir = outputDir;
    // A new take must not inherit media from a previous recording.
    this.preparing = Promise.all(['lesson.scrim', 'screen.webm', 'screen.mp4', 'webcam.webm', 'webcam.mp4', 'audio.webm', 'audio.ogg']
      .map(file => fs.promises.rm(path.join(outputDir, file), { force: true }))).then(() => {});
    await this.preparing;
    if (this.stopping) throw new Error('Browser capture was cancelled.');
    this.finishedPromise = new Promise(resolve => { this.resolveFinished = resolve; });
    return new Promise<number>((resolve, reject) => {
      this.rejectStart = reject;
      this.server = http.createServer((req, res) => {
        void this.handleRequest(req, res, resolve).catch(error => {
          this.captureError = error;
          if (!res.headersSent) res.writeHead(500);
          res.end('Capture failed');
        });
      });
      this.server.on('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        const address = this.server!.address();
        if (!address || typeof address === 'string') return;
        void Promise.resolve(vscode.env.openExternal(vscode.Uri.parse('http://127.0.0.1:' + address.port + '/')))
          .then(opened => { if (!opened) reject(new Error('Could not open the recorder in your browser.')); }, reject);
      });
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse, resolveStart: (time: number) => void): Promise<void> {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(capturePage());
    } else if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      clearTimeout(this.disconnected);
      this.controls.add(res);
      req.on('close', () => {
        this.controls.delete(res);
        if (this.startedAt && !this.captureFinished && !this.stopping && !this.controls.size) {
          this.disconnected = setTimeout(() => {
            if (this.controls.size || this.captureFinished || this.stopping) return;
            this.captureError = new Error('The capture browser disconnected. The previous take is safe; reopen capture setup to try again.');
            void vscode.commands.executeCommand('scrim.stopRecording');
          }, 10000);
        }
      });
      if (this.stopping) res.write('event: stop\ndata: {}\n\n');
    } else if (req.method === 'POST' && req.url?.startsWith('/chunk/')) {
      const kind = req.url.slice('/chunk/'.length) as MediaKind;
      if (!['screen', 'webcam', 'audio'].includes(kind) || this.captureFinished) {
        res.writeHead(409); res.end('Invalid capture stream'); return;
      }
      let stream = this.streams.get(kind);
      if (!stream) {
        stream = fs.createWriteStream(path.join(this.outputDir, kind + '.webm'));
        stream.on('error', error => { this.captureError = error; });
        this.streams.set(kind, stream);
      }
      for await (const chunk of req) {
        await new Promise<void>((resolve, reject) => stream!.write(chunk, error => error ? reject(error) : resolve()));
      }
      res.end('ok');
    } else if (req.method === 'POST' && req.url === '/started') {
      if (this.stopping || this.startedAt) { res.writeHead(409); res.end('Capture unavailable'); return; }
      this.startedAt = Date.now();
      resolveStart(this.startedAt);
      res.end('ok');
    } else if (req.method === 'POST' && req.url === '/finished') {
      let body = '';
      for await (const chunk of req) {
        body += chunk.toString();
        if (body.length > 4096) { res.writeHead(413); res.end(); return; }
      }
      const result = JSON.parse(body);
      this.hasAudio = result.audio === true;
      this.hasVideo = result.video === true;
      if (result.error) this.captureError = new Error(String(result.error));
      this.stoppedAt = this.startedAt && Number.isFinite(result.durationMs) && result.durationMs >= 0
        ? this.startedAt + result.durationMs : Date.now();
      this.captureFinished = true;
      this.resolveFinished?.();
      res.end('ok');
      // Every recorder's final chunk has arrived before this request.
      if (!this.stopping) void vscode.commands.executeCommand('scrim.stopRecording');
    } else {
      res.writeHead(404); res.end('Not found');
    }
  }

  public stop(): Promise<void> {
    this.stopPromise ??= this.finalize();
    return this.stopPromise;
  }

  private async finalize(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.disconnected);
    try {
      await this.preparing;
      if (!this.captureFinished && (this.startedAt || this.controls.size)) {
        for (const res of this.controls) res.write('event: stop\ndata: {}\n\n');
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.finishedPromise,
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The browser did not finish uploading. Keep the recorder window open until saving finishes.')), 20000); }),
          ]);
        } finally { clearTimeout(timer); }
      }
      for (const stream of this.streams.values()) {
        const completion = finished(stream);
        stream.end();
        await completion;
      }
      if (this.captureError) throw this.captureError;
      if (!this.startedAt) return;
      if (!this.streams.has('screen')) throw new Error('No screen recording was received.');

      const screenPath = path.join(this.outputDir, 'screen.webm');
      const fixedPath = path.join(this.outputDir, 'screen_fixed.webm');
      await run('ffmpeg', ['-y', '-i', screenPath, '-c', 'copy', fixedPath]);
      await fs.promises.rename(fixedPath, screenPath);
      if (this.hasAudio) {
        await run('ffmpeg', ['-y', '-i', path.join(this.outputDir, 'audio.webm'), '-vn', '-c:a', 'libopus', path.join(this.outputDir, 'audio.ogg')]);
      }
      if (this.hasVideo) {
        await run('ffmpeg', ['-y', '-i', path.join(this.outputDir, 'webcam.webm'), '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'fast', '-movflags', '+faststart', path.join(this.outputDir, 'webcam.mp4')]);
      }
      for (const file of ['audio.webm', 'webcam.webm']) await fs.promises.rm(path.join(this.outputDir, file), { force: true });
    } finally {
      this.rejectStart?.(new Error('Browser capture stopped before it started.'));
      for (const stream of this.streams.values()) if (!stream.closed) stream.destroy();
      for (const res of this.controls) res.end();
      this.controls.clear();
      this.server?.close();
      this.server?.closeIdleConnections();
      this.server = undefined;
    }
  }
}

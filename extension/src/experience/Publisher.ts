import * as path from 'path';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import { createHash } from 'crypto';
import { ApiClient } from '../api/ApiClient';
import { ScrimReader } from '../utils/ScrimReader';
import { readJson, writeJson } from './Library';

export class Publisher {
  private running = new Map<string, Promise<void>>();
  constructor(private api: ApiClient) {}
  publish(lessonId: string, folder: string, report: (message: string) => void): Promise<void> {
    const existing = this.running.get(lessonId);
    if (existing) return existing;
    const operation = this.run(lessonId, folder, report).finally(() => this.running.delete(lessonId));
    this.running.set(lessonId, operation);
    return operation;
  }
  private async run(lessonId: string, folder: string, report: (message: string) => void): Promise<void> {
    report('Verifying the recording…');
    const scrim = await ScrimReader.read(path.join(folder, 'lesson.scrim'));
    const assets = [{ kind: 'scrim', name: 'lesson.scrim', type: 'application/json' },
      { kind: 'screen', name: 'screen.mp4', type: 'video/mp4' },
      ...(scrim.media?.audio ? [{ kind: 'audio', name: 'audio.ogg', type: 'audio/ogg' }] : []),
      ...(scrim.media?.webcam ? [{ kind: 'video', name: 'webcam.mp4', type: 'video/mp4' }] : [])];
    const hash = createHash('sha256');
    const manifest: { kind: string; size: number }[] = [];
    for (const asset of assets) {
      const filename = path.join(folder, asset.name);
      const stat = await fs.promises.stat(filename).catch(() => { throw new Error(`${asset.name} is not ready. Finish processing the recording before publishing.`); });
      hash.update(asset.kind + ':' + stat.size + ':');
      for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
      manifest.push({ kind: asset.kind, size: stat.size });
    }
    const revision = hash.digest('hex');
    const stateFile = path.join(folder, 'recording-state.json');
    const state = await readJson(stateFile) ?? {};
    await writeJson(stateFile, { ...state, revision });
    const urls = await this.api.request<any>('POST', `/lessons/${encodeURIComponent(lessonId)}/upload-urls`, {
      revision, assets: manifest, durationMs: Math.round(scrim.meta.duration_ms ?? scrim.media?.screen?.duration_ms ?? 0), hasChallenge: scrim.events.some(e => e.type === 'challenge') });
    for (const [index, asset] of assets.entries()) {
      if (urls.uploaded?.includes(asset.kind)) { report(`${asset.name} already uploaded and verified.`); continue; }
      const size = manifest[index].size;
      await this.upload(path.join(folder, asset.name), urls[asset.kind + '_url'], asset.type, bytes => {
        report(`Uploading ${asset.name} · ${(bytes / 1024 / 1024).toFixed(1)} / ${(size / 1024 / 1024).toFixed(1)} MB`);
      });
    }
    report('Verifying uploads and publishing the revision…');
    await this.api.request('POST', `/lessons/${encodeURIComponent(lessonId)}/publish`, { revision });
    await writeJson(stateFile, { ...state, revision, publishedRevision: revision, publishedAt: new Date().toISOString(), publicationError: undefined });
    report('Published. Students can open this recording.');
  }
  private upload(filename: string, urlString: string, contentType: string, progress: (bytes: number) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const url = new URL(urlString), size = fs.statSync(filename).size;
      let bytes = 0, lastReport = 0;
      const stream = fs.createReadStream(filename);
      const req = (url.protocol === 'https:' ? https : http).request(url, { method: 'PUT', headers: { 'Content-Length': size, 'Content-Type': contentType, 'If-None-Match': '*' } }, res => {
        res.resume();
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new Error(`Upload failed (${res.statusCode}). Your local recording is safe. Retry publication.`));
      });
      req.setTimeout(60000, () => req.destroy(new Error('Upload timed out. Your local recording is safe. Retry publication.')));
      req.on('error', error => { stream.destroy(); reject(error); });
      stream.on('error', error => req.destroy(error));
      stream.on('data', chunk => { bytes += chunk.length; if (Date.now() - lastReport > 200 || bytes === size) { lastReport = Date.now(); progress(bytes); } });
      stream.pipe(req);
    });
  }
}

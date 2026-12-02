import * as path from 'path';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as http from 'http';
import * as https from 'https';
import { createHash, randomUUID } from 'crypto';
import { ApiClient } from '../api/ApiClient';
import { Paths } from '../utils/Paths';
import { readJson, writeJson } from '../experience/Library';
import { ScrimReader } from '../utils/ScrimReader';

export class Downloader {
  private static pending = new Map<string, Promise<string>>();
  constructor(private apiClient: ApiClient) {}
  async downloadLessonAssets(lessonId: string, report: (message: string) => void = () => {}): Promise<string> {
    if (!/^[A-Za-z0-9_-]+$/.test(lessonId)) throw new Error('Invalid lesson identifier.');
    const current = Downloader.pending.get(lessonId);
    if (current) return current;
    const task = this.download(lessonId, report).finally(() => Downloader.pending.delete(lessonId));
    Downloader.pending.set(lessonId, task);
    return task;
  }
  private async download(lessonId: string, report: (message: string) => void): Promise<string> {
    const base = path.join(Paths.getBaseDir(), 'cache', lessonId);
    let urls: any;
    try { urls = await this.apiClient.getDownloadUrls(lessonId); }
    catch (error: any) {
      // Authorization errors must never be treated as an offline connection.
      if (!/Unable to reach|too long|ECONN|ENOTFOUND|timed out/i.test(error.message)) throw error;
      const cached = await readJson(path.join(base, 'current.json'));
      if (cached && /^[a-f0-9]{64}$|^legacy$/.test(cached.revision)) {
        const dir = path.join(base, cached.revision);
        if (await this.verified(dir)) { report('Opening verified files saved on this device.'); return dir; }
      }
      throw new Error('The server is unavailable and this lesson has no verified offline copy. Reconnect and retry.');
    }
    if (!urls.scrim_url || !urls.screen_url) throw new Error('This lesson has no playable published recording yet.');
    const revision = /^[a-f0-9]{64}$/.test(urls.revision) ? urls.revision : 'legacy';
    const finalDir = path.join(base, revision);
    if (revision !== 'legacy' && await this.verified(finalDir)) { report('Opening verified lesson files…'); return finalDir; }
    const temp = path.join(base, '.download-' + randomUUID());
    await fs.mkdir(temp, { recursive: true });
    try {
      report('Downloading lesson code…');
      await this.downloadFile(urls.scrim_url, path.join(temp, 'lesson.scrim'));
      const scrim = await ScrimReader.read(path.join(temp, 'lesson.scrim'));
      const warnings: string[] = [];
      const assets = [{ kind: 'screen', url: urls.screen_url, name: 'screen.mp4', required: true },
        { kind: 'audio', url: urls.audio_url, name: 'audio.ogg', required: !!scrim.media?.audio },
        { kind: 'camera', url: urls.video_url, name: 'webcam.mp4', required: false }];
      for (const asset of assets) {
        if (!asset.url) {
          if (asset.required) throw new Error(`The published ${asset.kind} asset is missing. Ask the teacher to republish this lesson.`);
          continue;
        }
        report(`Downloading ${asset.kind}…`);
        try { await this.downloadFile(asset.url, path.join(temp, asset.name)); }
        catch (error: any) { if (asset.required) throw error; warnings.push(`The ${asset.kind} could not be downloaded. The lesson can still play.`); }
      }
      const files = await fs.readdir(temp);
      const hashes: Record<string, string> = {};
      for (const file of files) hashes[file] = await this.digest(path.join(temp, file));
      await writeJson(path.join(temp, 'cache-manifest.json'), { version: 1, revision, hashes, warnings, verifiedAt: Date.now() });
      await fs.mkdir(base, { recursive: true });
      await fs.rm(finalDir, { recursive: true, force: true });
      await fs.rename(temp, finalDir);
      await writeJson(path.join(base, 'current.json'), { revision });
      return finalDir;
    } catch (error) { await fs.rm(temp, { recursive: true, force: true }); throw error; }
  }
  private async digest(filename: string): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of fsSync.createReadStream(filename)) hash.update(chunk);
    return hash.digest('hex');
  }
  private async verified(folder: string): Promise<boolean> {
    try {
      const manifest = await readJson(path.join(folder, 'cache-manifest.json'));
      if (!manifest?.hashes?.['lesson.scrim'] || !manifest.hashes['screen.mp4']) return false;
      for (const [name, hash] of Object.entries(manifest.hashes)) {
        if (path.basename(name) !== name || await this.digest(path.join(folder, name)) !== hash) return false;
      }
      return true;
    } catch { return false; }
  }
  private downloadFile(urlString: string, target: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const url = new URL(urlString);
      if (!['http:', 'https:'].includes(url.protocol)) { reject(new Error('Unsupported download address.')); return; }
      const req = (url.protocol === 'https:' ? https : http).get(url, res => {
        if (res.statusCode !== 200) { res.resume(); reject(new Error(`Download failed (${res.statusCode}). Retry the lesson download.`)); return; }
        const stream = fsSync.createWriteStream(target);
        const fail = (error: Error) => { stream.destroy(); void fs.unlink(target).catch(() => {}); reject(error); };
        res.on('error', fail);
        res.on('aborted', () => fail(new Error('The download was interrupted. Retry to download a complete copy.')));
        stream.on('error', fail);
        stream.on('finish', () => stream.close(error => error ? reject(error) : resolve()));
        res.pipe(stream);
      });
      req.setTimeout(60000, () => req.destroy(new Error('Download timed out. Retry the lesson download.')));
      req.on('error', reject);
    });
  }
}

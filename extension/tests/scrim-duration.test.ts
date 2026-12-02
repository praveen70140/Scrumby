import { expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { LessonScrimSchema } from '@scrumby-clone/shared';
import { ScrimReader } from '../src/utils/ScrimReader';
import { ScrimWriter } from '../src/recorder/ScrimWriter';

function recording(duration = 1234.625) {
  return {
    version: 2, meta: { id: 'fractional', title: 'Fractional capture', duration_ms: duration },
    workspace: { files: { 'index.js': 'original' } }, events: [],
    media: {
      audio: { file: 'audio.ogg', duration_ms: duration, start_time_ms: 1700000000000 },
      webcam: { file: 'webcam.mp4', duration_ms: duration, start_time_ms: 1700000000000 },
      screen: { file: 'screen.mp4', duration_ms: duration, start_time_ms: 1700000000000 },
    },
  };
}

test('existing fractional-duration lessons load without modifying the original recording', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scrim-duration-'));
  try {
    const filename = path.join(dir, 'lesson.scrim');
    const bytes = gzipSync(JSON.stringify(recording()));
    await fs.writeFile(filename, bytes);
    const lesson = await ScrimReader.read(filename);
    expect(lesson.meta.duration_ms).toBe(1235);
    for (const media of Object.values(lesson.media!)) expect(media!.duration_ms).toBe(1235);
    expect(lesson.workspace.files['index.js']).toBe('original');
    expect(await fs.readFile(filename)).toEqual(bytes);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('writer validates and serializes whole milliseconds for all media streams', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scrim-duration-'));
  try {
    const filename = path.join(dir, 'lesson.scrim');
    await ScrimWriter.write(filename, recording());
    const saved = JSON.parse(gunzipSync(await fs.readFile(filename)).toString());
    expect(saved.meta.duration_ms).toBe(1235);
    for (const media of Object.values(saved.media) as any[]) expect(media.duration_ms).toBe(1235);
    expect((await ScrimReader.read(filename)).meta.duration_ms).toBe(1235);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('duration compatibility preserves zero and integers and rejects invalid values', () => {
  for (const duration of [0, 1, 500]) expect(LessonScrimSchema.parse(recording(duration)).meta.duration_ms).toBe(duration);
  for (const duration of [-0.5, NaN, Infinity, -Infinity, '1234', null]) {
    expect(LessonScrimSchema.safeParse(recording(duration as any)).success).toBe(false);
  }
  expect(LessonScrimSchema.safeParse({ ...recording(), version: 2.5 }).success).toBe(false);
});

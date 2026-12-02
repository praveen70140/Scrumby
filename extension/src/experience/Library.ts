import * as fs from 'fs/promises';
import * as path from 'path';
import { ScrimReader } from '../utils/ScrimReader';
import { Paths } from '../utils/Paths';

export async function readJson(filename: string): Promise<any> {
  try { return JSON.parse(await fs.readFile(filename, 'utf8')); }
  catch (error: any) { if (error.code === 'ENOENT') return undefined; throw error; }
}
export async function exists(filename: string): Promise<boolean> {
  try { await fs.access(filename); return true; } catch { return false; }
}
export async function writeJson(filename: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value, null, 2));
  await fs.rename(temporary, filename);
}
export async function directories(folder: string): Promise<string[]> {
  try { return (await fs.readdir(folder, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name); }
  catch (error: any) { if (error.code === 'ENOENT') return []; throw error; }
}
export async function localCourses(): Promise<any[]> {
  const base = path.join(Paths.getBaseDir(), 'courses');
  return Promise.all((await directories(base)).map(async id => {
    const meta = await readJson(path.join(base, id, 'course.json')) ?? { id, title: 'Untitled course' };
    const lessons = await Promise.all((await directories(path.join(base, id))).map(async lessonId => {
      const dir = Paths.getLessonDir(id, lessonId);
      const lesson = await readJson(path.join(dir, 'lesson.json')) ?? { id: lessonId, title: 'Untitled lesson' };
      const recording = await readJson(path.join(dir, 'recording-state.json'));
      const recorded = await exists(path.join(dir, 'lesson.scrim'));
      const ready = recorded && await exists(path.join(dir, 'screen.mp4'));
      const scrim = recorded ? await ScrimReader.read(path.join(dir, 'lesson.scrim')).catch(() => undefined) : undefined;
      const challenges = scrim?.events.filter((event: any) => event.type === 'challenge') ?? [];
      return { ...lesson, id: lessonId, courseId: id, recorded, ready, recording,
        challenges,
        environmentReady: await exists(path.join(dir, 'starter', 'flake.lock')) };
    }));
    return { ...meta, id, lessons };
  }));
}
export async function listWorkspaces(): Promise<any[]> {
  const base = path.join(Paths.getBaseDir(), 'workspaces');
  const local = await localCourses();
  const entries: any[] = [];
  for (const lessonId of await directories(base)) {
    const forks = path.join(base, lessonId, 'forks');
    for (const id of await directories(forks)) {
      const folder = path.join(forks, id);
      try {
        const meta = await readJson(path.join(folder, '.fork-meta.json'));
        if (!meta) continue;
        const course = local.find(c => c.id === meta.course_id);
        const lesson = course?.lessons.find((l: any) => l.id === lessonId);
        const scrim = meta.lesson_path ? await ScrimReader.read(path.join(meta.lesson_path, 'lesson.scrim')).catch(() => undefined) : undefined;
        entries.push({ id, lessonId, courseId: meta.course_id, folder, label: meta.label ?? 'Workspace', courseTitle: course?.title ?? 'Course workspace',
          lessonTitle: lesson?.title ?? scrim?.meta?.title ?? 'Saved lesson', timestampMs: meta.timestamp_ms ?? 0,
          screenStartMs: meta.screen_start_ms ?? 0, challenge: !!meta.challenge_id,
          updatedAt: meta.last_opened_at ? Date.parse(meta.last_opened_at) : meta.created_at ? Date.parse(meta.created_at) : (await fs.stat(folder)).mtimeMs });
      } catch (error) { console.warn('[Workspace library]', folder, error); }
    }
  }
  return entries.sort((a, b) => b.updatedAt - a.updatedAt);
}

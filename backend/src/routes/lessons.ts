import { Hono } from 'hono';
import { db } from '../db';
import { authMiddleware, JwtPayload } from '../middleware/auth';
import { getPresignedGetUrl, getPresignedPutUrl, objectSize } from '../s3';

type Env = { Variables: { user: JwtPayload } };
type Asset = { kind: 'scrim' | 'screen' | 'audio' | 'video'; size: number; key: string };
const media = { scrim: ['lesson.scrim', 'application/json'], screen: ['screen.mp4', 'video/mp4'], audio: ['video_audio.ogg', 'audio/ogg'], video: ['video.mp4', 'video/mp4'] } as const;
const lessonsRouter = new Hono<Env>();

lessonsRouter.get('/:id/download', authMiddleware, async c => {
  const lesson = await db.lesson.findUnique({ where: { id: c.req.param('id') }, include: { course: true } });
  if (!lesson) return c.json({ error: 'Lesson not found' }, 404);
  const user = c.get('user');
  const author = lesson.course.author_id === user.sub;
  if (!author && (!lesson.published || !lesson.course.published)) return c.json({ error: 'Lesson not available' }, 404);
  const enrollment = await db.enrollment.findUnique({ where: { user_id_course_id: { user_id: user.sub, course_id: lesson.course_id } } });
  if (!author && !enrollment) return c.json({ error: 'Enroll in this course before watching its lessons.' }, 403);
  const audioKey = lesson.audio_key ?? (!lesson.published_revision && lesson.video_key ? lesson.video_key.replace(/\.[^./]+$/, '') + '_audio.ogg' : null);
  const keys = { scrim: lesson.scrim_key, audio: audioKey, video: lesson.video_key, screen: lesson.screen_key };
  const urls: Record<string, string | null> = {};
  for (const [kind, key] of Object.entries(keys)) urls[kind + '_url'] = key ? await getPresignedGetUrl(key) : null;
  return c.json({ ...urls, revision: lesson.published_revision ?? 'legacy', title: lesson.title, courseId: lesson.course_id });
});

lessonsRouter.post('/:id/upload-urls', authMiddleware, async c => {
  const lesson = await db.lesson.findUnique({ where: { id: c.req.param('id') }, include: { course: true } });
  if (!lesson) return c.json({ error: 'Lesson not found' }, 404);
  if (lesson.course.author_id !== c.get('user').sub) return c.json({ error: 'Only the author can upload assets' }, 403);
  const body = await c.req.json().catch(() => undefined);
  if (!body || !/^[a-f0-9]{64}$/.test(body.revision) || !Array.isArray(body.assets) || body.assets.length > 4 ||
    !Number.isSafeInteger(body.durationMs) || body.durationMs < 0 || typeof body.hasChallenge !== 'boolean') return c.json({ error: 'A recording revision and asset manifest are required.' }, 400);
  const kinds = body.assets.map((asset: any) => asset.kind);
  if (new Set(kinds).size !== kinds.length || !kinds.includes('scrim') || !kinds.includes('screen')) return c.json({ error: 'Recording and screen assets are required.' }, 400);
  const assets: Asset[] = [];
  for (const asset of body.assets) {
    if (!asset || typeof asset !== 'object' || !Object.hasOwn(media, asset.kind) || !Number.isSafeInteger(asset.size) || asset.size <= 0) return c.json({ error: 'Invalid asset manifest.' }, 400);
    const kind = asset.kind as Asset['kind'];
    assets.push({ kind, size: asset.size, key: `scrimba/${lesson.id}/revisions/${body.revision}/${media[kind][0]}` });
  }
  const revision = await db.lessonRevision.upsert({ where: { lesson_id_revision: { lesson_id: lesson.id, revision: body.revision } },
    create: { lesson_id: lesson.id, revision: body.revision, assets, duration_ms: body.durationMs, has_challenge: body.hasChallenge }, update: {} });
  if (!(revision.assets as Asset[]).every(saved => assets.some(asset => asset.kind === saved.kind && asset.size === saved.size && asset.key === saved.key)) || (revision.assets as Asset[]).length !== assets.length) return c.json({ error: 'The manifest differs from this revision. Create a new revision.' }, 409);
  // Published keys are immutable: no PUT URL is issued for an active revision.
  const uploaded: string[] = [];
  const urls: Record<string, string> = {};
  for (const asset of assets) {
    if (await objectSize(asset.key) === asset.size) uploaded.push(asset.kind);
    else if (revision.published) return c.json({ error: 'A published asset is missing. Publish a new recording revision.' }, 409);
    else urls[asset.kind + '_url'] = await getPresignedPutUrl(asset.key, media[asset.kind][1], 3600, true);
  }
  return c.json({ ...urls, revision: body.revision, uploaded });
});

lessonsRouter.post('/:id/publish', authMiddleware, async c => {
  const lesson = await db.lesson.findUnique({ where: { id: c.req.param('id') }, include: { course: true } });
  if (!lesson) return c.json({ error: 'Lesson not found' }, 404);
  if (lesson.course.author_id !== c.get('user').sub) return c.json({ error: 'Only the author can publish this lesson' }, 403);
  const body = await c.req.json().catch(() => undefined);
  if (!body || !/^[a-f0-9]{64}$/.test(body.revision)) return c.json({ error: 'Choose an uploaded recording revision.' }, 400);
  const revision = await db.lessonRevision.findUnique({ where: { lesson_id_revision: { lesson_id: lesson.id, revision: body.revision } } });
  if (!revision) return c.json({ error: 'Upload this recording before publishing.' }, 409);
  const assets = revision.assets as Asset[];
  for (const asset of assets) if (await objectSize(asset.key) !== asset.size) return c.json({ error: `The ${asset.kind} upload is incomplete. Retry publication.` }, 409);
  const key = (kind: string) => assets.find(a => a.kind === kind)?.key ?? null;
  const updated = await db.$transaction(async tx => {
    await tx.lessonRevision.update({ where: { id: revision.id }, data: { published: true } });
    const published = await tx.lesson.update({ where: { id: lesson.id }, data: { published: true, published_revision: revision.revision,
      scrim_key: key('scrim'), screen_key: key('screen'), video_key: key('video'), audio_key: key('audio'), duration_ms: revision.duration_ms, has_challenge: revision.has_challenge } });
    await tx.course.update({ where: { id: lesson.course_id }, data: { published: true } });
    return published;
  });
  return c.json(updated);
});

lessonsRouter.patch('/:id', authMiddleware, async c => {
  const lesson = await db.lesson.findUnique({ where: { id: c.req.param('id') }, include: { course: true } });
  if (!lesson) return c.json({ error: 'Lesson not found' }, 404);
  if (lesson.course.author_id !== c.get('user').sub) return c.json({ error: 'Only the author can edit this lesson' }, 403);
  const body = await c.req.json().catch(() => undefined);
  if (typeof body?.title !== 'string' || !body.title.trim() || body.title.length > 200) return c.json({ error: 'Enter a lesson title of up to 200 characters.' }, 400);
  return c.json(await db.lesson.update({ where: { id: lesson.id }, data: { title: body.title.trim() } }));
});
lessonsRouter.delete('/:id', authMiddleware, async c => {
  const lesson = await db.lesson.findUnique({ where: { id: c.req.param('id') }, include: { course: true } });
  if (!lesson) return c.json({ error: 'Lesson not found' }, 404);
  if (lesson.course.author_id !== c.get('user').sub) return c.json({ error: 'Only the author can delete this lesson' }, 403);
  await db.$transaction(async tx => {
    await tx.progress.deleteMany({ where: { lesson_id: lesson.id } });
    await tx.lesson.delete({ where: { id: lesson.id } });
  });
  return c.json({ success: true });
});
export { lessonsRouter };

import { Hono } from 'hono';
import { db } from '../db';
import { authMiddleware, JwtPayload } from '../middleware/auth';
import * as jwt from 'jsonwebtoken';

type Env = { Variables: { user: JwtPayload } };
const coursesRouter = new Hono<Env>();

// Get all published courses
coursesRouter.get('/', async (c) => {
  const MAX_LIMIT = 100;
  const page = Math.max(1, parseInt(c.req.query('page') || '1') || 1);
  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(c.req.query('limit') || '50') || 50));
  const skip = (page - 1) * limit;

  const [courses, total] = await Promise.all([
    db.course.findMany({
      where: { published: true },
      include: { author: { select: { username: true } } },
      orderBy: { created_at: 'desc' },
      skip,
      take: limit
    }),
    db.course.count({ where: { published: true } })
  ]);

  return c.json({ data: courses, meta: { page, limit, total } });
});

// Authored courses include drafts; public routes never reveal draft lessons.
coursesRouter.get('/mine', authMiddleware, async c => {
  const user = c.get('user');
  return c.json(await db.course.findMany({ where: { author_id: user.sub },
    include: { lessons: { orderBy: { order_index: 'asc' } } }, orderBy: { created_at: 'desc' } }));
});

// Create a new course (requires auth)
coursesRouter.post('/', authMiddleware, async (c) => {
  const user = c.get('user') as JwtPayload;
  const { title, description, tags, level, id } = await c.req.json();

  if (typeof title !== 'string' || !title.trim() || title.length > 200) {
    return c.json({ error: 'Title is required' }, 400);
  }

  if (id && !/^[a-f0-9-]{36}$/i.test(id)) return c.json({ error: 'Invalid creation identifier' }, 400);
  if (id) {
    const existing = await db.course.findUnique({ where: { id } });
    if (existing) return existing.author_id === user.sub ? c.json(existing) : c.json({ error: 'Creation identifier already used' }, 409);
  }
  const course = await db.course.create({
    data: {
      ...(id ? { id } : {}),
      author_id: user.sub,
      title,
      description,
      tags: tags || [],
      level
    }
  });

  return c.json(course, 201);
});

// Get a specific course
coursesRouter.get('/:id', async (c) => {
  const id = c.req.param('id');
  const course = await db.course.findUnique({
    where: { id },
    include: { lessons: { orderBy: { order_index: 'asc' } } }
  });

  if (!course) {
    return c.json({ error: 'Course not found' }, 404);
  }

  // If published, it's visible. If not published, check if user is author.
  if (!course.published) {
    const authHeader = c.req.header('Authorization');
    if (!authHeader) return c.json({ error: 'Course not found' }, 404);
    
    try {
      if (!authHeader.startsWith('Bearer ')) return c.json({ error: 'Course not found' }, 404);
      const token = authHeader.substring(7);
      const secret = process.env.JWT_SECRET;
      if (!secret) return c.json({ error: 'Course not found' }, 404);
      const payload = jwt.verify(token, secret, { algorithms: ['HS256'] }) as any;
      if (payload.sub !== course.author_id) {
        return c.json({ error: 'Course not found' }, 404);
      }
    } catch {
      return c.json({ error: 'Course not found' }, 404);
    }
  }

  let isAuthor = false;
  const bearer = c.req.header('Authorization');
  if (bearer?.startsWith('Bearer ') && process.env.JWT_SECRET) {
    try { isAuthor = (jwt.verify(bearer.slice(7), process.env.JWT_SECRET, { algorithms: ['HS256'] }) as any).sub === course.author_id; } catch {}
  }
  return c.json({ ...course, lessons: course.lessons.filter(lesson => isAuthor || lesson.published) });
});

// Create a new lesson in a course
coursesRouter.post('/:id/lessons', authMiddleware, async (c) => {
  const courseId = c.req.param('id');
  const user = c.get('user');
  const { title, id } = await c.req.json();

  if (typeof title !== 'string' || !title.trim() || title.length > 200) {
    return c.json({ error: 'Title is required' }, 400);
  }

  const course = await db.course.findUnique({ where: { id: courseId } });
  if (!course) {
    return c.json({ error: 'Course not found' }, 404);
  }

  if (course.author_id !== user.sub) {
    return c.json({ error: 'Only the author can create lessons' }, 403);
  }

  if (id && !/^[a-f0-9-]{36}$/i.test(id)) return c.json({ error: 'Invalid creation identifier' }, 400);
  if (id) {
    const existing = await db.lesson.findUnique({ where: { id } });
    if (existing) return existing.course_id === courseId ? c.json(existing) : c.json({ error: 'Creation identifier already used' }, 409);
  }

  // Use a transaction to safely compute the next order_index
  const lesson = await db.$transaction(async (tx) => {
    const maxLesson = await tx.lesson.findFirst({
      where: { course_id: courseId },
      orderBy: { order_index: 'desc' },
      select: { order_index: true }
    });
    const next_order = maxLesson ? maxLesson.order_index + 1 : 0;

    return tx.lesson.create({
      data: {
        ...(id ? { id } : {}),
        course_id: courseId as string,
        title,
        order_index: next_order,
      }
    });
  }, {
    isolationLevel: 'Serializable'
  });

  return c.json(lesson, 201);
});

// Update a course
coursesRouter.put('/:id', authMiddleware, async (c) => {
  const courseId = c.req.param('id');
  const user = c.get('user');
  const { title, description, tags, level, published } = await c.req.json();

  const course = await db.course.findUnique({ where: { id: courseId } });
  if (!course) return c.json({ error: 'Course not found' }, 404);
  if (course.author_id !== user.sub) return c.json({ error: 'Forbidden' }, 403);

  const updated = await db.course.update({
    where: { id: courseId },
    data: { title, description, tags, level, published }
  });
  return c.json(updated);
});

// Delete a course
coursesRouter.delete('/:id', authMiddleware, async (c) => {
  const courseId = c.req.param('id');
  const user = c.get('user');

  const course = await db.course.findUnique({ where: { id: courseId } });
  if (!course) return c.json({ error: 'Course not found' }, 404);
  if (course.author_id !== user.sub) return c.json({ error: 'Forbidden' }, 403);

  await db.$transaction(async tx => {
    await tx.progress.deleteMany({ where: { lesson: { course_id: courseId } } });
    await tx.enrollment.deleteMany({ where: { course_id: courseId } });
    await tx.course.delete({ where: { id: courseId } });
  });
  return c.json({ success: true });
});

// Reorder lessons
coursesRouter.put('/:id/lessons/order', authMiddleware, async (c) => {
  const courseId = c.req.param('id');
  const user = c.get('user');
  const { lessonIds } = await c.req.json(); // Array of lesson IDs in new order

  const course = await db.course.findUnique({ where: { id: courseId } });
  if (!course) return c.json({ error: 'Course not found' }, 404);
  if (course.author_id !== user.sub) return c.json({ error: 'Forbidden' }, 403);

  if (!Array.isArray(lessonIds)) return c.json({ error: 'lessonIds must be an array' }, 400);

  // Verify every supplied lesson ID belongs to this course
  const courseLessons = await db.lesson.findMany({
    where: { course_id: courseId },
    select: { id: true }
  });
  const validIds = new Set(courseLessons.map(l => l.id));
  const suppliedIds = new Set(lessonIds);

  if (suppliedIds.size !== validIds.size || ![...suppliedIds].every(id => validIds.has(id))) {
    return c.json({ error: 'lessonIds must contain exactly the lessons of this course' }, 400);
  }

  await db.$transaction(
    lessonIds.map((id: string, index: number) =>
      db.lesson.update({
        where: { id },
        data: { order_index: index }
      })
    )
  );

  return c.json({ success: true });
});

export { coursesRouter };

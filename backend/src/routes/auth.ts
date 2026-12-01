import { Hono, Context, Next } from 'hono';
import * as bcrypt from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import { db } from '../db';
import { JwtPayload } from '../middleware/auth';

const authRouter = new Hono<{ Variables: { user: JwtPayload } }>();

const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET must be configured");
  return secret;
};

// Passwordless development access defaults on for now and never runs in production.
const developmentAuthEnabled = () => (process.env.SCRIM_DEV_AUTH ?? 'true') === 'true' && process.env.NODE_ENV !== 'production';
authRouter.get('/dev/users', async c => {
  if (!developmentAuthEnabled()) return c.json({ error: 'Not found' }, 404);
  const users = await db.user.findMany({ select: { id: true, email: true, username: true, role: true }, orderBy: { username: 'asc' } });
  return c.json(users);
});
authRouter.post('/dev/login', async c => {
  if (!developmentAuthEnabled()) return c.json({ error: 'Not found' }, 404);
  const body = await c.req.json().catch(() => null);
  if (typeof body?.userId !== 'string') return c.json({ error: 'Choose a development account.' }, 400);
  const user = await db.user.findUnique({ where: { id: body.userId }, select: { id: true, email: true, username: true, role: true } });
  if (!user) return c.json({ error: 'Account no longer exists.' }, 404);
  const token = jwt.sign({ sub: user.id, email: user.email, role: user.role, development: true }, getJwtSecret(), { expiresIn: '2h' });
  return c.json({ token, user });
});

const rateLimitMap = new Map<string, { count: number, resetAt: number }>();
const rateLimitMiddleware = async (c: Context, next: Next) => {
  // Use the platform-provided client address; fall back to a constant so rate-limiting still works
  const ip = (c.req.raw as any).socket?.remoteAddress || c.req.header('x-forwarded-for') || 'unknown';
  const now = Date.now();

  // Evict expired entries to prevent unbounded memory growth
  for (const [key, rec] of rateLimitMap) {
    if (rec.resetAt < now) rateLimitMap.delete(key);
  }

  let record = rateLimitMap.get(ip);
  if (!record || record.resetAt < now) {
    record = { count: 0, resetAt: now + 60000 };
  }
  record.count++;
  rateLimitMap.set(ip, record);
  if (record.count > 10) return c.json({ error: 'Too many requests' }, 429);
  await next();
};

authRouter.post('/register', rateLimitMiddleware, async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: 'Invalid request body' }, 400);
  }
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const role = body.role ?? 'student';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return c.json({ error: 'Enter a valid email address.' }, 400);
  }
  if (!/^[A-Za-z0-9_]{3,30}$/.test(username)) {
    return c.json({ error: 'Username must use 3–30 letters, numbers, or underscores.' }, 400);
  }
  if (password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
    return c.json({ error: 'Password must use at least 8 characters and no more than 72 UTF-8 bytes.' }, 400);
  }
  if (role !== 'student' && role !== 'teacher') {
    return c.json({ error: 'Choose either Student or Teacher.' }, 400);
  }

  // Validate JWT_SECRET before any database writes to avoid orphaned users
  let jwtSecret: string;
  try {
    jwtSecret = getJwtSecret();
  } catch (e: any) {
    return c.json({ error: 'Server configuration error' }, 500);
  }

  try {
    const existing = await db.user.findFirst({
      where: { OR: [{ email }, { username }] }
    });

    if (existing) {
      return c.json({ error: 'An account with that email or username already exists.' }, 409);
    }

    const hash = await bcrypt.hash(password, 10);
    const user = await db.user.create({
      data: { email, username, password_hash: hash, role }
    });

    const payload: JwtPayload = { sub: user.id, email: user.email, role: user.role };
    const token = jwt.sign(payload, jwtSecret, { expiresIn: '7d' });

    return c.json({ token, user: { id: user.id, email: user.email, username: user.username, role: user.role } });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
      return c.json({ error: 'An account with that email or username already exists.' }, 409);
    }
    return c.json({ error: 'Unable to create your account. Please try again.' }, 500);
  }
});

authRouter.post('/login', rateLimitMiddleware, async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: 'Invalid request body' }, 400);
  }
  // Accept email from older extension clients as well as the new identifier field.
  const rawIdentifier = body.identifier ?? body.email;
  const identifier = typeof rawIdentifier === 'string' ? rawIdentifier.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!identifier || identifier.length > 254 || !password) {
    return c.json({ error: 'Enter your email or username and password.' }, 400);
  }

  try {
    const user = await db.user.findFirst({ where: { OR: [{ email: identifier }, { username: identifier }] } });
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return c.json({ error: 'Incorrect email, username, or password.' }, 401);
    }

    const payload: JwtPayload = { sub: user.id, email: user.email, role: user.role };
    const token = jwt.sign(payload, getJwtSecret(), { expiresIn: '7d' });

    return c.json({ token, user: { id: user.id, email: user.email, username: user.username, role: user.role } });
  } catch {
    return c.json({ error: 'Unable to log in right now. Please try again.' }, 500);
  }
});

export { authRouter };

import { authMiddleware } from '../middleware/auth';
authRouter.get('/me', authMiddleware, async (c) => {
  const user = c.get('user');
  try {
    const dbUser = await db.user.findUnique({
      where: { id: user.sub },
      select: { id: true, email: true, username: true, role: true }
    });
    if (!dbUser) return c.json({ error: 'User not found' }, 404);
    return c.json(dbUser);
  } catch {
    return c.json({ error: 'Unable to load your account. Please try again.' }, 500);
  }
});

authRouter.patch('/me', authMiddleware, rateLimitMiddleware, async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: 'Invalid request body' }, 400);
  }
  if (typeof body.currentPassword !== 'string' || !body.currentPassword) {
    return c.json({ error: 'Enter your current password to save changes.' }, 400);
  }
  const data: { username?: string; email?: string; password_hash?: string } = {};
  if ('username' in body) {
    if (typeof body.username !== 'string' || !/^[A-Za-z0-9_]{3,30}$/.test(body.username.trim())) {
      return c.json({ error: 'Username must use 3–30 letters, numbers, or underscores.' }, 400);
    }
    data.username = body.username.trim();
  }
  if ('email' in body) {
    if (typeof body.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim()) || body.email.trim().length > 254) {
      return c.json({ error: 'Enter a valid email address.' }, 400);
    }
    data.email = body.email.trim();
  }
  if ('newPassword' in body && (typeof body.newPassword !== 'string' || body.newPassword.length < 8 || Buffer.byteLength(body.newPassword, 'utf8') > 72)) {
    return c.json({ error: 'Password must use at least 8 characters and no more than 72 UTF-8 bytes.' }, 400);
  }
  if (!Object.keys(data).length && !('newPassword' in body)) {
    return c.json({ error: 'Choose an account detail to update.' }, 400);
  }
  try {
    const secret = getJwtSecret();
    const user = await db.user.findUnique({ where: { id: c.get('user').sub } });
    if (!user) return c.json({ error: 'User not found' }, 404);
    if (!(await bcrypt.compare(body.currentPassword, user.password_hash))) {
      return c.json({ error: 'Current password is incorrect.' }, 403);
    }
    if ('newPassword' in body) data.password_hash = await bcrypt.hash(body.newPassword, 10);
    // Only explicitly allowed fields are written; the account role cannot change here.
    const updated = await db.user.update({ where: { id: user.id }, data });
    const payload: JwtPayload = { sub: updated.id, email: updated.email, role: updated.role };
    const token = jwt.sign(payload, secret, { expiresIn: '7d' });
    return c.json({ token, user: { id: updated.id, username: updated.username, email: updated.email, role: updated.role } });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
      return c.json({ error: 'An account with that email or username already exists.' }, 409);
    }
    return c.json({ error: 'Unable to update your account. Please try again.' }, 500);
  }
});

authRouter.delete('/me', authMiddleware, rateLimitMiddleware, async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body.currentPassword !== 'string' || !body.currentPassword || body.confirmation !== 'DELETE') {
    return c.json({ error: 'Enter your current password and confirm account deletion.' }, 400);
  }
  try {
    const user = await db.user.findUnique({ where: { id: c.get('user').sub } });
    if (!user) return c.json({ error: 'User not found' }, 404);
    if (!(await bcrypt.compare(body.currentPassword, user.password_hash))) {
      return c.json({ error: 'Current password is incorrect.' }, 403);
    }
    // Remove dependent records atomically, including enrollments and progress on
    // authored courses. Lessons are removed by the existing course cascade.
    await db.$transaction(async tx => {
      await tx.progress.deleteMany({ where: { OR: [{ user_id: user.id }, { lesson: { course: { author_id: user.id } } }] } });
      await tx.enrollment.deleteMany({ where: { OR: [{ user_id: user.id }, { course: { author_id: user.id } }] } });
      await tx.course.deleteMany({ where: { author_id: user.id } });
      await tx.user.delete({ where: { id: user.id } });
    });
    return c.json({ success: true });
  } catch {
    return c.json({ error: 'Unable to delete your account. Please try again.' }, 500);
  }
});

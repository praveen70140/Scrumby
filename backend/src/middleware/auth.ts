import { Context, Next } from 'hono';
import * as jwt from 'jsonwebtoken';
import { db } from '../db';

export interface JwtPayload {
  sub: string; // user ID
  email: string;
  development?: boolean;
  role: string;
}

const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET is not set');
  }
  return secret;
};

export const authMiddleware = async (c: Context, next: Next) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401);
  }

  const token = authHeader.substring(7);

  let payload: JwtPayload;
  try {
    payload = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] }) as JwtPayload;
    if (payload.development && ((process.env.SCRIM_DEV_AUTH ?? 'true') !== 'true' || process.env.NODE_ENV === 'production')) throw new Error('Development session disabled');
    if (typeof payload.sub !== 'string') throw new Error('Invalid subject');
  } catch (e) {
    return c.json({ error: 'Invalid token' }, 401);
  }
  try {
    const user = await db.user.findUnique({ where: { id: payload.sub }, select: { id: true, email: true, role: true } });
    if (!user) return c.json({ error: 'This account no longer exists. Please sign in again.' }, 401);
    c.set('user', { sub: user.id, email: user.email, role: user.role });
  } catch {
    return c.json({ error: 'Unable to verify your account. Please try again.' }, 503);
  }
  
  await next();
};

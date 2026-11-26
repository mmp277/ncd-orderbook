import { createSecretKey, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config';

const adminKeyBuf = Buffer.from(config.adminKey);
// Build the HMAC key once; passing a string makes jsonwebtoken re-derive a KeyObject per call.
const jwtKey = createSecretKey(Buffer.from(config.jwtSecret));

function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m?.[1];
}

/** Admin endpoints accept the static key as `X-Admin-Key: <key>` or `Authorization: Bearer <key>`. */
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const header = req.headers['x-admin-key'];
  const supplied = (typeof header === 'string' ? header : undefined) ?? bearer(req);
  const ok =
    supplied !== undefined &&
    Buffer.byteLength(supplied) === adminKeyBuf.length &&
    timingSafeEqual(Buffer.from(supplied), adminKeyBuf);
  if (!ok) {
    await reply.code(401).send({ error: 'unauthorized', message: 'admin key required' });
  }
}

export function signToken(clientCode: string): string {
  return jwt.sign({}, jwtKey, {
    algorithm: 'HS256',
    subject: clientCode,
    expiresIn: config.tokenTtlSeconds,
    issuer: 'ncd-orderbook',
  });
}

/** Returns the client code (token subject) or undefined if the token is missing/invalid/expired. */
export function investorFromRequest(req: FastifyRequest): string | undefined {
  const token = bearer(req);
  if (!token) return undefined;
  try {
    const payload = jwt.verify(token, jwtKey, {
      algorithms: ['HS256'],
      issuer: 'ncd-orderbook',
    }) as jwt.JwtPayload;
    return typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : undefined;
  } catch {
    return undefined;
  }
}

import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { cfg } from './config.js';

const COOKIE_NAME = 'night_stream_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 12;

function hmac(data: string): string {
  return crypto.createHmac('sha256', cfg.sessionSecret).update(data).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** Changes whenever APP_PASSWORD changes, which invalidates old sessions. */
function passwordTag(): string {
  return crypto.createHash('sha256').update(cfg.password).digest('base64url').slice(0, 16);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function isSecure(req: Request): boolean {
  if (cfg.insecureCookies) return false;
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

export function isAuthenticated(req: Request): boolean {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!token) return false;

  const parts = token.split('.');
  if (parts.length !== 4) return false;
  const [v, expStr, tag, sig] = parts;
  if (v !== 'v1' || tag !== passwordTag()) return false;

  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;

  return safeEqual(sig, hmac(`${v}.${expStr}.${tag}`));
}

export function issueSession(req: Request, res: Response): void {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = `v1.${exp}.${passwordTag()}`;
  const token = `${payload}.${hmac(payload)}`;

  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecure(req),
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}

export function clearSession(res: Response): void {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

export function requireAuth(req: Request, res: Response, next: () => void): void {
  if (isAuthenticated(req)) {
    next();
    return;
  }
  if (req.path.startsWith('/api/')) {
    res.status(401).json({ error: 'Not signed in' });
    return;
  }
  const nextUrl = encodeURIComponent(req.originalUrl || '/');
  res.redirect(`/login?next=${nextUrl}`);
}

const attempts = new Map<string, { count: number; resetAt: number }>();

function clientKey(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

export function isRateLimited(req: Request): boolean {
  const key = clientKey(req);
  const entry = attempts.get(key);
  if (!entry) return false;
  if (entry.resetAt <= Date.now()) {
    attempts.delete(key);
    return false;
  }
  return entry.count >= LOGIN_MAX_ATTEMPTS;
}

export function noteLoginAttempt(req: Request, success: boolean): void {
  const key = clientKey(req);
  if (success) {
    attempts.delete(key);
    return;
  }
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) {
    attempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

export function verifyPassword(candidate: string): boolean {
  return safeEqual(candidate, cfg.password);
}

/** Signs arbitrary values (thumbnail / HLS segment URLs) with an expiry. */
export function signValue(value: string, ttlMs: number): string {
  const exp = Date.now() + ttlMs;
  const encoded = Buffer.from(value, 'utf8').toString('base64url');
  return `${encoded}.${exp}.${hmac(`signed.${encoded}.${exp}`)}`;
}

export function unsignValue(token: string | undefined | null): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [encoded, expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return null;
  if (!safeEqual(sig, hmac(`signed.${encoded}.${exp}`))) return null;

  try {
    return Buffer.from(encoded, 'base64url').toString('utf8');
  } catch {
    return null;
  }
}

export function signThumb(url: string): string {
  return `/api/thumb?t=${encodeURIComponent(signValue(url, 7 * 24 * 60 * 60 * 1000))}`;
}

export function signSegment(url: string): string {
  return `/api/hls/seg?t=${encodeURIComponent(signValue(url, 6 * 60 * 60 * 1000))}`;
}

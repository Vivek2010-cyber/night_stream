import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { cfg } from './config.js';
import { canonicalPath } from './security.js';

const COOKIE_NAME = 'night_stream_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
// A hard global cap would let anyone lock out every real user with a burst of
// bad passwords. Rate limiting stays per client; there is no global denial.

function hmac(data: string): string {
  return crypto.createHmac('sha256', cfg.sessionSecret).update(data).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Keyed with SESSION_SECRET so a stolen cookie does not expose an offline
 * verifier for the password. Still changes with APP_PASSWORD, which revokes
 * every existing session when the password is rotated.
 */
function passwordTag(): string {
  return crypto
    .createHmac('sha256', cfg.sessionSecret)
    .update(`session-tag.${cfg.password}`)
    .digest('base64url')
    .slice(0, 16);
}

function parseCookies(header: string | undefined): Record<string, string> {
  // Null prototype so a `__proto__` cookie cannot mutate the object prototype.
  const out: Record<string, string> = Object.create(null);
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    const value = part.slice(idx + 1).trim();
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value; // malformed percent-encoding: use the raw value
    }
  }
  return out;
}

function isSecure(req: Request): boolean {
  if (cfg.insecureCookies) return false;
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

// Explicit logout revokes the token until its normal expiry. In-memory like the
// other caches; a password rotation or SESSION_SECRET change revokes everything.
const revoked = new Map<string, number>();

function tokenFingerprint(token: string): string {
  return crypto.createHash('sha256').update(token).digest('base64url');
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
  if (revoked.has(tokenFingerprint(token))) return false;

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

export function clearSession(req: Request, res: Response): void {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (token) {
    const exp = Number(token.split('.')[1]);
    const fingerprint = tokenFingerprint(token);
    // Bound the revocation list even if someone loops login/logout. Expired
    // entries are pruned first; only as a last resort drop the oldest active
    // entry, and say so instead of silently un-revoking a token.
    if (revoked.size >= 50_000) {
      const now = Date.now();
      for (const [key, until] of revoked) {
        if (until <= now) revoked.delete(key);
      }
      if (revoked.size >= 50_000 && !revoked.has(fingerprint)) {
        console.warn('[auth] revocation map is full; dropping the oldest unexpired logout entry');
        const oldest = revoked.keys().next().value;
        if (oldest !== undefined) revoked.delete(oldest);
      }
    }
    revoked.set(
      fingerprint,
      Number.isFinite(exp) && exp > Date.now() ? exp : Date.now() + SESSION_TTL_MS,
    );
  }
  res.clearCookie(COOKIE_NAME, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecure(req),
  });
}

export function requireAuth(req: Request, res: Response, next: () => void): void {
  if (isAuthenticated(req)) {
    next();
    return;
  }
  const apiPath = canonicalPath(req.path);
  if (apiPath === '/api' || apiPath.startsWith('/api/')) {
    res.status(401).json({ error: 'Not signed in' });
    return;
  }
  const nextUrl = encodeURIComponent(req.originalUrl || '/');
  res.redirect(`/login?next=${nextUrl}`);
}

const attempts = new Map<string, { count: number; resetAt: number }>();

const pruneTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of attempts) {
    if (entry.resetAt <= now) attempts.delete(key);
  }
  for (const [key, exp] of revoked) {
    if (exp <= now) revoked.delete(key);
  }
}, LOGIN_WINDOW_MS);
pruneTimer.unref();

function clientKey(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

/** Returns 0 when a login may proceed, or the seconds to wait when limited. */
export function loginRetryAfter(req: Request): number {
  const now = Date.now();
  const entry = attempts.get(clientKey(req));
  if (entry && entry.resetAt > now && entry.count >= LOGIN_MAX_ATTEMPTS) {
    return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  }
  return 0;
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
    // Cap memory use when many distinct client addresses fail login.
    if (attempts.size >= 50_000) {
      for (const [k, v] of attempts) {
        if (v.resetAt <= now) attempts.delete(k);
      }
      if (attempts.size >= 50_000) attempts.clear();
    }
    attempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

/**
 * Constant-time password check. Hashing both sides first hides the password's
 * length, which comparing raw buffers would leak through the early length check.
 */
export function verifyPassword(candidate: string): boolean {
  const given = crypto.createHash('sha256').update(candidate).digest();
  const expected = crypto.createHash('sha256').update(cfg.password).digest();
  return crypto.timingSafeEqual(given, expected);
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

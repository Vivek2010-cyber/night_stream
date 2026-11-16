import crypto from 'node:crypto';
import path from 'node:path';

function flag(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

const mock = flag(process.env.MOCK);
const password = process.env.APP_PASSWORD?.trim() ?? '';

if (!mock && !process.env.TERABOX_NDUS) {
  console.warn('[config] TERABOX_NDUS is not set — the library will be empty until you add it.');
}

if (!mock && !password) {
  console.error(
    '[config] APP_PASSWORD is not set. Refusing to start an unprotected media server.\n' +
      '         Set APP_PASSWORD, or use MOCK=1 for local development.',
  );
  process.exit(1);
}

const rawHost = (process.env.TERABOX_DOMAIN ?? 'terabox.com')
  .trim()
  .replace(/^https?:\/\//i, '')
  .replace(/\/.*$/, '')
  .toLowerCase();
const hostParts = rawHost.split('.').filter(Boolean);
const registrableDomain = (hostParts.length > 2 ? hostParts.slice(-2) : hostParts).join('.') || 'terabox.com';
const explicitHost = (process.env.TERABOX_HOST ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();

const uploadMaxMB = Math.min(4096, Math.max(1, Number(process.env.UPLOAD_MAX_MB ?? 512) || 512));
const libraryRoot = process.env.TERABOX_ROOT?.trim() || '/';
const rawUploadDir =
  process.env.UPLOAD_DIR?.trim() || `${libraryRoot === '/' ? '' : libraryRoot.replace(/\/+$/, '')}/Community`;
const uploadDir =
  path.posix
    .normalize(`/${rawUploadDir.replace(/^\/+/, '')}`)
    .replace(/\/+$/, '') || '/Community';

export const cfg = {
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? '0.0.0.0',
  mock,
  ndus: (process.env.TERABOX_NDUS ?? '').replace(/^ndus=/, '').trim(),
  // Cookie domain: regional mirrors like 1024terabox.com require this to match the
  // domain the ndus cookie was copied from.
  teraboxDomain: registrableDomain,
  // API host. Accepts a full host in TERABOX_DOMAIN (e.g. dm.1024terabox.com) or a
  // separate TERABOX_HOST. Regional mirrors may serve authenticated sessions from
  // `dm.` while `www.` still reports not-signed-in.
  teraboxHost: explicitHost || (hostParts.length > 2 ? rawHost : `www.${registrableDomain}`),
  root: libraryRoot,
  uploadMaxMB,
  uploadMaxBytes: uploadMaxMB * 1024 * 1024,
  uploadDir,
  password: password || 'dev',
  sessionSecret: process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex'),
  insecureCookies: flag(process.env.INSECURE_COOKIES),
  streamUA:
    process.env.TERABOX_STREAM_UA?.trim() ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  hlsQuality: process.env.HLS_QUALITY?.trim() || '720',
} as const;

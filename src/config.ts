import crypto from 'node:crypto';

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

export const cfg = {
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? '0.0.0.0',
  mock,
  ndus: (process.env.TERABOX_NDUS ?? '').replace(/^ndus=/, '').trim(),
  teraboxDomain: (process.env.TERABOX_DOMAIN ?? 'terabox.com')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/.*$/, '') || 'terabox.com',
  root: process.env.TERABOX_ROOT?.trim() || '/',
  password: password || 'dev',
  sessionSecret: process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex'),
  insecureCookies: flag(process.env.INSECURE_COOKIES),
  streamUA:
    process.env.TERABOX_STREAM_UA?.trim() ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  hlsQuality: process.env.HLS_QUALITY?.trim() || '720',
} as const;

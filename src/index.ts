import 'dotenv/config';

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';

import { cfg } from './config.js';
import { MockProvider } from './mock.js';
import { TeraBoxProvider, normalizeDir } from './terabox.js';
import type { MediaItem, Provider } from './provider.js';
import {
  clearSession,
  isRateLimited,
  issueSession,
  noteLoginAttempt,
  requireAuth,
  signThumb,
  unsignValue,
  verifyPassword,
} from './auth.js';
import { rewritePlaylist, streamHlsAsset, streamMedia, streamThumb } from './stream.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '../public');

const provider: Provider = cfg.mock ? new MockProvider() : new TeraBoxProvider();
const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '32kb' }));

// ---------------------------------------------------------------- public bits
app.get('/healthz', (_req, res) => {
  res.json({ ok: true, mock: cfg.mock });
});

app.get('/login', (_req, res) => {
  res.sendFile(path.join(publicDir, 'login.html'));
});

app.post('/api/login', (req: Request, res: Response) => {
  if (isRateLimited(req)) {
    res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    return;
  }

  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!verifyPassword(password)) {
    noteLoginAttempt(req, false);
    res.status(401).json({ error: 'Wrong password' });
    return;
  }

  noteLoginAttempt(req, true);
  issueSession(req, res);
  res.json({ ok: true });
});

// Static assets are harmless without a session (the HTML pages are not served here).
app.use(express.static(publicDir, { index: false, maxAge: '1h', etag: true }));

// ------------------------------------------------------------- everything else
app.use(requireAuth);

app.post('/api/logout', (_req, res) => {
  clearSession(res);
  res.json({ ok: true });
});

app.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.get('/watch', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'watch.html'));
});

function libraryRoot(): string {
  return cfg.root === '/' ? '/' : cfg.root.replace(/\/+$/, '');
}

function resolveDir(input: unknown): string {
  const raw = typeof input === 'string' && input.trim() ? input.trim() : libraryRoot();
  const collapsed = `/${raw}`.replace(/\/+/g, '/');
  const dir = normalizeDir(collapsed);
  if (dir.split('/').some((part) => part === '.' || part === '..')) {
    throw new HttpError(400, 'Invalid directory path');
  }
  const root = libraryRoot();
  if (root !== '/' && dir !== root && !dir.startsWith(`${root}/`)) {
    throw new HttpError(400, `Directory is outside the library root (${root})`);
  }
  return dir;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function crumbsFor(dir: string): Array<{ name: string; dir: string }> {
  const root = libraryRoot();
  const crumbs = [{ name: 'Home', dir: root }];
  if (dir === root) return crumbs;

  const relative = dir.slice(root === '/' ? 1 : root.length + 1);
  let accumulated = root;
  for (const part of relative.split('/').filter(Boolean)) {
    accumulated = accumulated === '/' ? `/${part}` : `${accumulated}/${part}`;
    crumbs.push({ name: part, dir: accumulated });
  }
  return crumbs;
}

function toDto(item: MediaItem) {
  return {
    id: item.id,
    name: item.name,
    path: item.path,
    isDir: item.isDir,
    size: item.size,
    mtime: item.mtime,
    kind: item.kind,
    thumb: item.thumb
      ? signThumb(item.thumb)
      : item.kind === 'image'
        ? `/api/stream/${item.id}`
        : null,
  };
}

app.get('/api/library', async (req, res) => {
  const dir = resolveDir(req.query.dir);
  const [items, account] = await Promise.all([
    provider.list(dir),
    provider.account().catch(() => null),
  ]);
  res.json({ dir, crumbs: crumbsFor(dir), items: items.map(toDto), account });
});

app.get('/api/search', async (req, res) => {
  const term = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!term) {
    res.json({ q: '', items: [] });
    return;
  }
  const items = await provider.search(term);
  res.json({ q: term, items: items.map(toDto) });
});

app.get('/api/status', async (_req, res) => {
  const account = await provider.account().catch(() => null);
  res.json({ mock: cfg.mock, root: libraryRoot(), account });
});

app.get('/api/thumb', async (req, res) => {
  const url = unsignValue(typeof req.query.t === 'string' ? req.query.t : undefined);
  if (!url) {
    res.status(400).json({ error: 'Invalid or expired thumbnail token' });
    return;
  }
  await streamThumb(res, url);
});

app.get('/api/stream/:fsid', async (req, res) => {
  const fsid = String(req.params.fsid ?? '');
  if (!/^\d+$/.test(fsid)) {
    res.status(400).json({ error: 'Invalid file id' });
    return;
  }
  await streamMedia(req, res, provider, fsid);
});

app.head('/api/stream/:fsid', async (req, res) => {
  const fsid = String(req.params.fsid ?? '');
  if (!/^\d+$/.test(fsid)) {
    res.status(400).end();
    return;
  }
  await streamMedia(req, res, provider, fsid);
});

app.get('/api/hls', async (req, res) => {
  const remotePath = typeof req.query.p === 'string' ? req.query.p : '';
  if (!remotePath.startsWith('/')) {
    res.status(400).json({ error: 'Missing file path' });
    return;
  }

  const quality = typeof req.query.q === 'string' ? req.query.q : cfg.hlsQuality;
  try {
    const playlist = await provider.hls(remotePath, quality);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-store');
    res.send(rewritePlaylist(playlist));
  } catch (error) {
    if (cfg.mock) {
      res.status(501).json({ error: 'Transcoding is not available in mock mode' });
      return;
    }
    throw error;
  }
});

app.get('/api/hls/seg', async (req, res) => {
  const url = unsignValue(typeof req.query.t === 'string' ? req.query.t : undefined);
  if (!url || !/^https?:\/\//i.test(url)) {
    res.status(400).json({ error: 'Invalid or expired segment token' });
    return;
  }
  await streamHlsAsset(req, res, url);
});

// ------------------------------------------------------------------- errors
app.use((_req, res) => {
  if (_req.path.startsWith('/api/')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.redirect('/');
});

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return 'Internal error';
  const messages: string[] = [];
  let current: any = error;
  for (let depth = 0; current instanceof Error && depth < 5; depth += 1) {
    if (current.message && !messages.includes(current.message)) messages.push(current.message);
    current = (current as any).cause;
  }
  return messages.join(' — ') || 'Internal error';
}

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const status = error instanceof HttpError ? error.status : 500;
  const message = describeError(error);
  if (status >= 500) console.error('[error]', error);
  if (res.headersSent) {
    res.end();
    return;
  }
  res.status(status).json({ error: message });
});

const server = app.listen(cfg.port, cfg.host, () => {
  console.log(`Night_stream listening on http://${cfg.host}:${cfg.port} (${provider.name} provider)`);
  if (cfg.mock) console.log('Mock mode: run `npm run fixtures` if videos fail to load.');
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    console.log(`[shutdown] ${signal}`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

import 'dotenv/config';

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';

import { cfg } from './config.js';
import { MockProvider } from './mock.js';
import { TeraBoxProvider, joinPath, kindFor, normalizeDir, uniqueFileName } from './terabox.js';
import type { MediaItem, Provider } from './provider.js';
import {
  clearSession,
  isAuthenticated,
  issueSession,
  loginRetryAfter,
  noteLoginAttempt,
  requireAuth,
  signThumb,
  unsignValue,
  verifyPassword,
} from './auth.js';
import {
  canonicalPath,
  csrfGuard,
  installLogRedaction,
  isAllowedMediaUrl,
  isValidFsid,
  limitRequests,
  RateLimiter,
  redact,
  securityHeaders,
} from './security.js';
import { probeMedia, rewritePlaylist, streamHlsAsset, streamMedia, streamThumb } from './stream.js';
import * as storage from './storage.js';
import { canStartCopy, getStatus, removeCached, startCopy } from './mirror.js';
import {
  abortManagedUpload,
  completeManagedUpload,
  createUploadPlan,
  getManaged,
  hiddenRemotePaths,
  listManagedActive,
  managedConfigState,
  managedEnabled,
  mergeManagedListing,
  presignManagedDownload,
  presignUploadPart,
  searchManaged,
  startManagedSweeper,
  touchManaged,
} from './managed.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '../public');
const viewsDir = path.resolve(here, '../views');

installLogRedaction();
const provider: Provider = cfg.mock ? new MockProvider() : new TeraBoxProvider();
const app = express();

app.disable('x-powered-by');
app.set('trust proxy', cfg.trustProxy as any);
app.use(securityHeaders);
app.use('/api', csrfGuard);
app.use(express.json({ limit: '32kb' }));

const uploadTmpDir = path.join(os.tmpdir(), 'night-stream-uploads');
fs.mkdirSync(uploadTmpDir, { recursive: true, mode: 0o700 });

// Remove temp files left behind by interrupted uploads (older than a day).
try {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const entry of fs.readdirSync(uploadTmpDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(uploadTmpDir, entry.name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
  }
} catch {
  /* best effort */
}

// Metadata APIs are cheap but hit TeraBox; keep a friend from hammering the
// account. Media segments and file downloads are excluded (playback needs them).
const apiLimiter = new RateLimiter(120, 60_000);
app.use(
  limitRequests(apiLimiter, (req) => {
    const p = canonicalPath(req.path);
    if (!p.startsWith('/api/')) return false;
    if (p === '/api/login') return false;
    return !/^\/api\/(stream|thumb|hls\/seg)(?:\/|$)/.test(p);
  }),
);

// Diagnostics make upstream/storage requests; keep them expensive to abuse.
const diagLimiter = new RateLimiter(10, 60_000);
app.use(
  limitRequests(diagLimiter, (req) => {
    const p = canonicalPath(req.path);
    return p === '/api/diag' || p.startsWith('/api/diag/');
  }),
);

// Cache start/delete changes bucket state; polling with GET is unaffected.
const cacheMutationLimiter = new RateLimiter(20, 60_000);
app.use(
  limitRequests(
    cacheMutationLimiter,
    (req) => canonicalPath(req.path).startsWith('/api/cache/') && !['GET', 'HEAD'].includes(req.method),
  ),
);

// Uploads hash and forward large files; cap how often one client can start one.
const uploadLimiter = new RateLimiter(30, 10 * 60_000);
app.use(
  limitRequests(
    uploadLimiter,
    (req) =>
      req.method === 'POST' &&
      ['/api/upload', '/api/upload/plan', '/api/upload/complete', '/api/upload/abort'].includes(
        canonicalPath(req.path),
      ),
  ),
);

// A 4 GB multipart upload at 8 MB parts needs ~512 presigned part URLs.
const uploadPartLimiter = new RateLimiter(3000, 10 * 60_000);
app.use(
  limitRequests(
    uploadPartLimiter,
    (req) => req.method === 'POST' && canonicalPath(req.path) === '/api/upload/part-url',
  ),
);

const upload = multer({
  storage: multer.diskStorage({
    destination: uploadTmpDir,
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').slice(0, 16).replace(/[^.\w-]/g, '');
      cb(null, `${Date.now()}-${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: { fileSize: cfg.uploadMaxBytes, files: 1, fields: 4 },
});

// ---------------------------------------------------------------- public bits
app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

app.get('/login', (req, res) => {
  if (isAuthenticated(req)) {
    res.redirect('/');
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(viewsDir, 'login.html'));
});

app.post('/api/login', (req: Request, res: Response) => {
  const wait = loginRetryAfter(req);
  if (wait > 0) {
    res.setHeader('Retry-After', String(wait));
    res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    return;
  }

  const raw = typeof req.body?.password === 'string' ? req.body.password : '';
  const password = raw.slice(0, 512);
  if (!verifyPassword(password)) {
    noteLoginAttempt(req, false);
    res.status(401).json({ error: 'Wrong password' });
    return;
  }

  noteLoginAttempt(req, true);
  issueSession(req, res);
  res.json({ ok: true });
});

// Static assets are harmless without a session. HTML lives in views/ and is only
// served by the authenticated routes below, so /index.html cannot be loaded by
// someone who does not know the password.
app.get('/robots.txt', (_req, res) => {
  res.type('text/plain');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send('User-agent: *\nDisallow: /\n');
});

app.use(
  express.static(publicDir, {
    index: false,
    maxAge: 0,
    etag: true,
    dotfiles: 'deny',
    setHeaders: (res, filePath) => {
      // The app scripts/styles change with deploys, so revalidate them; the
      // pinned vendored player and icon can be cached aggressively.
      res.setHeader(
        'Cache-Control',
        /[\\/]vendor[\\/]|[\\/]favicon\.svg$/.test(filePath)
          ? 'public, max-age=604800, immutable'
          : 'no-cache',
      );
    },
  }),
);

// ------------------------------------------------------------- everything else
app.use(requireAuth);

app.post('/api/logout', (req, res) => {
  clearSession(req, res);
  res.json({ ok: true });
});

app.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(viewsDir, 'index.html'));
});

app.get('/watch', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(viewsDir, 'watch.html'));
});

function libraryRoot(): string {
  return cfg.root;
}

/** Paths returned by the provider must stay inside the exposed root. */
function withinLibrary(remotePath: string): boolean {
  const root = libraryRoot();
  if (typeof remotePath !== 'string' || !remotePath.startsWith('/')) return false;
  if (/[\\\u0000-\u001f\u007f]/.test(remotePath)) return false;
  if (remotePath.split('/').some((part) => part === '.' || part === '..')) return false;
  return root === '/' || remotePath === root || remotePath.startsWith(`${root}/`);
}

/**
 * When a subfolder is exposed as the library root, only stream fs_ids this
 * server has already surfaced inside that root. With root `/` the whole account
 * is the library, so nothing is restricted.
 */
function isStreamable(fsid: string): boolean {
  if (libraryRoot() === '/') return true;
  return !provider.isKnown || provider.isKnown(fsid);
}

function resolveDir(input: unknown): string {
  const raw = typeof input === 'string' && input.trim() ? input.trim() : libraryRoot();
  if (raw.length > 1024 || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new HttpError(400, 'Invalid directory path');
  }
  // Treat backslashes as separators too: some remote APIs normalise them.
  const collapsed = `/${raw}`.replace(/[\\/]+/g, '/');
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

/** HLS takes a full file path, so validate it with the same root confinement. */
function resolveRemotePath(input: unknown): string {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw || raw.length > 1024 || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new HttpError(400, 'Invalid file path');
  }
  const parts = `/${raw}`.replace(/[\\/]+/g, '/').split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) {
    throw new HttpError(400, 'Invalid file path');
  }
  const full = `/${parts.join('/')}`;
  const root = libraryRoot();
  if (root !== '/' && full !== root && !full.startsWith(`${root}/`)) {
    throw new HttpError(400, `File is outside the library root (${root})`);
  }
  return full;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Multer/busboy decodes multipart names as latin1; restore UTF-8 when possible. */
function decodeOriginalName(name: string): string {
  const raw = String(name || '');
  if (!/[\u0080-\u00ff]/.test(raw)) return raw;
  const decoded = Buffer.from(raw, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? raw : decoded;
}

function safeFileName(input: string): string {
  let name = input
    .replace(/[\\/]+/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');

  if (!name) name = 'upload';

  const maxBytes = 180;
  if (Buffer.byteLength(name) > maxBytes) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
    const stem = ext ? name.slice(0, dot) : name;
    const allowed = Math.max(1, maxBytes - Buffer.byteLength(ext));
    let cut = stem;
    while (Buffer.byteLength(cut) > allowed) cut = cut.slice(0, -1);
    name = `${cut || 'upload'}${ext}`;
  }

  return name;
}

function cleanUploader(value: unknown): string {
  const raw = typeof value === 'string' ? value : '';
  const name = raw
    .replace(/[\\/]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
    .replace(/^[.\s]+|[.\s]+$/g, '');

  return name === '.' || name === '..' ? '' : name;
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
  // The UI sends refresh=1 after uploads or when the tab regains focus, so a
  // file deleted in the TeraBox app disappears without waiting for the cache.
  if (req.query.refresh === '1') provider.invalidate?.(dir);
  const managedPromise = listManagedActive().catch(() => []);
  const listedPromise = provider.list(dir).catch(async (error) => {
    // A folder created only by uploader names in B2/S3 may not exist in
    // TeraBox yet. Show its managed files instead of failing the whole page.
    const managed = await managedPromise;
    const prefix = dir === '/' ? '/' : `${dir}/`;
    if (managed.some((meta) => meta.status !== 'uploading' && meta.path.startsWith(prefix))) {
      return [];
    }
    throw error;
  });
  const [listed, account, managed, hidden] = await Promise.all([
    listedPromise,
    provider.account().catch(() => null),
    managedPromise,
    hiddenRemotePaths().catch(() => new Set<string>()),
  ]);
  const managedIds = new Set(managed.map((meta) => meta.id));
  const visibleListed = listed.filter((item) => !hidden.has(item.path));
  const items = mergeManagedListing(visibleListed, managed, dir).filter((item) =>
    withinLibrary(item.path),
  );
  res.json({ dir, crumbs: crumbsFor(dir), items: items.map(toDto), account });

  // Warm download links for the first few playable items so pressing play does
  // not wait on a TeraBox API round trip. Cached links make repeat loads free.
  if (cfg.prefetchDlinks > 0 && provider.prefetchDlink) {
    const ids = items
      .filter(
        (item) =>
          !item.isDir &&
          !managedIds.has(item.id) &&
          (item.kind === 'video' || item.kind === 'audio'),
      )
      .slice(0, cfg.prefetchDlinks)
      .map((item) => item.id);
    void Promise.allSettled(ids.map((id) => provider.prefetchDlink!(id)));
  }
});

app.get('/api/search', async (req, res) => {
  const term = (typeof req.query.q === 'string' ? req.query.q.trim() : '').slice(0, 200);
  if (!term) {
    res.json({ q: '', items: [] });
    return;
  }
  const [listed, managed, hidden] = await Promise.all([
    provider.search(term),
    searchManaged(term).catch(() => []),
    hiddenRemotePaths().catch(() => new Set<string>()),
  ]);
  const seen = new Set<string>();
  const items = [...listed.filter((item) => !hidden.has(item.path)), ...managed].filter((item) => {
    if (!withinLibrary(item.path) || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
  res.json({ q: term, items: items.map(toDto) });
});

app.get('/api/status', async (_req, res) => {
  const account = await provider.account().catch(() => null);
  res.json({ mock: cfg.mock, root: libraryRoot(), account });
});

/** Speed test: resolve the link and pull a few MB from TeraBox right now. */
app.get('/api/diag/stream', async (req, res) => {
  const fsid = String(req.query.fsid ?? '');
  if (!isValidFsid(fsid)) throw new HttpError(400, 'fsid must be a numeric TeraBox file id');
  if (!isStreamable(fsid)) throw new HttpError(404, 'File not found');
  if (provider.localFile) throw new HttpError(400, 'Diagnostics need a real TeraBox account');

  const startedAt = Date.now();
  const url = await provider.dlink(fsid);
  const resolveMs = Date.now() - startedAt;
  if (!isAllowedMediaUrl(url)) throw new HttpError(502, 'TeraBox returned an unexpected download host');

  const probe = await probeMedia(url);
  res.json({ fsid, resolveMs, probe });
});

// ---------------------------------------------------------------- fast cache
function cacheFsid(req: Request): string {
  const fsid = String(req.params.fsid ?? '');
  if (!isValidFsid(fsid)) throw new HttpError(400, 'Invalid file id');
  if (!isStreamable(fsid)) throw new HttpError(404, 'File not found');
  return fsid;
}

app.get('/api/diag/storage', async (_req, res) => {
  const config = storage.storageConfigState();
  const check = await storage.checkStorage();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ...config, check, managed: managedConfigState() });
});

app.get('/api/cache/:fsid', async (req, res) => {
  const fsid = cacheFsid(req);
  res.json(await getStatus(provider, fsid));
});

app.post('/api/cache/:fsid', async (req, res) => {
  const fsid = cacheFsid(req);
  if (!storage.storageEnabled) throw new HttpError(501, 'Fast cache is not configured (set the S3_* variables)');
  // Idempotent: a file already in the bucket is never copied again.
  if (await storage.isCached(fsid)) {
    res.json(await getStatus(provider, fsid));
    return;
  }
  if (!canStartCopy(fsid)) throw new HttpError(429, 'Too many copies are running. Try again when one finishes.');
  const name = typeof req.body?.name === 'string' ? req.body.name.slice(0, 200) : undefined;
  startCopy(provider, fsid, name);
  res.status(202).json(await getStatus(provider, fsid));
});

app.delete('/api/cache/:fsid', async (req, res) => {
  const fsid = cacheFsid(req);
  if (!storage.storageEnabled) throw new HttpError(501, 'Fast cache is not configured (set the S3_* variables)');
  const result = await removeCached(fsid);
  if (!result.removed) throw new HttpError(409, result.reason || 'Not cached');
  res.json({ ok: true });
});

const uploadEnabled = typeof provider.upload === 'function';

app.get('/api/upload/info', (_req, res) => {
  res.json({
    enabled: uploadEnabled,
    maxMB: cfg.uploadMaxMB,
    maxBytes: cfg.uploadMaxBytes,
    dir: cfg.uploadDir,
    managed: managedEnabled,
    smallMaxBytes: cfg.smallB2MaxBytes,
    hotMaxBytes: cfg.hotB2MaxBytes,
    idleMoveDays: cfg.idleMoveDays,
  });
});

function uploadRouteDir(rawUploader: unknown): { uploader: string; remoteDir: string } {
  const uploader = cleanUploader(rawUploader);
  const remoteDir = uploader ? joinPath(cfg.uploadDir, uploader) : cfg.uploadDir;
  return { uploader, remoteDir };
}

/**
 * Avoid colliding with an existing TeraBox item or another staged upload in
 * the same folder, so moving it later keeps the exact visible name/path.
 */
async function uniqueUploadName(rawName: string, remoteDir: string): Promise<string> {
  const name = safeFileName(rawName);
  const dir = normalizeDir(remoteDir);
  const [listed, managed] = await Promise.all([
    provider.list(dir).catch(() => [] as MediaItem[]),
    listManagedActive().catch(() => []),
  ]);
  const existing = new Set<string>();
  for (const item of listed) existing.add(item.name.toLowerCase());
  for (const meta of managed) {
    if (normalizeDir(meta.dir) === dir) existing.add(meta.name.toLowerCase());
  }
  return uniqueFileName(name, existing);
}

// Step 1 of a direct-to-bucket upload: decide B2 / S3 / TeraBox and create
// the multipart upload. No file bytes pass through Render.
app.post('/api/upload/plan', async (req, res) => {
  const rawName = typeof req.body?.name === 'string' ? req.body.name : '';
  const size = Number(req.body?.size);
  const { uploader, remoteDir } = uploadRouteDir(req.body?.uploader);
  const name = await uniqueUploadName(rawName, remoteDir);
  const plan = await createUploadPlan({ name, size, uploader, remoteDir });
  if (plan.mode === 'unavailable') throw new HttpError(503, plan.error);
  if (plan.mode === 'terabox' && !uploadEnabled) {
    throw new HttpError(501, 'Uploads are not available on this server');
  }
  res.json(plan);
});

app.post('/api/upload/part-url', async (req, res) => {
  const id = typeof req.body?.id === 'string' ? req.body.id : '';
  const partNumber = Number(req.body?.partNumber);
  if (!isValidFsid(id)) throw new HttpError(400, 'Invalid upload id');
  if (!Number.isSafeInteger(partNumber) || partNumber < 1) {
    throw new HttpError(400, 'Invalid part number');
  }
  try {
    res.json(await presignUploadPart(id, partNumber));
  } catch (error) {
    throw new HttpError(409, error instanceof Error ? error.message : 'Upload not active');
  }
});

app.post('/api/upload/complete', async (req, res) => {
  const id = typeof req.body?.id === 'string' ? req.body.id : '';
  if (!isValidFsid(id)) throw new HttpError(400, 'Invalid upload id');
  try {
    const meta = await completeManagedUpload(id, req.body?.parts);
    const item: MediaItem = {
      id: meta.id,
      name: meta.name,
      path: meta.path,
      isDir: false,
      size: meta.size,
      mtime: Math.floor(meta.uploadedAt / 1000),
      kind: meta.kind,
    };
    res.status(201).json({
      ok: true,
      dir: meta.dir,
      uploader: meta.uploader,
      storage: meta.tier,
      item: toDto(item),
    });
  } catch (error) {
    throw new HttpError(409, error instanceof Error ? error.message : 'Could not finish upload');
  }
});

app.post('/api/upload/abort', async (req, res) => {
  const id = typeof req.body?.id === 'string' ? req.body.id : '';
  if (!isValidFsid(id)) throw new HttpError(400, 'Invalid upload id');
  try {
    const removed = await abortManagedUpload(id);
    if (!removed) throw new HttpError(404, 'Upload not found');
    res.json({ ok: true });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(409, error instanceof Error ? error.message : 'Could not cancel upload');
  }
});

app.post(
  '/api/upload',
  // If the client aborts mid-upload, remove the partial temp file instead of
  // waiting for the daily boot cleanup.
  (req, res, next) => {
    const cleanup = () => {
      if (req.file?.path) fs.promises.rm(req.file.path, { force: true }).catch(() => {});
    };
    res.on('close', () => {
      if (!res.writableEnded) cleanup();
    });
    req.on('aborted', cleanup);
    next();
  },
  upload.single('file'),
  async (req, res) => {
    if (!provider.upload) {
      if (req.file) await fs.promises.rm(req.file.path, { force: true }).catch(() => {});
      throw new HttpError(501, 'Uploads are not available on this server');
    }
    if (!req.file) throw new HttpError(400, 'No file was uploaded');

    const tempPath = req.file.path;
    try {
      const uploader = cleanUploader(req.body?.uploader);
      const remoteDir = uploader ? joinPath(cfg.uploadDir, uploader) : cfg.uploadDir;
      const requestedName = typeof req.body?.name === 'string' ? req.body.name : '';
      const fileName = safeFileName(
        decodeOriginalName(requestedName || req.file.originalname),
      );
      const result = await provider.upload(tempPath, fileName, remoteDir);

      if (!result.id) {
        const items = await provider.list(remoteDir).catch(() => []);
        result.id = items.find((item) => !item.isDir && item.path === result.path)?.id;
      }

      const item: MediaItem = {
        id: result.id ?? '',
        name: path.basename(result.path),
        path: result.path,
        isDir: false,
        size: result.size,
        mtime: Math.floor(Date.now() / 1000),
        kind: kindFor(result.path),
      };

      res.status(201).json({ ok: true, dir: remoteDir, uploader, item: toDto(item) });
    } finally {
      await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    }
  },
);

app.get('/api/thumb', async (req, res) => {
  const url = unsignValue(typeof req.query.t === 'string' ? req.query.t : undefined);
  if (!url) {
    res.status(400).json({ error: 'Invalid or expired thumbnail token' });
    return;
  }
  await streamThumb(res, url);
});

async function serveManagedMedia(req: Request, res: Response, fsid: string): Promise<boolean> {
  const meta = await getManaged(fsid);
  if (!meta) return false;
  if (!withinLibrary(meta.path)) throw new HttpError(404, 'File not found');

  if (meta.status === 'moved' && meta.sourceDeleted !== false) {
    // TeraBox renamed the physical file on a name collision; keep the original
    // visible library entry/id and proxy the renamed TeraBox object.
    let remoteId = meta.remoteId;
    if (!remoteId) {
      const listed = await provider.list(meta.dir).catch(() => [] as MediaItem[]);
      remoteId = listed.find((item) => !item.isDir && item.path === meta.remotePath)?.id;
    }
    if (!remoteId) throw new HttpError(404, 'File not found');
    if (req.method === 'GET' || req.method === 'HEAD') void touchManaged(fsid).catch(() => {});
    await streamMedia(req, res, provider, remoteId);
    return true;
  }

  const download = req.query.dl === '1';
  const name = typeof req.query.name === 'string' ? req.query.name : undefined;
  const url = await presignManagedDownload(
    fsid,
    download ? { downloadName: name ?? meta.name } : {},
  );
  if (!url) throw new HttpError(404, 'File not found');
  if (req.method === 'GET') void touchManaged(fsid).catch(() => {});
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(302, url);
  return true;
}

async function serveMedia(req: Request, res: Response, fsid: string): Promise<void> {
  // Fast cache (S3-compatible bucket): if a complete copy exists, send the
  // browser straight to a short-lived presigned URL on the bucket's CDN.
  if (storage.storageEnabled) {
    const cached = await storage.isCached(fsid).catch(() => false);
    if (cached) {
      const download = req.query.dl === '1';
      const name = typeof req.query.name === 'string' ? req.query.name : undefined;
      const url = await storage.presignMedia(
        fsid,
        download ? { downloadName: name ?? `night_stream-${fsid}` } : {},
      );
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, url);
      return;
    }
    // First play: copy video/audio in the background so the next play is instant.
    // Images/documents only cache when someone presses the cache button.
    if (cfg.autoCache && req.method === 'GET' && req.query.dl !== '1' && canStartCopy(fsid)) {
      const name = typeof req.query.name === 'string' ? req.query.name : undefined;
      const kind = provider.kindOf?.(fsid) ?? kindFor(name ?? '');
      if (kind === 'video' || kind === 'audio') startCopy(provider, fsid, name);
    }
  }
  await streamMedia(req, res, provider, fsid);
}

app.get('/api/stream/:fsid', async (req, res) => {
  const fsid = String(req.params.fsid ?? '');
  if (!isValidFsid(fsid)) {
    res.status(400).json({ error: 'Invalid file id' });
    return;
  }
  if (await serveManagedMedia(req, res, fsid)) return;
  if (!isStreamable(fsid)) {
    res.status(404).json({ error: 'File not found' });
    return;
  }
  await serveMedia(req, res, fsid);
});

app.head('/api/stream/:fsid', async (req, res) => {
  const fsid = String(req.params.fsid ?? '');
  if (!isValidFsid(fsid)) {
    res.status(400).end();
    return;
  }
  if (await serveManagedMedia(req, res, fsid)) return;
  if (!isStreamable(fsid)) {
    res.status(404).end();
    return;
  }
  await serveMedia(req, res, fsid);
});

app.get('/api/hls', async (req, res) => {
  const remotePath = resolveRemotePath(req.query.p);

  const quality = typeof req.query.q === 'string' ? req.query.q.slice(0, 4) : cfg.hlsQuality;
  try {
    const playlist = await provider.hls(remotePath, quality);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Content-Security-Policy', 'sandbox');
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
  const p = canonicalPath(_req.path);
  if (p === '/api' || p.startsWith('/api/')) {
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
  let status = error instanceof HttpError ? error.status : 500;
  let message = describeError(error);

  if (error instanceof multer.MulterError) {
    status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    message =
      error.code === 'LIMIT_FILE_SIZE'
        ? `File is too large. The limit is ${cfg.uploadMaxMB} MB per file.`
        : `Upload failed: ${error.message}`;
  } else if (error instanceof SyntaxError && 'body' in error) {
    status = 400;
    message = 'Invalid JSON body';
  }

  if (status >= 500) {
    console.error('[error]', redact(util.inspect(error, { depth: 4 })));
    // Keep upstream/TeraBox details in the server log, not in the response.
    if (cfg.production) message = 'Internal server error';
  }
  if (res.headersSent) {
    res.end();
    return;
  }
  res.status(status).json({ error: redact(message).slice(0, 500) });
});

const server = app.listen(cfg.port, cfg.host, () => {
  console.log(`Night_stream listening on http://${cfg.host}:${cfg.port} (${provider.name} provider)`);
  if (cfg.mock) console.log('Mock mode: run `npm run fixtures` if videos fail to load.');
  if (managedEnabled) {
    if (provider.uploadFromSource) startManagedSweeper(provider);
    else console.warn('[managed] staging is configured, but this provider cannot upload to TeraBox');
  }
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    console.log(`[shutdown] ${signal}`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';
import type { Provider } from './provider.js';
import { isAllowedMediaUrl, redact } from './security.js';
import { fetchMedia, mediaHeaders } from './stream.js';
import * as storage from './storage.js';

/** 8 MB parts: small enough to buffer in RAM and retry, big enough to be efficient. */
const PART_SIZE = 8 * 1024 * 1024;
const MAX_PART_ATTEMPTS = 3;
const HEADER_TIMEOUT_MS = 30_000;
/** Parallel background copies are capped so a burst of plays cannot exhaust RAM/bandwidth. */
export const MAX_CONCURRENT_COPIES = 2;
const JOB_RETENTION_MS = 60 * 60 * 1000;
const MAX_FINISHED_JOBS = 200;

const MIME_BY_EXT: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  ts: 'video/mp2t',
  m2ts: 'video/mp2t',
  flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
  ogv: 'video/ogg',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

export function mimeFor(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return undefined;
  return MIME_BY_EXT[name.slice(dot + 1).toLowerCase()];
}

export type CacheState = 'none' | 'copying' | 'paused' | 'cached' | 'error';

export interface CacheStatus {
  fsid: string;
  enabled: boolean;
  status: CacheState;
  bytes: number;
  total: number;
  percent: number;
  error?: string;
}

interface Job {
  fsid: string;
  name?: string;
  status: 'copying' | 'done' | 'error';
  bytes: number;
  total: number;
  startedAt: number;
  updatedAt: number;
  error?: string;
}

const jobs = new Map<string, Job>();
const pending = new Map<string, Promise<void>>();
/** Serializes copies that target the same content key (identical files, different fs_ids). */
const contentQueues = new Map<string, Promise<void>>();

function toStatus(job: Job): CacheStatus {
  return {
    fsid: job.fsid,
    enabled: true,
    status: job.status === 'done' ? 'cached' : job.status,
    bytes: job.bytes,
    total: job.total,
    percent: job.total > 0 ? Math.min(100, Math.round((job.bytes / job.total) * 1000) / 10) : 0,
    error: job.error,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SourceInfo {
  size: number;
  contentType: string;
}

/** Learn the file size and a sensible Content-Type before uploading. */
async function probeSource(provider: Provider, fsid: string, name?: string): Promise<SourceInfo> {
  if (provider.localFile) {
    const file = provider.localFile(fsid);
    if (!file) throw new Error('File not found');
    const stat = await fs.promises.stat(file);
    return {
      size: stat.size,
      contentType:
        safeStoredContentType(mimeFor(name)) ??
        safeStoredContentType(mimeFor(path.basename(file))) ??
        'application/octet-stream',
    };
  }

  const url = await provider.dlink(fsid);
  if (!isAllowedMediaUrl(url)) throw new Error('TeraBox returned an unexpected download host');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEADER_TIMEOUT_MS);
  try {
    const res = await fetchMedia(url, {
      headers: (hopUrl) => mediaHeaders(hopUrl, { range: 'bytes=0-0' }),
      signal: controller.signal,
    });
    await res.body?.cancel().catch(() => {});
    if (!isAllowedMediaUrl(res.url)) throw new Error('TeraBox redirected to an unexpected host');
    if (!res.ok && res.status !== 206) throw new Error(`TeraBox CDN returned ${res.status}`);

    const range = res.headers.get('content-range');
    const totalFromRange = range ? Number(range.split('/').pop()) : 0;
    const size = Number.isFinite(totalFromRange) && totalFromRange > 0
      ? totalFromRange
      : Number(res.headers.get('content-length')) || 0;
    if (!size) throw new Error('Could not determine the file size');

    const upstreamType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const contentType =
      safeStoredContentType(mimeFor(name)) ??
      safeStoredContentType(upstreamType) ??
      'application/octet-stream';
    return { size, contentType };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Only store media content types in the bucket. Anything else (HTML, SVG,
 * PDF, unknown upstream types) is cached as octet-stream so a presigned URL
 * can never render an executable document on the storage origin.
 */
export function safeStoredContentType(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const type = value.split(';')[0].trim().toLowerCase();
  if (/^(video|audio)\/[\w.+-]+$/.test(type)) return type;
  if (/^image\/(png|jpe?g|gif|webp|bmp|avif|heic)$/.test(type)) return type;
  return undefined;
}

/** Download one byte range, retrying with a fresh link on failure. */
async function downloadRange(
  provider: Provider,
  fsid: string,
  start: number,
  end: number,
  onBytes: (received: number) => void,
): Promise<Buffer> {
  const expected = end - start + 1;

  if (provider.localFile) {
    const file = provider.localFile(fsid);
    if (!file) throw new Error('File not found');
    const handle = await fs.promises.open(file, 'r');
    try {
      const buffer = Buffer.allocUnsafe(expected);
      const { bytesRead } = await handle.read(buffer, 0, expected, start);
      onBytes(bytesRead);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_PART_ATTEMPTS; attempt += 1) {
    try {
      if (attempt > 0) provider.forgetDlink(fsid);
      const url = await provider.dlink(fsid);
      if (!isAllowedMediaUrl(url)) throw new Error('TeraBox returned an unexpected download host');

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, HEADER_TIMEOUT_MS);

      let res: globalThis.Response;
      try {
        res = await fetchMedia(url, {
          headers: (hopUrl) => mediaHeaders(hopUrl, { range: `bytes=${start}-${end}` }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      void timedOut;

      if (!isAllowedMediaUrl(res.url)) {
        await res.body?.cancel().catch(() => {});
        throw new Error('TeraBox redirected to an unexpected host');
      }
      if (res.status === 200 && start > 0) {
        await res.body?.cancel().catch(() => {});
        throw new Error('TeraBox ignored the Range header');
      }
      if (!res.ok && res.status !== 206) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`TeraBox CDN returned ${res.status}`);
      }
      if (!res.body) throw new Error('TeraBox returned an empty body');

      const chunks: Buffer[] = [];
      let received = 0;
      const reader = res.body.getReader();
      try {
        while (received < expected) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const slice =
            received + value.byteLength > expected
              ? Buffer.from(value.subarray(0, expected - received))
              : Buffer.from(value);
          chunks.push(slice);
          received += slice.byteLength;
          onBytes(received);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }

      if (received < expected) throw new Error(`Short read from TeraBox (${received}/${expected} bytes)`);
      return Buffer.concat(chunks, received);
    } catch (error) {
      lastError = error;
      if (attempt < MAX_PART_ATTEMPTS - 1) await sleep(750 * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Could not download the file');
}

async function attachExisting(
  fsid: string,
  md5: string | undefined,
  targetKey: string,
  job: Job,
): Promise<boolean> {
  if (!(await storage.hasObject(targetKey))) return false;
  const size = await storage.objectSize(targetKey).catch(() => null);
  if (!size || size <= 0) return false;
  if (md5) {
    await storage.putIndex(fsid, { key: targetKey, md5, size }).catch(() => {});
  }
  storage.markCached(fsid);
  job.status = 'done';
  job.total = size;
  job.bytes = size;
  job.error = undefined;
  job.updatedAt = Date.now();
  return true;
}

async function runCopy(provider: Provider, fsid: string, name: string | undefined, job: Job): Promise<void> {
  try {
    // Already cached (e.g. uploaded directly to B2, or a previous process
    // finished): never copy the same fs_id twice.
    if (await storage.isCached(fsid)) {
      job.status = 'done';
      job.bytes = job.total;
      job.error = undefined;
      job.updatedAt = Date.now();
      return;
    }

    // Content-addressed key when TeraBox gave us the md5: identical files under
    // different fs_ids share one bucket object instead of storing copies.
    const rawMd5 = provider.contentHash?.(fsid);
    const md5 =
      typeof rawMd5 === 'string' && /^[a-f0-9]{32}$/i.test(rawMd5) ? rawMd5.toLowerCase() : undefined;
    const targetKey = md5 ? storage.contentKey(md5) : storage.objectKey(fsid);

    if (await attachExisting(fsid, md5, targetKey, job)) return;

    // Serialize copies that resolve to the same object key so two identical
    // files played at the same time cannot run duplicate uploads.
    const previous = contentQueues.get(targetKey) ?? Promise.resolve();
    let unlock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const tail = previous.then(() => gate);
    contentQueues.set(targetKey, tail);
    await previous;

    try {
      if (await attachExisting(fsid, md5, targetKey, job)) return;

      const info = await probeSource(provider, fsid, name);
      job.total = info.size;
      job.updatedAt = Date.now();

      let state = await storage.getUploadState(fsid);
      if (state && (state.key !== targetKey || state.size !== info.size)) {
        await storage.abortUpload(state.key, state.uploadId);
        await storage.deleteUploadState(fsid);
        state = null;
      }

      let restarted = false;
      for (;;) {
        try {
          if (!state) {
            const uploadId = await storage.beginUpload(targetKey, info.contentType);
            state = {
              key: targetKey,
              md5,
              uploadId,
              size: info.size,
              partSize: PART_SIZE,
              contentType: info.contentType,
              parts: [],
            };
            await storage.putUploadState(fsid, state);
          }

          const active: storage.UploadState = state;
          const completed = active.parts.length;
          const totalParts = Math.max(1, Math.ceil(info.size / active.partSize));
          job.bytes = Math.min(info.size, completed * active.partSize);

          for (let partNumber = completed + 1; partNumber <= totalParts; partNumber += 1) {
            const start = (partNumber - 1) * active.partSize;
            const end = Math.min(info.size, start + active.partSize) - 1;
            const body = await downloadRange(provider, fsid, start, end, (received) => {
              job.bytes = Math.min(info.size, start + received);
              job.updatedAt = Date.now();
            });

            const etag = await storage.uploadPart(active.key, active.uploadId, partNumber, body);
            active.parts.push({ PartNumber: partNumber, ETag: etag });
            await storage.putUploadState(fsid, active);
            job.bytes = Math.min(info.size, end + 1);
            job.updatedAt = Date.now();
          }

          await storage.completeUpload(active.key, active.uploadId, active.parts);
          if (md5) {
            await storage.putIndex(fsid, { key: active.key, md5, size: info.size });
          }
          await storage.deleteUploadState(fsid);
          storage.markCached(fsid);
          if (cfg.cacheMaxBytes > 0) {
            await storage.enforceCap(active.key, cfg.cacheMaxBytes).catch(() => []);
          }
          job.status = 'done';
          job.bytes = info.size;
          job.error = undefined;
          job.updatedAt = Date.now();
          return;
        } catch (error) {
          if (!restarted && storage.isNoSuchUpload(error)) {
            restarted = true;
            await storage.deleteUploadState(fsid);
            state = null;
            continue;
          }
          throw error;
        }
      }
    } finally {
      unlock();
      if (contentQueues.get(targetKey) === tail) contentQueues.delete(targetKey);
    }
  } catch (error) {
    job.status = 'error';
    job.error = redact(error instanceof Error ? error.message : 'Copy failed').slice(0, 300);
    job.updatedAt = Date.now();
  }
}

function pruneJobs(): void {
  const now = Date.now();
  for (const [fsid, job] of jobs) {
    if (!pending.has(fsid) && now - job.updatedAt > JOB_RETENTION_MS) jobs.delete(fsid);
  }
  if (jobs.size <= MAX_FINISHED_JOBS) return;
  const finished = [...jobs.entries()]
    .filter(([fsid, job]) => !pending.has(fsid) && job.status !== 'copying')
    .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  for (const [fsid] of finished.slice(0, jobs.size - MAX_FINISHED_JOBS)) jobs.delete(fsid);
}

/** Whether startCopy would actually begin a new job (already pending, or under the cap). */
export function canStartCopy(fsid: string): boolean {
  if (!storage.storageEnabled) return false;
  if (pending.has(fsid)) return true;
  return pending.size < MAX_CONCURRENT_COPIES;
}

/** Start (or resume) copying a file into the fast cache. Returns immediately. */
export function startCopy(provider: Provider, fsid: string, name?: string): CacheStatus | null {
  if (!storage.storageEnabled) return null;
  const existing = jobs.get(fsid);
  if (pending.has(fsid) && existing) return toStatus(existing);
  if (pending.size >= MAX_CONCURRENT_COPIES) return existing ? toStatus(existing) : null;
  pruneJobs();

  const job: Job = {
    fsid,
    name,
    status: 'copying',
    bytes: existing?.status === 'error' ? existing.bytes : 0,
    total: existing?.total ?? 0,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  jobs.set(fsid, job);

  const task = runCopy(provider, fsid, name, job).finally(() => {
    pending.delete(fsid);
  });
  pending.set(fsid, task);
  return toStatus(job);
}

/** Wait for the background copy of a file to settle. */
export async function waitForCopy(fsid: string): Promise<void> {
  await pending.get(fsid);
}

export function getJob(fsid: string): Job | undefined {
  return jobs.get(fsid);
}

/** Current cache status, checking storage for jobs this process does not know about. */
export async function getStatus(provider: Provider, fsid: string): Promise<CacheStatus> {
  if (!storage.storageEnabled) {
    return { fsid, enabled: false, status: 'none', bytes: 0, total: 0, percent: 0 };
  }

  const job = jobs.get(fsid);
  if (job && job.status !== 'done') return toStatus(job);

  const cached = await storage.isCached(fsid);
  if (job?.status === 'done' && cached) {
    const total = job.total;
    return { fsid, enabled: true, status: 'cached', bytes: total, total, percent: 100 };
  }
  if (cached) {
    return { fsid, enabled: true, status: 'cached', bytes: 0, total: 0, percent: 100 };
  }

  const paused = await storage.getUploadState(fsid).catch(() => null);
  if (paused) {
    const bytes = Math.min(paused.size, paused.parts.length * paused.partSize);
    return {
      fsid,
      enabled: true,
      status: 'paused',
      bytes,
      total: paused.size,
      percent: paused.size > 0 ? Math.round((bytes / paused.size) * 1000) / 10 : 0,
    };
  }

  return { fsid, enabled: true, status: 'none', bytes: 0, total: 0, percent: 0 };
}

/** Remove a completed copy (refuses while a copy is still running). */
export async function removeCached(fsid: string): Promise<{ removed: boolean; reason?: string }> {
  if (!storage.storageEnabled) return { removed: false, reason: 'disabled' };
  if (pending.has(fsid)) return { removed: false, reason: 'copy in progress' };
  await storage.deleteUploadState(fsid);
  const removed = await storage.deleteCached(fsid).catch(() => false);
  if (!removed) return { removed: false, reason: 'not cached' };
  jobs.delete(fsid);
  return { removed: true };
}

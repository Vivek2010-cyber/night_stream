import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { cfg } from './config.js';
import { TtlCache } from './cache.js';

export interface StoredPart {
  PartNumber: number;
  ETag: string;
}

/** Resumable state for a multipart copy, stored in the bucket next to the data. */
export interface UploadState {
  key: string;
  uploadId: string;
  size: number;
  partSize: number;
  contentType: string;
  parts: StoredPart[];
  /** Content hash when the provider gave us one (canonical object key). */
  md5?: string;
}

/** Pointer from an fs_id to a content-addressed object shared by duplicates. */
export interface CacheIndex {
  key: string;
  md5: string;
  size: number;
}

const MD5_RE = /^[a-f0-9]{32}$/i;

/** True when all S3_* variables are set; the fast cache is optional. */
export const storageEnabled = Boolean(
  cfg.storage.endpoint && cfg.storage.bucket && cfg.storage.keyId && cfg.storage.appKey,
);

let client: S3Client | null = null;

function s3(): S3Client {
  if (!client) {
    client = new S3Client({
      region: cfg.storage.region,
      endpoint: cfg.storage.endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: cfg.storage.keyId, secretAccessKey: cfg.storage.appKey },
      // B2 rejects the extra CRC32 checksum headers newer SDKs add by default.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }
  return client;
}

const bucket = (): string => cfg.storage.bucket;

/** Direct per-file key (legacy objects and uploads without a content hash). */
export function objectKey(fsid: string): string {
  return `${cfg.storage.prefix}${fsid}`;
}

/** Content-addressed key so identical files under different fs_ids share one object. */
export function contentKey(md5: string): string {
  return `${cfg.storage.prefix}_content/${md5}`;
}

function indexKey(fsid: string): string {
  return `${cfg.storage.prefix}_index/${fsid}.json`;
}

function stateKey(fsid: string): string {
  return `${cfg.storage.prefix}_state/${fsid}.json`;
}

function httpStatus(error: unknown): number {
  return Number((error as any)?.$metadata?.httpStatusCode) || 0;
}

function isNotFound(error: unknown): boolean {
  const name = (error as any)?.name;
  return httpStatus(error) === 404 || name === 'NotFound' || name === 'NoSuchKey';
}

export function isNoSuchUpload(error: unknown): boolean {
  const name = (error as any)?.name;
  return name === 'NoSuchUpload' || (name === 'NotFound' && httpStatus(error) === 404);
}

/** Non-secret snapshot of the fast-cache configuration visible to this process. */
export function storageConfigState(): Record<string, unknown> {
  return {
    enabled: storageEnabled,
    vars: {
      S3_ENDPOINT: Boolean(cfg.storage.endpoint),
      S3_REGION: Boolean(cfg.storage.region),
      S3_BUCKET: Boolean(cfg.storage.bucket),
      S3_KEY_ID: Boolean(cfg.storage.keyId),
      S3_APP_KEY: Boolean(cfg.storage.appKey),
    },
  };
}

/** Try a tiny list request against the bucket to verify credentials and reachability. */
export async function checkStorage(): Promise<Record<string, unknown>> {
  if (!storageEnabled) return { ok: false, error: 'Fast cache is not configured' };
  try {
    const res = await s3().send(
      new ListObjectsV2Command({ Bucket: bucket(), Prefix: cfg.storage.prefix, MaxKeys: 5 }),
    );
    return { ok: true, objectsUnderPrefix: res.KeyCount ?? 0 };
  } catch (error) {
    // Keep provider/bucket details in server logs only; the HTTP response gets a status/code.
    const status = httpStatus(error) || undefined;
    const code = (error as any)?.name;
    console.warn('[storage] bucket check failed', { status, code });
    return { ok: false, status, code };
  }
}

const cachedFlags = new TtlCache<string, boolean>(20_000, 20_000);
const keyCache = new TtlCache<string, string>(10 * 60_000, 20_000);
const CACHED_TTL_MS = 10 * 60_000;
const MISS_TTL_MS = 20_000;

export function markCached(fsid: string): void {
  cachedFlags.set(fsid, true, CACHED_TTL_MS);
}

export function markMissing(fsid: string): void {
  cachedFlags.set(fsid, false, MISS_TTL_MS);
  keyCache.delete(fsid);
}

async function headExists(key: string): Promise<boolean> {
  try {
    await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** Whether an exact object key exists (used for content-addressed dedupe). */
export async function hasObject(key: string): Promise<boolean> {
  if (!storageEnabled) return false;
  return headExists(key).catch(() => false);
}

/** Size of an exact object key, or null if it is missing. */
export async function objectSize(key: string): Promise<number | null> {
  if (!storageEnabled) return null;
  try {
    const res = await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return typeof res.ContentLength === 'number' ? res.ContentLength : null;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

async function getIndex(fsid: string): Promise<CacheIndex | null> {
  try {
    const res = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: indexKey(fsid) }));
    const text = await res.Body!.transformToString();
    const parsed = JSON.parse(text) as CacheIndex;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.md5 !== 'string' || !MD5_RE.test(parsed.md5)) return null;
    const md5 = parsed.md5.toLowerCase();
    if (parsed.key !== contentKey(md5)) return null;
    if (!Number.isSafeInteger(parsed.size) || parsed.size <= 0) return null;
    return { key: parsed.key, md5, size: parsed.size };
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

export async function putIndex(fsid: string, index: CacheIndex): Promise<void> {
  if (!MD5_RE.test(index.md5)) throw new Error('Invalid content hash');
  await s3().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: indexKey(fsid),
      Body: JSON.stringify({ key: index.key, md5: index.md5.toLowerCase(), size: index.size }),
      ContentType: 'application/json',
    }),
  );
}

async function deleteIndex(fsid: string): Promise<void> {
  try {
    await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: indexKey(fsid) }));
  } catch {
    /* best effort */
  }
}

/** Resolve the object that backs an fs_id: direct upload first, then content index. */
async function cachedKey(fsid: string): Promise<string | null> {
  if (!storageEnabled) return null;
  const known = keyCache.get(fsid);
  if (known) return known;
  try {
    const direct = objectKey(fsid);
    if (await headExists(direct)) {
      keyCache.set(fsid, direct);
      return direct;
    }
    const index = await getIndex(fsid);
    if (index && (await headExists(index.key))) {
      keyCache.set(fsid, index.key);
      return index.key;
    }
    return null;
  } catch {
    // Network/auth trouble: do not claim it is cached or missing.
    return null;
  }
}

/** Whether a complete copy of this file is in the bucket. */
export async function isCached(fsid: string): Promise<boolean> {
  if (!storageEnabled) return false;
  const known = cachedFlags.get(fsid);
  if (known !== undefined) return known;

  try {
    const key = await cachedKey(fsid);
    const found = key !== null;
    cachedFlags.set(fsid, found, found ? CACHED_TTL_MS : MISS_TTL_MS);
    return found;
  } catch {
    return false;
  }
}

/** Short-lived direct download URL the browser can use without going through us. */
export async function presignMedia(fsid: string, opts: { downloadName?: string } = {}): Promise<string> {
  const key = (await cachedKey(fsid)) ?? objectKey(fsid);
  const input: Record<string, unknown> = { Bucket: bucket(), Key: key };
  if (opts.downloadName) {
    const safe = opts.downloadName.replace(/[\r\n"\\]/g, '').slice(0, 180) || `night_stream-${fsid}`;
    input.ResponseContentDisposition = `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`;
  }
  return getSignedUrl(s3(), new GetObjectCommand(input as any), { expiresIn: 6 * 60 * 60 });
}

// ------------------------------------------------------------------ multipart
export async function beginUpload(key: string, contentType: string): Promise<string> {
  const res = await s3().send(
    new CreateMultipartUploadCommand({ Bucket: bucket(), Key: key, ContentType: contentType }),
  );
  if (!res.UploadId) throw new Error('Storage did not return an upload id');
  return res.UploadId;
}

export async function uploadPart(
  key: string,
  uploadId: string,
  partNumber: number,
  body: Buffer,
): Promise<string> {
  const res = await s3().send(
    new UploadPartCommand({
      Bucket: bucket(),
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
      Body: body,
      ContentLength: body.length,
    }),
  );
  if (!res.ETag) throw new Error(`Storage did not return an ETag for part ${partNumber}`);
  return res.ETag;
}

export async function completeUpload(key: string, uploadId: string, parts: StoredPart[]): Promise<void> {
  await s3().send(
    new CompleteMultipartUploadCommand({
      Bucket: bucket(),
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: parts },
    }),
  );
}

export async function abortUpload(key: string, uploadId: string): Promise<void> {
  try {
    await s3().send(
      new AbortMultipartUploadCommand({ Bucket: bucket(), Key: key, UploadId: uploadId }),
    );
  } catch {
    /* already gone */
  }
}

/** True if any other index entry still points at this content key. */
async function indexReferences(key: string): Promise<boolean> {
  let token: string | undefined;
  do {
    const res = await s3().send(
      new ListObjectsV2Command({
        Bucket: bucket(),
        Prefix: `${cfg.storage.prefix}_index/`,
        ContinuationToken: token,
        MaxKeys: 1000,
      }),
    );
    for (const obj of res.Contents ?? []) {
      if (!obj.Key) continue;
      try {
        const r = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: obj.Key }));
        const parsed = JSON.parse(await r.Body!.transformToString()) as CacheIndex;
        if (parsed?.key === key) return true;
      } catch {
        /* stale/broken index: ignore */
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return false;
}

export async function deleteCached(fsid: string): Promise<boolean> {
  let removed = false;
  const direct = objectKey(fsid);
  if (await headExists(direct)) {
    await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: direct }));
    removed = true;
  }
  const index = await getIndex(fsid).catch(() => null);
  if (index) {
    await deleteIndex(fsid);
    removed = true;
    // Content-addressed objects may be shared by duplicate fs_ids.
    if (!(await indexReferences(index.key))) {
      await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: index.key }));
    }
  }
  markMissing(fsid);
  return removed;
}

// ----------------------------------------------------------------- job state
export async function getUploadState(fsid: string): Promise<UploadState | null> {
  try {
    const res = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: stateKey(fsid) }));
    const text = await res.Body!.transformToString();
    const parsed = JSON.parse(text) as UploadState;
    if (!isValidUploadState(parsed, fsid)) return null;
    return parsed;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** Stored state is data from the bucket; validate it before trusting numbers/ids. */
function isValidUploadState(value: unknown, fsid: string): value is UploadState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Partial<UploadState>;
  if (typeof state.uploadId !== 'string' || !state.uploadId || state.uploadId.length > 1024) return false;
  if (typeof state.key !== 'string' || state.key.length > 1024) return false;
  const md5 =
    typeof state.md5 === 'string' && MD5_RE.test(state.md5) ? state.md5.toLowerCase() : undefined;
  const direct = state.key === objectKey(fsid);
  const canonical = md5 !== undefined && state.key === contentKey(md5);
  if (!direct && !canonical) return false;
  if (md5 === undefined && state.md5 !== undefined) return false;
  if (typeof state.size !== 'number' || !Number.isSafeInteger(state.size) || state.size <= 0) return false;
  if (
    typeof state.partSize !== 'number' ||
    !Number.isSafeInteger(state.partSize) ||
    state.partSize <= 0 ||
    state.partSize > 64 * 1024 * 1024
  ) {
    return false;
  }
  if (state.contentType !== undefined && (typeof state.contentType !== 'string' || state.contentType.length > 200)) {
    return false;
  }
  if (!Array.isArray(state.parts) || state.parts.length > 100_000) return false;
  return state.parts.every(
    (part) =>
      part &&
      typeof part === 'object' &&
      Number.isSafeInteger(part.PartNumber) &&
      part.PartNumber >= 1 &&
      part.PartNumber <= 100_000 &&
      typeof part.ETag === 'string' &&
      part.ETag.length > 0 &&
      part.ETag.length <= 200,
  );
}

export async function putUploadState(fsid: string, state: UploadState): Promise<void> {
  await s3().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: stateKey(fsid),
      Body: JSON.stringify(state),
      ContentType: 'application/json',
    }),
  );
}

export async function deleteUploadState(fsid: string): Promise<void> {
  try {
    await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: stateKey(fsid) }));
  } catch {
    /* best effort */
  }
}

// ------------------------------------------------------------------ eviction
export async function listCached(): Promise<Array<{ key: string; size: number; lastModified?: Date }>> {
  const out: Array<{ key: string; size: number; lastModified?: Date }> = [];
  let token: string | undefined;
  do {
    const res = await s3().send(
      new ListObjectsV2Command({
        Bucket: bucket(),
        Prefix: cfg.storage.prefix,
        ContinuationToken: token,
        MaxKeys: 1000,
      }),
    );
    for (const obj of res.Contents ?? []) {
      if (!obj.Key) continue;
      if (
        obj.Key.startsWith(`${cfg.storage.prefix}_state/`) ||
        obj.Key.startsWith(`${cfg.storage.prefix}_index/`)
      ) {
        continue;
      }
      out.push({ key: obj.Key, size: obj.Size ?? 0, lastModified: obj.LastModified });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return out;
}

/** Delete oldest cached files until the bucket is back under maxBytes, sparing keepKey. */
export async function enforceCap(keepKey: string, maxBytes: number): Promise<string[]> {
  if (maxBytes <= 0) return [];
  const items = await listCached();
  let total = items.reduce((sum, item) => sum + item.size, 0);
  if (total <= maxBytes) return [];

  const victims = items
    .filter((item) => item.key !== keepKey)
    .sort((a, b) => (a.lastModified?.getTime() ?? 0) - (b.lastModified?.getTime() ?? 0));

  const removed: string[] = [];
  for (const victim of victims) {
    if (total <= maxBytes) break;
    await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: victim.key }));
    if (
      victim.key.startsWith(cfg.storage.prefix) &&
      !victim.key.startsWith(`${cfg.storage.prefix}_content/`)
    ) {
      markMissing(victim.key.slice(cfg.storage.prefix.length));
    }
    total -= victim.size;
    removed.push(victim.key);
  }
  return removed;
}

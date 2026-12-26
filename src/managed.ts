import crypto from 'node:crypto';
import path from 'node:path';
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
import { mimeFor, safeStoredContentType } from './mirror.js';
import type { Kind, MediaItem, Provider, UploadSource } from './provider.js';
import { redact } from './security.js';
import { storageEnabled } from './storage.js';
import { joinPath, kindFor, normalizeDir } from './terabox.js';

export type ManagedTier = 'b2' | 's3';
export type ManagedStatus = 'uploading' | 'active' | 'moving' | 'moved';

export interface ManagedMeta {
  version: 1;
  id: string;
  tier: ManagedTier;
  /** Object key in the tier bucket. */
  key: string;
  /** Visible file name (sanitised). */
  name: string;
  /** Remote TeraBox folder the file belongs to. */
  dir: string;
  /** Visible library path. */
  path: string;
  size: number;
  kind: Kind;
  contentType: string;
  uploader: string;
  uploadedAt: number;
  lastAccessAt: number;
  /** Small B2 files stay in B2 permanently; hot/staged files move after idle. */
  permanent: boolean;
  status: ManagedStatus;
  uploadId?: string;
  partSize?: number;
  moveStartedAt?: number;
  nextAttemptAt?: number;
  lastError?: string;
  /** After a verified TeraBox upload: where TeraBox actually stored the file. */
  remotePath?: string;
  remoteId?: string;
  /** True once the source B2/S3 object is gone. */
  sourceDeleted?: boolean;
}

export interface UploadedPart {
  PartNumber: number;
  ETag: string;
}

export type UploadRoute = ManagedTier | 'terabox' | 'unavailable';

export type UploadPlan =
  | { mode: 'terabox'; name: string }
  | {
      mode: ManagedTier;
      tier: ManagedTier;
      id: string;
      partSize: number;
      dir: string;
      name: string;
    }
  | { mode: 'unavailable'; error: string };

export interface SweepOptions {
  now?: number;
  /** Minimum idle time for capacity-pressure eviction (default: 1 hour). */
  pressureIdleMs?: number;
  /** Allow tests to skip waiting during the post-upload grace period. */
  skipGraceWait?: boolean;
}

export interface SweepResult {
  moved: Array<{ id: string; path: string; teraboxId?: string }>;
  failed: Array<{ id: string; error: string }>;
  abortedUploads: string[];
}

const B2_OBJECT_PREFIX = 'hot/';
const B2_META_PREFIX = 'hot-meta/';
const S3_OBJECT_PREFIX = 'staging/';
const S3_META_PREFIX = 'staging-meta/';

export const MANAGED_PART_SIZE = 8 * 1024 * 1024;
const MAX_PARTS = 10_000;
const PRESIGN_PART_TTL_SECONDS = 15 * 60;
const PRESIGN_GET_TTL_SECONDS = 6 * 60 * 60;
const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;
const STALE_MOVE_MS = 2 * 60 * 60 * 1000;
const ERROR_RETRY_MS = 60 * 60 * 1000;
const GRACE_WAIT_MS = 2 * 60 * 1000;
const MAX_GRACE_WAIT_MS = 5 * 60 * 1000;
const READ_ATTEMPTS = 3;

const KIND_VALUES = new Set<Kind>(['folder', 'video', 'audio', 'image', 'doc', 'other']);
const STATUS_VALUES = new Set<ManagedStatus>(['uploading', 'active', 'moving', 'moved']);
const ID_RE = /^\d{1,20}$/;

type S3ClientOptions = NonNullable<ConstructorParameters<typeof S3Client>[0]>;

function clientOptions(endpoint: string, region: string, keyId: string, appKey: string): S3ClientOptions {
  return {
    region,
    endpoint,
    // Path-style keeps presigned URLs on the configured endpoint origin, which
    // also matches the CSP/connect-src allowlist for browser uploads.
    forcePathStyle: true,
    credentials: { accessKeyId: keyId, secretAccessKey: appKey },
    // B2 rejects the extra CRC32 checksum headers newer SDKs add by default.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  };
}

let b2ClientInstance: S3Client | null = null;
let s3ClientInstance: S3Client | null = null;

/** B2 hot tier reuses the existing S3_* Backblaze B2 bucket/credentials. */
export const b2ManagedEnabled = Boolean(
  storageEnabled &&
    cfg.storage.endpoint &&
    cfg.storage.bucket &&
    cfg.storage.keyId &&
    cfg.storage.appKey,
);

export const stagingEnabled = Boolean(
  cfg.staging.endpoint &&
    cfg.staging.bucket &&
    cfg.staging.keyId &&
    cfg.staging.appKey,
);

export const managedEnabled = b2ManagedEnabled || stagingEnabled;

function clientFor(tier: ManagedTier): S3Client {
  if (tier === 'b2') {
    if (!b2ManagedEnabled) throw new Error('B2 hot storage is not configured');
    if (!b2ClientInstance) {
      b2ClientInstance = new S3Client(
        clientOptions(cfg.storage.endpoint, cfg.storage.region, cfg.storage.keyId, cfg.storage.appKey),
      );
    }
    return b2ClientInstance;
  }
  if (!stagingEnabled) throw new Error('S3 staging is not configured');
  if (!s3ClientInstance) {
    s3ClientInstance = new S3Client(
      clientOptions(cfg.staging.endpoint, cfg.staging.region, cfg.staging.keyId, cfg.staging.appKey),
    );
  }
  return s3ClientInstance;
}

function bucketFor(tier: ManagedTier): string {
  return tier === 'b2' ? cfg.storage.bucket : cfg.staging.bucket;
}

function objectPrefix(tier: ManagedTier): string {
  return tier === 'b2' ? B2_OBJECT_PREFIX : S3_OBJECT_PREFIX;
}

function metaPrefix(tier: ManagedTier): string {
  return tier === 'b2' ? B2_META_PREFIX : S3_META_PREFIX;
}

function objectKey(tier: ManagedTier, id: string): string {
  return `${objectPrefix(tier)}${id}`;
}

function metaKey(tier: ManagedTier, id: string): string {
  return `${metaPrefix(tier)}${id}.json`;
}

function httpStatus(error: unknown): number {
  return Number((error as any)?.$metadata?.httpStatusCode) || 0;
}

function isNotFound(error: unknown): boolean {
  const name = (error as any)?.name;
  return httpStatus(error) === 404 || name === 'NotFound' || name === 'NoSuchKey';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** Non-secret snapshot for /api/diag/storage. */
export function managedConfigState(): Record<string, unknown> {
  return {
    enabled: managedEnabled,
    b2Hot: b2ManagedEnabled,
    s3Staging: stagingEnabled,
    thresholds: {
      smallB2MaxBytes: cfg.smallB2MaxBytes,
      hotB2MaxBytes: cfg.hotB2MaxBytes,
      idleMoveDays: cfg.idleMoveDays,
      b2PrimaryMaxBytes: cfg.b2PrimaryMaxBytes,
      b2PoolMaxBytes: cfg.b2PoolMaxBytes,
      cacheMaxBytes: cfg.cacheMaxBytes,
    },
    staging: {
      endpoint: Boolean(cfg.staging.endpoint),
      region: cfg.staging.region || null,
      bucket: Boolean(cfg.staging.bucket),
      keyId: Boolean(cfg.staging.keyId),
      appKey: Boolean(cfg.staging.appKey),
    },
  };
}

/** Pure size router (exported for tests). */
export function routeForUpload(
  size: number,
  opts: {
    b2Available: boolean;
    b2HasRoom: boolean;
    s3Available: boolean;
    smallMaxBytes: number;
    hotMaxBytes: number;
  },
): UploadRoute {
  if (!Number.isSafeInteger(size) || size <= 0) return 'unavailable';
  const b2Usable = opts.b2Available && opts.b2HasRoom;

  if (size <= opts.smallMaxBytes) {
    // Small files: B2 permanent; fall back to TeraBox if B2 is unavailable/full.
    return b2Usable ? 'b2' : 'terabox';
  }
  if (size <= opts.hotMaxBytes) {
    // Hot medium files: fast B2 first, S3 staging spill if B2 is full.
    if (b2Usable) return 'b2';
    if (opts.s3Available) return 's3';
    return 'terabox';
  }
  // Huge files always go to S3 staging; TeraBox is the slow background target.
  return opts.s3Available ? 's3' : 'unavailable';
}

// ----------------------------------------------------------------- metadata

const metas = new Map<string, ManagedMeta>();
const writeChains = new Map<string, Promise<void>>();
const missingUntil = new Map<string, number>();
const MISSING_TTL_MS = 5 * 60 * 1000;
let b2Loaded = false;
let s3Loaded = false;
let loadAttemptAt = 0;
let loadPromise: Promise<void> | null = null;
let sweeping = false;

function enqueueWrite(id: string, task: () => Promise<void>): Promise<void> {
  const previous = writeChains.get(id) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  writeChains.set(id, next);
  void next
    .finally(() => {
      if (writeChains.get(id) === next) writeChains.delete(id);
    })
    .catch(() => {});
  return next;
}

function validDir(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 1024) return false;
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return false;
  return !value.split('/').some((part) => part === '.' || part === '..');
}

function validName(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 255) return false;
  if (/[\\/\u0000-\u001f\u007f]/.test(value)) return false;
  return !value.split('/').some((part) => part === '.' || part === '..');
}

function isValidMeta(value: unknown, tier: ManagedTier, expectedId?: string): value is ManagedMeta {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Partial<ManagedMeta>;
  if (meta.version !== 1) return false;
  if (typeof meta.id !== 'string' || !ID_RE.test(meta.id) || (expectedId && meta.id !== expectedId)) return false;
  if (meta.tier !== tier) return false;
  if (meta.key !== objectKey(tier, meta.id)) return false;
  if (!validName(meta.name)) return false;
  if (!validDir(meta.dir)) return false;
  if (!validDir(meta.path) || meta.path !== joinPath(meta.dir, meta.name)) return false;
  if (typeof meta.size !== 'number' || !Number.isSafeInteger(meta.size) || meta.size <= 0) return false;
  if (typeof meta.kind !== 'string' || !KIND_VALUES.has(meta.kind as Kind)) return false;
  if (typeof meta.contentType !== 'string' || meta.contentType.length > 200) return false;
  if (typeof meta.uploader !== 'string' || meta.uploader.length > 80) return false;
  if (typeof meta.uploadedAt !== 'number' || !Number.isFinite(meta.uploadedAt)) return false;
  if (typeof meta.lastAccessAt !== 'number' || !Number.isFinite(meta.lastAccessAt)) return false;
  if (typeof meta.permanent !== 'boolean') return false;
  if (typeof meta.status !== 'string' || !STATUS_VALUES.has(meta.status as ManagedStatus)) return false;
  if (meta.remotePath !== undefined && !validDir(meta.remotePath)) return false;
  if (meta.remoteId !== undefined && (typeof meta.remoteId !== 'string' || !ID_RE.test(meta.remoteId))) {
    return false;
  }
  if (meta.sourceDeleted !== undefined && typeof meta.sourceDeleted !== 'boolean') return false;
  if (meta.status === 'uploading') {
    if (typeof meta.uploadId !== 'string' || !meta.uploadId || meta.uploadId.length > 2048) return false;
    if (typeof meta.partSize !== 'number' || !Number.isSafeInteger(meta.partSize) || meta.partSize < 5 * 1024 * 1024) {
      return false;
    }
  }
  if (meta.status === 'moved') {
    if (typeof meta.remotePath !== 'string' || !validDir(meta.remotePath)) return false;
  }
  return true;
}

async function readMeta(tier: ManagedTier, id: string): Promise<ManagedMeta | null> {
  if (tier === 'b2' && !b2ManagedEnabled) return null;
  if (tier === 's3' && !stagingEnabled) return null;
  try {
    const res = await clientFor(tier).send(
      new GetObjectCommand({ Bucket: bucketFor(tier), Key: metaKey(tier, id) }),
    );
    if (!res.Body) return null;
    const parsed: unknown = JSON.parse(await res.Body.transformToString());
    if (!isValidMeta(parsed, tier, id)) return null;
    return parsed;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

async function listMetaIds(tier: ManagedTier): Promise<string[]> {
  const ids: string[] = [];
  let token: string | undefined;
  const prefix = metaPrefix(tier);
  do {
    const res = await clientFor(tier).send(
      new ListObjectsV2Command({
        Bucket: bucketFor(tier),
        Prefix: prefix,
        ContinuationToken: token,
        MaxKeys: 1000,
      }),
    );
    for (const obj of res.Contents ?? []) {
      if (!obj.Key || !obj.Key.startsWith(prefix) || !obj.Key.endsWith('.json')) continue;
      const id = obj.Key.slice(prefix.length, -'.json'.length);
      if (ID_RE.test(id)) ids.push(id);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return ids;
}

async function loadTier(tier: ManagedTier): Promise<void> {
  if (tier === 'b2' && !b2ManagedEnabled) return;
  if (tier === 's3' && !stagingEnabled) return;
  const ids = await listMetaIds(tier);
  // Small bounded batches avoid opening hundreds of metadata requests at once.
  for (let i = 0; i < ids.length; i += 8) {
    const batch = ids.slice(i, i + 8);
    const results = await Promise.all(
      batch.map(async (id) => {
        try {
          return await readMeta(tier, id);
        } catch (error) {
          console.warn('[managed] could not load metadata', { tier, id, error: (error as Error)?.name });
          return null;
        }
      }),
    );
    for (const meta of results) {
      if (meta && !metas.has(meta.id)) {
        metas.set(meta.id, meta);
        missingUntil.delete(meta.id);
      }
    }
  }
}

/** Load managed metadata lazily; each tier is retried if its listing fails. */
export async function ensureManagedLoaded(): Promise<void> {
  const needB2 = b2ManagedEnabled && !b2Loaded;
  const needS3 = stagingEnabled && !s3Loaded;
  if (!needB2 && !needS3) return;
  if (loadPromise) {
    await loadPromise;
    return;
  }
  // Avoid hammering an unavailable bucket from every request; a retry after
  // the cooldown still recovers without a restart.
  if (loadAttemptAt && Date.now() - loadAttemptAt < 5_000) return;
  loadAttemptAt = Date.now();
  loadPromise = (async () => {
    await Promise.all([
      needB2
        ? loadTier('b2')
            .then(() => {
              b2Loaded = true;
            })
            .catch((error) => {
              console.warn('[managed] B2 metadata load failed', {
                error: redact(error instanceof Error ? error.message : String(error)).slice(0, 200),
              });
            })
        : Promise.resolve(),
      needS3
        ? loadTier('s3')
            .then(() => {
              s3Loaded = true;
            })
            .catch((error) => {
              console.warn('[managed] S3 metadata load failed', {
                error: redact(error instanceof Error ? error.message : String(error)).slice(0, 200),
              });
            })
        : Promise.resolve(),
    ]);
  })();
  try {
    await loadPromise;
  } finally {
    loadPromise = null;
  }
}

async function persistMeta(meta: ManagedMeta): Promise<void> {
  return enqueueWrite(meta.id, async () => {
    // Do not let a throttled last-access write resurrect deleted metadata.
    if (metas.get(meta.id) !== meta) return;
    await clientFor(meta.tier).send(
      new PutObjectCommand({
        Bucket: bucketFor(meta.tier),
        Key: metaKey(meta.tier, meta.id),
        Body: JSON.stringify(meta),
        ContentType: 'application/json',
      }),
    );
  });
}

async function removeMeta(meta: ManagedMeta): Promise<void> {
  await enqueueWrite(meta.id, async () => {
    try {
      await clientFor(meta.tier).send(
        new DeleteObjectCommand({ Bucket: bucketFor(meta.tier), Key: metaKey(meta.tier, meta.id) }),
      );
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    // Keep the in-memory entry if the delete failed so cleanup can retry.
    if (metas.get(meta.id) === meta) metas.delete(meta.id);
  });
}

async function deleteObject(meta: ManagedMeta): Promise<void> {
  try {
    await clientFor(meta.tier).send(
      new DeleteObjectCommand({ Bucket: bucketFor(meta.tier), Key: meta.key }),
    );
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/** Existing TeraBox-style numeric id, random 19-digit so it cannot be a small fs_id. */
function newManagedId(): string {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let candidate = `${Date.now()}${String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')}`;
    if (!ID_RE.test(candidate)) candidate = candidate.slice(-20);
    if (!metas.has(candidate) && ID_RE.test(candidate)) return candidate;
  }
  throw new Error('Could not allocate a file id');
}

function b2UsedBytes(): number {
  let used = 0;
  for (const meta of metas.values()) {
    // Count active objects, in-flight moves and multipart uploads (reserved
    // space); moved files no longer occupy the source bucket.
    if (meta.tier === 'b2' && meta.status !== 'moved') used += meta.size;
  }
  return used;
}

async function findMeta(id: string): Promise<ManagedMeta | null> {
  if (!ID_RE.test(id)) return null;
  await ensureManagedLoaded();
  const known = metas.get(id);
  if (known) return known;
  if ((missingUntil.get(id) ?? 0) > Date.now()) return null;
  // Graceful fallback if the initial listing failed or another instance wrote it.
  for (const tier of ['b2', 's3'] as const) {
    if (tier === 'b2' && !b2ManagedEnabled) continue;
    if (tier === 's3' && !stagingEnabled) continue;
    try {
      const meta = await readMeta(tier, id);
      if (meta) {
        metas.set(meta.id, meta);
        missingUntil.delete(meta.id);
        return meta;
      }
    } catch {
      /* try the other tier */
    }
  }
  // Streaming arbitrary TeraBox ids must not trigger a bucket lookup each time.
  if (missingUntil.size > 5000) missingUntil.clear();
  missingUntil.set(id, Date.now() + MISSING_TTL_MS);
  return null;
}

// ------------------------------------------------------------------ uploads

export async function createUploadPlan(input: {
  name: string;
  size: number;
  uploader: string;
  remoteDir: string;
}): Promise<UploadPlan> {
  const name = input.name;
  const size = input.size;
  if (!validName(name)) return { mode: 'unavailable', error: 'Invalid file name' };
  if (!Number.isSafeInteger(size) || size <= 0 || size > cfg.uploadMaxBytes) {
    return { mode: 'unavailable', error: `File is too large. The limit is ${cfg.uploadMaxMB} MB per file.` };
  }
  const dir = normalizeDir(input.remoteDir);
  if (!validDir(dir)) return { mode: 'unavailable', error: 'Invalid upload folder' };

  await ensureManagedLoaded();
  const used = b2UsedBytes();
  const route = routeForUpload(size, {
    b2Available: b2ManagedEnabled,
    b2HasRoom: used + size <= cfg.b2PrimaryMaxBytes,
    s3Available: stagingEnabled,
    smallMaxBytes: cfg.smallB2MaxBytes,
    hotMaxBytes: cfg.hotB2MaxBytes,
  });

  if (route === 'terabox') return { mode: 'terabox', name };
  if (route === 'unavailable') {
    return {
      mode: 'unavailable',
      error: 'Large-file staging is not configured on this server.',
    };
  }

  const tier: ManagedTier = route;
  const id = newManagedId();
  const key = objectKey(tier, id);
  const contentType = safeStoredContentType(mimeFor(name)) ?? 'application/octet-stream';

  const res = await clientFor(tier).send(
    new CreateMultipartUploadCommand({
      Bucket: bucketFor(tier),
      Key: key,
      ContentType: contentType,
    }),
  );
  if (!res.UploadId) throw new Error('Storage did not return an upload id');

  const now = Date.now();
  const meta: ManagedMeta = {
    version: 1,
    id,
    tier,
    key,
    name,
    dir,
    path: joinPath(dir, name),
    size,
    kind: kindFor(name),
    contentType,
    uploader: input.uploader,
    uploadedAt: now,
    lastAccessAt: now,
    permanent: tier === 'b2' && size <= cfg.smallB2MaxBytes,
    status: 'uploading',
    uploadId: res.UploadId,
    partSize: MANAGED_PART_SIZE,
  };
  metas.set(id, meta);
  try {
    await persistMeta(meta);
  } catch (error) {
    metas.delete(id);
    await clientFor(tier)
      .send(
        new AbortMultipartUploadCommand({
          Bucket: bucketFor(tier),
          Key: key,
          UploadId: res.UploadId,
        }),
      )
      .catch(() => {});
    throw error;
  }

  return { mode: tier, tier, id, partSize: MANAGED_PART_SIZE, dir, name };
}

export async function presignUploadPart(
  id: string,
  partNumber: number,
): Promise<{ url: string; partNumber: number }> {
  const meta = await findMeta(id);
  if (!meta) throw new Error('Upload not found');
  if (meta.status !== 'uploading' || !meta.uploadId) throw new Error('Upload is no longer active');
  if (!Number.isSafeInteger(partNumber) || partNumber < 1) throw new Error('Invalid part number');
  const partSize = meta.partSize ?? MANAGED_PART_SIZE;
  const totalParts = Math.ceil(meta.size / partSize);
  if (partNumber > totalParts || partNumber > MAX_PARTS) throw new Error('Invalid part number');
  if (partNumber < totalParts && partSize > meta.size - (partNumber - 1) * partSize) {
    throw new Error('Invalid part number');
  }

  const url = await getSignedUrl(
    clientFor(meta.tier),
    new UploadPartCommand({
      Bucket: bucketFor(meta.tier),
      Key: meta.key,
      UploadId: meta.uploadId,
      PartNumber: partNumber,
    }),
    { expiresIn: PRESIGN_PART_TTL_SECONDS },
  );
  return { url, partNumber };
}

function validParts(raw: unknown, totalParts: number): UploadedPart[] | null {
  if (!Array.isArray(raw) || raw.length !== totalParts || raw.length > MAX_PARTS) return null;
  const parts: UploadedPart[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const partNumber = Number((item as any).PartNumber);
    const etag = (item as any).ETag;
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > totalParts) return null;
    if (seen.has(partNumber)) return null;
    if (typeof etag !== 'string' || !etag || etag.length > 200 || /[\r\n\u0000]/.test(etag)) return null;
    seen.add(partNumber);
    parts.push({ PartNumber: partNumber, ETag: etag });
  }
  for (let n = 1; n <= totalParts; n += 1) {
    if (!seen.has(n)) return null;
  }
  return parts.sort((a, b) => a.PartNumber - b.PartNumber);
}

async function headSize(tier: ManagedTier, key: string): Promise<number | null> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await clientFor(tier).send(
        new HeadObjectCommand({ Bucket: bucketFor(tier), Key: key }),
      );
      return typeof res.ContentLength === 'number' ? res.ContentLength : null;
    } catch (error) {
      lastError = error;
      if (isNotFound(error) && attempt < 2) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

export async function completeManagedUpload(id: string, rawParts: unknown): Promise<ManagedMeta> {
  const meta = await findMeta(id);
  if (!meta) throw new Error('Upload not found');
  if (meta.status !== 'uploading' || !meta.uploadId) throw new Error('Upload is no longer active');

  const partSize = meta.partSize ?? MANAGED_PART_SIZE;
  const totalParts = Math.ceil(meta.size / partSize);
  const parts = validParts(rawParts, totalParts);
  if (!parts) throw new Error('Upload parts are incomplete or invalid');

  await clientFor(meta.tier).send(
    new CompleteMultipartUploadCommand({
      Bucket: bucketFor(meta.tier),
      Key: meta.key,
      UploadId: meta.uploadId,
      MultipartUpload: { Parts: parts },
    }),
  );

  try {
    const size = await headSize(meta.tier, meta.key);
    if (size !== meta.size) {
      throw new Error(`Uploaded file size mismatch (expected ${meta.size}, got ${size ?? 'unknown'})`);
    }
    const now = Date.now();
    meta.status = 'active';
    meta.uploadedAt = now;
    meta.lastAccessAt = now;
    delete meta.uploadId;
    delete meta.partSize;
    await persistMeta(meta);
    return meta;
  } catch (error) {
    // Do not leave an unverified object or metadata behind.
    await deleteObject(meta).catch(() => {});
    await removeMeta(meta).catch(() => {});
    throw error;
  }
}

export async function abortManagedUpload(id: string): Promise<boolean> {
  const meta = await findMeta(id);
  if (!meta) return false;
  if (meta.status !== 'uploading') throw new Error('Upload is already complete');
  if (meta.uploadId) {
    await clientFor(meta.tier)
      .send(
        new AbortMultipartUploadCommand({
          Bucket: bucketFor(meta.tier),
          Key: meta.key,
          UploadId: meta.uploadId,
        }),
      )
      .catch(() => {});
  }
  // Remove any completed-but-unregistered object as a safety net, then metadata.
  await deleteObject(meta).catch(() => {});
  await removeMeta(meta).catch(() => {});
  return true;
}

// ------------------------------------------------------------- serve / list

export async function getManaged(id: string): Promise<ManagedMeta | null> {
  if (!ID_RE.test(id)) return null;
  const meta = await findMeta(id);
  if (!meta || meta.status === 'uploading') return null;
  return meta;
}

/** Update last-access for idle tracking (persisted at most once per change). */
export async function touchManaged(id: string): Promise<boolean> {
  const meta = await getManaged(id);
  if (!meta) return false;
  const previous = meta.lastAccessAt;
  const now = Date.now();
  meta.lastAccessAt = now;
  // Moved aliases are no longer swept, so they need no access-time write.
  // Only write when the stored timestamp moved by a meaningful amount.
  if (meta.status !== 'moved' && now - previous > 60_000) {
    void persistMeta(meta).catch((error) => {
      console.warn('[managed] could not persist last-access', {
        id,
        error: redact(error instanceof Error ? error.message : String(error)).slice(0, 160),
      });
    });
  }
  return true;
}

export async function presignManagedDownload(
  id: string,
  opts: { downloadName?: string } = {},
): Promise<string | null> {
  const meta = await getManaged(id);
  if (!meta || meta.status === 'uploading') return null;
  // During the post-upload grace period the source object still exists; after
  // deletion a moved alias streams through TeraBox instead of a dead bucket URL.
  if (meta.status === 'moved' && meta.sourceDeleted !== false) return null;
  const input: Record<string, unknown> = {
    Bucket: bucketFor(meta.tier),
    Key: meta.key,
  };
  if (opts.downloadName) {
    const safe = opts.downloadName.replace(/[\r\n"\\]/g, '').slice(0, 180) || meta.name;
    input.ResponseContentDisposition = `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`;
  }
  return getSignedUrl(clientFor(meta.tier), new GetObjectCommand(input as any), {
    expiresIn: PRESIGN_GET_TTL_SECONDS,
  });
}

export function managedToItem(meta: ManagedMeta): MediaItem {
  return {
    id: meta.id,
    name: meta.name,
    path: meta.path,
    isDir: false,
    size: meta.size,
    mtime: Math.floor(meta.uploadedAt / 1000),
    kind: meta.kind,
  };
}

/** Merge managed B2/S3 objects (and synthetic folders) into a TeraBox listing. */
export function mergeManagedListing(base: MediaItem[], metasList: ManagedMeta[], dir: string): MediaItem[] {
  const target = normalizeDir(dir);
  const prefix = target === '/' ? '/' : `${target}/`;
  const directories = new Map<string, MediaItem>();
  const files: MediaItem[] = [];

  // A TeraBox-renamed moved alias owns the display of its original entry, so
  // hide the renamed raw item even if the caller passed an unfiltered listing.
  const hiddenRemote = new Set<string>();
  for (const meta of metasList) {
    if (meta.status === 'moved' && meta.remotePath) hiddenRemote.add(meta.remotePath);
  }
  const visibleBase = hiddenRemote.size
    ? base.filter((item) => !hiddenRemote.has(item.path))
    : base;

  for (const meta of metasList) {
    if (meta.status === 'uploading') continue;
    if (!meta.path.startsWith(prefix) || meta.path === prefix) continue;
    const rest = meta.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash < 0) {
      files.push(managedToItem(meta));
      continue;
    }
    const folderName = rest.slice(0, slash);
    if (!folderName) continue;
    const folderPath = joinPath(target, folderName);
    if (!directories.has(folderPath)) {
      directories.set(folderPath, {
        id: `managed-dir:${folderPath}`,
        name: folderName,
        path: folderPath,
        isDir: true,
        size: 0,
        mtime: 0,
        kind: 'folder',
      });
    }
  }

  // TeraBox folders win when both sources know the same folder.
  const existingDirs = new Set(
    visibleBase.filter((item) => item.isDir).map((item) => item.path.toLowerCase()),
  );
  const addedDirs = [...directories.values()].filter(
    (item) => !existingDirs.has(item.path.toLowerCase()),
  );
  const existingFiles = new Set(
    visibleBase.filter((item) => !item.isDir).map((item) => `${item.path.toLowerCase()}\u0000${item.size}`),
  );
  const addedFiles = files.filter(
    (item) => !existingFiles.has(`${item.path.toLowerCase()}\u0000${item.size}`),
  );

  return [...visibleBase, ...addedDirs, ...addedFiles].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

export async function listManagedActive(): Promise<ManagedMeta[]> {
  await ensureManagedLoaded();
  return [...metas.values()].filter((meta) => meta.status !== 'uploading');
}

/**
 * TeraBox paths that a renamed moved alias already represents. Library lists
 * and search hide those raw items so the visible name/path stays stable.
 */
export async function hiddenRemotePaths(): Promise<Set<string>> {
  await ensureManagedLoaded();
  const hidden = new Set<string>();
  for (const meta of metas.values()) {
    if (meta.status === 'moved' && meta.remotePath) hidden.add(meta.remotePath);
  }
  return hidden;
}

export async function listManagedForDir(dir: string): Promise<ManagedMeta[]> {
  const all = await listManagedActive();
  return all.filter((meta) => meta.path.startsWith(`${normalizeDir(dir) === '/' ? '' : normalizeDir(dir)}/`));
}

export async function searchManaged(term: string): Promise<MediaItem[]> {
  const query = term.trim().toLowerCase();
  if (!query) return [];
  const all = await listManagedActive();
  return all
    .filter((meta) => meta.name.toLowerCase().includes(query) || meta.path.toLowerCase().includes(query))
    .map(managedToItem);
}

// ----------------------------------------------------------------- sweeper

function remoteSource(meta: ManagedMeta): UploadSource {
  const client = clientFor(meta.tier);
  const bucket = bucketFor(meta.tier);
  let reads = 0;

  return {
    size: meta.size,
    async read(start: number, length: number): Promise<Buffer> {
      if (length <= 0) return Buffer.alloc(0);
      reads += 1;
      let lastError: unknown;
      for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
        try {
          const end = Math.min(meta.size - 1, start + length - 1);
          const res = await client.send(
            new GetObjectCommand({
              Bucket: bucket,
              Key: meta.key,
              Range: `bytes=${start}-${end}`,
            }),
          );
          if (!res.Body) throw new Error('Storage returned an empty body');
          const bytes = Buffer.from(await res.Body.transformToByteArray());
          if (bytes.length === 0 || bytes.length > length) {
            throw new Error('Storage returned an unexpected read length');
          }
          return bytes;
        } catch (error) {
          lastError = error;
          if (attempt < READ_ATTEMPTS - 1) await sleep(500 * (attempt + 1));
        }
      }
      throw lastError instanceof Error ? lastError : new Error('Could not read staged file');
    },
  };
}

function withinManagedRoot(meta: ManagedMeta): boolean {
  const root = cfg.root;
  if (root === '/') return meta.path.startsWith('/');
  return meta.path === root || meta.path.startsWith(`${root}/`);
}

async function persistMetaRetry(meta: ManagedMeta, attempts = 4): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await persistMeta(meta);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) await sleep(400 * (attempt + 1));
    }
  }
  throw lastError;
}

async function moveToTeraBox(
  provider: Provider,
  meta: ManagedMeta,
  opts: Required<Pick<SweepOptions, 'now' | 'pressureIdleMs' | 'skipGraceWait'>>,
): Promise<{ teraboxId?: string; path: string }> {
  if (!provider.uploadFromSource) throw new Error('Provider does not support staged uploads');
  if (!withinManagedRoot(meta)) throw new Error('Managed file is outside the library root');

  // Mark as moving before any upload work so metadata reflects the lock.
  meta.status = 'moving';
  meta.moveStartedAt = opts.now;
  delete meta.nextAttemptAt;
  delete meta.lastError;
  await persistMetaRetry(meta, 2);

  try {
    const result = await provider.uploadFromSource(remoteSource(meta), meta.name, meta.dir);
    if (result.size !== meta.size) {
      throw new Error('TeraBox reported a different file size after upload');
    }

    let teraboxId = result.id;
    if (!teraboxId) {
      try {
        const listed = await provider.list(meta.dir);
        teraboxId = listed.find((item) => !item.isDir && item.path === result.path)?.id;
      } catch {
        /* upload itself already succeeded; id can be resolved when streaming */
      }
    }

    // Persist the verified TeraBox location BEFORE waiting or deleting. If the
    // process restarts or cleanup fails, the sweeper retries deleting the
    // source object instead of uploading the same file a second time.
    meta.status = 'moved';
    meta.remotePath = result.path;
    if (teraboxId) meta.remoteId = teraboxId;
    meta.sourceDeleted = false;
    delete meta.moveStartedAt;
    delete meta.nextAttemptAt;
    delete meta.lastError;
    await persistMetaRetry(meta, 4);
    missingUntil.delete(meta.id);

    // Give a recently active viewer a short grace period before removing the
    // source object from B2/S3. Access during this wait extends the deadline.
    if (!opts.skipGraceWait) {
      const hardDeadline = Date.now() + MAX_GRACE_WAIT_MS;
      let waitUntil = Math.max(Date.now(), meta.lastAccessAt + GRACE_WAIT_MS);
      while (waitUntil > Date.now() && Date.now() < hardDeadline) {
        await sleep(Math.min(15_000, waitUntil - Date.now(), hardDeadline - Date.now()));
        waitUntil = Math.max(waitUntil, meta.lastAccessAt + GRACE_WAIT_MS);
      }
    }

    // Delete the remote source object only after TeraBox confirmed success.
    await deleteObject(meta);
    meta.sourceDeleted = true;
    if (meta.remotePath === meta.path) {
      // Exact path preserved: let the normal TeraBox listing/item take over.
      // Keep moved metadata until the object is gone so cleanup can resume.
      await removeMeta(meta);
    } else {
      // TeraBox renamed on a collision; keep a tiny alias so the library keeps
      // the original visible name, path and working stream for this entry.
      await persistMetaRetry(meta, 2);
    }
    provider.invalidate?.(meta.dir);
    return { teraboxId, path: meta.remotePath };
  } catch (error) {
    if (meta.status === 'moved') {
      // Upload already succeeded; keep the moved state so only cleanup retries.
      meta.lastError = redact(error instanceof Error ? error.message : 'Cleanup failed').slice(0, 300);
      await persistMeta(meta).catch(() => {});
      throw error;
    }
    meta.status = 'active';
    meta.nextAttemptAt = Date.now() + ERROR_RETRY_MS;
    meta.lastError = redact(error instanceof Error ? error.message : 'Move failed').slice(0, 300);
    delete meta.moveStartedAt;
    await persistMeta(meta).catch(() => {});
    throw error;
  }
}

/** Move idle managed files to TeraBox, then delete their B2/S3 copies. */
export async function sweepManaged(provider: Provider, opts: SweepOptions = {}): Promise<SweepResult> {
  const result: SweepResult = { moved: [], failed: [], abortedUploads: [] };
  if (sweeping || !managedEnabled) return result;
  sweeping = true;

  try {
    await ensureManagedLoaded();
    const now = opts.now ?? Date.now();
    const pressureIdleMs = opts.pressureIdleMs ?? 60 * 60 * 1000;
    const idleMs = cfg.idleMoveDays * 24 * 60 * 60 * 1000;
    const candidates: ManagedMeta[] = [];

    for (const meta of [...metas.values()]) {
      if (meta.status === 'uploading') {
        if (now - meta.uploadedAt >= STALE_UPLOAD_MS) {
          try {
            if (meta.uploadId) {
              await clientFor(meta.tier)
                .send(
                  new AbortMultipartUploadCommand({
                    Bucket: bucketFor(meta.tier),
                    Key: meta.key,
                    UploadId: meta.uploadId,
                  }),
                )
                .catch(() => {});
            }
            await removeMeta(meta);
            result.abortedUploads.push(meta.id);
          } catch (error) {
            result.failed.push({
              id: meta.id,
              error: redact(error instanceof Error ? error.message : 'Abort failed').slice(0, 300),
            });
          }
        }
        continue;
      }
      if (meta.status === 'moving') {
        if (now - (meta.moveStartedAt ?? 0) >= STALE_MOVE_MS) {
          // The process likely restarted mid-move. Retry while keeping the object.
          meta.status = 'active';
          delete meta.moveStartedAt;
          await persistMeta(meta).catch(() => {});
        }
        continue;
      }
      if (meta.status === 'moved') {
        // Cleanup could not finish earlier (grace/delete/persist failure) or an
        // exact-path entry lost its final metadata delete. Never re-upload: only
        // delete the source object and finalize the metadata.
        if (meta.nextAttemptAt && now < meta.nextAttemptAt) continue;
        try {
          if (meta.sourceDeleted !== true) {
            await deleteObject(meta);
            meta.sourceDeleted = true;
            if (meta.remotePath && meta.remotePath !== meta.path) {
              delete meta.lastError;
              delete meta.nextAttemptAt;
              await persistMetaRetry(meta, 2);
            }
          }
          if (meta.remotePath === meta.path) {
            await removeMeta(meta);
          }
          provider.invalidate?.(meta.dir);
        } catch (error) {
          meta.nextAttemptAt = Date.now() + ERROR_RETRY_MS;
          meta.lastError = redact(error instanceof Error ? error.message : 'Cleanup failed').slice(0, 300);
          await persistMeta(meta).catch(() => {});
          result.failed.push({
            id: meta.id,
            error: redact(error instanceof Error ? error.message : 'Cleanup failed').slice(0, 300),
          });
        }
        continue;
      }
      if (meta.permanent) continue;
      if (meta.nextAttemptAt && now < meta.nextAttemptAt) continue;
      if (now - meta.lastAccessAt >= idleMs) candidates.push(meta);
    }

    // Capacity guard: when the managed B2 budget gets near full, retire the
    // oldest idle non-permanent B2 files even before the full 7-day idle
    // period; new uploads that still do not fit spill to S3 staging instead.
    let b2Used = b2UsedBytes();
    for (const meta of candidates) {
      if (meta.tier === 'b2' && meta.status === 'active') b2Used -= meta.size;
    }
    const pressureTrigger = cfg.b2PrimaryMaxBytes * 0.85;
    const pressureTarget = cfg.b2PrimaryMaxBytes * 0.7;
    if (cfg.b2PrimaryMaxBytes > 0 && b2Used > pressureTrigger) {
      const selected = new Set(candidates.map((meta) => meta.id));
      const oldest = [...metas.values()]
        .filter(
          (meta) =>
            meta.tier === 'b2' &&
            meta.status === 'active' &&
            !meta.permanent &&
            !selected.has(meta.id) &&
            (!meta.nextAttemptAt || now >= meta.nextAttemptAt) &&
            now - meta.lastAccessAt >= pressureIdleMs,
        )
        .sort((a, b) => a.lastAccessAt - b.lastAccessAt);
      for (const meta of oldest) {
        if (b2Used <= pressureTarget) break;
        candidates.push(meta);
        b2Used -= meta.size;
      }
    }

    // One move at a time keeps Render RAM/bandwidth and TeraBox upload load sane.
    for (const meta of candidates) {
      try {
        const moved = await moveToTeraBox(provider, meta, {
          now: opts.now ?? Date.now(),
          pressureIdleMs,
          skipGraceWait: Boolean(opts.skipGraceWait),
        });
        result.moved.push({ id: meta.id, path: moved.path, teraboxId: moved.teraboxId });
        console.log('[managed] moved to TeraBox', { id: meta.id, from: meta.tier, path: moved.path });
      } catch (error) {
        const message = redact(error instanceof Error ? error.message : 'Move failed').slice(0, 300);
        result.failed.push({ id: meta.id, error: message });
        console.warn('[managed] move failed; keeping object in source tier', { id: meta.id, tier: meta.tier });
      }
    }
  } finally {
    sweeping = false;
  }
  return result;
}

let sweepTimer: NodeJS.Timeout | null = null;

/** Kick off catch-up immediately (Render wakes) and repeat on an interval. */
export function startManagedSweeper(provider: Provider): void {
  if (!managedEnabled || sweepTimer) return;
  const run = () => {
    void sweepManaged(provider).catch((error) => {
      console.warn('[managed] sweep failed', {
        error: redact(error instanceof Error ? error.message : String(error)).slice(0, 200),
      });
    });
  };
  setTimeout(run, 5_000).unref();
  sweepTimer = setInterval(run, cfg.sweepIntervalMs);
  sweepTimer.unref();
}

/** Test helper: reset in-memory state without touching buckets. */
export function resetManagedMemoryForTests(): void {
  metas.clear();
  writeChains.clear();
  missingUntil.clear();
  b2Loaded = false;
  s3Loaded = false;
  loadAttemptAt = 0;
  loadPromise = null;
  sweeping = false;
  sweepTimer = null;
  b2ClientInstance = null;
  s3ClientInstance = null;
}

// Keep path imported for consumers/tests that compare normalised remote paths.
export const managedPath = path.posix;

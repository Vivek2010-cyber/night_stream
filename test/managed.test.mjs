import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import CRC32 from 'crc-32';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MiB = 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------- S3 stub
const objects = new Map(); // `${bucket}/${key}` -> Buffer
const uploads = new Map(); // uploadId -> { bucket, key, parts: Map<number, Buffer>, aborts }
const failDeletes = new Set();

function xesc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function etagOf(body) {
  return `"${crypto.createHash('md5').update(body).digest('hex')}"`;
}

function queryParam(url, name) {
  for (const [key, value] of url.searchParams) {
    if (key.toLowerCase() === name.toLowerCase()) return value;
  }
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendXml(res, status, xml) {
  res.writeHead(status, { 'content-type': 'application/xml' });
  res.end(xml);
}

function s3Error(res, status, code, message) {
  sendXml(
    res,
    status,
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${xesc(code)}</Code><Message>${xesc(message)}</Message></Error>`,
  );
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const parts = decodeURIComponent(url.pathname).split('/').filter(Boolean);
    const bucket = parts[0] ?? '';
    const key = parts.slice(1).join('/');
    const method = req.method || 'GET';
    const storageKey = `${bucket}/${key}`;

    // ListObjectsV2
    if (method === 'GET' && bucket && !key) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const entries = [...objects.entries()]
        .filter(([k, body]) => k.startsWith(`${bucket}/`) && k.slice(bucket.length + 1).startsWith(prefix))
        .map(([k, body]) => ({ key: k.slice(bucket.length + 1), body }))
        .sort((a, b) => a.key.localeCompare(b.key));
      const contents = entries
        .map(
          (entry) =>
            `<Contents><Key>${xesc(entry.key)}</Key><LastModified>2026-12-26T00:00:00.000Z</LastModified><ETag>${xesc(etagOf(entry.body))}</ETag><Size>${entry.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
        )
        .join('');
      sendXml(
        res,
        200,
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xesc(bucket)}</Name><Prefix>${xesc(prefix)}</Prefix><KeyCount>${entries.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
      );
      return;
    }

    // CreateMultipartUpload
    if (method === 'POST' && key && url.searchParams.has('uploads')) {
      const uploadId = crypto.randomUUID();
      uploads.set(uploadId, { bucket, key, parts: new Map(), aborts: 0 });
      sendXml(
        res,
        200,
        `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${xesc(bucket)}</Bucket><Key>${xesc(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
      );
      return;
    }

    // Complete / Abort multipart
    if (method === 'POST' && key) {
      const uploadId = queryParam(url, 'uploadId');
      if (!uploadId || !uploads.has(uploadId)) {
        s3Error(res, 404, 'NoSuchUpload', 'No such upload');
        return;
      }
      const upload = uploads.get(uploadId);
      const xml = (await readBody(req)).toString('utf8');
      const partBlocks = xml.match(/<Part>[\s\S]*?<\/Part>/g) ?? [];
      const order = [];
      for (const block of partBlocks) {
        const number = Number(block.match(/<PartNumber>(\d+)<\/PartNumber>/)?.[1]);
        order.push(number);
      }
      order.sort((a, b) => a - b);
      const chunks = order.map((number) => {
        const part = upload.parts.get(number);
        if (!part) throw new Error(`missing part ${number}`);
        return part;
      });
      const combined = Buffer.concat(chunks);
      objects.set(storageKey, combined);
      uploads.delete(uploadId);
      sendXml(
        res,
        200,
        `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Location>${xesc(`http://${req.headers.host}${url.pathname}`)}</Location><Bucket>${xesc(bucket)}</Bucket><Key>${xesc(key)}</Key><ETag>${xesc(etagOf(combined))}</ETag></CompleteMultipartUploadResult>`,
      );
      return;
    }

    if (method === 'DELETE') {
      const uploadId = queryParam(url, 'uploadId');
      if (uploadId) {
        const upload = uploads.get(uploadId);
        if (upload) upload.aborts += 1;
        uploads.delete(uploadId);
        res.writeHead(204);
        res.end();
        return;
      }
      if (failDeletes.has(storageKey)) {
        s3Error(res, 403, 'AccessDenied', 'Delete intentionally failed for test');
        return;
      }
      objects.delete(storageKey);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'PUT') {
      const body = await readBody(req);
      const uploadId = queryParam(url, 'uploadId');
      const partNumberRaw = queryParam(url, 'partNumber');
      if (uploadId && partNumberRaw) {
        const upload = uploads.get(uploadId);
        if (!upload) {
          s3Error(res, 404, 'NoSuchUpload', 'No such upload');
          return;
        }
        upload.parts.set(Number(partNumberRaw), body);
        res.writeHead(200, { etag: etagOf(body) });
        res.end();
        return;
      }
      objects.set(storageKey, body);
      res.writeHead(200, { etag: etagOf(body) });
      res.end();
      return;
    }

    if (method === 'HEAD' || method === 'GET') {
      const body = objects.get(storageKey);
      if (!body) {
        if (method === 'HEAD') {
          res.writeHead(404);
          res.end();
        } else {
          s3Error(res, 404, 'NoSuchKey', 'The specified key does not exist.');
        }
        return;
      }
      const range = req.headers.range;
      if (method === 'GET' && typeof range === 'string' && range.startsWith('bytes=')) {
        const [startRaw, endRaw] = range.slice('bytes='.length).split('-');
        const start = Number(startRaw);
        const end = endRaw === '' ? body.length - 1 : Math.min(Number(endRaw), body.length - 1);
        const slice = body.subarray(start, end + 1);
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-length': String(slice.length),
          'content-range': `bytes ${start}-${end}/${body.length}`,
          etag: etagOf(body),
        });
        res.end(method === 'HEAD' ? undefined : slice);
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(body.length),
        etag: etagOf(body),
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    s3Error(res, 405, 'MethodNotAllowed', `${method} not allowed`);
  } catch (error) {
    s3Error(res, 500, 'InternalError', error instanceof Error ? error.message : String(error));
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const endpoint = `http://127.0.0.1:${port}`;

// Integration tests use tiny byte thresholds so real multipart round-trips stay fast.
process.env.MOCK = '1';
process.env.APP_PASSWORD = 'test-password-123456';
process.env.S3_ENDPOINT = endpoint;
process.env.S3_REGION = 'us-east-1';
process.env.S3_BUCKET = 'b2-test-bucket';
process.env.S3_KEY_ID = 'test-key-id';
process.env.S3_APP_KEY = 'test-app-key-secret';
process.env.STAGING_S3_ENDPOINT = endpoint;
process.env.STAGING_S3_REGION = 'us-east-1';
process.env.STAGING_S3_BUCKET = 's3-test-bucket';
process.env.STAGING_S3_KEY_ID = 'test-stage-key-id';
process.env.STAGING_S3_APP_KEY = 'test-stage-app-key-secret';
process.env.SMALL_B2_MAX_MB = '1';
process.env.HOT_B2_MAX_MB = '3';
process.env.IDLE_MOVE_DAYS = '7';
process.env.B2_POOL_MAX_GB = '8';
process.env.B2_PRIMARY_MAX_GB = '4';
process.env.CACHE_MAX_GB = '4';
process.env.UPLOAD_MAX_MB = '4096';

const { cfg } = await import('../dist/config.js');
const managed = await import('../dist/managed.js');
const terabox = await import('../dist/terabox.js');
const security = await import('../dist/security.js');

try {
  // --------------------------------------------------------- pure + config
  assert.equal(cfg.uploadMaxMB, 4096);
  assert.equal(cfg.uploadMaxBytes, 4096 * MiB);
  assert.equal(cfg.smallB2MaxBytes, 1 * MiB);
  assert.equal(cfg.hotB2MaxBytes, 3 * MiB);
  assert.equal(cfg.idleMoveDays, 7);
  assert.equal(cfg.cacheMaxBytes, 4 * 1024 ** 3);
  assert.equal(cfg.b2PoolMaxBytes, 8 * 1024 ** 3);
  assert.equal(cfg.b2PrimaryMaxBytes, 4 * 1024 ** 3);

  // Defaults and pool clamp in clean child processes (no .env loaded by config).
  const cleanEnv = {
    PATH: process.env.PATH ?? '',
    MOCK: '1',
    APP_PASSWORD: 'test-password-123456',
    NODE_ENV: 'test',
  };
  const readDefaults = (extra = {}) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "const {cfg}=await import('./dist/config.js'); console.log(JSON.stringify({uploadMaxMB:cfg.uploadMaxMB,small:cfg.smallB2MaxBytes,hot:cfg.hotB2MaxBytes,idle:cfg.idleMoveDays,cache:cfg.cacheMaxBytes,pool:cfg.b2PoolMaxBytes,primary:cfg.b2PrimaryMaxBytes}));",
        ],
        { cwd: repo, env: { ...cleanEnv, ...extra }, encoding: 'utf8' },
      ),
    );
  const defaults = readDefaults();
  assert.deepEqual(defaults, {
    uploadMaxMB: 4096,
    small: 50 * MiB,
    hot: 1280 * MiB,
    idle: 7,
    cache: 4 * 1024 ** 3,
    pool: 8 * 1024 ** 3,
    primary: 4 * 1024 ** 3,
  });
  const clamped = readDefaults({ CACHE_MAX_GB: '8', B2_POOL_MAX_GB: '8', B2_PRIMARY_MAX_GB: '4' });
  assert.equal(clamped.primary, 0, 'cache reservation must clamp managed B2 budget');
  const noCacheCap = readDefaults({ CACHE_MAX_GB: '0', B2_POOL_MAX_GB: '8', B2_PRIMARY_MAX_GB: '4' });
  assert.equal(noCacheCap.primary, 4 * 1024 ** 3);

  const routeBase = {
    b2Available: true,
    b2HasRoom: true,
    s3Available: true,
    smallMaxBytes: 50 * MiB,
    hotMaxBytes: 1280 * MiB,
  };
  const route = (size, overrides = {}) =>
    managed.routeForUpload(size, { ...routeBase, ...overrides });
  assert.equal(route(0), 'unavailable');
  assert.equal(route(-1), 'unavailable');
  assert.equal(route(1), 'b2');
  assert.equal(route(50 * MiB), 'b2');
  assert.equal(route(50 * MiB + 1), 'b2');
  assert.equal(route(50 * MiB, { b2HasRoom: false }), 'terabox');
  assert.equal(route(50 * MiB, { b2Available: false }), 'terabox');
  assert.equal(route(50 * MiB + 1, { b2HasRoom: false }), 's3');
  assert.equal(route(1280 * MiB), 'b2');
  assert.equal(route(1280 * MiB + 1), 's3');
  assert.equal(route(1280 * MiB, { b2HasRoom: false }), 's3');
  assert.equal(1280 * MiB, 1.25 * 1024 ** 3);
  assert.equal(route(1280 * MiB, { b2HasRoom: false, s3Available: false }), 'terabox');
  assert.equal(route(1280 * MiB + 1, { s3Available: false }), 'unavailable');

  // Name collision helper keeps the original when free, suffixes on collision.
  assert.equal(
    terabox.uniqueFileName('clip.mp4', new Set(['other.mp4'])),
    'clip.mp4',
  );
  assert.equal(
    terabox.uniqueFileName('Clip.mp4', new Set(['clip.mp4'])),
    'Clip (1).mp4',
  );

  // Library merge: nested synthetic folders, dedupe, hidden/status handling.
  const baseMeta = (id, relPath, extra = {}) => ({
    version: 1,
    id,
    tier: 'b2',
    key: `hot/${id}`,
    name: path.posix.basename(relPath),
    dir: path.posix.dirname(relPath),
    path: relPath,
    size: 10,
    kind: 'video',
    contentType: 'video/mp4',
    uploader: 'Alice',
    uploadedAt: Date.now(),
    lastAccessAt: Date.now(),
    permanent: false,
    status: 'active',
    ...extra,
  });
  const metas = [
    baseMeta('1000000000000000001', '/Community/file.mp4'),
    baseMeta('1000000000000000002', '/Community/Alice/clip.mp4'),
    baseMeta('1000000000000000003', '/Community/Bob/Deep/x.mp4'),
    baseMeta('1000000000000000004', '/Other/outside.mp4'),
    baseMeta('1000000000000000005', '/Community/pending.mp4', {
      status: 'uploading',
      uploadId: 'u',
      partSize: 8 * MiB,
    }),
    baseMeta('1000000000000000006', '/Community/moved-original.mp4', {
      status: 'moved',
      remotePath: '/Community/moved-original (1).mp4',
      sourceDeleted: true,
    }),
  ];
  const baseItems = [
    { id: '2001', name: 'Alice', path: '/Community/Alice', isDir: true, size: 0, mtime: 0, kind: 'folder' },
    { id: '3001', name: 'existing.mp4', path: '/Community/existing.mp4', isDir: false, size: 10, mtime: 0, kind: 'video' },
    { id: '3002', name: 'moved-original (1).mp4', path: '/Community/moved-original (1).mp4', isDir: false, size: 10, mtime: 0, kind: 'video' },
  ];
  const merged = managed.mergeManagedListing(baseItems, metas, '/Community');
  assert.deepEqual(
    merged.map((item) => item.name),
    ['Alice', 'Bob', 'existing.mp4', 'file.mp4', 'moved-original.mp4'],
  );
  assert.equal(merged.filter((item) => item.name === 'Alice').length, 1);
  assert.equal(merged.find((item) => item.name === 'Bob').path, '/Community/Bob');
  assert.equal(merged.find((item) => item.name === 'moved-original.mp4').id, '1000000000000000006');
  assert.ok(!merged.some((item) => item.name === 'pending.mp4'));
  assert.deepEqual(
    managed.mergeManagedListing([], metas, '/Community/Alice').map((item) => item.name),
    ['clip.mp4'],
  );
  assert.deepEqual(
    managed.mergeManagedListing([], metas, '/').map((item) => item.name),
    ['Community', 'Other'],
  );

  // Hash/chunk compatibility with the previous local-file uploader.
  function legacyHash(filePath) {
    const CHUNK = 4 * MiB;
    const SLICE = 256 * 1024;
    const fileHash = crypto.createHash('md5');
    const sliceHash = crypto.createHash('md5');
    let chunkHash = crypto.createHash('md5');
    const chunks = [];
    let crc = 0;
    let chunkBytes = 0;
    let sliceBytes = 0;
    const data = fs.readFileSync(filePath);
    fileHash.update(data);
    crc = CRC32.buf(data, crc);
    for (let offset = 0; offset < data.length; ) {
      const take = Math.min(CHUNK - chunkBytes, data.length - offset);
      const part = data.subarray(offset, offset + take);
      chunkHash.update(part);
      if (sliceBytes < SLICE) {
        const slicePart = part.subarray(0, Math.min(part.length, SLICE - sliceBytes));
        sliceHash.update(slicePart);
        sliceBytes += slicePart.length;
      }
      offset += take;
      chunkBytes += take;
      if (chunkBytes === CHUNK) {
        chunks.push(chunkHash.digest('hex'));
        chunkHash = crypto.createHash('md5');
        chunkBytes = 0;
      }
    }
    if (chunkBytes > 0) chunks.push(chunkHash.digest('hex'));
    return {
      file: fileHash.digest('hex'),
      slice: sliceHash.digest('hex'),
      crc32: crc >>> 0,
      chunks,
    };
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-test-'));
  const nineMb = path.join(tempDir, 'nine.bin');
  fs.writeFileSync(nineMb, crypto.randomBytes(9 * MiB + 123));
  const hashFixtures = [
    path.join(repo, 'test/fixtures/sample.mp4'),
    path.join(repo, 'test/fixtures/sample.mp3'),
    path.join(repo, 'test/fixtures/sample.jpg'),
    nineMb,
  ];
  for (const file of hashFixtures) {
    const size = fs.statSync(file).size;
    const source = terabox.localFileSource(file, size);
    assert.deepEqual(await terabox.hashUploadSource(source), legacyHash(file), `hash mismatch ${file}`);
    const start = Math.min(4 * MiB, size);
    const length = Math.min(4 * MiB, size - start);
    const chunk = await source.read(start, length);
    const raw = fs.readFileSync(file).subarray(start, start + length);
    assert.ok(chunk.equals(raw), `range read mismatch ${file}`);
  }
  fs.rmSync(tempDir, { recursive: true, force: true });

  // CSP must allow the staging and B2 origins for direct browser uploads.
  const headers = {};
  security.securityHeaders(
    { headers: {}, method: 'GET', path: '/' },
    { setHeader: (name, value) => (headers[name] = value) },
    () => {},
  );
  const csp = String(headers['Content-Security-Policy']);
  const directives = csp.split(';').map((part) => part.trim());
  for (const directive of ['media-src', 'img-src', 'connect-src']) {
    const line = directives.find((part) => part.startsWith(`${directive} `));
    assert.ok(line?.includes(endpoint), `${directive} should include ${endpoint}: ${line}`);
  }

  // Diagnostics reveal only presence booleans, never key/secret values.
  const diag = JSON.stringify(managed.managedConfigState());
  assert.ok(!diag.includes('test-app-key-secret'));
  assert.ok(!diag.includes('test-stage-app-key-secret'));
  assert.ok(!diag.includes('b2-test-bucket'));
  assert.ok(!diag.includes('s3-test-bucket'));

  const b2Url = (suffix) => `${endpoint}/b2-test-bucket/${suffix}`;
  const s3Url = (suffix) => `${endpoint}/s3-test-bucket/${suffix}`;

  async function createAndUpload(name, size, dir = '/Community/Alice', fill = 0x61) {
    const plan = await managed.createUploadPlan({ name, size, uploader: 'Alice', remoteDir: dir });
    assert.ok(plan.mode === 'b2' || plan.mode === 's3', `unexpected plan ${JSON.stringify(plan)}`);
    const buffer = Buffer.alloc(size, fill);
    const totalParts = Math.ceil(size / plan.partSize);
    const parts = [];
    for (let index = 0; index < totalParts; index += 1) {
      const partNumber = index + 1;
      const { url } = await managed.presignUploadPart(plan.id, partNumber);
      const body = buffer.subarray(index * plan.partSize, Math.min(size, (index + 1) * plan.partSize));
      const res = await fetch(url, { method: 'PUT', body });
      assert.equal(res.status, 200, `part ${partNumber} PUT failed`);
      const etag = res.headers.get('etag');
      assert.ok(etag, 'stub must return ETag');
      parts.push({ PartNumber: partNumber, ETag: etag });
    }
    const meta = await managed.completeManagedUpload(plan.id, parts);
    return { plan, meta, buffer };
  }

  // Routing through createUploadPlan: ≤ small -> B2 permanent, small+1 -> B2 hot,
  // hot max -> B2 hot, hot max + 1 -> S3 staging.
  const pSmall = await managed.createUploadPlan({ name: 'small.bin', size: 512 * 1024, uploader: 'A', remoteDir: '/Community/A' });
  assert.equal(pSmall.mode, 'b2');
  // Incomplete uploads stay hidden until completed (and are cleaned if stale).
  const pSmallMeta = await managed.listManagedActive().then((all) => all.find((m) => m.id === pSmall.id));
  assert.equal(pSmallMeta, undefined);
  assert.ok(await managed.abortManagedUpload(pSmall.id));
  const pBoundary = await managed.createUploadPlan({ name: 'edge.bin', size: 1 * MiB, uploader: 'A', remoteDir: '/Community/A' });
  assert.equal(pBoundary.mode, 'b2');
  await managed.abortManagedUpload(pBoundary.id);
  const pHotEdge = await managed.createUploadPlan({ name: 'hot-edge.bin', size: 3 * MiB, uploader: 'A', remoteDir: '/Community/A' });
  assert.equal(pHotEdge.mode, 'b2');
  await managed.abortManagedUpload(pHotEdge.id);
  const pS3 = await managed.createUploadPlan({ name: 's3-edge.bin', size: 3 * MiB + 1, uploader: 'A', remoteDir: '/Community/A' });
  assert.equal(pS3.mode, 's3');
  await managed.abortManagedUpload(pS3.id);
  const tooBig = await managed.createUploadPlan({ name: 'huge.bin', size: 4096 * MiB + 1, uploader: 'A', remoteDir: '/Community/A' });
  assert.equal(tooBig.mode, 'unavailable');

  // Presigned multipart upload of a 1 MB file into B2, permanent small tier.
  const small = await createAndUpload('permanent.bin', 512 * 1024);
  assert.equal(small.plan.mode, 'b2');
  assert.equal(small.meta.permanent, true);
  assert.equal(small.meta.status, 'active');
  assert.ok(objects.has(`b2-test-bucket/hot/${small.plan.id}`));
  assert.ok(await managed.presignManagedDownload(small.plan.id));
  assert.equal(await managed.getManaged(small.plan.id).then((m) => m.status), 'active');

  // Complete with wrong parts is rejected; object/metadata cleaned on failure path.
  const badPlan = await managed.createUploadPlan({ name: 'bad.bin', size: 1024, uploader: 'A', remoteDir: '/Community/A' });
  await assert.rejects(() => managed.completeManagedUpload(badPlan.id, []), /incomplete|invalid/i);
  assert.ok(await managed.abortManagedUpload(badPlan.id));

  // Presigned GET actually serves bytes from B2 after completion.
  const getUrl = await managed.presignManagedDownload(small.plan.id);
  const getRes = await fetch(getUrl);
  assert.equal(getRes.status, 200);
  assert.equal((await getRes.arrayBuffer()).byteLength, 512 * 1024);

  // ---------------------------------------------------- idle move lifecycle
  const testProvider = {
    name: 'test',
    state: new Map(),
    uploads: [],
    failNextUpload: false,
    renameNext: false,
    list: async () => [...testProvider.state.values()].map((item) => ({ ...item })),
    search: async (term) => [...testProvider.state.values()].filter((item) => item.name.includes(term)),
    dlink: async (id) => {
      const found = [...testProvider.state.values()].find((item) => item.id === id);
      if (!found) throw new Error('not found');
      return endpoint;
    },
    forgetDlink: () => {},
    hls: async () => '',
    account: async () => null,
    invalidate: () => {},
    uploadFromSource: async (source, fileName, remoteDir) => {
      if (testProvider.failNextUpload) {
        testProvider.failNextUpload = false;
        throw new Error('simulated TeraBox outage');
      }
      const chunks = [];
      for (let offset = 0; offset < source.size; offset += 4 * MiB) {
        const length = Math.min(4 * MiB, source.size - offset);
        const chunk = await source.read(offset, length);
        assert.equal(chunk.length, length);
        chunks.push(chunk);
      }
      const whole = Buffer.concat(chunks);
      const actualName = testProvider.renameNext ? `${fileName} (1)` : fileName;
      testProvider.renameNext = false;
      const remotePath = `${remoteDir === '/' ? '' : remoteDir}/${actualName}`;
      const id = `9${String(1000 + testProvider.uploads.length).padStart(5, '0')}`;
      testProvider.state.set(remotePath, {
        id,
        name: actualName,
        path: remotePath,
        isDir: false,
        size: source.size,
        mtime: Math.floor(Date.now() / 1000),
        kind: 'video',
      });
      testProvider.uploads.push({ id, path: remotePath, requestedName: fileName, md5: crypto.createHash('md5').update(whole).digest('hex') });
      return { id, path: remotePath, size: source.size };
    },
  };

  // 2 MB file -> B2 hot (not permanent).
  const hot = await createAndUpload('hot-movie.mp4', 2 * MiB, '/Community/Alice', 0x62);
  assert.equal(hot.plan.mode, 'b2');
  assert.equal(hot.meta.permanent, false);
  const base = hot.meta.lastAccessAt;

  // 6 days idle: not moved yet.
  let sweep = await managed.sweepManaged(testProvider, { now: base + 6 * DAY, skipGraceWait: true });
  assert.equal(sweep.moved.length, 0);
  assert.equal(sweep.failed.length, 0);
  assert.ok(objects.has(`b2-test-bucket/hot/${hot.plan.id}`));
  assert.equal((await managed.getManaged(hot.plan.id)).status, 'active');

  // Access at day 6.5 resets the timer (simulate wall clock for touchManaged).
  const realNow = Date.now;
  const accessTime = base + 6.5 * DAY;
  Date.now = () => accessTime;
  try {
    assert.equal(await managed.touchManaged(hot.plan.id), true);
  } finally {
    Date.now = realNow;
  }
  const touched = await managed.getManaged(hot.plan.id);
  assert.ok(Math.abs(touched.lastAccessAt - accessTime) < 1000);

  // 6 days after access (12.5 days after upload) still hot; 7 days + 1 s moves.
  sweep = await managed.sweepManaged(testProvider, { now: accessTime + 6 * DAY, skipGraceWait: true });
  assert.equal(sweep.moved.length, 0);
  sweep = await managed.sweepManaged(testProvider, { now: accessTime + 7 * DAY + 1000, skipGraceWait: true });
  assert.equal(sweep.failed.length, 0);
  assert.deepEqual(sweep.moved.map((item) => item.id), [hot.plan.id]);
  assert.equal(testProvider.uploads.length, 1);
  assert.equal(testProvider.uploads[0].md5, crypto.createHash('md5').update(hot.buffer).digest('hex'));
  assert.equal(testProvider.uploads[0].path, '/Community/Alice/hot-movie.mp4');
  assert.ok(!objects.has(`b2-test-bucket/hot/${hot.plan.id}`), 'B2 source deleted after verification');
  assert.equal(await managed.getManaged(hot.plan.id), null);
  assert.equal([...testProvider.state.values()][0].path, '/Community/Alice/hot-movie.mp4');

  // Upload failure keeps the B2 object and retries later.
  const retryFile = await createAndUpload('retry.mp4', 2 * MiB, '/Community/Alice', 0x63);
  testProvider.failNextUpload = true;
  sweep = await managed.sweepManaged(testProvider, { now: retryFile.meta.lastAccessAt + 8 * DAY, skipGraceWait: true });
  assert.ok(sweep.failed.some((item) => item.id === retryFile.plan.id));
  const failedMeta = await managed.getManaged(retryFile.plan.id);
  assert.equal(failedMeta.status, 'active');
  assert.ok(objects.has(`b2-test-bucket/hot/${retryFile.plan.id}`), 'source kept on failed upload');
  assert.ok(failedMeta.nextAttemptAt > Date.now());
  sweep = await managed.sweepManaged(testProvider, {
    now: retryFile.meta.lastAccessAt + 8 * DAY + 2 * 60 * 60 * 1000,
    skipGraceWait: true,
  });
  assert.ok(sweep.moved.some((item) => item.id === retryFile.plan.id));
  assert.ok(!objects.has(`b2-test-bucket/hot/${retryFile.plan.id}`));

  // Verified upload but source delete denied: keep moved state, do NOT re-upload.
  const cleanupFile = await createAndUpload('cleanup.mp4', 2 * MiB, '/Community/Alice', 0x64);
  failDeletes.add(`b2-test-bucket/hot/${cleanupFile.plan.id}`);
  const uploadsBefore = testProvider.uploads.length;
  sweep = await managed.sweepManaged(testProvider, { now: cleanupFile.meta.lastAccessAt + 8 * DAY, skipGraceWait: true });
  assert.ok(sweep.failed.some((item) => item.id === cleanupFile.plan.id));
  assert.equal(testProvider.uploads.length, uploadsBefore + 1, 'upload happened once');
  const movedMeta = await managed.getManaged(cleanupFile.plan.id);
  assert.equal(movedMeta.status, 'moved');
  assert.equal(movedMeta.sourceDeleted, false);
  assert.ok(objects.has(`b2-test-bucket/hot/${cleanupFile.plan.id}`), 'delete failed so source remains');
  failDeletes.delete(`b2-test-bucket/hot/${cleanupFile.plan.id}`);
  sweep = await managed.sweepManaged(testProvider, { now: Date.now() + 4 * 60 * 60 * 1000, skipGraceWait: true });
  assert.equal(sweep.failed.length, 0);
  assert.equal(testProvider.uploads.length, uploadsBefore + 1, 'cleanup must not upload twice');
  assert.ok(!objects.has(`b2-test-bucket/hot/${cleanupFile.plan.id}`), 'source deleted on cleanup retry');
  assert.equal(await managed.getManaged(cleanupFile.plan.id), null);

  // > 1.25 GB (tiny threshold: >3 MB) goes to S3 staging; TeraBox rename
  // keeps the original visible library entry via a hidden-path alias.
  const staged = await createAndUpload('alias-original.mp4', 4 * MiB, '/Community/Alice', 0x65);
  assert.equal(staged.plan.mode, 's3');
  assert.equal(staged.meta.permanent, false);
  assert.ok(objects.has(`s3-test-bucket/staging/${staged.plan.id}`));
  testProvider.renameNext = true;
  sweep = await managed.sweepManaged(testProvider, {
    now: staged.meta.uploadedAt + 8 * DAY,
    skipGraceWait: true,
  });
  assert.equal(sweep.failed.length, 0);
  assert.deepEqual(sweep.moved.map((item) => item.id), [staged.plan.id]);
  assert.ok(!objects.has(`s3-test-bucket/staging/${staged.plan.id}`), 'S3 source deleted after verification');
  const alias = await managed.getManaged(staged.plan.id);
  assert.equal(alias.status, 'moved');
  assert.equal(alias.sourceDeleted, true);
  assert.equal(alias.path, '/Community/Alice/alias-original.mp4');
  assert.equal(alias.remotePath, '/Community/Alice/alias-original.mp4 (1)');
  assert.equal(alias.name, 'alias-original.mp4');
  assert.equal(await managed.presignManagedDownload(staged.plan.id), null);
  const hidden = await managed.hiddenRemotePaths();
  assert.ok(hidden.has('/Community/Alice/alias-original.mp4 (1)'));
  const listing = testProvider
    .list()
    .catch(() => []);
  const rawListed = (await listing).filter((item) => !hidden.has(item.path));
  const mergedAlias = managed.mergeManagedListing(rawListed, await managed.listManagedActive(), '/Community/Alice');
  const aliasEntry = mergedAlias.find((item) => item.id === staged.plan.id);
  assert.ok(aliasEntry, 'alias entry remains visible');
  assert.equal(aliasEntry.name, 'alias-original.mp4');
  assert.equal(aliasEntry.path, '/Community/Alice/alias-original.mp4');
  assert.ok(!mergedAlias.some((item) => item.name === 'alias-original.mp4 (1)'));
  const aliasSearch = await managed.searchManaged('alias-original');
  assert.ok(aliasSearch.some((item) => item.id === staged.plan.id && item.path === alias.path));

  // Stale incomplete multipart uploads are aborted and removed by the sweeper.
  const stale = await managed.createUploadPlan({ name: 'stale.bin', size: 2 * MiB, uploader: 'A', remoteDir: '/Community/A' });
  assert.equal(stale.mode, 'b2');
  const beforeUploads = uploads.size;
  sweep = await managed.sweepManaged(testProvider, { now: Date.now() + 25 * 60 * 60 * 1000 });
  assert.ok(sweep.abortedUploadIds ? null : true);
  assert.ok(sweep.abortedUploads.includes(stale.id));
  assert.ok(uploads.size <= beforeUploads);
  assert.equal(await managed.getManaged(stale.id), null);

  // ------------------------------------------------ HTTP route integration
  const portProbe = net.createServer();
  await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
  const appPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  const appOrigin = `http://127.0.0.1:${appPort}`;
  const childEnv = {
    PATH: process.env.PATH ?? '',
    MOCK: '1',
    APP_PASSWORD: 'test-password-123456',
    SESSION_SECRET: 'x'.repeat(64),
    NODE_ENV: 'test',
    PORT: String(appPort),
    HOST: '127.0.0.1',
    S3_ENDPOINT: endpoint,
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'b2-test-bucket',
    S3_KEY_ID: 'test-key-id',
    S3_APP_KEY: 'test-app-key-secret',
    STAGING_S3_ENDPOINT: endpoint,
    STAGING_S3_REGION: 'us-east-1',
    STAGING_S3_BUCKET: 's3-test-bucket',
    STAGING_S3_KEY_ID: 'test-stage-key-id',
    STAGING_S3_APP_KEY: 'test-stage-app-key-secret',
    SMALL_B2_MAX_MB: '1',
    HOT_B2_MAX_MB: '3',
    B2_POOL_MAX_GB: '8',
    B2_PRIMARY_MAX_GB: '4',
    CACHE_MAX_GB: '4',
    UPLOAD_MAX_MB: '4096',
    SWEEP_INTERVAL_MIN: '60',
  };
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: repo,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childLogs = '';
  child.stdout.on('data', (chunk) => (childLogs += chunk));
  child.stderr.on('data', (chunk) => (childLogs += chunk));
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (child.exitCode !== null) throw new Error(`app child exited early:\n${childLogs}`);
      try {
        const health = await fetch(`${appOrigin}/healthz`);
        if (health.ok) {
          ready = true;
          break;
        }
      } catch {
        /* not listening yet */
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(ready, `app did not become ready:\n${childLogs}`);

    const originHeaders = { origin: appOrigin, 'sec-fetch-site': 'same-origin' };
    // Auth required.
    const unauth = await fetch(`${appOrigin}/api/library?dir=/`);
    assert.equal(unauth.status, 401);

    const loginRes = await fetch(`${appOrigin}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...originHeaders },
      body: JSON.stringify({ password: 'test-password-123456' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie.startsWith('night_stream_session='));
    const authHeaders = { cookie, ...originHeaders };

    const page = await fetch(`${appOrigin}/`);
    assert.equal(page.status, 200);
    const pageCsp = page.headers.get('content-security-policy') || '';
    assert.ok(pageCsp.includes(endpoint), 'CSP should allow staging/B2 origin');

    const infoRes = await fetch(`${appOrigin}/api/upload/info`, { headers: { cookie } });
    assert.equal(infoRes.status, 200);
    const uploadInfo = await infoRes.json();
    assert.equal(uploadInfo.managed, true);
    assert.equal(uploadInfo.maxBytes, 4096 * MiB);
    assert.equal(uploadInfo.smallMaxBytes, 1 * MiB);
    assert.equal(uploadInfo.hotMaxBytes, 3 * MiB);
    assert.equal(uploadInfo.idleMoveDays, 7);

    // Route-level multipart upload from plan -> presigned PUT -> complete.
    const routeSize = 512 * 1024;
    const routeBody = Buffer.alloc(routeSize, 0x7a);
    const planRes = await fetch(`${appOrigin}/api/upload/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ name: 'route-test.mp4', size: routeSize, uploader: 'Tester' }),
    });
    assert.equal(planRes.status, 200, await planRes.clone().text());
    const routePlan = await planRes.json();
    assert.equal(routePlan.mode, 'b2');
    assert.equal(routePlan.name, 'route-test.mp4');
    const partRes = await fetch(`${appOrigin}/api/upload/part-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: routePlan.id, partNumber: 1 }),
    });
    assert.equal(partRes.status, 200);
    const partInfo = await partRes.json();
    assert.ok(partInfo.url.startsWith(`${endpoint}/b2-test-bucket/hot/`));
    const putRes = await fetch(partInfo.url, { method: 'PUT', body: routeBody });
    assert.equal(putRes.status, 200);
    const completeRes = await fetch(`${appOrigin}/api/upload/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        id: routePlan.id,
        parts: [{ PartNumber: 1, ETag: putRes.headers.get('etag') }],
      }),
    });
    assert.equal(completeRes.status, 201, await completeRes.clone().text());
    const complete = await completeRes.json();
    assert.equal(complete.storage, 'b2');
    assert.equal(complete.item.name, 'route-test.mp4');
    assert.equal(complete.item.path, '/Community/Tester/route-test.mp4');

    // Library and search merge managed items.
    const libRes = await fetch(`${appOrigin}/api/library?dir=${encodeURIComponent('/Community/Tester')}`, {
      headers: { cookie },
    });
    assert.equal(libRes.status, 200);
    const lib = await libRes.json();
    assert.ok(lib.items.some((item) => item.id === routePlan.id && item.name === 'route-test.mp4'));
    const searchRes = await fetch(`${appOrigin}/api/search?q=route-test`, { headers: { cookie } });
    const search = await searchRes.json();
    assert.ok(search.items.some((item) => item.id === routePlan.id));

    // Stream redirects to a presigned bucket URL that serves exact bytes.
    const streamRes = await fetch(`${appOrigin}/api/stream/${routePlan.id}`, {
      headers: { cookie },
      redirect: 'manual',
    });
    assert.equal(streamRes.status, 302);
    const location = streamRes.headers.get('location') || '';
    assert.ok(location.startsWith(`${endpoint}/b2-test-bucket/hot/${routePlan.id}?`));
    const bucketRes = await fetch(location);
    assert.equal(bucketRes.status, 200);
    assert.ok(Buffer.from(await bucketRes.arrayBuffer()).equals(routeBody));
    const dlRes = await fetch(`${appOrigin}/api/stream/${routePlan.id}?dl=1&name=route-test.mp4`, {
      headers: { cookie },
      redirect: 'manual',
    });
    assert.equal(dlRes.status, 302);
    assert.ok((dlRes.headers.get('location') || '').includes('response-content-disposition='));

    // Staging threshold through the real route: > HOT_B2_MAX_MB -> s3.
    const s3PlanRes = await fetch(`${appOrigin}/api/upload/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ name: 'route-big.mp4', size: 3 * MiB + 1, uploader: 'Tester' }),
    });
    assert.equal(s3PlanRes.status, 200);
    const s3Plan = await s3PlanRes.json();
    assert.equal(s3Plan.mode, 's3');
    const abortRes = await fetch(`${appOrigin}/api/upload/abort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: s3Plan.id }),
    });
    assert.equal(abortRes.status, 200);

    // Diagnostics expose thresholds without secrets or bucket names.
    const diagRes = await fetch(`${appOrigin}/api/diag/storage`, { headers: { cookie } });
    assert.equal(diagRes.status, 200);
    const diagJson = JSON.stringify(await diagRes.json());
    assert.ok(!diagJson.includes('test-app-key-secret'));
    assert.ok(!diagJson.includes('test-stage-app-key-secret'));
    assert.ok(!diagJson.includes('b2-test-bucket'));
    assert.ok(diagJson.includes('smallB2MaxBytes'));
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }

  console.log('managed.test: all assertions passed');
} finally {
  await new Promise((resolve) => server.close(resolve));
}

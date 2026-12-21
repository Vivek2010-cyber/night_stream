#!/usr/bin/env node
// Generate a temporary presigned PUT URL so someone else can upload a file
// straight into the fast cache (B2/R2/...) without sharing your S3 keys.
//
//   npm run upload-url -- 400770110314360 "Avengers-Doomsday.mkv"
//   npm run upload-url -- 400770110314360 "movie.mp4" --hours 24
//   npm run upload-url -- 400770110314360 --type video/x-matroska
//
// The recipient uploads with:
//   curl -X PUT -H "Content-Type: <type>" -T "<file>" "<url>"
import 'dotenv/config';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { cfg } from '../dist/config.js';
import { mimeFor } from '../dist/mirror.js';
import { storageEnabled } from '../dist/storage.js';

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
};

const fsid = args[0];
const name = args[1];
const type = option('--type');
const hoursRaw = option('--hours');

if (!fsid || !/^\d{1,20}$/.test(fsid)) {
  console.error('Usage: npm run upload-url -- <fsid> [file name] [--type <mime>] [--hours <n>]');
  process.exit(1);
}

if (!storageEnabled) {
  console.error('Fast cache is not configured. Set S3_ENDPOINT, S3_REGION, S3_BUCKET, S3_KEY_ID, S3_APP_KEY in .env');
  process.exit(1);
}

const hours = Math.min(168, Math.max(1, Number(hoursRaw ?? 12) || 12));
const contentType =
  type ||
  mimeFor(name) ||
  'application/octet-stream';

const client = new S3Client({
  region: cfg.storage.region,
  endpoint: cfg.storage.endpoint,
  forcePathStyle: true,
  credentials: { accessKeyId: cfg.storage.keyId, secretAccessKey: cfg.storage.appKey },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

const key = `${cfg.storage.prefix}${fsid}`;
const url = await getSignedUrl(
  client,
  new PutObjectCommand({ Bucket: cfg.storage.bucket, Key: key, ContentType: contentType }),
  { expiresIn: hours * 3600 },
);

console.log(`Target:     ${cfg.storage.bucket}/${key}`);
console.log(`Content-Type: ${contentType}`);
console.log(`Valid for:  ${hours} hour(s)\n`);
console.log(url);
console.log('\nRecipient command:');
console.log(
  `curl -X PUT -H "Content-Type: ${contentType}" -T "${name || `file-${fsid}`}" "<PASTE_URL_ABOVE>"`,
);

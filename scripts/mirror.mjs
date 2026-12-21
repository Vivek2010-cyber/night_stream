#!/usr/bin/env node
// Mirror TeraBox files into the fast S3-compatible cache (Backblaze B2, R2, ...).
//
//   npm run mirror -- --all
//   npm run mirror -- --all --dir /Movies
//   npm run mirror -- --fsid 400770110314360 --name "movie.mp4"
//
// Interrupted copies resume from the last uploaded part.
import 'dotenv/config';
import { cfg } from '../dist/config.js';
import { TeraBoxProvider } from '../dist/terabox.js';
import { MockProvider } from '../dist/mock.js';
import { storageEnabled } from '../dist/storage.js';
import { startCopy, waitForCopy, getJob } from '../dist/mirror.js';

const args = process.argv.slice(2);
const flagValue = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

if (!storageEnabled) {
  console.error(
    'Fast cache is not configured. Set S3_ENDPOINT, S3_REGION, S3_BUCKET, S3_KEY_ID and S3_APP_KEY in .env',
  );
  process.exit(1);
}

const provider = cfg.mock ? new MockProvider() : new TeraBoxProvider();

async function collect(dir, depth, out) {
  const items = await provider.list(dir);
  for (const item of items) {
    if (item.isDir) {
      if (depth < 4) await collect(item.path, depth + 1, out);
    } else if (item.kind === 'video' || item.kind === 'audio') {
      out.push(item);
    }
  }
  return out;
}

function fmt(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MB`;
  return `${(n / 1024).toFixed(0)} KB`;
}

let targets = [];
const fsid = flagValue('--fsid');
if (args.includes('--all')) {
  targets = await collect(flagValue('--dir') || cfg.root, 0, []);
} else if (fsid) {
  targets = [{ id: fsid, name: flagValue('--name') || `file-${fsid}` }];
} else {
  console.error('Usage: npm run mirror -- --all [--dir /Movies] | --fsid <id> [--name <file>]');
  process.exit(1);
}

if (!targets.length) {
  console.log('Nothing to mirror.');
  process.exit(0);
}

console.log(`Mirroring ${targets.length} file(s) to ${cfg.storage.bucket} (${cfg.storage.endpoint})`);
let failures = 0;

for (const [index, item] of targets.entries()) {
  console.log(`\n[${index + 1}/${targets.length}] ${item.name}`);
  startCopy(provider, item.id, item.name);
  const ticker = setInterval(() => {
    const job = getJob(item.id);
    if (!job) return;
    const pct = job.total ? `${((job.bytes / job.total) * 100).toFixed(1)}%` : '…';
    process.stdout.write(`\r  ${job.status}: ${fmt(job.bytes)}${job.total ? ` / ${fmt(job.total)} (${pct})` : ''}      `);
  }, 5000);

  await waitForCopy(item.id);
  clearInterval(ticker);

  const job = getJob(item.id);
  if (job?.status === 'done') {
    console.log(`\r  done: ${fmt(job.bytes)} cached${' '.repeat(24)}`);
  } else {
    failures += 1;
    console.log(`\r  failed: ${job?.error || 'unknown error'}${' '.repeat(16)}`);
  }
}

console.log(`\nFinished: ${targets.length - failures} ok, ${failures} failed.`);
process.exit(failures ? 1 : 0);

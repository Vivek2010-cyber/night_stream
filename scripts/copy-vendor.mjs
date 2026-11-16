import fs from 'node:fs';
import path from 'node:path';

// Vendoring hls.js keeps third-party JavaScript out of the page and lets the
// Content-Security-Policy stay at script-src 'self'.
const source = path.resolve('node_modules/hls.js/dist/hls.min.js');
const targetDir = path.resolve('public/vendor');
const target = path.join(targetDir, 'hls.min.js');

if (!fs.existsSync(source)) {
  console.error('[vendor] node_modules/hls.js is missing; run npm install first.');
  process.exit(1);
}

fs.mkdirSync(targetDir, { recursive: true });
fs.copyFileSync(source, target);
console.log(`[vendor] copied hls.js -> ${path.relative(process.cwd(), target)}`);

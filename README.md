# Night_stream

A small, self-hostable **Jellyfin-style media server** for a TeraBox library, designed to run on
[Render](https://render.com).

TeraBox has no official streaming API and its download links expire. Night_stream keeps a short-lived
link cache, proxies media through the server with HTTP Range support (so seeking works), and can fall
back to TeraBox's on-the-fly HLS transcoder for formats browsers cannot play (MKV, AVI, …).

```
Browser ──► Night_stream (Render) ──► TeraBox API (list / search / dlink)
                  │
                  └────────────► TeraBox CDN (range-proxied media, thumbnails, HLS)
```

## Features

- Folder browsing, breadcrumbs, root-confined file search (recursive, server-side)
- Poster grid with TeraBox thumbnails, sizes and media-type badges
- Built-in player: video (native + optional HLS transcode at the best quality your account allows), audio, images, download for everything else
- **Community uploads:** friends signed in with the shared password can drag files into the library
  (saved to `/Community` in TeraBox, optionally in a per-person folder)
- Resume playback + "Continue watching" row (stored in the browser). Entries whose file was
  deleted in TeraBox are pruned automatically the next time the home screen loads; **Clear history**
  removes them all.
- Password-protected UI with signed HttpOnly session cookies and login rate limiting
- Security headers, strict CSP, same-origin CSRF checks and host-allowlisted media proxying
- Range-request streaming proxy with automatic download-link refresh
- **Fast playback cache (optional):** with any S3-compatible bucket (Backblaze B2 free tier, R2, MinIO) files are copied in the background and then streamed straight from the bucket's CDN via short-lived presigned URLs — no TeraBox speed limit on cached files
- Signed thumbnail / HLS-segment URLs so the server is not an open proxy
- `MOCK=1` demo mode so you can develop without a TeraBox account
- Docker image + `render.yaml` blueprint

## Quick start (no TeraBox account)

```bash
npm install
npm run fixtures          # needs ffmpeg; creates tiny demo clips
npm run mock              # MOCK=1 APP_PASSWORD=dev, http://localhost:3000
```

Sign in with `dev`.

## Quick start (real library)

1. Get your `ndus` cookie:
   - Sign in at <https://www.terabox.com> in a desktop browser. If it redirects you to
     `1024terabox.com` or `dubox.com`, stay on that domain and copy the cookie from there, then set
     `TERABOX_DOMAIN` to that host (e.g. `1024terabox.com`).
   - DevTools → **Application → Cookies → the TeraBox domain** → copy the `ndus` value.
   - Treat it like a password: it grants full access to your TeraBox account.
2. Run locally (a `.env` file is loaded automatically, or export the vars):

```bash
cp .env.example .env             # then fill in APP_PASSWORD and TERABOX_NDUS
npm install && npm run build
npm start                        # http://localhost:3000
```

3. Open the app, log in, browse, play.

## Environment variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `APP_PASSWORD` | yes (unless `MOCK=1`) | — | UI password. Server refuses to start without it. |
| `TERABOX_NDUS` | yes for real use | — | TeraBox `ndus` cookie value. |
| `TERABOX_DOMAIN` | no | `terabox.com` | API domain. Set to `1024terabox.com` if `terabox.com` redirects you there; copy the cookie from the same domain. A full host such as `dm.1024terabox.com` is also accepted when the session only works on that subdomain. |
| `TERABOX_HOST` | no | `www.<domain>` | Override just the API host (e.g. `dm.1024terabox.com`) while keeping `TERABOX_DOMAIN` as the registrable domain. |
| `SESSION_SECRET` | recommended | random per boot | Signs session cookies and media tokens. Set it in production, otherwise every restart logs everyone out. |
| `TERABOX_ROOT` | no | `/` | Folder exposed as the library root. Browsing, search results and streams are confined to it. |
| `UPLOAD_MAX_MB` | no | `512` | Maximum size per uploaded file, in MB (1–4096). TeraBox caps free accounts at 4 GB per file. |
| `UPLOAD_DIR` | no | `<TERABOX_ROOT>/Community` | Remote folder where UI uploads are saved. A display name creates `<dir>/<name>/`. |
| `PORT` | no | `3000` | Render sets this automatically. |
| `TRUST_PROXY` | no | `0` | Number of reverse proxies in front of the app (Express `trust proxy`). The default trusts no forwarding headers, which is safe when Node is exposed directly. Set to `1` behind one proxy; `render.yaml` already sets `1` for Render. |
| `MEDIA_HOSTS` | no | TeraBox domains | Comma-separated allowlist of hostnames the media proxy may fetch from. Extend it only if TeraBox starts serving from a new CDN domain. |
| `TERABOX_STREAM_UA` | no | Chrome UA | User-Agent used for CDN requests. |
| `HLS_QUALITY` | no | `720` | Default transcode quality (`240`–`1080`). |
| `PREFETCH_DLINKS` | no | `6` | Resolve download links for the first N playable items in each folder listing, so pressing play is instant instead of waiting on a TeraBox API round trip. `0` disables. |
| `S3_ENDPOINT` | no | — | Fast cache: S3-compatible endpoint URL (e.g. `https://s3.us-west-004.backblazeb2.com`). |
| `S3_REGION` | no | `us-east-1` | Fast cache: bucket region (B2: the region in your endpoint, e.g. `us-west-004`). |
| `S3_BUCKET` | no | — | Fast cache: bucket name. |
| `S3_KEY_ID` / `S3_APP_KEY` | no | — | Fast cache: S3 application key ID and secret (B2 Application Key). |
| `S3_PREFIX` | no | `media/` | Fast cache: key prefix inside the bucket. |
| `AUTO_CACHE` | no | on | `0` disables starting a background copy on first play. Auto-cache applies to video/audio only; images and documents are cached only when requested explicitly. |
| `CACHE_MAX_GB` | no | `8` | Evict oldest cached files once the bucket holds more than this; `0` = no cap. |
| `INSECURE_COOKIES` | no | off | Set to `1` only for plain-HTTP LAN use. |
| `MOCK` | no | off | `1` = local demo library. Refused when `NODE_ENV=production`. |

## Deploy to Render

### Blueprint (fastest)

1. Push this folder to a Git repo.
2. Render dashboard → **New → Blueprint** → pick the repo. `render.yaml` creates a Docker web service.
3. When prompted, set `APP_PASSWORD` and `TERABOX_NDUS`. `SESSION_SECRET` is generated for you.
4. Deploy, wait for the health check on `/healthz`, then open the URL and log in.

### Manual

- **New → Web Service**, runtime **Docker** (or Node with build `npm ci && npm run build`, start `npm start`).
- Health check path: `/healthz`.
- Add the environment variables above.

### Sizing notes (read this)

- **Free plan:** the service sleeps after ~15 idle minutes, so the first request after a nap takes
  ~30–60 s (the login page will spin). 512 MB RAM is enough for proxying; transcoding happens on
  TeraBox's side, not yours. A sleeping service also kills an in-progress stream once it idles out.
- **Always-on:** use at least the Starter plan if you want reliable playback and no cold starts.
- **No disk needed.** The library is never copied to Render; only an in-memory link/listing cache is
  used. That makes redeploys free of data loss.
- **Bandwidth:** all video bytes pass through your Render service, because TeraBox download links are
  short-lived and often cookie-bound. Watch your plan's egress quota.
- **Uploads:** each upload is buffered to a temporary local file, then hashed and sent to TeraBox by the
  server. The uploaded file lives in TeraBox, so it survives redeploys and sleep; only the job is lost
  if the instance restarts mid-upload. Keep `UPLOAD_MAX_MB` modest on the free plan (512 MB RAM and an
  ephemeral disk), and expect TeraBox uploads to be much slower than downloads (~hundreds of KB/s from
  some regions).
- **Region:** pick a region close to your viewers; TeraBox CDN latency varies a lot by region.
- **Custom domain:** add it under Settings → Custom Domain (Render provides TLS).

## API

All routes except `/healthz`, `/login`, `/api/login` and static assets require a session.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/library?dir=/Movies` | Folder listing + breadcrumbs |
| `GET` | `/api/search?q=term` | Recursive name search |
| `GET` | `/api/status` | Provider, root, quota/login info |
| `GET` | `/api/diag/stream?fsid=…` | Speed test: link-resolve time + link TTFB + CDN throughput (MB/s) for one file |
| `GET` | `/api/upload/info` | Upload availability + per-file limit |
| `POST` | `/api/upload` | Upload one file (`multipart/form-data`: `file`, optional `uploader`) |
| `GET` | `/api/stream/:fsid` | Range-aware media proxy (`?dl=1&name=…` to download) |
| `GET` | `/api/thumb?t=…` | Signed thumbnail proxy |
| `GET` | `/api/hls?p=/path/file.mkv&q=720` | Rewritten HLS playlist for transcoding |
| `GET` | `/api/hls/seg?t=…` | Signed HLS segment/key proxy |
| `GET` | `/api/diag/storage` | Fast-cache config presence + bucket access check (no secrets) |
| `GET` | `/api/cache/:fsid` | Fast-cache status (`none`/`copying`/`paused`/`cached`/`error` + progress) |
| `POST` | `/api/cache/:fsid` | Start or resume copying a file into the fast cache |
| `DELETE` | `/api/cache/:fsid` | Remove a cached copy |
| `POST` | `/api/login` / `/api/logout` | Session management |

## Fast playback cache (Backblaze B2 / R2 / MinIO)

TeraBox is free 1 TB storage but its CDN is very slow for large files (often well under 0.1 MB/s). The
optional fast cache fixes playback without giving up the 1 TB: files are copied once into an
S3-compatible bucket, then streamed straight from that bucket's CDN at full speed.

1. Create a **private** bucket. On [Backblaze B2](https://www.backblaze.com/sign-up/cloud-storage) the
   first 10 GB are free and no credit card is required (egress free up to 3× stored data).
   Copy the bucket's **Endpoint** and **Region** (e.g. `https://s3.us-west-004.backblazeb2.com`, `us-west-004`).
2. Create an **Application Key** limited to that bucket and note the `keyID` and `applicationKey`.
3. Set the environment variables:

   ```bash
   S3_ENDPOINT=https://s3.us-west-004.backblazeb2.com
   S3_REGION=us-west-004
   S3_BUCKET=night-stream-cache
   S3_KEY_ID=...
   S3_APP_KEY=...
   ```

How it behaves:

- The first time a video or audio file is played, the server starts copying it to the bucket in 8 MB parts
  (resumable: progress is stored in `<prefix>_state/<fsid>.json` inside the bucket). The watch page shows
  a progress bar; **Resume fast copy** continues a copy interrupted by a sleep/restart. Images and
  documents are never auto-cached; use the cache button on their page if you want them stored too.
- Copies are deduplicated: when TeraBox reports the file's MD5, the object is stored at
  `<prefix>_content/<md5>` and each fs_id gets a small `<prefix>_index/<fsid>.json` pointer, so the same
  file uploaded twice under different fs_ids uses one bucket object. Existing direct objects
  (`<prefix><fsid>`) and objects uploaded with `upload-url` keep working unchanged.
- Once cached, `/api/stream/:fsid` replies `302` to a presigned bucket URL valid for 6 hours. The
  browser fetches directly from the bucket CDN — no TeraBox, no Render egress. Downloads (`?dl=1`) use
  the same fast path.
- The whole existing library can be mirrored from your own machine (resumes if interrupted):

  ```bash
  npm run mirror -- --all
  npm run mirror -- --all --min-size 120         # only files of 120 MB or more
  npm run mirror -- --all --dry-run              # show what would be copied
  npm run mirror -- --fsid 400770110314360 --name "movie.mp4"
  # Generate a temporary upload link (default 12 h) so a friend with the file can
  # PUT it straight into the cache without sharing your S3 keys:
  npm run upload-url -- 400770110314360 "movie.mkv" --hours 12
  ```

- Files uploaded through the site still go to TeraBox; they get cached the first time they are played.
- `CACHE_MAX_GB` (default 8) evicts the oldest cached files when the bucket grows past the cap.

## How it works

- `src/terabox.ts` wraps [`terabox-api`](https://www.npmjs.com/package/terabox-api): list, search,
  `download()` to obtain a direct link, and a direct call to TeraBox's `/api/streaming` for HLS.
- Uploads hash the temp file (MD5 + CRC-32, 4 MB chunks), call TeraBox `precreate`, upload missing
  chunks (`superfile2`), then `create` the file entry. Missing `/Community` folders are created first;
  name collisions get a ` (1)` suffix instead of overwriting.
- Folder listings are cached for 30 seconds and coalesced with single-flight. The **Refresh**
  button (or returning to the tab) re-reads the folder from TeraBox, so files you add or delete in
  the TeraBox app show up without waiting for the cache.
- Direct links are cached for ~8 minutes and deduplicated with single-flight. A CDN `403/404/410`
  invalidates the cache and retries once with a fresh link.
- `src/stream.ts` forwards `Range` headers and `206 Partial Content` responses, so `<video>` seeking
  works without downloading the whole file.
- HLS playlists are rewritten so segments go through `/api/hls/seg` with an HMAC-signed URL. That
  keeps the TeraBox session out of the browser and avoids an open proxy. TeraBox returns the playlist
  as plain M3U8 text (the upstream library assumes JSON), and free accounts only serve up to 480p, so
  the server tries the requested quality and falls back to 480p automatically.
- The session cookie is `HttpOnly`, `SameSite=Lax`, `Secure` on HTTPS, valid 30 days, and tied to the
  current `APP_PASSWORD` (changing the password logs everyone out).
- `MOCK=1` swaps in a three-file local library so you can test the UI and Range streaming offline.

## Security

What is covered out of the box:

- **Sessions:** HMAC-signed `HttpOnly` cookie; the signature changes with `APP_PASSWORD`, so rotating
  the password revokes every session. Logging out revokes the token in memory on this instance only:
  a restart/redeploy or another instance will honour the old cookie again until its 30-day expiry, so
  rotate `APP_PASSWORD` to revoke everything immediately. The cookie carries a keyed password tag,
  and password comparison is constant-time and hides the length.
- **Brute force:** per-IP login limit (10 failures / 15 min) with `Retry-After` on 429, and a general
  per-IP limit on metadata APIs. There is no global lockout, so failed guesses from one client cannot
  sign everyone else out. Media segment traffic is exempt.
- **CSRF:** `SameSite=Lax` cookies plus an Origin / `Sec-Fetch-Site` check on every mutating request.
- **XSS:** no inline scripts, strict CSP (`script-src 'self'`), `hls.js` is vendored and served from
  this origin, and user-controlled strings (file names, search terms) are rendered with `textContent`.
- **Stored content:** proxied files that are not audio/video/safe images are forced to
  `application/octet-stream` + `Content-Disposition: attachment` with `nosniff`, so an uploaded HTML
  or SVG file cannot run as a page on this origin.
- **SSRF:** media, thumbnail and HLS-segment proxies only fetch allowlisted TeraBox hosts (including
  after redirects) and time out while waiting for response headers; the signatures are short-lived and
  never contain the `ndus` cookie.
- **Root confinement:** when `TERABOX_ROOT` is a subfolder, browsing, search results and `/api/stream`
  are limited to files inside it, so the shared password cannot expose the rest of the TeraBox account.
- **Secrets:** the TeraBox `ndus` cookie never reaches the browser. All console output passes through
  redaction for cookies, session tokens and signed-URL values (including logs from the upstream
  TeraBox package). `.env` is gitignored.
- **Uploads:** one file per request, size cap, random temp names in a `0700` directory, orphaned temp
  files cleaned at boot, and file names stripped of path separators/control characters.

Before putting this on the internet:

1. Use a long, unique `APP_PASSWORD` (12+ characters — the server warns on short ones) and share it
   out-of-band.
2. Set `SESSION_SECRET` to `openssl rand -hex 32` (Render's blueprint generates one).
3. Serve over HTTPS. Do **not** set `INSECURE_COOKIES` in production.
4. Rotate the `ndus` cookie if it has ever been pasted into chat, a screenshot, or a ticket. It is a
   full-access credential to your TeraBox account.
5. Set `TRUST_PROXY` to match your topology. It defaults to `0` (trust no forwarding headers), which
   is right when Node is exposed directly. Behind one reverse proxy (Render's blueprint does this),
   set `TRUST_PROXY=1`; otherwise spoofed `X-Forwarded-For` values can dodge the per-IP limiters.
6. Run `npm audit` after dependency updates; the app ships no client-side third-party code.

See [SECURITY.md](SECURITY.md) for the threat model and reporting guidance.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Empty library / `errno 400xxx` | `TERABOX_NDUS` expired. Copy a fresh cookie and redeploy. |
| `terabox.com` redirects to `1024terabox.com` | Copy `ndus` from `1024terabox.com` and set `TERABOX_DOMAIN=1024terabox.com`. If `www.` reports `errno -6` but `dm.` works, use `TERABOX_DOMAIN=dm.1024terabox.com` (or set `TERABOX_HOST=dm.1024terabox.com`). |
| Library is empty but login works | Check TeraBox's recycle bin/quota. An empty root with `used: 0` means the account has no files; upload or restore files first. |
| `TeraBox CDN returned 403` | Link expired or IP-bound; reload the page. Persistent 403 usually means a stale `ndus`. |
| “Transcoding is not available” | TeraBox refused every quality. Free accounts stream up to 480p; 720p/1080p need VIP. Direct playback may still work, or download the file. |
| File deleted in TeraBox still listed | Listings are cached for 30 seconds. Click **Refresh**, or switch back to the tab, to reload the folder. |
| Deleted file still shown under “Continue watching” | Playback history is stored in the browser. It is pruned when the home screen loads; use **Clear history** to remove it immediately. |
| `TeraBox list failed (errno -9)` | TeraBox returned a transient “busy” error. The server retries automatically; reload if it persists. |
| Video won't seek | CDN ignored the Range header; try transcoding. |
| Login page spins on first visit | Free Render instance is waking up. |
| `APP_PASSWORD is not set` on boot | Add the env var; the server refuses to run unprotected. |

## Security & disclaimer

This is a personal media front-end. Do not make it public without a strong `APP_PASSWORD`; anyone who
gets in can browse, download **and upload** files to your TeraBox account. Uploads are not moderated:
share the password only with people you trust, and review what lands in `/Community`. Running a
third-party client against TeraBox may violate their Terms of Service, and their API is unofficial and
can change or break at any time. Use only with content you have the right to access.

## License

MIT (your code). `terabox-api` is MIT; TeraBox and its trademarks belong to their owners.

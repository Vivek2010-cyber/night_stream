# Security

Night_stream is a shared-password media front end for one TeraBox account. It is meant for a small
group of friends, not as a public multi-tenant service.

## Threat model

Protect against:

- Someone finding the URL and trying to read the library without the password.
- Guests of the library uploading a file that executes in another guest's browser.
- Guests using the server as an open proxy, or reading the TeraBox `ndus` cookie.
- Online password guessing and cheap denial-of-service against the TeraBox account.

Not protected against:

- A guest with the password: they can browse, stream, upload and download everything in the exposed
  TeraBox root. Treat the shared password as "membership", not per-user authorization.
- TeraBox itself, or the upstream `terabox-api` package.
- Someone with access to the Render dashboard or the server's environment variables.

## Controls

| Area | Control |
| --- | --- |
| Auth | HMAC-signed HttpOnly cookie, `SameSite=Lax`, `Secure` on HTTPS, 30-day expiry, bound to `APP_PASSWORD`; logout revocation and rate-limit maps are bounded in memory. Logout revocation is per-instance only: it is lost on restart/redeploy and not shared across instances, so rotate `APP_PASSWORD` to revoke every session immediately. Expired revocations are pruned; at the 50,000-entry cap the oldest active entry is dropped with a warning |
| Passwords | Constant-time comparison over SHA-256 digests (no length leak); 10 failures / 15 min per IP, no global lockout. The cookie carries a **keyed** password tag, not a raw password hash |
| CSRF | SameSite cookie + required, validated Origin / `Sec-Fetch-Site` on `POST`/`PUT`/`PATCH`/`DELETE` (fails closed when both are absent) |
| Routing | Rate-limit, `no-store`, auth-gating and API-404 path predicates use the same case-insensitive, trailing-slash-insensitive canonical path as Express route matching |
| XSS | Strict CSP, no inline scripts, vendored hls.js, `textContent` for user data, HTML/SVG downloads forced to `attachment`, cached copies stored only with safe media content types |
| SSRF | Media/thumbnail/segment proxy host allowlist, HTTPS-only, checked on every redirect hop with automatic redirects disabled; 30 s header timeout; TeraBox upload host restricted to the allowlist origin; `ndus` cookie only sent to TeraBox hosts |
| Root confinement | Browsing, search and streaming stay under `TERABOX_ROOT`; with a subfolder root, streams require an fs_id already exposed in that root (root `/` exposes the whole account) |
| Headers | CSP, HSTS on HTTPS, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, CORP/COOP; thumbnails and cached media marked `private` |
| Secrets | `ndus` stays server-side; all console output is redacted for cookies, session tokens and signed-URL values before logging; `.env` gitignored; storage diagnostics return only presence booleans, thresholds, a non-secret region and a bucket-check status, never keys or bucket names |
| Uploads | One file per request, configurable size cap (4 GB), sanitized names, random temp names, `0700` temp dir, boot cleanup, per-IP rate limits; multipart state validated before use. Managed tiers use short-lived presigned part URLs (15 min) with the bucket CORS limited to the app origin; keys stay server-side; final object size is checked against the declared size |
| Tiered storage / sweeper | B2/S3 prefixes for small/hot/staged objects and metadata are separate from the cache prefix so cache eviction cannot delete them. Local metadata and bucket listings are validated (numeric ids, confined paths/names, allowed statuses) before use. Idle moves upload to TeraBox, verify the reported size, persist the moved state, then delete the source; failures keep the source and retry. Post-upload delete cleanup never re-uploads. TeraBox-renamed aliases remain inside `TERABOX_ROOT` and stream through the provider allowlist/proxy |
| Abuse | Per-IP limits on metadata APIs, diagnostics, cache mutations and uploads (parts have a higher cap for 4 GB files); at most 2 concurrent background cache copies with bounded job tables; cache starts are idempotent per fs_id and identical content under different fs_ids shares one content-addressed object; limiter and missing-id lookup memory are capped |

## Deployment checklist

- [ ] Long, unique `APP_PASSWORD` (12+ characters).
- [ ] `SESSION_SECRET` set to a 64-hex-character random value.
- [ ] HTTPS only; `INSECURE_COOKIES` unset.
- [ ] `TRUST_PROXY` matches the topology: default `0` for direct exposure, `1` on Render (`render.yaml` sets it).
- [ ] B2 cache/hot bucket and S3 staging bucket are private with public access blocked; bucket CORS allows only the app origin (plus localhost for dev) and exposes `ETag`; staging IAM key is limited to that bucket.
- [ ] Fresh `ndus` cookie if the old one was ever exposed.
- [ ] `npm audit` clean after dependency updates.

## Reporting

This is a personal project, not a commercial service. If you find a vulnerability, open a private
security advisory on the repository (or contact the owner directly) rather than filing a public issue
with working exploit details.

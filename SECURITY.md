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
| Auth | HMAC-signed HttpOnly cookie, `SameSite=Lax`, `Secure` on HTTPS, 30-day expiry, bound to `APP_PASSWORD`; logout revokes the token locally |
| Passwords | Constant-time comparison over SHA-256 digests (no length leak); 10 failures / 15 min per IP, no global lockout. The cookie carries a **keyed** password tag, not a raw password hash |
| CSRF | SameSite cookie + required, validated Origin / `Sec-Fetch-Site` on `POST`/`PUT`/`PATCH`/`DELETE` (fails closed when both are absent) |
| XSS | Strict CSP, no inline scripts, vendored hls.js, `textContent` for user data, HTML/SVG downloads forced to `attachment` |
| SSRF | Media/thumbnail/segment proxy host allowlist, checked before and after redirects; 30 s header timeout |
| Root confinement | Browsing, search and streaming stay under `TERABOX_ROOT`; streams require an fs_id already exposed in that root |
| Headers | CSP, HSTS on HTTPS, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, CORP/COOP |
| Secrets | `ndus` stays server-side; logs redact cookies and signed-URL tokens; `.env` gitignored |
| Uploads | One file per request, configurable size cap, sanitized names, random temp names, `0700` temp dir, boot cleanup |
| Abuse | Per-IP metadata API limit; media segments excluded so playback still works |

## Deployment checklist

- [ ] Long, unique `APP_PASSWORD` (12+ characters).
- [ ] `SESSION_SECRET` set to a 64-hex-character random value.
- [ ] HTTPS only; `INSECURE_COOKIES` unset.
- [ ] `TRUST_PROXY` matches the number of proxies (default `1` on Render).
- [ ] Fresh `ndus` cookie if the old one was ever exposed.
- [ ] `npm audit` clean after dependency updates.

## Reporting

This is a personal project, not a commercial service. If you find a vulnerability, open a private
security advisory on the repository (or contact the owner directly) rather than filing a public issue
with working exploit details.

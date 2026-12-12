# Security

## Reporting a problem

Please report vulnerabilities privately with GitHub's **Report a vulnerability** (Security tab → Advisories) rather than a public issue. Include the version or commit, what an attacker can do, and how to reproduce it.

## Security model

Lumen is a single-user, self-hosted app. It is meant to run on your home network or a private VPN (Tailscale, WireGuard), not on the open internet.

| Area | How it works |
| --- | --- |
| Login | Optional (`APP_PASSWORD`; set it): the password, then a 6-digit code from an authenticator app (TOTP, RFC 6238: SHA1, 30 s, ±1 step, each step accepted once, constant-time compare). The password alone only gets a random 5-minute pending cookie that the code step accepts and nothing else (5 wrong codes end it). The first login sets up the authenticator: the secret (QR code and backup key) is shown until a code from it confirms it, then never again through the web. The secret is stored in `data/lumen.db` (table `totp`, not readable through the API). The session cookie is an HMAC keyed on the password and the authenticator secret (it can't be made from the password alone): `HttpOnly`, `SameSite=Lax`, `Secure` over HTTPS, one year. Changing the password or resetting the authenticator logs every device out. Wrong passwords and wrong codes count together: 10 per 15 minutes per address, then logins wait; only a full login clears the count. With `NTFY_URL` set, a push is sent for the first full login from a new address (table `login_ips`) and when a lockout starts; sends are best effort and carry no secrets. Without `APP_PASSWORD` there is no login and no second step. The client address for the lockout, and whether a request was HTTPS (the `Secure` flag), come from `X-Forwarded-For`/`-Proto` only when the connection is from an address in `TRUST_PROXY` (default: none), so a client can't pick its own lockout key. |
| Lost authenticator | `npm run reset-totp` (Docker: see the README) on the server forgets it and signs everyone out; the next login sets up a new one. Until it does, anyone with the password could set up their own authenticator, so sign in right after a reset. |
| What the login protects | Every `/api/*` route except `/api/auth*`. The check uses the route the router matched (so encoded paths can't skip it); unknown paths are judged by their decoded form. |
| Without the login | The web app's files; `/stream/<session>/…` (a random 96-bit id per playback, ended when you play something else or stop; needed for AirPlay); download files with a signed link (`/api/downloads/<id>/link`, HMAC keyed like the session, valid 12 h; none work before an authenticator is set up). |
| Provider | The portal URL, MAC, serial and optional portal password are stored unencrypted in `data/lumen.db`. Only the server talks to the provider. Stream URLs (they carry access tokens) are kept out of error messages sent to the browser. |
| Outgoing requests | ffmpeg only receives `http(s)` provider links. `/api/img` only fetches from the portals' hosts and the hosts of their stored logos and posters. The HLS proxy (`/stream/<session>/r`) only fetches hosts the stream's own playlists referenced. |
| Browser | React escapes all provider text. Responses forbid framing by other sites and content sniffing. The service worker never stores API or stream responses. |
| Container | Runs as the unprivileged `node` user. ffmpeg and whisper run as that user too. |
| Data at rest | `data/` holds the database and downloads. Protect it like a password file; never commit it. |

## Hardening checklist

- Set `APP_PASSWORD` to a long random value, and finish the authenticator setup right after the first start.
- Keep the authenticator's backup key somewhere safe (a password manager).
- Reach Lumen through Tailscale/WireGuard. Don't forward port 8787.
- If you must publish it: HTTPS reverse proxy, `APP_PASSWORD`, `TRUST_PROXY` set to exactly the proxy's addresses (see below), and keep the image updated (`git pull && docker compose up -d --build`).
- Behind a proxy, `TRUST_PROXY` must list only the addresses the proxy connects from. Too broad (or unset behind a proxy) means every login attempt shares the proxy's address, or a client can fake its own. The proxy must overwrite, not forward, a client's `X-Forwarded-For` (Caddy does by default).
- Keep `.env` and `data/` private (both are git-ignored).

## Reviews

- **2026-12-10** (v0.2.0): full review of the server, web app and container. Fixed: a login bypass through percent-encoded paths, unlimited password guessing, `/api/img` fetching any address, provider tokens in stream errors, missing `Secure` cookie flag and security headers, and the container running as root. `npm audit`: no known vulnerabilities. No personal data in the repository or its history.

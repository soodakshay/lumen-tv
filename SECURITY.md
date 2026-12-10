# Security

## Reporting a problem

Please report vulnerabilities privately with GitHub's **Report a vulnerability** (Security tab → Advisories) rather than a public issue. Include the version or commit, what an attacker can do, and how to reproduce it.

## Security model

Lumen is a single-user, self-hosted app. It is meant to run on your home network or a private VPN (Tailscale, WireGuard), not on the open internet.

| Area | How it works |
| --- | --- |
| Login | Optional single password (`APP_PASSWORD`; set it). The session cookie is an HMAC of the password: `HttpOnly`, `SameSite=Lax`, `Secure` over HTTPS, one year. Changing the password logs every device out. 10 wrong passwords per 15 minutes per address, then logins wait. |
| What the login protects | Every `/api/*` route except `/api/auth*`. The check uses the route the router matched (so encoded paths can't skip it); unknown paths are judged by their decoded form. |
| Without the login | The web app's files; `/stream/<session>/…` (a random 96-bit id per playback, ended when you play something else or stop; needed for AirPlay); download files with a signed link (`/api/downloads/<id>/link`, HMAC with the password, valid 12 h). |
| Provider | The portal URL, MAC, serial and optional portal password are stored unencrypted in `data/lumen.db`. Only the server talks to the provider. Stream URLs (they carry access tokens) are kept out of error messages sent to the browser. |
| Outgoing requests | ffmpeg only receives `http(s)` provider links. `/api/img` only fetches from the portals' hosts and the hosts of their stored logos and posters. The HLS proxy (`/stream/<session>/r`) only fetches hosts the stream's own playlists referenced. |
| Browser | React escapes all provider text. Responses forbid framing by other sites and content sniffing. The service worker never stores API or stream responses. |
| Container | Runs as the unprivileged `node` user. ffmpeg and whisper run as that user too. |
| Data at rest | `data/` holds the database and downloads. Protect it like a password file; never commit it. |

## Hardening checklist

- Set `APP_PASSWORD` to a long random value.
- Reach Lumen through Tailscale/WireGuard. Don't forward port 8787.
- If you must publish it: HTTPS reverse proxy (sets `X-Forwarded-Proto`), `APP_PASSWORD`, and keep the image updated (`git pull && docker compose up -d --build`).
- Keep `.env` and `data/` private (both are git-ignored).

## Reviews

- **2026-12-10** (v0.2.0): full review of the server, web app and container. Fixed: a login bypass through percent-encoded paths, unlimited password guessing, `/api/img` fetching any address, provider tokens in stream errors, missing `Secure` cookie flag and security headers, and the container running as root. `npm audit`: no known vulnerabilities. No personal data in the repository or its history.

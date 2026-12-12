# Lumen TV

A self-hosted, TiviMate-style IPTV player for **Stalker / Ministra portals**: the "portal URL + MAC address" kind of IPTV subscription. It is a web app you run on your own machine. Install it on your **iPhone** with Add to Home Screen and it behaves like a native app. It also works on iPad and in desktop browsers.

```
iPhone / browser ──► Lumen server (Node + SQLite + ffmpeg) ──► Stalker portal + stream servers
```

The browser never talks to the IPTV provider directly. A small Node server logs into the portal as a MAG set-top box, caches the catalog in SQLite and proxies the streams.

**New here? Follow [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md)**: from nothing to watching on your iPhone in about 15 minutes. What changed between versions is in [CHANGELOG.md](CHANGELOG.md).

## Features

- **Live TV**: groups, favorites, recently watched, channel up/down, now/next info. A fullscreen mode that works on iPhone keeps the channel controls on screen.
- **TV guide** (EPG grid) with catch-up and "watch from start" on archive channels.
- **Movies and series**: posters, details, seasons and episodes, resume points and "Continue watching". Poster sizes scale with the screen: two large columns on phones, more on tablets and desktops.
- **History**: Movies and Shows tabs, grouped by day. You can resume, play again, open details, remove one entry or clear a list.
- **Auto-download new episodes**: tap *Auto-download new episodes* on a show; the server checks every 6 hours and queues new ones. **Download hours** (Settings) keep downloads to e.g. 1–7 am so they don't compete with what you watch; *Start now* overrides.
- **Record live TV**: in the TV guide, open a program that hasn't ended and tap **Record** (it records from a minute early to two minutes late). Recordings show on the Downloads page while scheduled and while recording (with **Stop**), then play, save offline and caption like any download. A dropped stream is reconnected and the recording continues; if the provider allows only one stream, a running download pauses while a recording runs, and watching something else during a recording may cut it.
- **Audio & subtitles**: pick a **Preferred audio language** in Settings and Lumen plays that track when a movie, episode or channel has it. The speech-bubble button in the player switches audio tracks and turns subtitles on or off (subtitles come from the provider's stream). Downloads keep every audio track.
- **Live captions (CC)**: tap **CC** in the player and the server turns the audio of a movie, episode or download into English captions as you watch (whisper.cpp, running on your own server; nothing is sent anywhere). They start a few seconds after you turn them on and follow seeks. The setting is remembered. Not available for live TV yet, and captions don't show in iOS native fullscreen (use the app's Fill button instead). Transcribing needs CPU: about 3× faster than real time on 4 cores.
- **Up next**: near the end of an episode a card offers the next one (the following season too), and it starts by itself 5 s after the end unless you hide the card.
- **TV, AirPlay and picture in picture**: to watch on a TV, use **Screen Mirroring** from the iPhone's Control Center; it works with any AirPlay TV. Settings → **AirPlay video to the TV** (per device, off by default) adds an AirPlay button that sends the video itself to the TV instead. The TV then loads it from your server, so it must reach the server: only for a TV that can, such as an Apple TV with Tailscale installed. Smart TVs can't run Tailscale; with the setting on, iOS sends the video to them during Screen Mirroring too and it fails to play. Videos saved on the phone (Save offline) can't be AirPlayed; play the server copy instead. Picture in picture is a button in the player.
- **Downloads**: save movies and episodes on the server (1–3 at once, set in Settings; with progress, speed, automatic and manual retry, and delete; a show's episodes are grouped under the show; **Download season** queues a whole season; **Retry all failed** in one tap), play them without the provider, and **Save offline** to keep a copy on the iPhone for watching with no connection. The app opens offline and lists what's saved on the device. To free server space, Settings can delete a download from the server once it's saved offline, and delete watched downloads after 1–30 days (both off by default).
- **Search** across channels, movies and series: words in any order, prefixes, accents and punctuation ignored, typo tolerant, best match first.
- **Multiple portals**, hide/show groups, background sync into SQLite.
- **Automatic STB model detection**: Lumen finds the box model your account is bound to and remembers it.
- **Responsive layout**:
  - Phones: bottom tab bar.
  - Phones in landscape: slim side navigation, with channels on the left and the player on the right.
  - Tablets and desktops: side rail.
- Optional login: a password plus a code from an authenticator app (two-factor).

### Why ffmpeg?

Many live channels are raw MPEG-TS, which Safari on iPhone cannot play. When ffmpeg is installed on the server, Lumen remuxes those streams to HLS on the fly. Video is copied as-is and only the audio is converted to AAC, so CPU use is low. HLS and MP4 streams are proxied without conversion. Without ffmpeg, TS live channels only play in desktop browsers. The Docker image includes ffmpeg.

## Install

You need a machine that stays on: a home server, NAS, mini PC or Mac.

### Option 1: Docker Compose (recommended)

```bash
git clone https://github.com/<you>/lumen-tv.git
cd lumen-tv
cp .env.example .env
# edit .env: set APP_PASSWORD (and TZ)
docker compose up -d --build
```

The app is now on `http://<host>:8787`. The SQLite database is stored in `./data`. Check the logs with `docker compose logs -f`.

### Option 2: Local Node

Requirements:

- **Node 24 or newer**, for `node:sqlite` and running TypeScript directly.
- **ffmpeg** on `PATH`: `brew install ffmpeg` on macOS, `apt install ffmpeg` on Debian/Ubuntu.

```bash
git clone https://github.com/<you>/lumen-tv.git
cd lumen-tv
npm ci
npm run build                               # builds the web app into web/dist
APP_PASSWORD=change-me TZ=America/Toronto npm start   # http://0.0.0.0:8787
```

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) to run it as a service with systemd or launchd.

### Updating

```bash
git pull
docker compose up -d --build                # Docker
# or, without Docker:
npm ci && npm run build && npm start
```

Your portals, favorites and history are kept in `./data`.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `APP_PASSWORD` | _(empty)_ | If set, the app asks for this password and then a code from an authenticator app (set up at the first login). Unset: no login at all, and no two-factor step. |
| `TZ` | system / `UTC` in Docker | Server timezone. It is also the default portal timezone. |
| `PORT` | `8787` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_DIR` | `./data` (`/data` in Docker) | Where the SQLite database lives |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg binary |
| `WEB_DIST` | `./web/dist` | Built web app to serve |
| `LOG_LEVEL` | `info` | Fastify/pino log level |
| `TRUST_PROXY` | _(empty: trust no proxy)_ | Comma-separated addresses or CIDR ranges of the reverse proxies whose `X-Forwarded-For`, `-Proto` and `-Host` headers are believed (for example `10.0.2.2,172.16.0.0/12`). The client address (login lockout) and the HTTPS check for `Secure` cookies come from them. Leave it empty without a proxy; never use `0.0.0.0/0`. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#public-access-via-reverse-proxy). |
| `NTFY_URL` | _(empty: no alerts)_ | A full [ntfy](https://ntfy.sh) topic URL (`https://ntfy.sh/<long-random-topic>`). With it set, a push is sent when someone completes a login (password and code) from an address that has never signed in before, and when an address is locked out for too many wrong passwords or codes. Alerts carry the address, a short browser/OS label and the time, never a secret. Sending is best effort with a 3 s timeout; a down ntfy never affects logins. Treat the URL as a secret. |
| `DOWNLOAD_MIN_FREE_GB` | `5` | Space downloads always leave free on the data disk. New downloads are refused, and running ones stopped, rather than go below it. |
| `WHISPER_PATH` | `whisper-cli` | whisper.cpp command used for live captions (built into the Docker image). |
| `WHISPER_MODEL` | `/opt/whisper/ggml-base.en.bin` | Speech model for live captions. CC is hidden when this file is missing. |
| `WHISPER_THREADS` | all CPUs but one | CPU threads whisper uses (one is left for streaming). |

With Docker Compose, put `APP_PASSWORD`, `TZ`, (behind a proxy) `TRUST_PROXY` and (for alerts) `NTFY_URL` in `.env`. Never commit `.env` or `data/`: they hold your password and your portal's MAC and serial.

## Use

### 1. Open the app and install it on your iPhone

1. Open `http://<host>:8787` in **Safari** on the iPhone. `<host>` is the server's LAN IP or hostname.
2. Tap Share → **Add to Home Screen**. Lumen then opens full screen, like an app.
3. If you set `APP_PASSWORD`, sign in once. The session is kept in a cookie.

### Two-factor login

With `APP_PASSWORD` set, the password is followed by a 6-digit code from an authenticator app (Apple Passwords, Google Authenticator, 1Password, …).

- **First login:** after the password, Lumen shows a QR code and a backup key. Scan the code, or on the iPhone itself tap **Add to an authenticator app** (or copy the backup key into the app), then enter the code the app shows. Save the backup key somewhere safe: once the code is confirmed, Lumen never shows it again.
- **Later logins:** password, then the current code. iPhone can fill the code in from Passwords.
- Logins wait 15 minutes after 10 wrong passwords or codes from one address. Each code works once.
- Without `APP_PASSWORD` there is no login and no second step.

**Lost phone?** Reset the authenticator on the server. This signs every device out; the next login sets up a new one, so sign in right away:

```bash
npm run reset-totp                                    # from the repo
docker compose exec -u node lumen node --disable-warning=ExperimentalWarning server/src/index.ts --reset-totp   # Docker
```


### 2. Add a portal

Go to **Settings → Add portal**:

| Field | Notes |
| --- | --- |
| Portal URL | Use what your provider gave you, e.g. `http://portal.example.com/c/` or `http://portal.example.com:8080/stalker_portal/c/`. Lumen tries the common API paths and follows redirects. |
| MAC address | e.g. `00:1A:79:12:34:56`. Any separator is fine. |
| Name | Optional. |
| **Advanced** (optional) | |
| STB model | **Auto** by default. Lumen tries common MAG models until the portal accepts one, then remembers it. Pick a model if you know the one your box or other app uses. |
| Serial number | Only if your provider requires a specific value. By default it is derived from the MAC, the same way MAG boxes do it. |
| Device ID / Device ID 2 / Signature | Only sent if you fill them in. Lumen never generates device IDs. |
| Login / Password | Only for portals that use login authentication. |
| Timezone | Sent to the portal. It affects EPG times on some portals. |

Tap **Test connection** first. It shows the API URL found, the STB model used, the number of live groups and the account expiry. Then save. The first sync pulls groups, channels and the guide; the progress shows in Settings. Movie and series lists load per category the first time you open them. Use **Full library sync** in Settings to fetch everything at once.

> Most providers allow **one stream per MAC**. Watching in Lumen stops playback on your MAG box or any other app that uses the same MAC, and vice versa.

### 3. Watch

| Tab | What it does |
| --- | --- |
| **Live TV** | Pick a group, then a channel. Star channels to add them to Favorites. Recent channels are listed too. The ⛶ button opens fullscreen with channel up/down and exit buttons. |
| **Guide** | EPG grid. Tap a program for details. Archive channels offer catch-up and "watch from start". **Record** a program that hasn't ended. |
| **Movies / Series** | Browse categories, open details, play or resume. Series show seasons and episodes. |
| **History** | Movies and Shows you watched, grouped by day. Resume, play again, see details, remove one entry or clear the list. |
| **Downloads** | Queue, progress, retry and delete server downloads; Save offline / Remove from device; Play (from this device if saved, otherwise from the server). Use **Download** on a movie, or the ↓ button on an episode row. |
| **Search** | Searches channels, movies and series together. |
| **Settings** | Portals (add, edit, sync, full library sync), EPG range, preferred audio language, downloads (at once, hours, freeing space), hide/show groups, ffmpeg status, log out. |

Keyboard shortcuts on Live TV (desktop or iPad with a keyboard):

| Key | Action |
| --- | --- |
| `PageUp` / `+` | Previous channel |
| `PageDown` / `-` | Next channel |
| `↑` / `↓` | Previous / next channel while in fullscreen |
| `f` | Toggle fullscreen |
| `Esc` | Exit fullscreen |

### Remote access

The safest way to watch away from home is a private VPN such as [Tailscale](https://tailscale.com) or WireGuard. Install it on the server and on the iPhone, then open `http://<server-vpn-name>:8787`. The app stays off the public internet.

Do **not** expose port 8787 to the internet without `APP_PASSWORD` (which also turns on the two-factor login). If you must expose it, also put an HTTPS reverse proxy in front (Caddy, Traefik or nginx). See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Troubleshooting

| Message or symptom | What it means / what to do |
| --- | --- |
| `Device conflict - device_id mismatch` | Despite the wording, this usually means the **STB model** is wrong. The portal has bound your account to one box model. Leave STB model on Auto so Lumen tries the models in turn, about 10 s apart. If none works, choose the model your box or other app uses under Advanced → STB model. |
| `Authentication request` | The portal didn't accept the MAC. Check the MAC and the portal URL. Lumen keeps the MAC cookie across redirects, so this usually means the MAC isn't active on that portal. |
| `Portal refused this device (HTTP 403)` / `This MAC is blocked` | The MAC isn't registered or is blocked, or the URL is wrong. Contact your provider. |
| `Portal is rate-limiting requests (HTTP 429)` | Too many logins in a short time. Lumen backs off once by itself. Wait a minute before trying again, and don't spam Test connection. |
| `Could not connect to portal (… 404)` | Wrong URL or path. Enter the URL exactly as the provider gave it, including `/c/`. |
| A movie or episode fails with `nothing_to_play` or `unplayable link` | Some portals list each movie's files separately. Lumen falls back to the file list and plays the best-quality file. If it still fails, the title has no file on the provider's side. |
| Channels play on desktop but not on iPhone | ffmpeg is missing on the server. Settings → Server shows the ffmpeg status. |
| HEVC channels show black video on iPhone | Known limitation. See [docs/ROADMAP.md](docs/ROADMAP.md). |
| Playback stops when someone else watches | The provider allows one stream per MAC. |
| A download fails or stalls | Downloads use the same provider connection as watching, so playing something else at the same time can cut them off. Tap Retry. Lumen stops a download that gets no data for 3 minutes. |
| Offline: app doesn't open, or saved videos are missing | Open the Home Screen app once while connected after an update (it saves the app files then). Save offline from the **Home Screen app** itself: iOS keeps its storage separate from Safari's, so copies saved in Safari don't appear there. |
| "Not enough free space on the server" / "Stopped: the server is down to …" | Downloads always leave 5 GB free on the server (`DOWNLOAD_MIN_FREE_GB`). Delete finished downloads (after saving them offline) or give the server more disk, then Retry. The Downloads page shows how much space is available. |
| Save offline is missing | It needs HTTPS (or localhost) and a browser with the private file system API: iOS/iPadOS 16.4+, recent Chrome, Edge or Firefox. On plain `http://` LAN addresses use the Tailscale HTTPS name instead. |
| An episode plays the wrong episode or another language | Fixed: some portals need the episode number with the file request. Remove wrong History entries for that show so their resume points don't carry over. |
| EPG times are off by hours | Set the portal's Timezone field, or `TZ` in `.env`. |

## Development

```bash
npm install
npm run dev          # API on :8787 + Vite dev server on :5173 (proxies /api and /stream)
npm run typecheck    # TypeScript checks, server and web
npm test             # all unit tests (server, then web)
npm run coverage     # tests with coverage; fails below 100% lines/branches/functions/statements
npm run build        # build the web app into web/dist
npm start            # run the server; serves web/dist
```

CI (`.github/workflows/ci.yml`) runs typecheck, coverage, build and a Docker build on every push.

### Project layout

```
server/            Node 24 + Fastify 5 + node:sqlite, run directly as TypeScript (no build step)
  src/stalker.ts     Stalker portal client (auth, STB model detection, paging, create_link)
  src/sync.ts        portal → SQLite sync and scheduler
  src/stream.ts      play sessions: HLS proxy, byte-range proxy, ffmpeg remux
  src/routes/        HTTP API
  test/              Vitest tests, a fake Stalker portal and a fake ffmpeg
web/               React 19 + Vite PWA
  src/pages/         Live TV, Guide, Movies/Series, History, Search, Settings
  src/components/    video player, channel list, shared UI
  test/              Vitest + Testing Library
docs/              design and reference docs
```

### Documentation

- [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md): step-by-step setup (Docker, password, Tailscale HTTPS, iPhone, first portal)
- [CHANGELOG.md](CHANGELOG.md): what changed in each version
- [SECURITY.md](SECURITY.md): security model, hardening checklist, reporting a vulnerability
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): components, data model, sync and streaming design
- [docs/STALKER_API.md](docs/STALKER_API.md): the portal API calls Lumen uses, and their quirks
- [docs/API.md](docs/API.md): the Lumen server's HTTP API, used by the web app
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): Docker, bare metal, iPhone install, remote access, security
- [docs/TESTING.md](docs/TESTING.md): test harness, mocks, coverage rules
- [docs/ROADMAP.md](docs/ROADMAP.md): known limitations and next steps
- [AGENTS.md](AGENTS.md): handover notes for AI coding agents

## Disclaimer

Lumen TV is only a player. It contains no channels, playlists or portal addresses. You need your own **legitimate IPTV subscription**, and you may only use portals, MAC addresses and content you are entitled to use. The authors are not affiliated with any IPTV provider and are not responsible for how the software is used.

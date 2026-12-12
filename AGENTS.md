# AGENTS.md: handover notes for AI coding agents

**Keep this file current.** If you change architecture, commands, conventions, or a gotcha below, update this file in the same change. Human docs are in `README.md` and `docs/`.

## What this is

Lumen TV is a self-hosted, TiviMate-style IPTV player for **Stalker/Ministra portals** (MAC-address IPTV). The main target is the **iPhone**, as an installed PWA; desktop browsers also work. There are two parts:

- **server/**: Node 24 + Fastify 5 + `node:sqlite`, run directly as TypeScript (no build). It does these jobs:
  - logs into the portal as a MAG box
  - syncs the catalog into SQLite
  - proxies streams, and remuxes TS → HLS with ffmpeg
- **web/**: React 19 + Vite 8 + TanStack Query/Virtual + react-router v8 (import from `'react-router'`). Built to `web/dist` and served by the server.

Read `docs/ARCHITECTURE.md` first, then `docs/STALKER_API.md` for portal behaviour and `docs/API.md` for the HTTP contract between web and server.

## Commands (run from repo root)

| Task | Command |
| --- | --- |
| Install | `npm install` (npm workspaces: `server`, `web`) |
| Dev (API :8787 + Vite :5173) | `npm run dev` |
| Typecheck | `npm run typecheck` |
| Tests | `npm test` |
| Coverage (must be 100%) | `npm run coverage` |
| Build web | `npm run build` |
| Run prod | `npm start` |
| Docker | `docker compose up -d --build` |

CI (`.github/workflows/ci.yml`) runs `typecheck`, `coverage`, `build`, and the Docker build.

## Non-negotiable conventions

1. **100% test coverage** (lines, branches, functions, statements) in both packages, enforced by vitest thresholds.
   - Every change ships with tests.
   - Don't lower the thresholds or add blanket excludes.
   - Delete dead branches instead of `v8 ignore`-ing them.
   - The only coverage exclusion is `server/src/index.ts` (process wiring). Keep that file thin.
2. **The server runs as TypeScript with Node type stripping.** Consequences:
   - Relative imports must use the `.ts` extension: `import { sql } from './db.ts'`.
   - Erasable syntax only (`erasableSyntaxOnly`): no `enum`, `namespace`, or constructor parameter properties.
   - Use `import type` for type-only imports (`verbatimModuleSyntax`).
3. **Web imports are extensionless.** Shared types live in `web/src/types.ts` and must match `docs/API.md`.
4. Keep `docs/API.md` in sync whenever a route or its payload changes.
5. Use **AGENTS.md** for agent handover. Don't create CLAUDE.md or other agent-specific copies.
6. Add user-visible changes to **CHANGELOG.md** (under a new version or `Unreleased`), and security-relevant ones to its Security section and `SECURITY.md`.
7. **Branches:** start feature branches from `develop` and merge them back into `develop`. `master` only receives merges from release branches, one per release. Each release: (1) happens on a `release/vX.Y.Z` branch from `develop`; (2) moves CHANGELOG.md's `Unreleased` section into a dated version section; (3) merges into `master` via a PR; (4) gets an annotated tag `vX.Y.Z` on `master` and a GitHub Release whose notes are that changelog section; (5) is merged back into `develop`.
8. The repository is **public**: never commit `.env`, `data/`, real portal URLs, MACs, serials, passwords, tailnet names or IP addresses. Tests use example values (`00:1A:79:…`, `127.0.0.1`).

## Where things live

- Portal protocol: `server/src/stalker.ts`. Per-portal client cache and keep-alive: `clients.ts`.
- DB schema and query helpers: `server/src/db.ts`.
  - `sql.get/all/run(query, params)`. Params can be positional arrays or `{name}` objects for `:name` placeholders; node:sqlite rejects unknown named keys, so pass exactly the keys you use.
  - `tx(fn)` runs `fn` in a transaction.
  - Schema changes: append a function to `MIGRATIONS` in db.ts (keyed on `PRAGMA user_version`, each runs once in a transaction). Migration 1 added `search` to `channels` and `vod_items`. The base schema uses `CREATE IF NOT EXISTS`.
- Search: `server/src/searchText.ts` (`normalize`, `parseQuery`, typo helpers), `search.ts` (`searchPage`/`searchHits`: SQL ranking, paging, typo fallback; used by global and in-category search), route in `routes/library.ts`. **Every insert into `channels`/`vod_items` must set `search = searchKey(name)`** (sync does; tests that insert raw rows and want them searchable must too). Details in docs/ARCHITECTURE.md.
- Followed shows: `server/src/follows.ts` (+ `routes/follows.ts`); season loading shared with the API route: `server/src/seasons.ts`. Web: `web/src/follows.ts`, the toggle in VodPage `Episodes`, the list in DownloadsPage `Following`.
- Downloads: `server/src/downloads.ts` (queue, ffmpeg → MP4, startup recovery) and `routes/downloads.ts` (API + Range file serving). Link resolution shared with playback: `server/src/resolve.ts`.
- Recordings: `server/src/recordings.ts` (schedule, record in MPEG-TS pieces, join to MP4); they are rows of `downloads`. Web: Record in GuidePage `RecordButton`, rows in DownloadsPage.
- Live captions: `server/src/captions.ts` (+ `routes/captions.ts`); web `web/src/captions.ts` (`useLiveCaptions`).
- Lagging stream repair: `server/src/tsfix.ts` (used by `playable()` in stream.ts); test streams in `server/test/helpers/ts.ts`.
- Audio tracks: `server/src/tracks.ts` (ffmpeg stream listing, languages); web `web/src/tracks.ts` (`useTracks`, the player's Audio & subtitles menu).
- Freeing server space: `server/src/cleanup.ts`.
- NUC auto-deploy: `terraform/scripts/autodeploy.sh` (cron, every 5 min). It deploys `develop` after CI passes and only auto-applies plans that update `shell_script.service[...]`. A file that exists only on the NUC must be added to its rsync excludes, or `--delete` removes it.
- Auth, two-factor login, signed links, login limits: `server/src/auth.ts`; TOTP math (RFC 6238, base32, otpauth URI): `server/src/totp.ts`; web screens: `web/src/components/Login.tsx`. Security headers: `app.ts`. Image proxy allowlist: `routes/library.ts` (`/api/img`).
- Sync logic and scheduler: `server/src/sync.ts`. Streaming/session logic: `server/src/stream.ts`. Routes: `server/src/routes/*.ts`. App assembly: `server/src/app.ts`.
- Web:
  - pages in `web/src/pages/`
  - shared UI in `web/src/components/`
  - data hooks in `web/src/hooks.ts`
  - active portal context in `web/src/state.tsx`
  - fullscreen player context: `usePlayer()` in `components/PlayerOverlay.tsx` (`file:` plays a download instead of asking the portal)
  - downloads: `web/src/downloads.ts` (server list hook), `web/src/offline.ts` (device copies in OPFS + localStorage), `offline-worker.ts`/`offline-copy.ts` (streams the MP4 to disk in a worker), `components/DownloadButton.tsx`, `pages/DownloadsPage.tsx`
  - service worker: `web/public/sw.js` (app shell cache so the app opens offline), registered by `src/sw-register.ts` in production

## Testing quick reference (details: docs/TESTING.md)

- **Server:** `server/test/helpers/mockPortal.ts` is a configurable fake portal. Mutate `portal.state.fail/responses/authFailNext/...`.
  - `server/test/fixtures/fake-ffmpeg.mjs` fakes ffmpeg (`FAKE_FFMPEG=ok|fail|slow|...`; `FAKE_FFMPEG_AUDIO` stream listing, `FAKE_FFMPEG_REC` recording pieces, `FAKE_FFMPEG_RUNS` logs every run). `fake-whisper.mjs` fakes whisper-cli.
  - Use `buildApp({ logger: false })` + `app.inject()`.
  - Each test file runs in its own process with its own temp DB.
- **Web:** `web/test/utils.tsx`.
  - `mockApi({...})` stubs fetch.
  - `renderWithProviders(ui, { route })` renders with providers.
  - Fixtures: `makePortal`, `makeChannel`.
  - `@tanstack/react-virtual` is globally mocked to render all rows.
  - jsdom has no layout: define `clientWidth` where a component measures itself.

## Gotchas (learned the hard way)

- **iPhone playback:**
  - Safari can't play raw MPEG-TS. Without ffmpeg, live TS falls back to `ts` mode, which only works on desktop via mpegts.js.
  - Call `video.play()` synchronously inside the tap handler (see `LivePage.play`) or iOS blocks autoplay after the async fetch.
  - On iPhone, fullscreen uses `video.webkitEnterFullscreen()`.
  - hls.js and mpegts.js are lazy-loaded so iPhone never downloads them. Keep them as dynamic imports.
- **One stream per MAC:** `createSession` ends the portal's previous session on purpose. React StrictMode double-invokes effects in dev, so you may see two play requests. The cancelled flag in `PlayerOverlay` handles it.
- **Portal paging is small**, often 14 items per request. Never sync a whole VOD library on page load: `ensureCategory` and `waitForCategory` handle lazy per-category sync. Keep portal concurrency at 3 or below.
- **Auth expiry:** portals answer `Authorization failed.` as text, often with HTTP 200. `StalkerClient.call` re-handshakes once and retries. Keep that path tested.
- **Wrong-path vs wrong-MAC errors:** the endpoint discovery loop deliberately reports a 403 refusal over a 404 from a mistaken path guess.
- **Headless Chrome can't size a window below about 500 px.** For iPhone-width screenshots, render the page inside a 390×844 iframe.
- **A ResizeObserver callback isn't guaranteed before first paint:** `PosterGrid` measures synchronously in `useLayoutEffect` first.
- **Portal and stream requests go through `fetchFollow()` (http.ts), never bare `fetch`.** Real portals 302 to another host. Plain fetch then drops the `mac` cookie and the Bearer token, and the portal replies "Authentication request". The client switches to the final API URL after the handshake.
- **STB model auto-detection** (`STB_MODELS`, `authTiming` in stalker.ts). Portals bind an account to the box model it was first used with and answer `get_profile` with "Device conflict - device_id mismatch" for any other model. The client tries the remembered `detected_model`, then the list, with a fresh handshake each time and 10s between tries. It saves the winner via the `onModel` callback (`portals.detected_model`). A user-chosen `stb_model` is used alone. The model goes into `stb_type`, `metrics.model` and `X-User-Agent`. The user's real portal is bound to MAG270.
- **Episode files need `series=<episode number>`:** for has_files portals, `create_link cmd=/media/file_<fileId>.mpg` **without** `series` returns the show's *first* episode (with another audio track, e.g. French) whatever file id is asked for. `resolveVodFile` passes the episode number. The file's own `cmd` URL is useless (403 without a token, and create_link on it answers nothing_to_play).
- **"Stream format not supported" on iPhone:** Safari reports a playlist that failed to load (our proxy's 502) as MEDIA_ERR_SRC_NOT_SUPPORTED. The real cause is usually the provider answering 404/5xx for a few seconds after create_link, especially when switching episodes quickly (one stream per MAC). `sendPlaylistOrBody` retries the **first** playlist on 404/5xx (`streamTiming.firstPlaylistRetryMs`, 1s/2s/3s; tests set `[]`), and the player shows **Try again**, which requests a fresh link.
- **HTTP 429:** `raw()` backs off once (Retry-After, capped at 30s, default 10s), then fails with a clear message. Portals rate-limit after about 8 quick logins, so don't hammer real portals while debugging.
- **Device IDs are never derived or sent unless configured** (`identity()` / `deviceIdParams()` in stalker.ts). This was a deliberate user decision. Don't reintroduce SHA256(MAC) defaults.
- `vod_items` PK includes `category_id`: the same movie can appear in several categories, and `__search` rows hold portal search hits. Look items up by `(portal_id, kind, id) LIMIT 1`.
- **V8 coverage quirks:** avoid `cond ? await a() : await b()` and a bare `if` right after an `await`. Both produce phantom, uncoverable branches. See docs/TESTING.md.
- **Auth exceptions for AirPlay** (auth.ts): `/stream/*` needs no cookie (session ids are random and short-lived; creating one needs the cookie), and `/api/downloads/:id/file` accepts a signed `exp`/`sig` link (`signedFileUrl`, 12 h). The player gets the file URL from `GET /api/downloads/:id/link` and falls back to the plain URL. Don't add other cookie-free routes without the same care.
- AirPlay/PiP buttons: `components/CastButtons.tsx` (Safari's `webkitShowPlaybackTargetPicker`, `webkitSetPresentationMode`, or the standard PiP API), in PlayerOverlay's header and LivePage's controls. The `<video>` has `autopictureinpicture`, and `x-webkit-airplay="deny"` + `disableremoteplayback` unless this device's setting `lumen.airplay` (localStorage, Settings → AirPlay video to the TV, `airplayToTv()`) is on; only then the AirPlay button shows. Reason: with AirPlay allowed, iOS sends the video itself (its URL) to the TV even during **Screen Mirroring**, and the TV must load it from the server; the user's server is tailnet-only and their TVs are smart TVs (no Tailscale), so mirroring showed "This stream could not be decoded on this device". Denied, the video stays on the phone and mirroring shows it.
- **Security (see SECURITY.md):**
  - **Proxy trust:** `TRUST_PROXY` (config.ts `parseTrustProxy`, a list of addresses/CIDRs, default off) goes to Fastify `trustProxy` in `buildApp` (tests pass `buildApp({ trustProxy })`). `req.ip`, `req.protocol` and `req.hostname` (TOTP label) honour `X-Forwarded-*` only from those senders. Never read `x-forwarded-*` headers directly: `secureOf` uses `req.protocol` for that reason. Never set it to `true`/`0.0.0.0/0`. NUC hop chain and the VM `.env` step are in docs/DEPLOYMENT.md ("Public access via reverse proxy"); `~/lumen-tv/.env` on the VM is local-only (auto-deploy never syncs it), but `docker-compose.yml` passes `TRUST_PROXY` through.
  - The auth hook must decide on `req.routeOptions.url` (the matched route), never the raw `req.url`: the router decodes percent-escapes, and `/%61pi/portals` used to reach the API without a login. Add a test with an encoded path for any new exception.
  - **Alerts** (`server/src/notify.ts`): `NTFY_URL` (config `ntfyUrl`, empty = off) gets a fire-and-forget ntfy POST (3 s timeout, never awaited, errors logged with the URL scrubbed). `auth.ts` sends "new sign-in" when `recordLoginIp()` (table `login_ips`, migration 3) sees a new address after a full login, and "login locked for <ip>" when `loginFailed()` hits `maxFails` (once per window). Never put secrets, cookies or the topic URL in an alert. Tests mock `fetch` (`auth-alerts.test.ts`, `notify.test.ts`).
  - Wrong passwords **and wrong codes** together: 10 per 15 min per address (`loginLimits`); only a full login (password + code) clears the count, never the password alone. Tests call `resetLoginLimits()` (also clears pending logins) and `resetTotp()`.
  - **Two-factor login** (auth.ts): `POST /api/auth/login` only sets `lumen_pending` (random token in the in-memory `pending` map, 5 min, `Path=/api/auth`, 5 wrong codes); `POST /api/auth/totp` turns it into the `lumen_auth` session. First login: `GET /api/auth/enroll` creates the secret once (`totp` table, `enrolled = 0`) and returns the same one until a code confirms it; 409 afterwards (never show it again). Replay: `useCode()` updates `last_step` with `WHERE last_step < step` in one statement. The secret lives in table `totp`, **not** `settings` (`/api/status` returns all settings).
  - Session cookies and file-link signatures are keyed on `authKey()` = HMAC(password, enrolled secret): no key before enrollment, so nothing but the login routes works then, and `resetTotp()` signs everyone out. Never go back to keying them on the password alone (it made 2FA bypassable).
  - Lost phone: `node src/index.ts --reset-totp` (`npm run reset-totp`; the handling is in index.ts, the logic is `resetTotp()`). No env var on purpose: one left set would reset on every restart.
  - Without `APP_PASSWORD` there is no login and no 2FA.
  - `/api/img` only fetches origins of portals and stored logos/posters (`imageOriginsCache`, reloaded at most every 30 s on a miss, 10 min TTL). Keep it from becoming an open proxy.
  - Errors that reach the browser go through `ffmpegError()` (strips URLs with tokens), including stream and caption errors.
  - The image runs as `node` via `docker-entrypoint.sh` (su-exec after fixing `/data` ownership). Anything written at runtime must live in `/data` or the temp dir.
- `/stream/:sid/r` is origin-gated per session (`Session.origins`). Keep it that way so the stream proxy can't be used as an open proxy.
- **NUC deployment:** `terraform/` runs on the NUC as the VirtualBox owner and manages the existing `lumen-tv` VM, boot job (an `@reboot` crontab loop that retries `startvm` until the VM runs, because cron can beat `vboxdrv`), Compose deployment, and tailnet-only HTTPS. Keep its host-local Terraform state private and preserve the guest disk. See `docs/DEPLOYMENT.md` for the deployment workflow.
- The `logo` image state race: `Logo` remembers the *failed src*, not a boolean. Don't reintroduce an effect that resets it.

- **Downloads:**
  - Disk reserve: `DOWNLOAD_MIN_FREE_GB` (default 5) is never used. Checked on add (507), on start, and by the ffmpeg watchdog while running.
  - Concurrency: the `downloadConcurrency` setting (Settings → Downloads at once, 1–3, default 1). Providers often allow one stream per MAC, so more than 1 can make tries fail. Watching while a download runs may kill it.
  - Each download gets 2 tries (`downloadLimits.attempts`, 30 s apart, fresh link each time) before it shows Retry. Tests set attempts 1 and delay 0.
  - `stopDownloads()` also pauses the queue (shutdown); `initDownloads()` resumes it. Tests call `initDownloads()` in `beforeEach`.
  - Errors shown to users pass through `ffmpegError()`: never put the upstream URL in an error (it has the token).
  - `speed` is in-memory only (not a DB column).
  - Download hours: `downloadWindow` setting `{start, end}` (server time, wraps past midnight). Start now is an in-memory set, lost on restart. Tests reset the window to null in `beforeEach`.
  - Follows: a follow's episodes are shaped by `episodeDownload()`; keep it identical to VodPage `episodeItem` (same itemId/request/data), or the app won't recognise auto-downloaded episodes.
  - Download season (VodPage `Episodes`): `downloads.addMany` posts the season's missing/failed episodes one by one and stops at the first error (e.g. 507).
  - Freeing space: `server/src/cleanup.ts` deletes `ready` downloads whose history row (same portal_id, kind, item_id) is watched (position/duration ≥ 0.95, duration > 0) with `watched_at` older than the `autoDeleteWatchedDays` setting (0/1/3/7/30, 0 = off). `initCleanup()` runs it 30 s after start, then hourly (`cleanupTiming`); wired in index.ts. `deleteAfterSaveOffline` is done by the app: `useDownloads().saveOffline` deletes the server download only when `offline.save` returns true (a failed/cancelled save returns false). Both settings are also in `GET /api/downloads` for the Downloads page hint.
- **Up next** (PlayerOverlay): `OpenPlayer.next` is a lazy builder for the following item (VodPage `openEpisode` across seasons; DownloadsPage `openFor` over the show's playable rows). Card at 30 s before the end (videos > 2 min), 5 s countdown on `ended`. Skip intro was removed in Unreleased (it didn't work); don't bring it back without a reliable intro source.
- **Play from the beginning** (PlayerOverlay header, movies/episodes): seeks to 0, or re-requests the play with `start: 0` when `source.offset > 0` (a remux can't seek before its start). Its label differs from VodPage's "Start over" on purpose.
- **Player layout:** `PlayerOverlay` has Fill (`object-fit: cover`, landscape only, remembered in `lumen.fill`) and an `idle` class after 3 s without touches; in phone landscape the header floats over the video and fades when idle.
- Downloads page: episodes grouped by `portalId:seriesId` (first part of `itemId`). The File link uses `target="_blank"` so the Home Screen app gets a Done button.
- Never use `-reconnect_streamed` for downloads: with responses lacking Content-Length, ffmpeg re-fetches at every EOF forever (verified in Docker). A watchdog (`downloadLimits.stallMs`, 3 min) fails downloads whose position stops moving.
- On startup `initDownloads()` re-queues rows left `downloading` and starts them. **Don't seed `downloading` rows on a real deployment for screenshots**: a restart will start a real provider download.
- Queries use `networkMode: 'always'` (main.tsx, and the auth query). TanStack's default *pauses* requests once the browser fires `offline` (iOS does, even for a backgrounded app), so the auth check never failed and the app showed empty screens and the portal setup instead of the offline view. `App` re-checks `/api/auth` on `online`/`offline` and when the app becomes visible.
- Offline start: the service worker must precache all build files from `/asset-list.json` (iOS may empty its HTTP cache, so caching assets only as they're fetched isn't enough; the first load happens before the worker controls the page). Bump `CACHE` in `sw.js` when its caching changes. iOS keeps Home Screen app storage separate from Safari's: copies saved in Safari aren't in the installed app.
- Audio tracks: ffmpeg rejects `-map 0:a:m:language:eng?` (the `?` breaks metadata specifiers) and a non-optional one fails when the language is missing, so remux restarts once on the preferred track after parsing the input listing (`tracks.ts`). Remux must stay at `-loglevel info` for that listing; fake-ffmpeg prints one (`FAKE_FFMPEG_AUDIO`).
- Recordings are downloads (`kind = 'recording'`, status `scheduled` before the start). Their pieces (`<id>.rec<n>.ts`) survive restarts only while the row is `scheduled`; `initDownloads` deletes any other stray file. Recordings can't be retried. fake-ffmpeg's recording mode is chosen by `FAKE_FFMPEG_REC` (pieces end in `.ts` with `-f mpegts`); the join is an `.mp4` output, so `FAKE_FFMPEG`/`FAKE_FFMPEG_PAUSE` act on it.
- **Provider requests** (`upstreamFetch`/`answer` in stream.ts, `upstreamLimits`): another try starts after `hedgeMs` (2 s) without an answer, 3 tries, each `answerMs` (10 s); error answers only win when no other try is left. Each redirect hop is retried on its own (`fetchFollow`'s `fetchOne`): retrying from the play link fails when it is single-use. VOD sessions follow the play link once (`resolved`, single-flight `resolving`, no `await` between the check and the set) and keep a finished playlist (`playlist`). Movie/episode segments go through `cachedBody` (one download per URL, shared, with Range served from the file) and `playable()` (below). The real provider's segment host times out on about 10% of TCP connects; the E2E fake provider in a test (`/ctl/flaky`) reproduced stalls and "Couldn't load" from that.
- **Lagging segments** (`tsfix.ts`, `playable()` in stream.ts): the user's real provider packages episodes with video DTS 125 s behind PTS, interleaved by DTS, so each HLS segment carries the audio of 2 minutes earlier and an episode's first 12 segments have none. Players fetch segments around the position only: Safari started at 2:05 and froze after seeks/resumes, hls.js stalled. Downloads were fine (ffmpeg rewrites per-track timing), so "downloads play, streaming freezes" points here. Segments with a lag ≥ `SKEW_MIN` (2 s) are served repaired: video DTS/PCR + lag (`Session.skew`, the stream's first, keeps DTS in order), audio units with PTS in [this segment's first picture, next one's) moved in from later segments, continuity counters kept, PTS untouched. Only for segments of a finished media playlist with distinct URIs (`Session.next`); byte-range playlists pass through. A repair reads ~3 provider segments (guess = lag ÷ segment length, then widen), at most `fixLimits.ahead`. A failed read is a 502, never a segment without sound. Verified on the real provider's segments (copied from the NUC cache): audio and video of each repaired segment cover the same time, no decode errors. Never "fix" this with ffmpeg remux: VOD remux is an EVENT playlist and can't be seeked.
- **Player recovery** (VideoPlayer/PlayerOverlay): spinner limit `playerTiming.stallMs` (25 s); after the video has played, a failure or stall calls `onLost`, which re-requests from the current position at most once a minute (`LOST_RETRY_MS`), else the error with Try again (also from the current position). Waiting after it played, the player asks `GET /api/streams/:sid` after `playerTiming.checkMs` (3 s): 410 (server restarted) reloads at once, 409 shows "Another stream started on this portal" and never reloads. Sessions ended by a newer one on the same portal are remembered (`replaced`, last 100) and answer 409 everywhere (`getSession`), so two devices don't take the stream from each other in a loop; hls.js 409/410 errors skip its retries. Native HLS only on Apple's WebKit (`navigator.vendor`), hls.js elsewhere: Chrome's own HLS fails with DEMUXER_ERROR_COULD_NOT_PARSE at audio gaps.
- Live captions: whisper.cpp + `ggml-base.en.bin` are built into the image (Dockerfile `whisper` stage). Tests use `test/fixtures/fake-whisper.mjs` and fake-ffmpeg's PCM mode (output `pipe:1` with `s16le`). Captions need CPU: the NUC VM has 4 vCPUs for this (about 3× real time). Captions read the player's own stream through this server (`captionInput`: remux sessions their local playlist, others `http://127.0.0.1:<port>/stream/<sid>/…`), so they share its segment cache and repaired segments; never open a second provider connection for them (one stream per MAC, single-use play links). Playlist input needs `-dts_delta_threshold 30`: without it, starting just past a 10 s segment boundary made ffmpeg see an "inter stream timestamp discontinuity" and captions came 10 s late (verified with spoken markers; a periodic beep can't show a shift of a whole segment). The user wants captions kept: they were removed once after 0.2.0 and restored the same day at the user's request.
- Device copies: OPFS needs a secure context. `http://<LAN IP>` won't offer Save offline; the Tailscale HTTPS URL does.

## Status (keep updated)

- Implemented:
  - portal management, sync, and live TV
  - guide with catch-up
  - movies/series with resume
  - search, favorites, recents
  - group hiding and login (password + TOTP two-factor, v0.3.0)
  - PWA install, Docker
  - History page, downloads (server queue + Save offline on the device + offline app shell)
  - v0.2.0 (see CHANGELOG.md): download hours, follows, freeing space, recording, captions, audio/subtitles, Up next / Skip intro, AirPlay/PiP, security review fixes
  - v0.3.0 (see CHANGELOG.md): two-factor login, smarter search, TRUST_PROXY, ntfy sign-in alerts, auto-deploy, playback and caption fixes, Skip intro removed
  - Up next (Skip intro since removed), AirPlay + picture-in-picture, followed shows, download hours, server-space cleanup, live captions (CC), audio/subtitle choice + preferred audio language, live TV recording
- Tests: 853 (server 491, web 362). Both packages are at 100% coverage, enforced in CI.
- Downloads verified: real ffmpeg in Docker (HLS H.264 + AC-3 → MP4 H.264 + stereo AAC, faststart, provider headers passed, with and without Content-Length) and briefly against the real portal (resolved a has_files series episode and saved it at a steady rate before it was cancelled). Save offline / offline playback is covered by unit tests with a fake OPFS but **not yet tried on a real iPhone**.
- Verified: full API flow against the mock portal, and a real ffmpeg remux (H.264 + AC3 → HLS with AAC) inside the Docker image. Verified against the user's real portal: auto-detected MAG270, synced 122 groups, 12,262 channels and 125 VOD categories, and played a live channel (720p H.264/AAC HLS, natively playable on iPhone). Still open with that portal: only 10 EPG rows and 0 series categories synced. Not yet investigated.
- Known minor items, not bugs today:
  - `PlayerOverlay` and `VodDetail` queries aren't gated on `pid > 0`. Harmless, because pages only render them once a portal exists.
  - The array `StalkerClient.paged` passes to `onPage` for page 1 grows as later pages arrive. Callers must consume it immediately.
- Next up: see `docs/ROADMAP.md`. Top items: HEVC-aware remux, XMLTV EPG, seekable VOD remux.

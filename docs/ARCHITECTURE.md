# Architecture

## Overview

```
┌──────────────────────────┐      ┌───────────────────────────────────────────┐      ┌──────────────────┐
│ Web app (React, Vite)    │ HTTP │ Server (Node 24, Fastify, node:sqlite)     │ HTTP │ Stalker portal   │
│ iPhone PWA / desktop     ├─────►│  /api/*   REST (portals, library, user)    ├─────►│ (portal.php or   │
│ hls.js / mpegts.js /     │      │  /stream/* play sessions (proxy / remux)   │      │  server/load.php)│
│ native Safari HLS        │◄─────┤  static web/dist + SPA fallback            │◄─────┤ stream servers   │
└──────────────────────────┘      │  SQLite cache · ffmpeg child processes     │      └──────────────────┘
                                  └───────────────────────────────────────────┘
```

Why a server at all: portals require MAG set-top-box headers (`User-Agent`, `X-User-Agent`, `Cookie: mac=…`), don't send CORS headers, often serve plain `http` streams, and many live streams are raw MPEG-TS which iPhone Safari cannot play. Browsers can't set those headers or play TS on iOS, so the server does it.

## Repository layout

```
server/src/
  index.ts          process entry: listen, signals, scheduler (thin; not unit-tested)
  app.ts            buildApp(): Fastify instance, error handler, routes, static + SPA fallback
  config.ts         env-driven config (mutable object; tests tweak it)
  db.ts             SQLite schema, sql.get/all/run helpers, tx(), settings, getPortal
  http.ts           HttpError, nowSec, sleep, intParam
  stalker.ts        StalkerClient: auth, paging, create_link, EPG, VOD/series, helpers
  clients.ts        one StalkerClient per portal; watchdog keep-alive
  sync.ts           portal → SQLite sync; lazy per-category VOD sync; scheduler
  stream.ts         play sessions: HLS proxy, byte-range proxy, ffmpeg remux, TS passthrough
  captions.ts       live captions: ffmpeg → 16 kHz PCM → 10 s WAV chunks → whisper-cli → cues (one job at a time)
  tsfix.ts          repairs MPEG-TS segments whose video decode times lag (their audio is segments later)
  auth.ts           optional login: APP_PASSWORD, then a TOTP code (pending cookie, enrollment, replay/lockout); signed download links; /stream/<sid> open by session id
  totp.ts           RFC 6238 TOTP + base32 + otpauth URI (node:crypto only)
  routes/
    portals.ts      portals CRUD, test connection, sync triggers, status, settings
    library.ts      live categories/channels, EPG, VOD/series categories/items/seasons, search, image proxy
    user.ts         favorites, history (resume points / recents), hide/show groups
    play.ts         POST play → resolve stream URL → create session; GET /stream/:sid/:file
web/src/
  main.tsx, App.tsx state.tsx (active portal), api.ts (fetch wrapper), hooks.ts, types.ts, styles.css
  components/       VideoPlayer, PlayerOverlay (fullscreen player context), ChannelList, Login (password, authenticator code and setup screens), ui (Sheet, Logo, GroupList…), Icons
  pages/            LivePage, GuidePage, VodPage (+VodDetail, Episodes), SearchPage, SettingsPage, PortalForm
```

## Data model (SQLite, `data/lumen.db`)

| Table | Key | Notes |
| --- | --- | --- |
| `portals` | `id` | Credentials + identity overrides, discovered `api_url`, `expiry`, `last_sync_at`, `last_epg_at`. Password stored in plain text (local DB). |
| `categories` | `(portal_id, kind, id)` | kind = `live` \| `vod` \| `series`; `hidden` (user), `item_count`, `synced_at` (per VOD category). |
| `channels` | `(portal_id, id)` | number, name, logo, `cmd` (opaque portal command), genre, archive flags. Fully replaced on each sync. |
| `vod_items` | `(portal_id, kind, category_id, id)` | Movies and series. Same item may appear in several categories. `gen` = sync generation (stale rows deleted after a category sync). `extra` JSON (`series` episode list for vod-style series). `category_id='__search'` holds rows found via portal search. |
| `epg` | `(portal_id, channel_id, start)` | Programs; past week kept for catch-up browsing. |
| `favorites` | `(portal_id, kind, item_id)` | kind = live \| vod \| series; title/poster cached so favorites render without the catalog. |
| `history` | `(portal_id, kind, item_id)` | kind = live (recents) \| vod \| episode (`seriesId:seasonId:episodeNum`); `position`/`duration` for resume; `data` JSON (series info for "Continue watching"). |
| `settings` | `key` | JSON values (`epgHours`, `downloadConcurrency`). |
| `downloads` | `id` | One per (portal, kind, item). `request` = the play body used to resolve the link; `data` = history data from the client; `status` queued \| downloading \| ready \| failed with `progress`, `bytes`, `duration`, `error`. File: `DATA_DIR/downloads/<id>.mp4` (`.part.mp4` while running). |
| `follows` | `(portal_id, kind, series_id)` | Followed shows; `known` = JSON array of episode item ids seen (new ones get queued). |
| `totp` | `id` (always 1) | Two-factor login: base32 `secret`, `enrolled` (0 until the first valid code), `last_step` (newest time step used; replay protection). Deleted by `--reset-totp`. Not in `settings`, because `/api/status` returns all settings. |

Deleting a portal cascades to all its rows.

## Sync strategy

- **Live** (groups + channels) and **EPG** are synced in full: on portal creation, then by the scheduler every 12 h (EPG every 4 h). `get_all_channels` is used when available, else paged `get_ordered_list`.
- **Movies/series categories** are synced with the live sync. **Items** are synced **per category on first open** (`ensureCategory`), because portals page 10–20 items per request — a big library can be thousands of requests. The first page is written immediately and the rest stream in the background (concurrency 3); the items endpoint waits until enough rows exist for the requested page. Re-synced after 12 h (stale-while-revalidate via `gen`).
- **Full library sync** (Settings) walks every visible category.
- **Search** (`GET /api/p/:pid/search`): channels from SQLite; movies/series from the portal's own `search` (first 3 pages) merged with local rows, then all matched locally.
  - **Normal form** (`searchText.ts`, `normalize`): lowercase, no diacritics, apostrophes (`' ’ ʼ` `` ` ``) removed, other punctuation as spaces, `&` as `and`, no provider prefix (`EN |`, `UK:`, `[UK]`), no quality/year decorations (`[4K]`, `FHD`, `(2019)`), single spaces. It is stored padded with spaces (` star trek `) in `channels.search` and `vod_items.search`, written at sync time (`saveLive`, `vodRow`) and backfilled by migration 1 (`PRAGMA user_version`); migration 2 rebuilt the keys when apostrophes started being removed. In-category search (`items?category=&q=`) uses the same function (`searchPage`, scoped to the category, ordered by rank then length then `sort`, with `total` = all matches and the typo fallback).
  - **Query** (`search.ts`, `searchHits`): the query is normalized the same way; stop words (the, a, an, of) are dropped unless nothing else is left. Every word must be a word prefix (`search LIKE '% word%'`). Rank in SQL: exact title, starts with the query, words in order (`'% a% b%'`), any order; then shorter title, then channel number / name. Movies of several categories collapse by `id`.
  - **Typos**: only when the strict query finds nothing. Words of 5+ characters may differ by one edit: SQL prefilters on either half of the word (one edit spoils at most one half; max 3000 candidates), JS verifies (`fuzzyMatches`).
  - The scan is a LIKE over one indexed-by-portal column: about 25 ms (up to 65 ms with typos) for 100,000 rows. Rows inserted without `search` (tests, scripts) are not found: set it with `searchKey(name)`. `SELECT *` on those tables returns it, so `items/:id` deletes it from the payload.
- Sync progress is in-memory (`getSyncState`) and polled by the UI via `GET /api/portals`.

## Playback pipeline

1. Web app `POST /api/p/:pid/play` with `{kind: live|vod|episode|catchup, …}`.
2. Server resolves a playable URL with `create_link` (`itv`, `vod` + `series=<episode>`, or `tv_archive`), stripping the `ffmpeg `/`auto ` prefix. Live falls back to the raw channel `cmd` if `create_link` fails or returns a `localhost` URL.
3. `createSession` picks a mode and returns `{url, type, offset, seek}`:

| Mode | When | How |
| --- | --- | --- |
| `hls` | upstream is `.m3u8` (or `extension=m3u8`) | Playlists fetched with STB headers; every URI (segments, keys, variants) rewritten to `/stream/:sid/r?u=<base64url>`. `/r` only fetches origins the session's playlists referenced (not an open proxy). Movies/episodes: a finished main playlist is kept, and each segment is downloaded once into a per-session cache (temp dir, 1.5 GB cap, oldest dropped) that serves the player and live captions, byte ranges included. Segments whose video lags are repaired on the way (below). |
| `file` | VOD `.mp4/.m4v/.mov`, or any VOD when ffmpeg is missing | Byte-range proxy (seeking works). |
| `remux` | everything else when ffmpeg exists (TS live, mkv…) | ffmpeg `-c:v copy -c:a aac` → HLS in a temp dir. Live: 8-segment sliding window. VOD: event playlist; resume uses `-ss` and the response `offset`. |
| `ts` | live TS without ffmpeg | Raw passthrough; desktop browsers play it with mpegts.js. iPhone cannot. |

4. Only **one session per portal** (providers usually allow one stream per MAC) — starting a new one ends the old one (410 for the old URLs).
   Provider requests (`upstreamFetch`, `upstreamLimits`): each redirect hop is its own request. Without an answer after 2 s another try starts alongside (3 in all, each given up after 10 s) and the first answer wins; an error answer only counts when no other try is left (a provider refusing a second connection must not beat a slow proper answer). Some providers leave about one connection in ten unanswered. Movies/episodes remember where the play link led (`Session.resolved`) and follow it only once, even when the player and captions ask together (`resolving`): play links are often single-use. An expired link (4xx) is followed again.
5. Audio tracks (`tracks.ts`): remux runs ffmpeg at `-loglevel info -nostats` and parses the input listing (`Stream #0:n(lang): Audio: …`) from stderr, so no extra provider probe. It converts `0:a:<audio ?? 0>`. With a preferred `audioLanguage` and no explicit `audio`, it restarts ffmpeg once (new temp dir) on that language's track as soon as the listing is in; `index.m3u8` requests wait for the listing first. ffmpeg itself can't map "this language, else the first": an optional `?` after `m:language:` is rejected (ffmpeg 9.1). Downloads keep every audio track (`-map 0:a?`, one alternate group; the first is enabled). The player (`web/src/tracks.ts`) lists server tracks for remux, otherwise Safari's `audioTracks`/`textTracks`, and enables the preferred language unless the viewer chose by hand.
6. Idle cleanup: ffmpeg live sessions die after 60 s without requests, VOD remux after 15 min, proxy sessions after 6 h.
7. Lagging segments (`tsfix.ts`). A real provider packaged episodes with every video DTS 125 s behind its PTS and interleaved packets by DTS, so a segment held the picture for time T and the sound for T − 125 s (the first 12 segments had none). Safari started such episodes at 2:05 and stalled after seeks and resumes; hls.js stalled after seeks; downloads were fine (ffmpeg reads everything and writes each track's timing). For a movie/episode segment listed in a finished media playlist (`Session.next`, each segment's successor), `playable()` checks the video's smallest PTS − DTS; at 2 s or more (`SKEW_MIN`) it serves a repaired copy (`fixed <url>` in the cache): its own packets, video DTS and PCR moved forward by the lag (the stream's first lag, `Session.skew`, so DTS stay in order), and the audio units whose PTS falls between this segment's first picture and the next one's, in decode order. Audio packets keep their continuity counters. PTS never change, so sync is the provider's. To find that audio it reads the segment the lag points to (lag ÷ segment length later) and the one after, then widens until a unit before and one after the range bound what was read: about 3 provider segments per repair (1 new one when playing on), at most `fixLimits.ahead` (40). A failed read fails the request (502) rather than send a segment without its sound.

Player (web): native HLS on Apple's WebKit (Safari/iOS → AirPlay, PiP, lock-screen controls), hls.js elsewhere (Chrome's own HLS stopped with a demuxer error at gaps in the audio; it is used only without MSE), mpegts.js for `ts`, plain `<video src>` for files. hls.js/mpegts.js are lazy-loaded so iPhone never downloads them. The spinner gives up after 25 s; a stream that breaks off after it played (an error or that stall, e.g. the server restarted) is asked for again from the same point, at most once a minute (`onLost`), otherwise Try again (also from the same point).

## Portal session handling

`StalkerClient` (one per portal, `clients.ts`):
- Tries candidate API URLs (`…/portal.php`, `…/server/load.php`, `/stalker_portal/server/load.php`), remembers the working one in `portals.api_url`.
- Handshake → token; `get_profile` with serial/device ids/signature (derived from MAC unless overridden); optional `do_auth` login.
- Any "Authorization failed" response triggers one re-authentication and retry.
- A watchdog ping (`watchdog.get_events`) every 2 min while the portal was used in the last 10 min (streams count as use).

## Downloads

1. `POST /api/p/:pid/downloads` stores the row (`queued`) and `pump()` starts queued downloads, oldest first, up to the `downloadConcurrency` setting (1–3, default 1).
2. `resolveUpstream()` (same as playback) gets a fresh link; ffmpeg copies video, converts the first audio track to stereo AAC and writes MP4 with `+faststart`. `-progress pipe:1` drives `progress`/`bytes`, and `speed` (bytes/s, kept in memory and only reported while downloading). A failed try is retried once with a fresh link after 30 s (`downloadLimits.attempts`/`retryDelayMs`); the row shows `Retrying: …` meanwhile. ffmpeg errors go through `ffmpegError()`, which removes the stream URL (it carries the provider's token).
3. Success renames `.part.mp4` → `.mp4` (`ready`). Errors, a stall or low disk → `failed` with a reason; Retry re-queues. Free space is checked when adding (507), when a queued download starts, and every few seconds while ffmpeg runs; downloads never go below `downloadLimits.minFreeBytes` (`DOWNLOAD_MIN_FREE_GB`, default 5 GB).
4. `GET /api/downloads/:id/file` serves the file with single-range support (`?dl=1` adds an attachment filename).
5. On the device, **Save offline** runs `offline-worker.ts`, which streams that file into the origin private file system (sync access handle, or `createWritable` as a fallback). `offline.ts` keeps the list in localStorage. The player plays device copies through a `blob:` URL and revokes it on close.
6. Download hours (`downloadWindow` setting): outside them `pump()` starts only downloads in the in-memory Start now set; a 1-minute timer starts the rest when the hours begin.
7. Followed shows (`follows.ts`): following stores the current episode ids; `checkFollows()` (1 min after start, then every 6 h, or `POST /api/follows/check`) loads seasons fresh (`seasons.ts`, bypassing the 30-min cache) and queues episodes it hasn't seen, shaped exactly like the app's (`episodeDownload`).
8. The Downloads page groups episodes under their show (one collapsible entry per portal + series id, episodes sorted by season and episode).
   Freeing server space (both settings off by default): with `deleteAfterSaveOffline` the app deletes the server download after a successful Save offline (`useDownloads().saveOffline`); with `autoDeleteWatchedDays` (1/3/7/30) `cleanup.ts` deletes ready downloads watched to the end (history ≥ 95%) more than that many days ago, 30 s after start and then hourly.
9. `public/sw.js` caches `index.html` and **every** build file: the build writes `/asset-list.json` (plugin in `vite.config.ts`); the worker caches that list on install and after each online page load, and drops files from older builds. Pages are network-first, but fall back to the saved app on no connection, an error page (e.g. a 502 while the server is down) or no answer within 3 s. `/api/auth` times out after 8 s. When the server can't be reached, `App` shows the device copies (`DownloadsPage offline`) instead of an error.

## Recordings

`recordings.ts`. A recording is a `downloads` row with `kind = 'recording'`, `start_at`/`end_at` and `request = {kind:'live', id}`.

1. Scheduled rows (`status = 'scheduled'`) are started by `recordingTick()` (every 10 s). A recording that starts while the "at once" limit is full puts the newest running download back in the queue ("Paused for a recording"). Recordings count toward the limit, so queued downloads wait for them.
2. Each connection writes one MPEG-TS piece `<id>.rec<n>.ts` (live link from `resolveUpstream`, `-t` = time left, `-reconnect_streamed`, video copied, every audio track to stereo AAC). When the stream ends or drops early, it waits 10 s, gets a fresh link and starts the next piece, until `end_at`. A full disk ends it early, keeping what was recorded.
3. At the end (or on Stop) the pieces are joined with the concat demuxer (stream copy, `+faststart`) into `<id>.mp4` → `ready`. No data at all → `failed` ("Nothing was recorded" or the provider's error).
4. Restart: rows left `downloading` go back to `scheduled` and their pieces are kept; the tick carries on recording, or joins straight away when `end_at` has passed. Delete throws everything away; shutdown abandons the running ffmpeg without joining.
5. The app's guide (Record on a program that hasn't ended) asks for start − 60 s to stop + 120 s. Ready recordings play like a movie file (no history).

## Live captions

1. The player posts `{downloadId|sessionId, from}` (`web/src/captions.ts`, `useLiveCaptions`): `from` is the current time, or the stream's resume point (`seek`) while it is still loading.
2. `captions.ts` gets the input (`captionInput`): the download's file, a remux session's local `index.m3u8`, or this server's own `http://127.0.0.1:<port>/stream/<sid>/…` URL. So captions read the player's provider session and segment cache (repaired segments included, see Lagging segments), never the provider a second time (with one stream per MAC that made the player stutter, and play links are often single-use). Live TV is refused (404); a session that is gone answers 410, and the app then asks for the stream again from where it is; one replaced by a newer stream on the same portal answers 409, and the app only shows it (asking again would take the stream back from the other device).
3. ffmpeg decodes `-ss from` to mono 16 kHz s16le on stdout (`-extension_picky 0` for playlists: proxied segment URLs have no `.ts`; `-dts_delta_threshold 30` too: a seek just past a 10 s segment's start lands in the segment before, whose first packet is then just over ffmpeg's default 10 s limit from the target, and ffmpeg shifted the audio by a whole segment), with `aresample=async=1:first_pts=0` so audio gaps become silence (cue times count samples; skipping gaps made captions drift ahead). Chunks of about 10 s are cut at the quietest 200 ms between 7 and 13 s (`chunkEnd`), so a line isn't split; silence at a chunk's start is skipped (`soundStart`), and a short bit of sound before a 1 s+ pause is transcribed on its own (`firstPause`): whisper puts a chunk's first line at the chunk's start, which made captions early. Each piece is written as a WAV and run through `whisper-cli -t WHISPER_THREADS -l en -np`. `parseWhisper()` turns `[hh:mm:ss.mmm --> …] text` lines into cues offset by the piece's start, dropping `[BLANK_AUDIO]`-style markers.
4. The app polls every 2 s with `after`, shows the cue under the current time in an overlay div (not a TextTrack, so not in iOS native fullscreen), and starts a new job after seeking before the job's start or more than 60 s past what's transcribed, unless an earlier job of the same source already covered that time (its cues are kept up to the new job's start). The shown line is checked again as soon as a seek starts (`seeking`: browsers report the new time only once it has loaded), and a restart clears it at once.
5. One job at a time; jobs unpolled for 60 s are killed (`captionsIdleTick`).

## Frontend notes

- State: TanStack Query for server data; active portal in `localStorage` (`lumen.portal`); per-page selections (group/category) in localStorage keyed by portal.
- Long lists (thousands of channels/posters, guide rows) are virtualized with `@tanstack/react-virtual`; the guide fetches EPG in blocks of 40 channels as rows scroll into view.
- iOS specifics: `playsInline`, `play()` called synchronously in the tap handler (autoplay unlock), `webkitEnterFullscreen` fallback, `viewport-fit=cover` + safe-area insets, inputs ≥16 px to avoid zoom, `apple-mobile-web-app-*` meta + manifest for Add to Home Screen.
- Layout: ≥900 px uses a left rail + sidebar groups (TV/desktop style); below that, bottom tab bar + horizontal group chips.

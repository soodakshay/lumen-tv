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
  auth.ts           optional APP_PASSWORD cookie gate
  routes/
    portals.ts      portals CRUD, test connection, sync triggers, status, settings
    library.ts      live categories/channels, EPG, VOD/series categories/items/seasons, search, image proxy
    user.ts         favorites, history (resume points / recents), hide/show groups
    play.ts         POST play → resolve stream URL → create session; GET /stream/:sid/:file
web/src/
  main.tsx, App.tsx state.tsx (active portal), api.ts (fetch wrapper), hooks.ts, types.ts, styles.css
  components/       VideoPlayer, PlayerOverlay (fullscreen player context), ChannelList, ui (Sheet, Logo, GroupList…), Icons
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
| `settings` | `key` | JSON values (`epgHours`). |

Deleting a portal cascades to all its rows.

## Sync strategy

- **Live** (groups + channels) and **EPG** are synced in full: on portal creation, then by the scheduler every 12 h (EPG every 4 h). `get_all_channels` is used when available, else paged `get_ordered_list`.
- **Movies/series categories** are synced with the live sync. **Items** are synced **per category on first open** (`ensureCategory`), because portals page 10–20 items per request — a big library can be thousands of requests. The first page is written immediately and the rest stream in the background (concurrency 3); the items endpoint waits until enough rows exist for the requested page. Re-synced after 12 h (stale-while-revalidate via `gen`).
- **Full library sync** (Settings) walks every visible category.
- **Search**: channels from SQLite; movies/series from the portal's own `search` (first 3 pages) merged with local rows.
- Sync progress is in-memory (`getSyncState`) and polled by the UI via `GET /api/portals`.

## Playback pipeline

1. Web app `POST /api/p/:pid/play` with `{kind: live|vod|episode|catchup, …}`.
2. Server resolves a playable URL with `create_link` (`itv`, `vod` + `series=<episode>`, or `tv_archive`), stripping the `ffmpeg `/`auto ` prefix. Live falls back to the raw channel `cmd` if `create_link` fails or returns a `localhost` URL.
3. `createSession` picks a mode and returns `{url, type, offset, seek}`:

| Mode | When | How |
| --- | --- | --- |
| `hls` | upstream is `.m3u8` (or `extension=m3u8`) | Playlists fetched with STB headers; every URI (segments, keys, variants) rewritten to `/stream/:sid/r?u=<base64url>`. `/r` only fetches origins the session's playlists referenced (not an open proxy). |
| `file` | VOD `.mp4/.m4v/.mov`, or any VOD when ffmpeg is missing | Byte-range proxy (seeking works). |
| `remux` | everything else when ffmpeg exists (TS live, mkv…) | ffmpeg `-c:v copy -c:a aac` → HLS in a temp dir. Live: 8-segment sliding window. VOD: event playlist; resume uses `-ss` and the response `offset`. |
| `ts` | live TS without ffmpeg | Raw passthrough; desktop browsers play it with mpegts.js. iPhone cannot. |

4. Only **one session per portal** (providers usually allow one stream per MAC) — starting a new one ends the old one (410 for the old URLs).
5. Idle cleanup: ffmpeg live sessions die after 60 s without requests, VOD remux after 15 min, proxy sessions after 6 h.

Player (web): native HLS where supported (Safari/iOS → AirPlay, PiP, lock-screen controls), hls.js otherwise, mpegts.js for `ts`, plain `<video src>` for files. hls.js/mpegts.js are lazy-loaded so iPhone never downloads them.

## Portal session handling

`StalkerClient` (one per portal, `clients.ts`):
- Tries candidate API URLs (`…/portal.php`, `…/server/load.php`, `/stalker_portal/server/load.php`), remembers the working one in `portals.api_url`.
- Handshake → token; `get_profile` with serial/device ids/signature (derived from MAC unless overridden); optional `do_auth` login.
- Any "Authorization failed" response triggers one re-authentication and retry.
- A watchdog ping (`watchdog.get_events`) every 2 min while the portal was used in the last 10 min (streams count as use).

## Frontend notes

- State: TanStack Query for server data; active portal in `localStorage` (`lumen.portal`); per-page selections (group/category) in localStorage keyed by portal.
- Long lists (thousands of channels/posters, guide rows) are virtualized with `@tanstack/react-virtual`; the guide fetches EPG in blocks of 40 channels as rows scroll into view.
- iOS specifics: `playsInline`, `play()` called synchronously in the tap handler (autoplay unlock), `webkitEnterFullscreen` fallback, `viewport-fit=cover` + safe-area insets, inputs ≥16 px to avoid zoom, `apple-mobile-web-app-*` meta + manifest for Add to Home Screen.
- Layout: ≥900 px uses a left rail + sidebar groups (TV/desktop style); below that, bottom tab bar + horizontal group chips.

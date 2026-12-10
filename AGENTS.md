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

## Where things live

- Portal protocol: `server/src/stalker.ts`. Per-portal client cache and keep-alive: `clients.ts`.
- DB schema and query helpers: `server/src/db.ts`.
  - `sql.get/all/run(query, params)`. Params can be positional arrays or `{name}` objects for `:name` placeholders; node:sqlite rejects unknown named keys, so pass exactly the keys you use.
  - `tx(fn)` runs `fn` in a transaction.
  - Schema changes: add a migration keyed on `PRAGMA user_version`. The current schema only uses `CREATE IF NOT EXISTS`.
- Sync logic and scheduler: `server/src/sync.ts`. Streaming/session logic: `server/src/stream.ts`. Routes: `server/src/routes/*.ts`. App assembly: `server/src/app.ts`.
- Web:
  - pages in `web/src/pages/`
  - shared UI in `web/src/components/`
  - data hooks in `web/src/hooks.ts`
  - active portal context in `web/src/state.tsx`
  - fullscreen player context: `usePlayer()` in `components/PlayerOverlay.tsx`

## Testing quick reference (details: docs/TESTING.md)

- **Server:** `server/test/helpers/mockPortal.ts` is a configurable fake portal. Mutate `portal.state.fail/responses/authFailNext/...`.
  - `server/test/fixtures/fake-ffmpeg.mjs` fakes ffmpeg (`FAKE_FFMPEG=ok|fail|slow|...`).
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
- **HTTP 429:** `raw()` backs off once (Retry-After, capped at 30s, default 10s), then fails with a clear message. Portals rate-limit after about 8 quick logins, so don't hammer real portals while debugging.
- **Device IDs are never derived or sent unless configured** (`identity()` / `deviceIdParams()` in stalker.ts). This was a deliberate user decision. Don't reintroduce SHA256(MAC) defaults.
- `vod_items` PK includes `category_id`: the same movie can appear in several categories, and `__search` rows hold portal search hits. Look items up by `(portal_id, kind, id) LIMIT 1`.
- **V8 coverage quirks:** avoid `cond ? await a() : await b()` and a bare `if` right after an `await`. Both produce phantom, uncoverable branches. See docs/TESTING.md.
- `/stream/:sid/r` is origin-gated per session (`Session.origins`). Keep it that way so the stream proxy can't be used as an open proxy.
- **NUC deployment:** `terraform/` runs on the NUC as the VirtualBox owner and manages the existing `lumen-tv` VM, boot job, Compose deployment, and tailnet-only HTTPS. Keep its host-local Terraform state private and preserve the guest disk. See `docs/DEPLOYMENT.md` for the deployment workflow.
- The `logo` image state race: `Logo` remembers the *failed src*, not a boolean. Don't reintroduce an effect that resets it.

## Status (keep updated)

- Implemented:
  - portal management, sync, and live TV
  - guide with catch-up
  - movies/series with resume
  - search, favorites, recents
  - group hiding and password gate
  - PWA install, Docker
- Tests: 427 (server 251, web 176). Both packages are at 100% coverage, enforced in CI.
- Verified: full API flow against the mock portal, and a real ffmpeg remux (H.264 + AC3 → HLS with AAC) inside the Docker image. Verified against the user's real portal: auto-detected MAG270, synced 122 groups, 12,262 channels and 125 VOD categories, and played a live channel (720p H.264/AAC HLS, natively playable on iPhone). Still open with that portal: only 10 EPG rows and 0 series categories synced. Not yet investigated.
- Known minor items, not bugs today:
  - `PlayerOverlay` and `VodDetail` queries aren't gated on `pid > 0`. Harmless, because pages only render them once a portal exists.
  - The array `StalkerClient.paged` passes to `onPage` for page 1 grows as later pages arrive. Callers must consume it immediately.
- Next up: see `docs/ROADMAP.md`. Top items: HEVC-aware remux, XMLTV EPG, seekable VOD remux.

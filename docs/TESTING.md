# Testing

Both packages use **Vitest** with V8 coverage. Coverage thresholds are **100% lines, statements, functions and branches**, and are enforced: `npm run coverage` fails below that.

```bash
npm test                 # all tests (server, then web)
npm run coverage         # with coverage + thresholds
npm test -w server       # one package
cd server && npx vitest run test/stream.test.ts   # one file
cd web && npx vitest     # watch mode
```

HTML reports are written to `server/coverage/` and `web/coverage/`. Both are git-ignored.

## Server (`server/`)

- Config: `server/vitest.config.ts`. Settings:
  - `pool: 'forks'`: each test file runs in its own process, so the SQLite DB and module state are isolated per file.
  - Coverage includes `src/**`, except `src/index.ts`, the process entry. It only calls `buildApp()`, listens, and wires signals. All logic is in covered modules.
- `server/test/setup.ts`:
  - Gives each file a fresh temp `DATA_DIR`.
  - Points `WEB_DIST` at a nonexistent dir.
  - Sets `FFMPEG_PATH` to the fake ffmpeg.
  - Silences logs.
- `server/test/helpers/mockPortal.ts`: an in-process **fake Stalker portal** on a random port. It implements every API call Lumen uses, plus stream endpoints (HLS playlists with keys, TS, range-capable MP4, images). Tests change behaviour by mutating `portal.state`:
  - `fail['itv.get_genres'] = 'http500' | 'http403' | 'http401' | 'badjson' | 'empty' | 'authfail' | 'destroy'`
  - `responses['vod.create_link'] = { cmd: '…' }` (or a function of the query)
  - `authFailNext = 1`, which simulates token expiry
  - `layout = 'portal'`, which moves the API to `/portal.php`
  - `perPage`, `channels`, `movies`, `seasons`, `profile`, …

  `portal.calls` records `type.action` for assertions.
- `server/test/fixtures/fake-ffmpeg.mjs`: a stand-in for ffmpeg. Select its behaviour with `FAKE_FFMPEG=ok|fail|silent-fail|slow|empty|crash|no-version`, and dump its argv with `FAKE_FFMPEG_ARGS=<file>`. When the output ends in `.mp4` (downloads), `ok` prints a Duration line and `-progress` output in timed chunks, writes the file and exits; `FAKE_FFMPEG_NODURATION=1` drops the Duration line. For live captions (output `pipe:1` with `s16le`) it writes `FAKE_FFMPEG_PCM_SECONDS` (default 25) of 16 kHz PCM: a square wave, or with `FAKE_FFMPEG_PCM=silence` silence, or with `=bit` 1 s of sound, 2 s of quiet, then sound. The real ffmpeg path is verified separately in Docker (see below).
- `server/test/helpers/ts.ts` builds MPEG-TS for tests: `segment(items)` (PAT, PMT, one small PES per video/audio frame, PCRs), `pesTimes`/`pcrs` to read them back, and `laggingStream()`, a stream packaged like the real provider whose video DTS lag (audio segments after its picture), used by `tsfix.test.ts` and the proxy tests.
- Route tests use `buildApp({ logger: false })` and `app.inject()`. No ports are opened.
- Test hooks exported by the source:
  - `cleanupTick(now)`, `resetFfmpegCheck()` and `streamTiming` in `stream.ts`
  - `downloadLimits`, `activeDownloadDone()`, `initDownloads()`, `stopDownloads()` and `ffmpegArgs()` in `downloads.ts`
  - `schedulerTick()` in `sync.ts`
  - `watchdogTick()` in `clients.ts`
  
  `config` is a mutable object: tests set `config.appPassword`, `config.webDist` and `config.ffmpegPath`.

## Web (`web/`)

- Config: `web/vitest.config.ts` (jsdom, React plugin). Test files live in `web/test/core/` (api, hooks, state, App, components) and `web/test/pages/`.
- `web/test/setup.ts`:
  - Adds the jest-dom matchers.
  - Cleans up after each test (unmount, clear `localStorage`, unstub globals).
  - Stubs what jsdom lacks: `matchMedia`, `ResizeObserver`, and `HTMLMediaElement.play/load/canPlayType`.
  - **Globally mocks `@tanstack/react-virtual`**. jsdom has no layout, so the fake renders every row at `estimateSize`. Its `scrollToIndex`/`measure` spies are on `globalThis.__virtualizer`.
- `web/test/utils.tsx`:
  - `mockApi({ 'GET /api/portals': [...], 'POST /api/p/1/play': (call) => ... })` stubs `fetch`. Keys are `METHOD /path`. Unmatched calls get a 404. Use `reply(status, body)` for errors. It returns the recorded calls.
  - `renderWithProviders(ui, { route })` wraps the component in QueryClient (no retries), MemoryRouter, PortalProvider and PlayerProvider.
  - `setMatchMedia(fn)` controls media queries.
  - Fixtures: `makePortal()`, `makeChannel(i)`, `makeDownload()`.
- `web/test/fakeOpfs.ts`: an in-memory origin private file system (sync-handle and writable variants) and `chunked()` streamed responses, for `offline-copy`/`offline` tests. `offlineDeps` in `offline.ts` swaps the root directory and worker factory.
- `web/test/core/sw.test.ts` runs `public/sw.js` with fake `self`, `caches` and `fetch`. It is outside the coverage scope (`src/**`) but fully exercised.
- `hls.js` and `mpegts.js` are mocked per test file with `vi.mock`, so tests can fire player errors. VideoPlayer takes the native Safari path when `canPlayType` returns a non-empty string.

## Current numbers

| Package | Test files | Tests | Coverage (stmts / branches / funcs / lines) |
| --- | --- | --- | --- |
| server | 21 | 365 | 100 / 100 / 100 / 100 |
| web | 28 | 332 | 100 / 100 / 100 / 100 |

## V8 coverage quirks seen in this repo

- `cond ? await a() : await b()` gave the following `if` a negative "else" count, so the branch could never be covered. Write `await (cond ? a() : b())` instead (see `web/src/api.ts`).
- An `if` with no `else` right after an `await` can get an unstable implicit-else count. Prefer explicit `if/else` branches (see `PortalForm.save`).
- `web/test/pages/VodPage.unmeasured.test.tsx` has its own `vi.mock('@tanstack/react-virtual')` that returns no rows, to cover the "not yet measured" path. The global fake always renders every row.
- Page tests that render `VodDetail`, `SearchPage`, `PortalForm` or `SettingsPage` directly seed `['portals']` in the QueryClient first. Otherwise their queries run once with `pid = 0`.

## Conventions

- New source code ships with tests in the same change. Coverage must stay at 100%. Don't lower the thresholds.
- Prefer asserting behaviour: HTTP status and JSON, DB rows, rendered text, API calls made. Avoid asserting internals.
- Don't add `/* v8 ignore */` without a comment explaining why the code can't be exercised.
- If a branch is unreachable, delete it rather than ignoring it.

## Manual / integration checks (not automated)

- **Real ffmpeg remux:** build the Docker image. Generate an H.264 + AC3 TS with the container's ffmpeg (`-f lavfi -i testsrc … -c:a ac3 -f mpegts`). Serve it from a mock portal and play the channel. Verify with ffprobe that the segments contain `h264` + `aac` (stereo). This was verified on 2026-12-09.
- **UI smoke:** headless Chrome screenshots at 390×844 via an iframe wrapper. Chrome won't make a window narrower than ~500 px, so you can't screenshot a 390 px window directly.
- **Real portal:** add your portal in Settings, then:
  - Test connection.
  - Run a sync.
  - Play a live channel, a movie (with resume) and an episode.
  - Open the guide.
  - Try catch-up on an archive channel.

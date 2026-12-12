# Lumen server HTTP API

All JSON. Errors: `{ "error": "message" }` with an HTTP status (400 validation, 401 login required, 404, 409 stream session replaced by a newer one on the same portal (most providers allow one stream at a time), 410 expired stream session, 502 portal/upstream failure, 504 stream start timeout). `:pid` = portal id.

Static: client routes (e.g. `/live`) return `index.html`; unknown `/api/*`, `/stream/*` and `/assets/*` paths return a JSON 404.

When `APP_PASSWORD` is set, everything under `/api/*` (except `/api/auth*`) requires the `lumen_auth` cookie, which only the second login step (authenticator code) sets. Two exceptions let AirPlay receivers (which don't have the cookie) fetch video:
- `/stream/<sid>/…`: the random, short-lived session id is the key (unknown or ended ids → 410; ids replaced by a newer stream on the same portal → 409, so the app doesn't take the stream back). Starting a session (`POST /api/p/:pid/play`) still needs the cookie.
- `/api/downloads/:id/file?exp=…&sig=…`: a signed link from `GET /api/downloads/:id/link`, valid for 12 hours.

## Auth
| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/api/auth` | | `{required, ok, pending}`. `pending`: `'enroll'` \| `'totp'` while this browser holds a valid pending login (password done, code still to come), else `null`. |
| POST | `/api/auth/login` | `{password}` | Without `APP_PASSWORD`: `{ok: true}`. Otherwise `{ok: false, next: 'enroll' \| 'totp'}` + sets `lumen_pending` (random, server-side, 5 min, `Path=/api/auth`, `HttpOnly; SameSite=Strict`, `Secure` over HTTPS). **No session yet.** 401 wrong password; 429 when the address is locked out. |
| GET | `/api/auth/enroll` | `lumen_pending` cookie | First login only: `{secret, grouped, otpauthUrl, qr}` (`TotpEnrollment`; `qr` is an SVG data URL; `Cache-Control: no-store`). The same secret until a code confirms it. 401 no/expired pending login · 409 an authenticator is already set up · 404 without `APP_PASSWORD`. |
| POST | `/api/auth/totp` | `{code}` + `lumen_pending` cookie | Checks the 6-digit code (confirms enrollment the first time). `{ok: true}` + sets `lumen_auth` (one year, `HttpOnly; SameSite=Lax`, `Secure` over HTTPS) and clears `lumen_pending`. 401 `Wrong code` (a used or older time step counts as wrong; 5 wrong codes end the pending login) or `Sign-in expired. Enter your password again.` · 429 locked out · 404 without `APP_PASSWORD`. |
| POST | `/api/auth/logout` | | `{ok}` + clears `lumen_auth` and `lumen_pending` (and forgets the pending login) |

Lockout: wrong passwords and wrong codes count together, 10 per 15 min per address. Only a full login (password + code) clears the count.

TOTP: RFC 6238, SHA1, 6 digits, 30 s steps, ±1 step accepted, each step usable once. URI: `otpauth://totp/Lumen%20TV:<host>?secret=…&issuer=Lumen%20TV&algorithm=SHA1&digits=6&period=30`.

## Server, settings, portals
| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/api/status` | | `{ffmpeg: bool, settings}` |
| PUT | `/api/settings` | `{epgHours?: 3..168, audioLanguage?: '' \| 'eng' \| 'fre' \| … (server/src/tracks.ts LANGUAGES), downloadConcurrency?: 1..3, downloadWindow?: {start, end} \| null, deleteAfterSaveOffline?: bool, autoDeleteWatchedDays?: 0\|1\|3\|7\|30}` (download hours: different whole hours 0–23, server time; `start > end` wraps past midnight; null = any time. `deleteAfterSaveOffline`: the app deletes the server download once Save offline finishes. `autoDeleteWatchedDays`: ready downloads watched to the end (history position/duration ≥ 0.95) are deleted that many days later; 0 = off) | settings (raising `downloadConcurrency` starts queued downloads at once) · 400 out of range |
| GET | `/api/portals` | | `Portal[]` (no password; `has_password`, `sync` state) |
| GET | `/api/portals/:id` | | `Portal` |
| POST | `/api/portals/test` | portal fields | `{ok, apiUrl, serial, expiry, liveGroups}` — nothing saved |
| POST | `/api/portals` | `{url, mac, name?, serial?, device_id?, device_id2?, signature?, login?, password?, timezone?}` | `Portal`; starts a sync |
| PUT | `/api/portals/:id` | same; omit `password` to keep it | `Portal` |
| DELETE | `/api/portals/:id` | | `{ok}` (cascades) |
| POST | `/api/portals/:id/sync` | `{full?: bool, epgOnly?: bool}` | sync state |
| GET | `/api/portals/:id/sync` | | `{running, stage, progress, error, startedAt, finishedAt}` |
| GET | `/api/portals/:id/account` | | raw `account_info` from the portal |

## Library
| Method | Path | Query | Response |
| --- | --- | --- | --- |
| GET | `/api/p/:pid/live/categories` | | `[{id, title, hidden, censored, count}]` |
| GET | `/api/p/:pid/live/channels` | `category` = group id \| `all` \| `fav` \| `recent` | `Channel[]` incl. `now_title/now_start/now_stop` |
| GET | `/api/p/:pid/live/channels/:cid/epg` | | upcoming programs (falls back to portal short EPG) |
| GET | `/api/p/:pid/epg` | `from`, `to` (epoch s), `channels` (comma ids, max 200) | `{[channelId]: Program[]}` |
| GET | `/api/p/:pid/:kind/categories` | kind = `vod` \| `series` | `[{id, title, hidden, censored, count, synced_at}]` |
| GET | `/api/p/:pid/:kind/items` | `category`, `q`, `offset`, `limit` (≤200) — or just `q` for portal search. With both `category` and `q`, only that category's items that match like the global search (any word order, prefixes, typo tolerance), best match first, `total` = all matches (not the category count) | `{items, total, complete}` |
| GET | `/api/p/:pid/:kind/items/:id` | | item detail (no `cmd`) |
| GET | `/api/p/:pid/:kind/items/:id/seasons` | | `[{id, name, episodes: [{num, name, cmd}]}]` |
| GET | `/api/p/:pid/search` | `q` (≥2 chars). Words in any order, word prefixes, accent/punctuation/case-insensitive, one typo tolerated in long words; best matches first (see ARCHITECTURE.md, Search) | `{live, vod, series}` (at most 60 each) |
| GET | `/api/img` | `u` (http/https image URL) | proxied image (for http logos on https pages). Only hosts of the portals and of stored logos/posters: others → 403. |

## User data
| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/api/p/:pid/favorites` | `kind?` | `[{kind, id, name, poster, data}]` |
| PUT | `/api/p/:pid/favorites` | `{kind, itemId, title?, poster?, data?}` | `{ok}` |
| DELETE | `/api/p/:pid/favorites/:kind/:itemId` | | `{ok}` |
| GET | `/api/p/:pid/history` | `kind` (live\|vod\|episode), `prefix?` | `[{kind, id, name, poster, data, position, duration, watched_at}]` |
| PUT | `/api/p/:pid/history` | `{kind, itemId, title?, poster?, data?, position?, duration?}` | `{ok}` |
| DELETE | `/api/p/:pid/history/:kind/:itemId` | | `{ok}` |
| PUT | `/api/p/:pid/categories/:kind/:id` | `{hidden: bool}` | `{ok}` |

## Playback
| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/p/:pid/play` | `{kind:'live', id}` · `{kind:'vod', id, start?}` · `{kind:'episode', seriesKind, seriesId, cmd, episode, start?}` · `{kind:'catchup', channelId, programId}`; any of them may add `audio: n` (input audio track, server-converted streams) | `{sessionId, url, type: 'hls'\|'file'\|'ts', offset, seek}` |
| GET | `/api/streams/:sid` | | `{ok: true}` while the play session exists; 409 replaced by a newer stream on the same portal, 410 unknown (ended, or the server restarted). The player asks this when it waits for data after it has played. |
| GET | `/api/streams/:sid/tracks` | | `{native, audio: [{index, language, title, codec, channels}], selected}`. Server-converted (remux) streams only; others answer `{native: true, audio: [], selected: null}` and the player reads the tracks itself. Waits up to 20 s for ffmpeg's input listing. 410 unknown session. |
| GET | `/stream/:sid/index.m3u8` | | HLS playlist (proxied or ffmpeg output) |
| GET | `/stream/:sid/r?u=<base64url>` | `Range` supported | proxied HLS sub-resource (segment, key, variant playlist). Only origins this session's playlists referenced are allowed; anything else → 403. Movie/episode segments come from the session's cache (fetched from the provider once, for the player and live captions). MPEG-TS segments whose video decode times lag by 2 s or more are repaired: each carries the audio of its own time range, with the video's DTS and PCR moved forward (PTS unchanged), so the response can differ from the provider's bytes; `Range` applies to what is sent. |
| GET | `/stream/:sid/segNNNNN.ts` | | ffmpeg segment |
| GET | `/stream/:sid/file` | `Range` supported | proxied VOD file |
| GET | `/stream/:sid/live.ts` | | raw TS passthrough |

Player contract: play `url`; if `seek > 0` seek there after metadata; report progress as `offset + currentTime`.

### Live captions
| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/captions` | | `{available}`: the whisper model is installed |
| POST | `/api/captions` | `{downloadId, from?}` or `{sessionId, from?}` (seconds) | `{id}`. Stops any other caption job first (one at a time). 503 not installed, 404 download not ready or live TV (`No captions for live TV yet`), 410 play session gone (`Stream session expired`: ask for the stream again), 409 play session replaced by a newer stream on the same portal (don't ask for it again), 400 neither id. |
| GET | `/api/captions/:id?after=<s>` | | `{status: 'running'\|'done'\|'failed', error, from, at, cues: [{start, end, text}]}`: cues ending after `after`; `at` = transcribed up to (video seconds). 404 once stopped. |
| DELETE | `/api/captions/:id` | | `{ok}`. Jobs not polled for 60 s stop on their own. |

## Downloads

| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/api/downloads` | | `{items: Download[], freeBytes, reserveBytes, window, deleteAfterSaveOffline, autoDeleteWatchedDays}` (`window` = download hours or null; the last two are the space settings; all portals, newest first; `freeBytes` null if unknown; `reserveBytes` = space always kept free) |
| POST | `/api/p/:pid/downloads` | `{request: {kind:'vod', id} \| {kind:'episode', …play body}, itemId, title, subtitle?, poster?, data?}` | `Download`. Adding an existing item returns it; a failed one is re-queued. 400 for other kinds or missing itemId/title, 404 unknown portal, 507 when free space is already below the reserve. |
| GET | `/api/downloads/:id/link` | | `{url}`: the file URL, signed when a password is set (works without the cookie for 12 h; used for playback so AirPlay works) · 404 unless ready |
| POST | `/api/downloads/:id/retry` | | `Download` (re-queued if it had failed) · 404 |
| DELETE | `/api/downloads/:id` | | `{ok}`. Cancels a running download and removes the file · 404 |
| GET | `/api/downloads/:id/file` | `Range` (single range), `?dl=1` | `video/mp4` (200/206/416). `dl=1` adds `Content-Disposition: attachment`. 404 unless ready. |

`Download` = `{id, portalId, kind: 'vod'|'episode'|'recording', itemId, startAt, endAt (recordings; else null), title, subtitle, waiting (queued but outside the download hours), poster, data, request, status: 'queued'|'downloading'|'ready'|'failed', progress (0–1 or null), bytes, speed (bytes/s while downloading, else null), duration (s), error, createdAt}`. `error` is also set to `Retrying: …` on a `downloading` row between automatic tries.

`POST /api/downloads/:id/start` starts a queued download now, outside the download hours (in memory only) · 404.

### Recordings (live TV)

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/p/:pid/recordings` | `{channelId, start, end, title, subtitle?, poster?}` (unix seconds; a start in the past = now; at most 8 h) | `Download` with `kind: 'recording'`, `status: 'scheduled'` (or `'downloading'` = recording now). The same channel + start twice returns the existing one. 400 bad times / missing title, 404 portal or channel, 507 disk at the reserve. |
| POST | `/api/downloads/:id/stop` | | `{download}`: a running recording stops and keeps what it has (then `ready`); a scheduled one is cancelled (`download: null`). 404 not a recording. |

Recordings can't be retried (`POST …/retry` → 400). Delete (`DELETE /api/downloads/:id`) throws a recording away at any stage.

### Followed shows (auto-download new episodes)

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/follows` | | `Follow[]` (newest first) |
| POST | `/api/p/:pid/follows` | `{kind: 'series'\|'vod', seriesId, title, poster?}` | `Follow`. Episodes already out are remembered, not downloaded. Following again returns the existing one. 400 bad body, 404 unknown portal or show |
| DELETE | `/api/p/:pid/follows/:kind/:seriesId` | | `{ok}` · 404 |
| POST | `/api/follows/check` | | `{queued}`: checks every followed show now and queues new episodes |

`Follow` = `{portalId, kind, seriesId, title, poster, episodes (seen so far), createdAt, checkedAt, error (last check's failure or null)}`. The server also checks 1 minute after start and every 6 hours.

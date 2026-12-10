# Lumen server HTTP API

All JSON. Errors: `{ "error": "message" }` with an HTTP status (400 validation, 401 login required, 404, 410 expired stream session, 502 portal/upstream failure, 504 stream start timeout). `:pid` = portal id.

Static: client routes (e.g. `/live`) return `index.html`; unknown `/api/*`, `/stream/*` and `/assets/*` paths return a JSON 404.

When `APP_PASSWORD` is set, everything under `/api/*` (except `/api/auth*`) and `/stream/*` requires the `lumen_auth` cookie.

## Auth
| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/api/auth` | | `{required, ok}` |
| POST | `/api/auth/login` | `{password}` | `{ok}` + sets cookie |
| POST | `/api/auth/logout` | | `{ok}` + clears cookie |

## Server, settings, portals
| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/api/status` | | `{ffmpeg: bool, settings}` |
| PUT | `/api/settings` | `{epgHours: 3..168}` | settings |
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
| GET | `/api/p/:pid/:kind/items` | `category`, `q`, `offset`, `limit` (≤200) — or just `q` for portal search | `{items, total, complete}` |
| GET | `/api/p/:pid/:kind/items/:id` | | item detail (no `cmd`) |
| GET | `/api/p/:pid/:kind/items/:id/seasons` | | `[{id, name, episodes: [{num, name, cmd}]}]` |
| GET | `/api/p/:pid/search` | `q` (≥2 chars) | `{live, vod, series}` |
| GET | `/api/img` | `u` (http/https image URL) | proxied image (for http logos on https pages) |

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
| POST | `/api/p/:pid/play` | `{kind:'live', id}` · `{kind:'vod', id, start?}` · `{kind:'episode', seriesKind, seriesId, cmd, episode, start?}` · `{kind:'catchup', channelId, programId}` | `{sessionId, url, type: 'hls'\|'file'\|'ts', offset, seek}` |
| GET | `/stream/:sid/index.m3u8` | | HLS playlist (proxied or ffmpeg output) |
| GET | `/stream/:sid/r?u=<base64url>` | | proxied HLS sub-resource (segment, key, variant playlist). Only origins this session's playlists referenced are allowed; anything else → 403. |
| GET | `/stream/:sid/segNNNNN.ts` | | ffmpeg segment |
| GET | `/stream/:sid/file` | `Range` supported | proxied VOD file |
| GET | `/stream/:sid/live.ts` | | raw TS passthrough |

Player contract: play `url`; if `seek > 0` seek there after metadata; report progress as `offset + currentTime`.

# Stalker / Ministra portal API (as used by Lumen)

There is no official public spec; this documents what `server/src/stalker.ts` relies on and the quirks seen in the wild. When a provider misbehaves, start here.

## Endpoint & request format

- API URL is one of (tried in order, first that handshakes wins, saved to `portals.api_url`):
  - `<url>` itself if it ends in `.php`
  - `<base>/portal.php` and `<base>/server/load.php`, where `<base>` is the URL with a trailing `/c`, `/server`, `/*.php` removed
  - `<origin>/portal.php`, `<origin>/stalker_portal/server/load.php`
- Every call: `GET <api>?type=<type>&action=<action>&...&JsHttpRequest=1-xml`
- Headers sent:
  - `User-Agent: Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3`
  - `X-User-Agent: Model: MAG250; Link: WiFi`
  - `Cookie: mac=<URL-encoded MAC>; stb_lang=en; timezone=<IANA tz>`
  - `Referer: <portal url>`
  - `Authorization: Bearer <token>` (after handshake)
- Response: JSON `{ "js": ... }`. Auth problems come back as plain text `Authorization failed.` (often HTTP 200) or 401 → Lumen re-handshakes once and retries.

## Authentication

| Call | Params | Notes |
| --- | --- | --- |
| `stb.handshake` | `token=`, `prehash=0` | Returns `js.token`, `js.random`. No Authorization header. |
| `stb.do_auth` | `login`, `password`, (`device_id`, `device_id2` only if configured) | Only if the portal uses login auth. |
| `stb.get_profile` | `sn`, `signature`, (`device_id`, `device_id2` only if configured), `stb_type=MAG250`, `hw_version`, `metrics` (JSON), `timestamp`, `ver`, … | Registers the device. `status != 0` with no `id` → rejected (Lumen surfaces `msg`). `blocked = 1` → MAC blocked. |
| `watchdog.get_events` | `init=0`, `cur_play_type=1`, `event_active_id=0` | Keep-alive, every ~2 min while active. |
| `account_info.get_main_info` | | `phone` / `end_date` usually holds the expiry date string. |

Device identity (`identity()`):
- `serial` defaults to `MD5(MAC).toUpperCase().slice(0, 13)`
- `signature` defaults to `SHA256(serial + MAC).toUpperCase()`
- `device_id` / `device_id2` are **never derived**. They are sent only when configured on the portal. `device_id2` falls back to `device_id`. If none are set, the `device_id`/`device_id2` params and `metrics.uid` are left out of `get_profile` and `do_auth` entirely.

## Live TV

| Call | Params | Returns |
| --- | --- | --- |
| `itv.get_genres` | | `[{id, title}]` (`id='*'` = All, skipped) |
| `itv.get_all_channels` | | `{data: [channel]}` — may be unsupported/huge; fallback below |
| `itv.get_ordered_list` | `genre=*`, `p=<page>`, `sortby=number`, `fav=0` | `{total_items, max_page_items, data}` |
| `itv.create_link` | `cmd=<channel.cmd>`, `series=`, `forced_storage=undefined`, `disable_ad=0`, `download=0` | `{cmd: "ffmpeg http://…"}` — strip the `ffmpeg `/`ffrt `/`auto ` prefix. Links are tokenized and short-lived. |
| `itv.get_epg_info` | `period=<hours>` | `{data: {<ch_id>: [program]}}` |
| `itv.get_short_epg` | `ch_id`, `size` | `[program]` — used when bulk EPG has nothing for a channel |

Channel fields used: `id`, `number`, `name`, `logo` (absolute URL, `/path`, or bare filename → `<portal>/misc/logos/320/<file>`), `cmd` (or `cmds[0].url`), `tv_genre_id`, `xmltv_id`, `tv_archive`/`enable_tv_archive`, `tv_archive_duration` (hours), `censored`.

Program fields used: `id`, `ch_id`, `name`, `descr`, `start_timestamp`, `stop_timestamp` (fallback: `start + duration`).

## Catch-up

`tv_archive.create_link` with `cmd=auto /media/<program_id>.mpg`. This is the most common scheme but **portal-dependent**; some providers use flussonic-style `?utc=&lutc=` URLs instead. Only offered for channels with `tv_archive=1`, programs that started within `tv_archive_duration` hours.

## Movies (VOD) and series

| Call | Params | Returns |
| --- | --- | --- |
| `vod.get_categories` / `series.get_categories` | | `[{id, title, censored}]` |
| `vod.get_ordered_list` / `series.get_ordered_list` | `category=<id>`, `p`, `sortby=added`, `genre=*` (`search=<q>` for search) | paged list |
| `series.get_ordered_list` (seasons) | `movie_id=<series id>`, `season_id=0`, `episode_id=0` | seasons: `{id, name, series: [1,2,…], cmd}` |
| `series.get_ordered_list` (episodes) | `movie_id`, `season_id=<id>`, `episode_id=0` | used only when a season has no `series` array: `{name, series_number, cmd}` |
| `vod.create_link` | `cmd=<item or season cmd>`, `series=<episode number or empty>` | `{cmd: "ffmpeg http://…/file.mp4"}` |

Item fields used: `id`, `name`, `o_name`, `description`, `year`, `rating_imdb` (ignores `N/A`) / `rating_kinopoisk`, `screenshot_uri` / `cover_big` / `pic`, `cmd`, `time` (minutes), `genres_str`, `director`, `actors`, `added`, `series` (array of episode numbers for "vod-style" series), `is_series`.

Two series layouts exist: (1) a VOD item with a `series` array → one season, episodes play via `vod.create_link&series=N`; (2) dedicated `type=series` with seasons as above. Both are normalized by `GET /api/p/:pid/:kind/items/:id/seasons`.

**has_files portals** (seen in the wild): movies and episodes have no usable `cmd`. List the files with `vod.get_ordered_list&movie_id=<id>&season_id=<season or 0>&episode_id=<episode id or 0>` (each file has `id`, `quality`, `languages`, and a tokenless `cmd` URL that answers 403), then call `vod.create_link&cmd=/media/file_<fileId>.mpg`. For an episode, also send `series=<episode number>`. Without it the portal returns the series' **first episode** (with a different audio track) whatever file id you ask for.

## Quirks & tips

- `max_page_items` is commonly 14; big catalogs mean many requests → lazy per-category sync.
- Concurrency: keep it low (3); some portals rate-limit or ban.
- One stream per MAC is typical; concurrent create_link calls may invalidate earlier links.
- Some portals return `create_link` URLs pointing at `localhost` for channels that need the raw `cmd` instead.
- Times in EPG are epoch seconds; the `timezone` cookie affects the human-readable fields only.
- 403 on every candidate usually means the MAC isn't registered (or the IP is blocked).

## Redirects

Some portals answer `load.php` with a 302 to another host. Follow the redirect yourself and keep every header (Cookie, Authorization, UA). Standard `fetch` strips the cookie on cross-host redirects. Without it the portal answers `get_profile` with `status: 2, msg: "Authentication request"` for every MAC.

## Profile status codes seen in the wild

- `status: 2` "Authentication request": the portal didn't see a valid MAC cookie.
- `status: 1` "Device conflict - device_id mismatch": despite the wording, this commonly means the **STB model** is wrong. The portal remembers the model (`stb_type`) the account was first used with. One real portal rejected MAG250, MAG254, MAG322 and MAG424 with this message and accepted MAG270, all with no device_id sent. A genuinely different stored device_id gives the same message.
- HTTP 429: the portal rate-limits handshakes. About 8 in quick succession trips it, and 10s spacing doesn't.

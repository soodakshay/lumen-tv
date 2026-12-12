# Changelog

All notable changes to Lumen TV. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.3.0] - 2026-12-11

### Added

- **Two-factor login.** With `APP_PASSWORD` set, the password is now followed by a 6-digit code from an authenticator app (Apple Passwords, Google Authenticator, 1Password…). The first login shows a QR code, an **Add to an authenticator app** link for the iPhone itself, and the backup key (with Copy) until a code confirms it. The code field fills in from iPhone's Passwords. Lost phone: `npm run reset-totp` (or the Docker command in the README) resets it. Without `APP_PASSWORD` nothing changes: no login, no second step.
- **Play from the beginning** button in the player for movies and episodes (episodes used to always resume). A stream converted on the server from a later point is requested again from the start.
- **Smarter search** for channels, movies and series. Words match in any order and as prefixes ("generation star trek", "star trek next gen" find "Star Trek: The Next Generation"), punctuation, accents and case are ignored, "&" and "and" match each other, and provider decorations such as `EN |`, `UK:`, `[4K]`, `FHD` and `(2019)` don't get in the way. Stop words (the, a, an, of) are ignored in what you type. If nothing matches, one typo is tolerated in words of 5+ letters ("generaton"). Results are ranked: exact title, starts with your text, words in order, any order, then typos; shorter titles first. Apostrophes are dropped ("Grey's Anatomy" is found by "greys" and "grey's"). Searching inside a movie or series category uses the same matching and ranking. Titles are normalized once at sync time into a new `search` column (database migration, existing rows are backfilled on first start), so a 100,000-title catalog answers in about 25 ms. The API is unchanged.
- **`TRUST_PROXY` setting** for running behind a reverse proxy (default: none). It lists the proxies whose `X-Forwarded-For`, `-Proto` and `-Host` headers are believed, so the login lockout counts each real client address (not the proxy's), `Secure` cookies are set for HTTPS requests that came through the proxy, and the authenticator label shows the public host name. docker-compose.yml passes it through from `.env`. New docs/DEPLOYMENT.md section "Public access via reverse proxy".
- **Sign-in alerts through ntfy.** Set `NTFY_URL` (a full ntfy topic URL; empty = off) and Lumen sends a push when a full login (password and code) comes from an address that has never signed in before ("Lumen TV: new sign-in": address, browser/OS, time), and when an address is locked out ("Lumen TV: login locked for <ip>", at most once per address per lockout window). Known addresses are kept in the new `login_ips` table (migration 3). Sending is fire-and-forget with a 3 s timeout; failures are logged and never affect the login.
- **Automatic updates on the NUC**: every commit on `develop` is deployed once CI passes. Plans that would change the VM itself are left for a manual apply. See docs/DEPLOYMENT.md.

### Changed

- **Session cookies and signed download links** are now keyed on the password and the authenticator secret instead of the password alone (see Security). Every device signs in again once after updating.
- **Forwarded headers** (`X-Forwarded-For`, `-Proto`, `-Host`) are only believed from `TRUST_PROXY` addresses (see Security).
- whisper (live captions) leaves one CPU core free for streaming by default (`WHISPER_THREADS`).
- Server-converted movies no longer use ffmpeg's `-reconnect_streamed`, which could fetch a file without a Content-Length again and again.

### Security

- **New-address and lockout alerts** (see Added), so a sign-in from somewhere unexpected or a password-guessing run is noticed.
- **Forwarded headers are only believed from `TRUST_PROXY` addresses.** The `Secure` cookie flag used to follow any request's `X-Forwarded-Proto`; it now follows the protocol Fastify derives from trusted proxies only. **Behind Tailscale Serve, set `TRUST_PROXY` to keep `Secure` cookies** (see docs/DEPLOYMENT.md); without it the cookies still work, just without the flag. A client can't fake its address for the login lockout.
- **Two-factor login (TOTP).** A correct password alone no longer signs in: it only grants a random, server-side, 5-minute pending login that the code step accepts. Codes: RFC 6238 (SHA1, 6 digits, 30 s, ±1 step), compared in constant time, each time step usable once. Wrong codes count toward the same lockout as wrong passwords (10 per 15 min per address), 5 wrong codes end a pending login, and only a full login clears the count.
- **Session cookies and signed download links can no longer be made from the password alone.** They used to be an HMAC of `APP_PASSWORD`, so anyone who knew it could forge a cookie. They are now keyed on the password and the authenticator secret. **Every device has to sign in again once** after updating (password, then setting up the authenticator), and signed AirPlay links from before the update stop working.

### Removed

- **Skip intro** in the player. It didn't work reliably. Up next is unchanged. Intro spots that earlier versions stored on the device (`lumen.intro.*` in the browser's storage) are no longer used.

### Fixed

- **Screen Mirroring to a TV didn't play the video** ("This stream could not be decoded on this device"). During mirroring iOS sent the video itself to the TV, which then had to load it from the server; TVs outside Tailscale can't reach it. The player now keeps the video on the phone, so mirroring shows it. AirPlaying the video itself is a per-device setting (Settings → AirPlay video to the TV, off by default) for TVs that can reach the server, such as an Apple TV with Tailscale.
- **Episodes froze, started 2 minutes in, or stalled after seeking or resuming** (downloads of the same episodes played fine). Some providers package episodes with the picture's decode times running about 2 minutes behind its display times, so each part of the stream carried the sound of two minutes earlier and the first parts had none. Players only fetch the parts around the playing position, so they lacked the sound they needed. The server now repairs such parts as it passes them on: each gets its own sound (taken from the later parts where the provider put it) and corrected decode times. Display times aren't changed, so picture and sound stay in sync. Downloads weren't affected: ffmpeg reads the whole episode and writes each track's timing separately. Live captions read the same repaired parts, so they now also work from the start of such episodes (they stopped with "Error opening output files").
- **Movies and episodes stuttered with live captions on.** Captions opened a second stream from the provider, and providers that allow one stream per box throttled or interrupted the player's. Captions now read the player's own stream through the server: each part of a movie or episode is fetched from the provider once and shared by the player and captions. Turning CC on doesn't restart the video, and seeking works as without captions.
- **Episodes kept loading or failed to start.** Some providers leave about one connection in ten unanswered, and one such request could stall or fail playback. The server now starts another try when the provider doesn't answer within 2 s (up to 3, first answer wins), retries from the redirect that failed instead of the single-use play link, and follows a play link only once. Each part of a movie or episode is fetched from the provider once per session (Safari asks for parts in pieces). Server-converted streams reconnect after network errors and give up on a connection that doesn't answer within 15 s.
- **A stream that breaks off during playback** (e.g. the server restarted) continues from the same point by itself (also right after a seek: from where you seeked, not from before it), within a few seconds: a player that waits for data asks the server whether its stream still exists instead of waiting 25 s. A spinner that lasts 25 s gives up instead of turning forever. **Try again** now continues from where the video was instead of the start.
- **Two devices could take the stream from each other.** Most providers allow one stream at a time, so starting one ends the other device's; that device then asked for the stream again (and so on). It now says "Another stream started on this portal" instead; **Try again** takes the stream back on purpose. Live captions follow the same rule.
- **Live captions drifted ahead of the video** (showing lines from later in the show, further with time). Gaps in the audio, common in provider streams, were skipped instead of counted. They are now filled with silence, so captions stay in line with the picture.
- **Live captions came up to 10 s early** after resuming or seeking into the middle of a line, and when a line crossed the 10 s point where audio was cut for transcription. Audio is now cut at quiet moments, and the end of a line before a pause is transcribed on its own.
- **Live captions came 10 s late** when they started (turned on, seek or resume) just after the start of one of a stream's 10-second parts. ffmpeg landed in the part before and took the gap for a jump in the stream's timestamps. Captions now follow the timestamps as players do.
- **Live captions after seeking:** the line from before the seek disappears as soon as the seek starts (it stayed while the new part loaded, and indefinitely when paused). Captions already made are kept, so seeking back into a part already captioned shows them at once instead of starting over.
- **Chrome stopped with "Couldn't load this stream"** at gaps in a stream's audio. Chrome now plays HLS through hls.js instead of its own HLS support; Safari and iPhone keep their native player.

## [0.2.0] - 2026-12-10

### Added

- **Downloads**: save movies and episodes on the server as MP4 (video copied, every audio track as stereo AAC), with progress, speed, automatic retry once, Retry / Retry all failed, delete, and a free-space reserve (`DOWNLOAD_MIN_FREE_GB`, default 5 GB). 1–3 downloads at once (Settings). A show's episodes are grouped under the show. **Download season** queues a whole season.
- **Download hours** (Settings): queued downloads start only in a time window; **Start now** overrides.
- **Auto-download new episodes** of followed shows (checked every 6 hours, or **Check now**).
- **Save offline**: keep a copy of a download on the iPhone and watch it with no connection. The app now opens offline (service worker precaches the whole app) and lists what's on the device.
- **Free up server space** (Settings): delete a download from the server once it's saved offline; delete watched downloads after 1, 3, 7 or 30 days.
- **Record live TV**: **Record** on a program in the TV guide (one minute early, two minutes late). Recordings are scheduled, reconnect when the stream drops, can be stopped early, survive server restarts, and then behave like downloads. A recording pauses a running download when the provider allows one stream.
- **Live captions (CC)**: English captions made from the audio on your own server with whisper.cpp (built into the Docker image), for movies, episodes and downloads. On/off button in the player, remembered.
- **Audio & subtitles**: a player menu to switch audio tracks and turn provider subtitles on or off; **Preferred audio language** (Settings) is picked automatically, including on server-converted streams.
- **Up next** (with a 5 s countdown into the next episode, across seasons) and **Skip intro** (learned per show).
- **AirPlay** and **picture in picture** buttons. Download files get signed links so an Apple TV can fetch them without the login cookie.
- **Fill screen** toggle in the player; in landscape the title bar floats over the video and fades.
- `CHANGELOG.md`, `SECURITY.md`, `docs/GETTING_STARTED.md`.

### Changed

- Stream sessions (`/stream/…`) no longer need the login cookie: they are random, short-lived ids (needed for AirPlay). Starting a stream still requires the login.
- The Docker image runs the app as the unprivileged `node` user (an entrypoint hands `/data` to it on start).
- Server-converted streams log at `info` level so the audio tracks can be listed.
- The NUC VM example (`terraform/`) uses 4 vCPUs (for captions) and a 100 GB disk.

### Security

- **Fixed: login bypass.** Percent-encoded paths such as `/%61pi/portals` reached the API without the password, because the check compared the raw URL while the router decodes it. The check now uses the route the router matched. Update if your server is reachable by anyone else.
- Wrong passwords are limited to 10 per 15 minutes per address.
- The login cookie is `Secure` over HTTPS (directly or behind a proxy that sends `X-Forwarded-Proto: https`).
- `/api/img` only fetches from hosts your portals use (portal hosts and the hosts of stored logos and posters), so it can't be used to reach other machines on your network.
- Stream and caption errors no longer include the provider's stream URL (it carries an access token).
- Responses carry `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`.

## [0.1.0] - 2026-12-09

First release: Stalker portal login with automatic STB model detection, live TV with groups, favorites and recents, TV guide with catch-up, movies and series with resume, history, search, multiple portals, group hiding, optional password, PWA install, ffmpeg remux for iPhone, Docker image.

[Unreleased]: https://github.com/soodakshay/lumen-tv/commits/develop
[0.3.0]: https://github.com/soodakshay/lumen-tv/releases/tag/v0.3.0

# Changelog

All notable changes to Lumen TV. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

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

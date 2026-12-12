# Getting started

This guide takes you from nothing to watching on your iPhone in about 15 minutes. You need:

- An IPTV subscription for a **Stalker / Ministra portal**: a portal URL plus a MAC address (the kind used with MAG boxes).
- A computer that stays on: a mini PC, NAS, home server or Mac. It runs the Lumen server.
- An iPhone (or iPad, or any browser).

> Lumen contains no channels or portals. Use only a subscription you're entitled to.

## 1. Install Docker on the server

- **macOS / Windows**: install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and start it.
- **Linux**: install Docker Engine and the Compose plugin ([docs](https://docs.docker.com/engine/install/)), e.g. on Ubuntu:

  ```bash
  curl -fsSL https://get.docker.com | sh
  sudo usermod -aG docker $USER   # then log out and back in
  ```

Check it works: `docker compose version`.

Prefer no Docker? See README → *Option 2: Local Node* (Node 24+ and ffmpeg). Live captions then also need whisper.cpp (see `Dockerfile`).

## 2. Get Lumen and set a password

```bash
git clone https://github.com/<you>/lumen-tv.git   # this repository's URL
cd lumen-tv
cp .env.example .env
```

Edit `.env`:

```bash
APP_PASSWORD=pick-a-long-password   # asked once per device
TZ=Europe/London                    # your timezone (IANA name)
```

Always set `APP_PASSWORD`, even at home. `.env` stays on your machine (it's ignored by git).

## 3. Start it

```bash
docker compose up -d --build
```

The first build takes a few minutes (it compiles whisper.cpp for live captions). Then check:

```bash
docker compose logs -f        # wait for "Server listening at http://…:8787", then Ctrl-C
```

Open `http://<server-ip>:8787` in a browser on the same network. (`<server-ip>`: e.g. `ip addr` on Linux, System Settings → Network on a Mac.)

## 4. Reach it from your iPhone, at home and away (recommended: Tailscale)

Over plain `http://` on your LAN everything plays, but iOS only allows **Save offline** (watching downloads without a connection) on **HTTPS**. The easiest way to get HTTPS, and to watch away from home without opening your router, is [Tailscale](https://tailscale.com) (free for personal use):

1. Install Tailscale on the server and on the iPhone, and sign in to the same account on both.
2. In the Tailscale admin console, enable **MagicDNS** and **HTTPS certificates**.
3. On the server:

   ```bash
   sudo tailscale serve --bg 8787
   ```

   This serves Lumen at `https://<server-name>.<your-tailnet>.ts.net` (shown by `tailscale serve status`).
4. Use that HTTPS address on the iPhone from now on, at home and away.

To watch on a TV, use **Screen Mirroring** from the iPhone's Control Center (any AirPlay TV). For the AirPlay button that sends the video itself, turn on Settings → **AirPlay video to the TV** on that device, and install Tailscale on the Apple TV (it fetches the video from your server). Smart TVs can't run Tailscale, so keep the setting off for them.

Never forward port 8787 on your router. If you must expose Lumen publicly, see [DEPLOYMENT.md](DEPLOYMENT.md).

## 5. Install the app on the iPhone

1. Open the address from step 4 (or `http://<server-ip>:8787`) in **Safari**.
2. Sign in with your `APP_PASSWORD`. The first time, Lumen then shows a QR code and a backup key for two-factor login: tap **Add to an authenticator app** (or copy the key into Apple Passwords / your authenticator), save the backup key somewhere safe, and enter the 6-digit code. Later logins ask for the password and a current code. Lost the phone? See [DEPLOYMENT.md](DEPLOYMENT.md#resetting-two-factor-login-lost-phone).
3. Tap **Share → Add to Home Screen**. Open Lumen from the Home Screen from now on: it runs full screen and keeps working offline for saved videos.

## 6. Add your portal

**Settings → Add portal**:

1. **Portal URL**: exactly what your provider gave you (e.g. `http://portal.example.com/c/`).
2. **MAC address**: the one registered with your provider.
3. Leave **Advanced** alone unless your provider asks for a serial, device ID or login.
4. Tap **Test connection**. It should show the account expiry and the number of channel groups. Then **Save**.

The first sync loads channels and the TV guide in a minute or two (progress shows in Settings). Movies and series load per category when you open them, or all at once with **Full library sync**.

> Most providers allow **one stream per MAC**. Lumen, your MAG box and other apps using the same MAC interrupt each other.

## 7. Suggested settings

In **Settings**:

| Setting | Suggestion |
| --- | --- |
| Preferred audio language | Your language. Lumen picks that audio track automatically. |
| Downloads at once | **1**, unless your provider allows several streams. |
| Download hours | e.g. 01:00–07:00, so downloads don't compete with what you're watching. |
| Delete from server after Save offline / Delete watched downloads | Turn on if server disk space is tight. |

## 8. What to try

- **Live TV**: pick a group, tap a channel. ★ adds favorites. ⛶ = fullscreen with channel up/down.
- **Guide**: tap a program to watch it, catch up (archive channels), or **Record** it.
- **Movies / Series**: browse, play, resume. On a show: **Download season**, **Auto-download new episodes**.
- **Downloads**: progress, Play, **Save offline** (keeps a copy on the iPhone), recordings.
- **In the player**: **CC** live captions (made on your server), the speech bubble for audio/subtitle tracks, AirPlay, picture in picture, Fill screen, Up next.

## Updating

```bash
cd lumen-tv
git pull
docker compose up -d --build
```

Your portals, history and downloads live in `./data` and are kept. A running download restarts after an update; a running recording carries on.

## Backups

Back up `./data/lumen.db` (portals, favorites, history, settings). `./data/downloads` holds the video files: back them up only if you want to keep them.

## Something wrong?

See README → *Troubleshooting*. `docker compose logs -f` shows what the server is doing. The most common issue, `Device conflict`, means the STB model is wrong: leave **STB model** on Auto, or pick the one your MAG box uses.

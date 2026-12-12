# Deployment

## Docker (recommended)

The image (`node:24-alpine`) includes ffmpeg and tzdata. It runs the TypeScript server directly with Node's type stripping, so there is no server build step.

```bash
docker compose up -d --build          # http://<host>:8787
docker compose logs -f
```

`docker-compose.yml` mounts `./data` → `/data` (SQLite). Environment variables are documented in the README. Recommended:

```bash
APP_PASSWORD='…' TZ='Your/Zone' docker compose up -d --build
```

With `APP_PASSWORD` set, the first login sets up two-factor login (authenticator app). Do it right after the first start: until then anyone with the password could set up their own authenticator.

### Resetting two-factor login (lost phone)

The authenticator secret is in `data/lumen.db`. To forget it (this signs every device out), run on the server:

```bash
# Docker (the container keeps running)
docker compose exec -u node lumen node --disable-warning=ExperimentalWarning server/src/index.ts --reset-totp
# Without Docker, from the repo (same DATA_DIR as the server)
npm run reset-totp
# NUC VM: SSH into the guest, then
cd ~/lumen-tv && docker compose exec -u node lumen node --disable-warning=ExperimentalWarning server/src/index.ts --reset-totp
```

It prints `Authenticator removed. The next login sets up a new one.` (or `No authenticator was set up.`). Then sign in and scan the new QR code straight away.

Updating: `git pull && docker compose up -d --build`. The schema is created with `CREATE TABLE IF NOT EXISTS`; later changes are migrations in `server/src/db.ts` (`MIGRATIONS`, run once each, tracked by `PRAGMA user_version`). Migration 1 adds and backfills the search columns (migration 2 rebuilds the keys) (about 0.3 s per 100,000 rows).

## NUC VirtualBox VM (Terraform)

The NUC runs Lumen TV in a separate Ubuntu VM with 4 vCPUs (live captions need them), 1 GB RAM, 1 GB swap, and a dynamically allocated 100 GB disk. The NUC forwards SSH on `127.0.0.1:2223` and HTTP on `127.0.0.1:8787`. Tailscale Serve provides HTTPS within the tailnet. The VM starts at host boot via an `@reboot` entry in the VirtualBox owner's crontab. Cron can run before the `vboxdrv` kernel module has loaded, so the entry retries every 10 s for up to 10 minutes until the VM is running (log: `~/lumen-tv/vm/autostart.log`). Inside the guest, Docker (`restart: unless-stopped`) and Tailscale start on boot, and Serve keeps its config, so the HTTPS URL comes back without help.

Sync the project source and `terraform/` to `~/lumen-tv` on the NUC with rsync or Git. Exclude `.env`, `data/`, `vm/`, `.terraform/`, `*.tfstate*`, and any saved plans from source syncs. Run these commands **on the NUC as the user who owns the VirtualBox VM** (no `sudo` for Terraform):

```bash
cd ~/lumen-tv/terraform
umask 077
export PATH="$HOME/.local/bin:$PATH"
terraform init
terraform plan -out=deploy.tfplan
terraform apply deploy.tfplan
terraform output -raw https_url
```

The shell provider reads the actual VirtualBox configuration, cron entry, running Compose service and deployed source revision, and Tailscale Serve route. An initial apply adopts an existing VM at `~/lumen-tv/vm/vms/lumen-tv/lumen-tv.vbox` in place. On a fresh VM, first authorize Tailscale as the guest user with `sudo tailscale up --hostname=lumen-tv`, then re-run plan and apply to enable Serve. Connect from the NUC with `ssh -i ~/lumen-tv/vm/id_ed25519 -p 2223 ubuntu@127.0.0.1` (use the deployment's `~/lumen-tv/vm/known_hosts` as `UserKnownHostsFile`).

Downloads are stored in `~/lumen-tv/data/downloads` inside the guest, on the same 100 GB disk. Lumen always keeps 5 GB free (`DOWNLOAD_MIN_FREE_GB`): it refuses new downloads, and stops running ones, rather than go below that. To grow the disk further, raise `DISK_MB`, shut the guest down cleanly and apply; the root partition grows on the next boot.

For app updates, sync the new source and repeat plan and apply; content changes trigger a Compose rebuild in the guest. The guest keeps its application password in `~/lumen-tv/.env` and SQLite files in `~/lumen-tv/data`. Terraform uses locked local state at `~/lumen-tv/terraform/terraform.tfstate`; keep a private backup of it and of the VM disk. Terraform prevents VM destruction; guest data, SSH private keys, and Tailscale enrollment credentials are not stored in Terraform state. Shut the guest down cleanly before applying CPU, RAM, or disk growth changes. The deployment expects the VM's loopback forwarding and attached disks to match the configuration; investigate unexpected changes before applying.

### Automatic updates from `develop`

`terraform/scripts/autodeploy.sh` deploys the newest commit on `develop` once its GitHub CI has passed. Cron on the NUC runs it every 5 minutes as the VM owner:

```cron
*/5 * * * * bash $HOME/lumen-tv/terraform/scripts/autodeploy.sh >> $HOME/lumen-tv/autodeploy.log 2>&1
```

What each run does:
1. Fetches `develop` into a clone at `~/lumen-tv-src`.
2. Stops if the commit is already handled, or if its CI is still running.
3. If CI failed, logs it and skips that commit for good.
4. Otherwise rsyncs the commit into `~/lumen-tv`. Files that only exist on the NUC are excluded and never deleted: `.env`, `data/`, `vm/`, `docker-compose.override.yml`, Terraform state and plans.
5. Runs `terraform plan`.

It applies the plan only when the changes are updates to the `shell_script.service[...]` resources, which rebuild the app. A plan that touches the VM, or creates, deletes or replaces anything, is logged as `not applied` for a manual apply. The last handled commit is in `~/lumen-tv/.autodeploy-rev`; delete that file to retry. The script takes a lock, so overlapping runs are skipped. Override the defaults with the `AUTODEPLOY_BRANCH`, `AUTODEPLOY_REPO`, `HOST_DIR` and `CLONE_DIR` environment variables.

## Bare metal

Requires Node ≥ 24 (for `node:sqlite` and native TypeScript execution) and ffmpeg.

```bash
npm ci && npm run build && npm start
```

To keep it running, use a launchd plist on macOS, a systemd unit on Linux, or pm2. Example systemd unit:

```ini
[Service]
WorkingDirectory=/opt/lumen-tv
Environment=PORT=8787 DATA_DIR=/var/lib/lumen APP_PASSWORD=change-me
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning server/src/index.ts
Restart=always
```

## iPhone / iPad

1. Open `http://<server>:8787` in Safari.
2. Share → **Add to Home Screen**. The app then runs standalone and full screen (manifest + `apple-mobile-web-app-capable`).
3. Video uses Safari's native HLS player, so AirPlay, Picture-in-Picture and lock-screen controls work.
4. Live TS channels need ffmpeg on the server. The Settings page shows whether ffmpeg is available.

## Remote access & security

- The safest option is a private overlay network such as Tailscale or WireGuard. The app stays off the public internet, and the iPhone reaches it from anywhere.
- If you expose it publicly:
  - Set `APP_PASSWORD` (this also turns on the two-factor login) and set up the authenticator straight away.
  - Put a TLS reverse proxy in front: Caddy, Traefik, or nginx, sending `X-Forwarded-Proto: https`. The login cookies are `HttpOnly` (`SameSite=Lax` for the session, `Strict` for the 5-minute pending login), and `Secure` over HTTPS.
  - Proxy `/stream/*` without buffering, and allow long responses.
- Set `TRUST_PROXY` to the proxy's addresses (below), so lockouts count real client addresses.
- Portal credentials, including the optional portal login password, are stored unencrypted in `data/lumen.db`. Protect the data directory.
- `/api/img` (images for HTTPS pages) only fetches from your portals' hosts and the hosts of their stored logos and posters.
- The container runs as the unprivileged `node` user; its entrypoint gives `/data` to that user on start (older installs created it as root).
- See [SECURITY.md](../SECURITY.md) for the full security model.
- Streaming goes through the server: each viewer's bandwidth passes through it once. ffmpeg remux copies the video and only re-encodes the audio to AAC, so CPU use is low.

## Public access via reverse proxy

To publish Lumen on a public HTTPS name, run a TLS reverse proxy on the host in front of it (a Caddy setup with automatic certificates is kept in a separate `home-proxy` repository) and tell Lumen which senders to believe.

Lumen uses `X-Forwarded-For` (client address for the login lockout), `X-Forwarded-Proto` (the `Secure` cookie flag) and `X-Forwarded-Host` (the authenticator label) **only from addresses listed in `TRUST_PROXY`**. Unset, it trusts nobody and uses the socket address and Host header. The proxy must replace, not append to, any `X-Forwarded-For` a client sends (Caddy's `reverse_proxy` does this unless you list `trusted_proxies`).

**Standalone / Docker on the proxy's host.** Put the address the app sees the proxy connect from in `TRUST_PROXY`. With Docker's published port that is the bridge gateway (`docker network inspect <project>_default`, usually in `172.16.0.0/12`). Check it: `docker compose exec lumen sh -c 'ss -tn | grep 8787'`, or log `req.ip` while using LOG_LEVEL=debug.

**NUC VirtualBox VM.** Two hops reach the app:

| Path | What the app sees as the sender | Headers |
| --- | --- | --- |
| Reverse proxy on the NUC → `127.0.0.1:8787` → VirtualBox NAT port forward → VM → Docker | `10.0.2.2` (VirtualBox NAT gateway as seen by the guest), or the Docker bridge gateway if Docker relays it | Proxy's `X-Forwarded-For` (real client), `-Proto: https`, `-Host` |
| Tailscale Serve in the VM → `127.0.0.1:8787` → Docker's relay | The Docker bridge gateway (an address in `172.16.0.0/12`) | Serve's `X-Forwarded-For` (tailnet address) |

So, in the VM's `~/lumen-tv/.env`:

```bash
TRUST_PROXY=10.0.2.2,172.16.0.0/12
```

`172.16.0.0/12` is only reachable from inside the VM (Docker's own bridge ranges), so it doesn't let outside clients forge headers. If your Docker uses a 192.168.x.x bridge, list that range instead. Then recreate the container: `cd ~/lumen-tv && sudo docker compose up -d`.

- `~/lumen-tv/.env` in the VM is local to the guest. Terraform and auto-deploy create it once and never overwrite or sync it; edit it in the guest. `docker-compose.yml` (synced by auto-deploy) passes `TRUST_PROXY` into the container.
- Serve and Caddy share the VM's `TRUST_PROXY`, so both paths get correct client addresses and `Secure` cookies.
- Verify: sign in with a wrong password through the public name; the lockout then counts that client only, and a second device on another network isn't affected. The `Set-Cookie` of a successful login must end in `; Secure`.
- Anything else on the NUC host that can reach `127.0.0.1:8787` also appears as `10.0.2.2` and could therefore set `X-Forwarded-For`. That is acceptable only because the host is single-user; don't run untrusted software there.

## Sign-in alerts (ntfy)

Set `NTFY_URL=https://ntfy.sh/<long-random-topic>` in `.env` (empty = off), subscribe to the topic in the ntfy app, and redeploy (`docker compose up -d`). You get a push for the first full login from a new address and when an address is locked out. Rotate the topic by changing the URL and resubscribing.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| "Portal refused this device (HTTP 403)" | The MAC isn't registered or is blocked, or the portal URL is wrong. |
| "Could not connect to portal (… 404)" | Wrong URL or path. Try the URL exactly as the provider gave it, including `/c/`. |
| Channels play on desktop but not iPhone | ffmpeg is missing, so TS streams can't be remuxed. |
| HEVC channels show black or no video on iPhone | Lumen copies HEVC into TS segments, which Safari rejects. See the roadmap. |
| Stream stops when someone else watches | The provider allows one stream per MAC. |
| EPG times off by hours | Set the portal Timezone field, or `TZ` in Docker. |

#!/usr/bin/env bash
set -euo pipefail
umask 077

mode=$1
vm_dir="$HOST_DIR/vm"
# At boot, cron can run before the vboxdrv kernel module is loaded, so retry
# the start every 10 s for up to 10 minutes until the VM is running.
entry="@reboot for i in \$(seq 60); do /usr/bin/VBoxManage showvminfo $VM_UUID --machinereadable | grep -qx VMState=.running. && break; /usr/bin/VBoxManage startvm $VM_UUID --type headless && break; sleep 10; done >> \$HOME/lumen-tv/vm/autostart.log 2>&1"
legacy='@reboot /usr/bin/VBoxManage startvm lumen-tv --type headless >> $HOME/lumen-tv/vm/autostart.log 2>&1'
legacy_uuid="@reboot /usr/bin/VBoxManage startvm $VM_UUID --type headless >> \$HOME/lumen-tv/vm/autostart.log 2>&1"
ssh_options=(-i "$vm_dir/id_ed25519" -p 2223 -o BatchMode=yes -o ConnectTimeout=5
  -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=$vm_dir/known_hosts")
guest() { ssh "${ssh_options[@]}" ubuntu@127.0.0.1 "$@"; }

case "$SERVICE" in
  boot)
    cron=$(crontab -l 2>/dev/null || true)
    if [[ "$mode" != read ]]; then
      remaining=$(printf '%s\n' "$cron" | grep -Fxv -e "$entry" -e "$legacy" -e "$legacy_uuid" || true)
      {
        if [[ -n "$remaining" ]]; then printf '%s\n' "$remaining"; fi
        if [[ "$mode" == reconcile ]]; then printf '%s\n' "$entry"; fi
      } | crontab -
      cron=$(crontab -l)
    fi
    if grep -Fxq "$entry" <<< "$cron"; then
      printf '{"enabled":"true"}\n'
    else
      printf '{"enabled":"false"}\n'
    fi
    ;;
  app)
    case "$mode" in
      reconcile)
        if [[ ! -s "$HOST_DIR/.env" ]]; then
          printf 'APP_PASSWORD=%s\nTZ=America/Toronto\n' "$(openssl rand -hex 16)" > "$HOST_DIR/.env"
        fi
        for attempt in {1..30}; do
          if guest true 2>/dev/null; then break; fi
          sleep 3
        done
        guest 'timeout 300 cloud-init status --wait && umask 077 && mkdir -p ~/lumen-tv/data' >&2
        rsync -rlt --delete --exclude=node_modules --exclude='coverage*' --exclude=dist \
          -e "ssh -i '$vm_dir/id_ed25519' -p 2223 -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile='$vm_dir/known_hosts'" \
          "$SOURCE_DIR/Dockerfile" "$SOURCE_DIR/.dockerignore" "$SOURCE_DIR/docker-compose.yml" "$SOURCE_DIR/docker-entrypoint.sh" \
          "$SOURCE_DIR/package.json" "$SOURCE_DIR/package-lock.json" "$SOURCE_DIR/server" "$SOURCE_DIR/web" \
          ubuntu@127.0.0.1:lumen-tv/ >&2
        guest 'umask 077; cd ~/lumen-tv; test -f .env || cat > .env' < "$HOST_DIR/.env"
        guest "cd ~/lumen-tv && sudo -n docker compose up -d --build && curl -fsS --retry 30 --retry-all-errors --retry-delay 1 http://127.0.0.1:8787/api/auth && printf '%s\\n' '$APP_REVISION' > .deployed-revision" >&2
        ;;
      remove)
        guest 'cd ~/lumen-tv && sudo -n docker compose down' >&2
        exit
        ;;
    esac
    revision=$(guest 'cd ~/lumen-tv && test "$(sudo -n docker compose ps --status running --services)" = lumen && cat .deployed-revision' 2>/dev/null || true)
    printf '{"revision":"%s"}\n' "$revision"
    ;;
  https)
    case "$mode" in
      reconcile)
        if ! guest 'tailscale ip -4' >/dev/null 2>&1; then
          echo 'Authorize the guest with `sudo tailscale up --hostname=lumen-tv`, then apply again.' >&2
          exit 1
        fi
        guest 'sudo -n tailscale serve --bg 8787' >&2
        ;;
      remove)
        guest 'sudo -n tailscale serve --https=443 off' >&2
        exit
        ;;
    esac
    url=$(guest 'tailscale serve status' 2>/dev/null | awk '/^https:\/\/.*\(tailnet only\)/ { url=$1 } /proxy http:\/\/127\.0\.0\.1:8787$/ { print url }' || true)
    printf '{"url":"%s"}\n' "$url"
    ;;
esac

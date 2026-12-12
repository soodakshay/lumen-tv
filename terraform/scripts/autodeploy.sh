#!/usr/bin/env bash
# Deploys the newest commit of a branch (default: develop) to the NUC VM once its CI has passed.
# Run from cron on the NUC as the VirtualBox VM owner, e.g. every 5 minutes:
#   */5 * * * * bash $HOME/lumen-tv/terraform/scripts/autodeploy.sh >> $HOME/lumen-tv/autodeploy.log 2>&1
# Only applies plans whose changes are limited to the app services; anything touching the VM is
# skipped and logged for a manual apply. See docs/DEPLOYMENT.md.
set -euo pipefail

REPO="${AUTODEPLOY_REPO:-soodakshay/lumen-tv}"
BRANCH="${AUTODEPLOY_BRANCH:-develop}"
HOST_DIR="${HOST_DIR:-$HOME/lumen-tv}"
CLONE_DIR="${CLONE_DIR:-$HOME/lumen-tv-src}"
STATE_FILE="$HOST_DIR/.autodeploy-rev"
export PATH="$HOME/.local/bin:$PATH"

log() { echo "$(date -Is) $*"; }

exec 9>"$HOST_DIR/.autodeploy.lock"
flock -n 9 || { log "another run is in progress"; exit 0; }

if [ ! -d "$CLONE_DIR/.git" ]; then
  git clone -q --branch "$BRANCH" "https://github.com/$REPO.git" "$CLONE_DIR"
fi
git -C "$CLONE_DIR" fetch -q origin "$BRANCH"
rev=$(git -C "$CLONE_DIR" rev-parse "origin/$BRANCH")
[ "$(cat "$STATE_FILE" 2>/dev/null)" = "$rev" ] && exit 0

# Every check run on the commit must have finished successfully (or been skipped).
checks=$(curl -fsS -H "Accept: application/vnd.github+json" "https://api.github.com/repos/$REPO/commits/$rev/check-runs?per_page=100")
total=$(jq '.check_runs | length' <<<"$checks")
pending=$(jq '[.check_runs[] | select(.status != "completed")] | length' <<<"$checks")
failed=$(jq '[.check_runs[] | select(.status == "completed" and (.conclusion | IN("success","skipped","neutral") | not))] | length' <<<"$checks")
if [ "$total" -eq 0 ] || [ "$pending" -gt 0 ]; then log "${rev:0:7}: waiting for CI"; exit 0; fi
if [ "$failed" -gt 0 ]; then
  log "${rev:0:7}: CI failed, not deploying"
  echo "$rev" >"$STATE_FILE"
  exit 0
fi

log "${rev:0:7}: deploying"
git -C "$CLONE_DIR" checkout -q --detach "$rev"
# Files that only exist on the NUC are excluded, so --delete never removes them.
rsync -a --delete \
  --exclude .git/ --exclude .env --exclude /data/ --exclude /vm/ \
  --exclude docker-compose.override.yml --exclude create-vm.sh --exclude provision-vm.sh \
  --exclude terraform/.terraform/ --exclude 'terraform/*.tfstate*' --exclude 'terraform/*.tfplan' \
  --exclude '.autodeploy*' --exclude autodeploy.log \
  --exclude node_modules/ --exclude dist/ --exclude 'coverage*/' \
  "$CLONE_DIR/" "$HOST_DIR/"

cd "$HOST_DIR/terraform"
umask 077
terraform init -input=false >/dev/null
terraform plan -input=false -out=auto.tfplan >/dev/null
# Allowed: updates to the app's services only. Any VM change, create, delete or replace is left for a person.
blocked=$(terraform show -json auto.tfplan | jq -r '
  [.resource_changes[]? | select(.change.actions != ["no-op"] and .change.actions != ["read"])
   | select((.address | startswith("shell_script.service[")) and .change.actions == ["update"] | not)
   | "\(.address) \(.change.actions | join(","))"] | join("; ")')
if [ -n "$blocked" ]; then
  log "${rev:0:7}: not applied, plan changes more than the app: $blocked (apply manually)"
  echo "$rev" >"$STATE_FILE"
  exit 0
fi
terraform apply -input=false auto.tfplan >/dev/null
rm -f auto.tfplan
echo "$rev" >"$STATE_FILE"
log "${rev:0:7}: deployed"

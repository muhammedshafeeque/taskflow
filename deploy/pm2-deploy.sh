#!/usr/bin/env bash
# Deploys one commit of this repo on a server where the apps run under PM2.
# GitHub Actions sends this file over SSH (.github/workflows/deploy.yml). By hand:
# Run it as the user that owns the PM2 processes (root on our VM):
#   sudo bash deploy/pm2-deploy.sh /path/to/repo [branch] [commit]
#
# - New code is built next to the running version and swapped in only if every build works.
# - Only PM2 processes that run from this repo's server/ or PA/ folder are restarted.
# - The web app and the PA Control Center are published to the folders Nginx serves.
# - If the API does not answer after the restart, the previous build is put back.
# - .env files, uploads and the WhatsApp session are never touched.
set -Eeuo pipefail

main() {
  APP_DIR="${1:?Usage: pm2-deploy.sh APP_DIR [BRANCH] [COMMIT]}"
  BRANCH="${2:-main}"
  COMMIT="${3:-}"
  # Folders Nginx serves; each holds a dist/ folder.
  WEB_ROOT="${WEB_ROOT:-/var/www/taskflow}"
  CONTROL_ROOT="${CONTROL_ROOT:-/var/www/pa-control}"

  log() { printf '\n==> %s\n' "$*"; }
  die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

  # SSH commands skip the login profile, so find Node and PM2 when nvm installed them.
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$NVM_DIR/nvm.sh" ]; then
    set +eu; . "$NVM_DIR/nvm.sh"; set -eu
  fi
  export PATH="$PATH:/usr/local/bin:$HOME/.local/bin:$HOME/.npm-global/bin"
  for tool in git node npm pm2 curl flock; do
    command -v "$tool" >/dev/null || die "'$tool' was not found on the server."
  done

  cd "$APP_DIR" || die "Folder $APP_DIR does not exist."
  APP_DIR="$(pwd -P)"
  [ -d .git ] || die "$APP_DIR is not a git clone."

  exec 9>.git/deploy.lock
  flock -w 900 9 || die "Another deployment is still running."

  # Names the PM2 processes that run from a folder of this repo.
  pm2_ids() {
    pm2 jlist 2>/dev/null | node -e '
      const fs = require("fs");
      const real = (p) => { try { return fs.realpathSync(p); } catch { return p || ""; } };
      const raw = fs.readFileSync(0, "utf8");
      const start = raw.search(/\[(\{|\])/);
      const dir = process.argv[1];
      const inside = (p) => p === dir || p.startsWith(dir + "/");
      for (const p of start < 0 ? [] : JSON.parse(raw.slice(start))) {
        const e = p.pm2_env || {};
        if (inside(real(e.pm_cwd)) || inside(real(e.pm_exec_path))) console.log(p.pm_id);
      }' "$1"
  }

  API_IDS="$(pm2_ids "$APP_DIR/server")"
  PA_IDS="$(pm2_ids "$APP_DIR/PA")"
  [ -n "$API_IDS" ] || die "No PM2 process runs from $APP_DIR/server. Is the folder right, and is this the user that owns PM2?"
  [ -f server/.env ] || die "server/.env is missing."
  [ -f Tasks/.env ] || [ -f Tasks/.env.production ] ||
    die "Tasks/.env is missing. Without VITE_API_URL the web app would call localhost."

  [ -d "$WEB_ROOT" ] || die "$WEB_ROOT does not exist."
  sudo -n true 2>/dev/null || die "This user cannot use sudo without a password, which publishing to $WEB_ROOT needs."

  log "Getting the code"
  [ "$(git rev-parse --abbrev-ref HEAD)" = "$BRANCH" ] ||
    die "The server is not on branch $BRANCH. Run: git checkout $BRANCH"
  # "npm install" rewrites lock files on the server; the ones from git are the right ones.
  git checkout -q -- '*package-lock.json'
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    git status --short --untracked-files=no
    die "Files were changed directly on the server. Commit or discard them first."
  fi
  git fetch --quiet origin "$BRANCH"
  COMMIT="${COMMIT:-$(git rev-parse FETCH_HEAD)}"
  if git merge-base --is-ancestor "$COMMIT" HEAD && [ "$(git rev-parse HEAD)" != "$(git rev-parse "$COMMIT")" ]; then
    echo "A newer commit is already here. Nothing to do."
    return 0
  fi
  git merge --ff-only "$COMMIT"

  # Installs packages only when the lock file or a patch changed since the last install.
  install() {
    local sum; sum="$({ cat package-lock.json; cat patches/* 2>/dev/null || true; } | sha256sum | cut -d' ' -f1)"
    if [ "$(cat node_modules/.deploy-lock 2>/dev/null || true)" != "$sum" ]; then
      npm ci --include=dev --no-audit --no-fund
      echo "$sum" > node_modules/.deploy-lock
    fi
  }

  # Type-checking the API takes about 3 GB, and Node stops near 2 GB on a small server, so the builds get up to
  # 4 GB, never more than three quarters of the server's memory and swap. Only the builds get it, not the apps.
  BUILD_HEAP_MB="$(awk '/^(MemTotal|SwapTotal):/ { kb += $2 } END { mb = int(kb / 1024 * 3 / 4); if (mb > 4096) mb = 4096; if (mb < 2048) mb = 2048; print mb }' /proc/meminfo 2>/dev/null || echo 2048)"
  build() {
    NODE_OPTIONS="--max-old-space-size=$BUILD_HEAP_MB" "$@" || die "'$*' failed in $(pwd). If it ran out of memory: the build had ${BUILD_HEAP_MB} MB, and the API needs about 3 GB, so add memory or swap on the server."
  }

  log "Building the API (build memory ${BUILD_HEAP_MB} MB)"
  cd "$APP_DIR/server"; install; rm -rf dist.next
  # The build config leaves tests and type declarations out of dist.
  build npx tsc -p tsconfig.build.json --outDir dist.next
  build npx tsc-alias -p tsconfig.build.json --outDir dist.next

  log "Building the web app"
  cd "$APP_DIR/Tasks"; install; rm -rf dist.next
  build npx tsc -b
  build npx vite build --outDir dist.next --emptyOutDir

  if [ -n "$PA_IDS" ]; then
    log "Building the WhatsApp bot"
    cd "$APP_DIR/PA"
    install; rm -rf dist.next
    npx tsc --outDir dist.next
  fi

  if [ -d "$CONTROL_ROOT" ]; then
    log "Building the PA Control Center"
    cd "$APP_DIR/pa-controle-center"; install; rm -rf dist.next
    npx tsc -b
    npx vite build --outDir dist.next --emptyOutDir
  fi
  cd "$APP_DIR"

  swap_in() {
    rm -rf "$1/dist.prev"
    if [ -d "$1/dist" ]; then mv "$1/dist" "$1/dist.prev"; fi
    mv "$1/dist.next" "$1/dist"
  }
  swap_back() {
    if [ -d "$1/dist.prev" ]; then rm -rf "$1/dist"; mv "$1/dist.prev" "$1/dist"; fi
  }
  # Copies a build next to the published one first, so the switch itself is instant.
  publish() {
    sudo -n rm -rf "$2/dist.next"
    sudo -n cp -r "$1/dist.next" "$2/dist.next"
    sudo -n chmod -R a+rX "$2/dist.next"
    sudo -n rm -rf "$2/dist.prev"
    if [ -d "$2/dist" ]; then sudo -n mv "$2/dist" "$2/dist.prev"; fi
    sudo -n mv "$2/dist.next" "$2/dist"
    rm -rf "$1/dist.next"
  }
  restart_apps() {
    local id
    for id in $API_IDS; do pm2 restart "$id" >/dev/null; done
    if [ -n "$PA_IDS" ]; then
      for id in $PA_IDS; do pm2 stop "$id" >/dev/null; done
      # A Chromium left behind by the old process keeps the WhatsApp session locked.
      pkill -f "user-data-dir=$APP_DIR/PA/.wwebjs_auth/session" || true
      rm -f PA/.wwebjs_auth/session/Singleton{Lock,Cookie,Socket}
      for id in $PA_IDS; do pm2 restart "$id" >/dev/null; done
    fi
  }

  # A PORT given to PM2 wins over server/.env, as it does in the app itself.
  PORT="$(pm2 jlist 2>/dev/null | (cd server && node -e '
    const raw = require("fs").readFileSync(0, "utf8");
    const p = JSON.parse(raw.slice(raw.search(/\[(\{|\])/))).find((x) => String(x.pm_id) === process.argv[1]);
    const file = require("dotenv").parse(require("fs").readFileSync(".env"));
    const e = (p && p.pm2_env) || {};
    console.log(parseInt(e.PORT || (e.env || {}).PORT || file.PORT || 5000, 10));' "${API_IDS%%$'\n'*}"))"
  # Up to 3 minutes: database migrations run before the API starts listening.
  healthy() {
    local ok=0 i
    for i in $(seq 1 90); do
      sleep 2
      if curl -fsS -m 5 -o /dev/null "http://127.0.0.1:$PORT/api/health" 2>/dev/null; then
        ok=$((ok + 1)); [ "$ok" -ge 3 ] && return 0
      else
        ok=0
      fi
    done
    return 1
  }

  log "Switching to the new version"
  swap_in server
  if [ -n "$PA_IDS" ]; then swap_in PA; fi
  restart_apps

  log "Checking the API on port $PORT"
  if ! healthy; then
    echo "The API did not answer. Putting the previous build back." >&2
    swap_back server
    if [ -n "$PA_IDS" ]; then swap_back PA; fi
    restart_apps
    if healthy; then
      die "Deployment failed; the previous build is running again. See the reason on the server with: pm2 logs"
    fi
    die "Deployment failed and the previous build does not answer either. Check the server now with: pm2 logs"
  fi

  # The web apps go out only once the API they talk to is up.
  log "Publishing the web apps"
  publish Tasks "$WEB_ROOT"
  if [ -d "$CONTROL_ROOT" ]; then publish pa-controle-center "$CONTROL_ROOT"; fi
  pm2 save >/dev/null || true

  log "Deployed $(git rev-parse --short HEAD)"
}

# The whole file is read before anything runs. stdin is closed to the commands inside,
# because over SSH stdin is this script.
main "$@" </dev/null

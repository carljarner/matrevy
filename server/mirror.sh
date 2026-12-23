#!/bin/bash
# Mirrors SITE/archive to the GitHub repo's archive/ folder, so old and
# current productions stay browsable there (Arkiv's GitHub links, the Manus
# Guide, Program QR codes). One-way: the server is the source of truth. The
# current production shows only submitted/ until the manus is published, and
# gets its combined PDFs once it's closed (see archive_sync).
#
# Its own container, not part of worker.sh: the deploy key can push to main
# (= deploy the site), and the worker runs LaTeX on uploaded manuscripts.
# Nothing here executes uploaded content.
set -u
SITE=/data/site

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*"; }

# Docker asks a container to stop with SIGTERM, which bash ignores as process
# 1 unless it's trapped. Without this every deploy waits 30 s for it to be
# killed, with the site down meanwhile. Runs once the current command is done.
trap 'exit 0' TERM

# ── Archive mirror to GitHub ─────────────────────────────────
# Runs once writes under archive/ have been quiet for ARCHIVE_SYNC_QUIET_SECONDS,
# so a burst of uploads or a PDF build becomes one commit. Needs a deploy key
# with write access (base64 of the private key, one line) in
# ARCHIVE_SYNC_DEPLOY_KEY; without it the mirror is off.
ARCHIVE_FLAG="$SITE/.archive-sync-requested"
ARCHIVE_GIT=/data/archive-git
ARCHIVE_REMOTE=${ARCHIVE_SYNC_REMOTE:-git@github.com:carljarner/matrevy.git}
ARCHIVE_QUIET=${ARCHIVE_SYNC_QUIET_SECONDS:-300}

archive_sync_enabled() { [ -n "${ARCHIVE_SYNC_DEPLOY_KEY:-}" ]; }

archive_sync_setup_ssh() {
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  if ! printf '%s' "$ARCHIVE_SYNC_DEPLOY_KEY" | base64 -d > "$HOME/.ssh/archive_key" 2>/dev/null; then
    log "archive sync: ARCHIVE_SYNC_DEPLOY_KEY is not valid base64, mirror disabled"
    return 1
  fi
  chmod 600 "$HOME/.ssh/archive_key"
  export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/archive_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$HOME/.ssh/known_hosts"
}

# Replaces the name in every \role{<code>}[<name>] of every .tex under $1
# with "navn" (scripts/generate-pdfs.js's REDACTED_ROLE_NAME), so a
# restricted view of the GitHub mirror never shows who plays what.
redact_tex() {
  find "$1" -type f -name '*.tex' -print0 | xargs -0 -r node -e '
    const fs = require("fs");
    for (const file of process.argv.slice(1)) {
      const text = fs.readFileSync(file, "utf8");
      const next = text.replace(/(\\role\{[^}]*\})\[[^\]]*\]/g, "$1[navn]");
      if (next !== text) fs.writeFileSync(file, next);
    }
  '
}

archive_sync() {
  local repo=$ARCHIVE_GIT
  if [ ! -d "$repo/.git" ]; then
    # The folder itself is a mount point, so only its contents can go.
    mkdir -p "$repo" && find "$repo" -mindepth 1 -delete
    git clone -q --filter=blob:none --sparse --branch main "$ARCHIVE_REMOTE" "$repo" || return 1
    git -C "$repo" sparse-checkout set archive || return 1
  fi
  git -C "$repo" config user.name 'MatRevy arkiv'
  git -C "$repo" config user.email 'noreply@matematikrevy.dk'

  # The current production is mirrored in one of three views, from Manus's
  # two toggles (update-data.php makes a config write sync right away):
  # - hidden (manus off): every scene in submitted/ (selected ones copied
  #   back from sketches/ and songs/ as their current server version) and
  #   none of the generated PDFs (top-level *.pdf, manuskripter/).
  # - redacted (manus on, roles off, config.rolesVisibleToRevyst): the full
  #   folder, but sketches/ and songs/ come from the anonym/ copies
  #   scripts/generate-pdfs.js builds (names read "navn").
  # - full (both on, or no active production): a plain mirror.
  # Both restricted views are rebuilt from scratch and every .tex in them
  # goes through redact_tex, so nothing an earlier sync pushed lingers.
  # anonym/ itself is never mirrored.
  # Whatever the view, the combined PDFs (the top-level *.pdf) stay out until
  # the revy is closed: every PDF build rewrites all of them, and git keeps
  # each version forever. manuskripter/ (one PDF per actor, with their name)
  # is never mirrored, for any year: it's only of use to the actor during the
  # revy, and it was most of what MatRevy 2026 added to the repo. The scenes'
  # own PDFs are small, and the printed programme's QR code points at songs/,
  # so those are always mirrored.
  # A config that can't be read stops the sync: guessing could publish a
  # hidden manus.
  local view_mode current
  view_mode=$(node -e '
    const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const f = c.currentProductionFolder || "";
    if (f === "") process.exit(0);
    if (!/^[A-Za-z0-9_-]+$/.test(f)) throw new Error("bad currentProductionFolder");
    const view = !c.pdfLinksVisibleToRevyst ? "hidden" : !c.rolesVisibleToRevyst ? "redacted" : "full";
    process.stdout.write(view + " " + f);
  ' "$SITE/data/config.json") || return 1
  current=${view_mode#* }
  view_mode=${view_mode%% *}

  local attempt message
  for attempt in 1 2; do
    git -C "$repo" fetch -q origin main || return 1
    git -C "$repo" reset -q --hard origin/main || return 1
    # README.md is repo-managed (excluded files are never deleted); *.tmp-*
    # are update-data.php's in-flight atomic writes.
    if [ -z "$view_mode" ] || [ "$view_mode" = full ]; then
      rsync -a --delete --exclude '/README.md' --exclude '*.tmp-*' --exclude '.DS_Store' \
        --exclude '/*/anonym/' "$SITE/archive/" "$repo/archive/" || return 1
      message='Arkiv: synkroniseret fra matematikrevy.dk [skip ci]'
    else
      # Every other year as usual; an excluded folder is left alone by --delete.
      rsync -a --delete --exclude '/README.md' --exclude '*.tmp-*' --exclude '.DS_Store' \
        --exclude '/*/anonym/' --exclude "/$current/" "$SITE/archive/" "$repo/archive/" || return 1
      local view="$repo/archive/$current" src="$SITE/archive/$current" dir
      rm -rf "$view"
      if [ -d "$src" ] && [ "$view_mode" = hidden ]; then
        rsync -a --exclude '*.tmp-*' --exclude '.DS_Store' \
          --exclude '/sketches/' --exclude '/songs/' --exclude '/manuskripter/' --exclude '/anonym/' --exclude '/*.pdf' \
          "$src/" "$view/" || return 1
        for dir in sketches songs; do
          [ -d "$src/$dir" ] || continue
          mkdir -p "$view/submitted" || return 1
          rsync -a --exclude '*.tmp-*' --exclude '.DS_Store' "$src/$dir/" "$view/submitted/" || return 1
        done
        message='Arkiv: synkroniseret fra matematikrevy.dk (manus skjult) [skip ci]'
      elif [ -d "$src" ]; then
        rsync -a --exclude '*.tmp-*' --exclude '.DS_Store' \
          --exclude '/sketches/' --exclude '/songs/' --exclude '/manuskripter/' --exclude '/anonym/' \
          --exclude '/manus.pdf' --exclude '/Rolleoversigt.pdf' \
          "$src/" "$view/" || return 1
        for dir in sketches songs; do
          [ -d "$src/anonym/$dir" ] || continue
          mkdir -p "$view/$dir" || return 1
          rsync -a --exclude '*.tmp-*' --exclude '.DS_Store' "$src/anonym/$dir/" "$view/$dir/" || return 1
        done
        message='Arkiv: synkroniseret fra matematikrevy.dk (roller skjult) [skip ci]'
      else
        message='Arkiv: synkroniseret fra matematikrevy.dk [skip ci]'
      fi
      [ -d "$view" ] && { redact_tex "$view" || return 1; }
    fi
    rm -rf "$repo/archive"/*/manuskripter || return 1
    if [ -n "$current" ]; then rm -f "$repo/archive/$current"/*.pdf || return 1; fi
    git -C "$repo" add -A archive || return 1
    if git -C "$repo" diff --cached --quiet; then
      log "archive sync: no changes"
      return 0
    fi
    git -C "$repo" commit -q -m "$message" || return 1
    if git -C "$repo" push -q origin HEAD:main; then
      log "archive sync: pushed $(git -C "$repo" rev-parse --short HEAD)"
      return 0
    fi
    log "archive sync: push rejected (attempt $attempt)"
  done
  return 1
}

archive_sync_due() {
  [ -e "$ARCHIVE_FLAG" ] || return 1
  local age=$(( $(date +%s) - $(stat -c %Y "$ARCHIVE_FLAG" 2>/dev/null || date +%s) ))
  [ "$age" -ge "$ARCHIVE_QUIET" ]
}

# On failure the flag is touched again, so the next quiet period retries.
# The flag is removed before the sync, so a write landing during it counts.
archive_sync_run() {
  rm -f "$ARCHIVE_FLAG"
  archive_sync || { log "archive sync failed, will retry"; touch "$ARCHIVE_FLAG"; }
}

enabled=
if ! archive_sync_enabled; then
  log "archive sync: off (no ARCHIVE_SYNC_DEPLOY_KEY)"
elif archive_sync_setup_ssh; then
  enabled=1
  log "archive sync: started"
fi

# Without a key the loop only keeps the healthcheck green; exiting would make
# Docker restart the container over and over.
touch /tmp/mirror-heartbeat
# Catch up on anything written while the container was down.
[ -n "$enabled" ] && archive_sync_run
while true; do
  touch /tmp/mirror-heartbeat
  if [ -n "$enabled" ] && archive_sync_due; then archive_sync_run; fi
  sleep 2
done

#!/bin/bash
# Regenerates the embedded js/*-data.js files, calendar.ics and the manuscript
# PDFs whenever update-data.php drops a flag file in SITE (see github_api()),
# and compiles Manus's custom Aktoversigt requests (generated/custom-akt/).
# Replaces the embed-scenes.yml and generate-pdfs.yml GitHub Actions.
#
# LaTeX can read any file this user can, and it runs manuscripts that people
# upload, so nothing secret may be reachable in this container: only
# /data/site is mounted, the environment is emptied before this script starts
# (Dockerfile.worker), and the GitHub mirror with its deploy key runs in its
# own container (mirror.sh).
#
# /app/{data,archive,js,calendar.ics} are symlinks into SITE (Dockerfile.worker),
# so both scripts run unchanged against the live data.
set -u
SITE=/data/site
ARCHIVE_FLAG="$SITE/.archive-sync-requested"
mkdir -p "$SITE/generated/js"
cd /app

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*"; }

# Docker asks a container to stop with SIGTERM, which bash ignores as process
# 1 unless it's trapped. Without this every deploy waits 30 s for it to be
# killed, with the site down meanwhile. Runs once the current command is done.
trap 'exit 0' TERM

log "worker started"
node scripts/embed-scenes.js >/dev/null || log "embed-scenes failed at startup"

while true; do
  # Heartbeat for the container healthcheck (docker-compose.yml): stale only
  # if the loop itself hangs, e.g. a stuck PDF build.
  touch /tmp/worker-heartbeat
  # The flag is removed before each run, so a save that lands mid-run
  # triggers one more run instead of being lost.
  if [ -e "$SITE/.embed-requested" ]; then
    rm -f "$SITE/.embed-requested"
    if node scripts/embed-scenes.js >/dev/null; then
      log "embed-scenes done"
    else
      log "embed-scenes failed"
    fi
  fi
  # Manus's "Aktfordeling → Custom": one request file per job, written by
  # update-data.php (manus_custom_aktoversigt). The script writes the
  # job's status before the request is removed, so the page's status poll
  # never sees a job vanish mid-run. Nothing under archive/ is written.
  for req in "$SITE"/generated/custom-akt/*.request.json; do
    [ -e "$req" ] || continue
    if node scripts/custom-aktoversigt.js "$req"; then
      log "custom aktoversigt done"
    else
      log "custom aktoversigt failed"
    fi
    rm -f "$req"
  done
  if [ -e "$SITE/.regen-pdfs-requested" ]; then
    rm -f "$SITE/.regen-pdfs-requested"
    log "generating PDFs"
    if node scripts/generate-pdfs.js; then
      log "generate-pdfs done"
    else
      log "generate-pdfs failed"
    fi
    # generate-pdfs.js writes straight to disk, not through update-data.php,
    # so ask the mirror container for a sync here.
    touch "$ARCHIVE_FLAG"
  fi
  sleep 2
done

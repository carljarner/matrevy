---
paths:
  - "server/**"
  - "docker-compose.yml"
---

# Server, worker & write endpoint (details)

The summary is in CLAUDE.md; this is the detail for work under `server/`.

## Containers (`docker-compose.yml`)

`web` mounts the host folder `/srv/matrevy/data` at `/data`; `worker` and `mirror` only get `/srv/matrevy/data/site` at `/data/site` (`mirror` also `archive-git`). `web` also mounts `/mnt/videoer/store` (a Hetzner Volume, not backed up) at `/videoer` for Videoer's store; that store refuses to work without its `.matrevy-volume` marker.

- **`web`** (`server/Dockerfile.site`, `php:8.3-apache-trixie`, build context = repo root): serves the repo's static files plus `update-data.php`, `health.php` (Coolify healthcheck/UptimeRobot) and `config.php` (= `server/config.docker.php`, every value from Coolify env vars: `REVYST_PASSWORD`, `BOSS_PASSWORD`, `ADMIN_PASSWORD`, optional `SATYR_PASSWORD`, the first two and satyr only as fallback, see `site_password()` below; data dirs default to `/data/{budget,forms,faellesspisning,band,lokaler,site}`). `.dockerignore` keeps the data folders, generated files, `.env*` and the compose/git files out of the image (the image serves everything else in the repo root).
- **`server/apache-site.conf`**: aliases `/data/`, `/archive/`, `/posts/`, `/wiki/` to `/data/site/…`; every `js/<name>-data.js` **except** `js/manus-data.js` (hand-written code) to `/data/site/generated/js/`; `/calendar.ics` to `/data/site/generated/calendar.ics`. Redirects `www.` → apex (pages on `www.` would fail CORS and keep a separate login). **Clean URLs**: `/kalender` is internally rewritten to `kalender.html`, while `/kalender.html`, `/kalender/`, `/index` and `/index.html` 301 to the clean form (old bookmarks and printed QR codes keep working). Only a single root-level segment naming an existing page file is touched. **`server/dev-router.php` mirrors these rules for `php -S`: keep the two in sync.** It also refuses `data/{posts,masterplan,fravaer}.json` (403; see "Private files in the public folder") and sends `Cache-Control: no-cache` on everything (cheap 304s; a save or deploy is never hidden behind a cache).
- **`worker`** (`server/Dockerfile.worker` target `worker`: a dated TeX Live build with Node copied in, runs as uid 33 like Apache): `server/worker.sh` runs `scripts/embed-scenes.js` once at startup, then polls every 2 s for flag files in `/data/site`: `.embed-requested` → `embed-scenes.js`, `.regen-pdfs-requested` → `scripts/generate-pdfs.js`, and each `generated/custom-akt/*.request.json` → `scripts/custom-aktoversigt.js` (Manus's custom Aktoversigt; the request is removed after the script has written its status). The flag is removed before each run, so a save landing mid-run triggers one more run. `/app/{data,archive,js,calendar.ics}` are symlinks into `/data/site`, so both scripts run unchanged. Each `pdflatex` pass is killed after 60 s (`TEX_TIMEOUT_MS`), since a looping manuscript would block every embed.
- **LaTeX runs uploaded manuscripts and can read every file the worker's user can** (TeX's `openin_any` setting doesn't stop it), so a chosen `.tex` could print it into a public PDF. That's why the worker has no private folders and no deploy key. Coolify also passes **every** app environment variable (all passwords, the deploy key) to **every** container through `env_file`, whatever `environment:` says, so `Dockerfile.worker`'s `CMD` starts `worker.sh` with `env -i` plus a short list: a new variable the scripts need must be added there. The container's user is root and `setpriv` drops `worker.sh` to uid 33, so the healthcheck process, which does get the full environment, can't be read by LaTeX either.
- **`mirror`** (`server/mirror.sh`, `server/Dockerfile.worker` target `mirror`: Node on Debian stable + git, ssh and rsync, no LaTeX; uid 33): see below.
- **Locked versions**: PHP and Node stay on one release series and one Debian release (security fixes still arrive on a rebuild); TeX Live is one exact weekly build, since any change there can change the PDFs. That image runs on Debian testing, which moves daily, so **never `apt-get install` in the `worker` stage**: copy the program in from another stage instead. How to move on: README.md → "New versions of PHP, TeX Live and Node".

## Private files in the public folder

`posts.json`, `masterplan.json` and `fravaer.json` live in `/data/site/data` like the public files (same `github_api()` writes, shas and backups), but `apache-site.conf` denies them and `embed-scenes.js` doesn't embed them (it also deletes their old `js/*-data.js`). The only way to read them is `resource_read`: posts from revyst, the rest from boss. Post images (`posts/<id>/image.jpg`) are still public to anyone with the address. Old versions of `posts.json` and `masterplan.json` are in the public repo's git history.

## Archive mirror to GitHub (`mirror.sh`)

`update-data.php` touches `.archive-sync-requested` on any write under `archive/`, and the worker touches it after every PDF build. Once the flag has been quiet for `ARCHIVE_SYNC_QUIET_SECONDS` (default 300), the mirror container `rsync --delete`s `/data/site/archive/` into a sparse clone at `/data/archive-git` and pushes one `[skip ci]` commit to `main` (deploy key = base64 in Coolify's `ARCHIVE_SYNC_DEPLOY_KEY`; empty = mirror off). Strictly one-way; `archive/README.md` is repo-managed. Any write to `data/config.json` backdates the flag so the sync runs within seconds.

**The personal manuscripts** (`manuskripter/`) are never mirrored, for any year (decided December 2026): they carry the actors' names, only matter during the revy, and were most of what MatRevy 2026 added to the repo. They stay on the server and in the backup. **The current production's combined PDFs** (top-level `*.pdf`) are held back whatever the view, since each PDF build rewrites them all and git keeps every version. Afslut revyen empties `currentProductionFolder`, and that config write mirrors them. The scenes' own PDFs are always included, since the printed programme's QR code points at GitHub's `songs/`. A `config.json` that can't be read stops the sync, as guessing could publish a hidden manus.

What else gets mirrored for the current production depends on Manus's two toggles:

- `pdfLinksVisibleToRevyst` off → **hidden view**: only `submitted/` (plus `cover.jpg`/`other/`/`snapshot/`), with the selected scenes copied back into it from `sketches/`/`songs/` as their current server version.
- manus on, `rolesVisibleToRevyst` off → **redacted view**: the whole folder, but `sketches/`/`songs/` come from the generator's `anonym/` copies.
- Both restricted views run every `.tex` through `redact_tex` (`\role{X}[…]` → `\role{X}[navn]`). With both toggles on, a plain mirror. `anonym/` itself is never mirrored.

This keeps closed years and the current production's `submitted/`/`sketches/`/`songs/` browsable on GitHub, so Arkiv's GitHub pill, the Manus Guide link and Program QR codes keep working.

## Save path (`github_api()`)

Despite its name, `github_api()` is a local-disk stand-in for the GitHub Contents API, kept so every caller works unchanged: same return shape (base64 `content` + `sha`), `sha` = sha1 of the file bytes, reads/writes under a `.write.lock` flock, atomic temp-file + rename, a stale `sha` → `409`. After a write it touches `.embed-requested` (any path under `data/`) and `.regen-pdfs-requested` (when the write's message contains `[regen-pdfs]`). Error codes keep their git-era names (`github_read_failed`, `github_write_failed`). `update_file()` has no create-if-missing branch.

## Private stores (`json_store_*`)

Every private JSON document (Budget, Formularer, Fællesspisning, Bandet, Kostume, Rekvisitten, Ninjas, Lokaler's file list, Teknikken/Lydfiler/Albums/Videoer, Koordinator's notes, checklist and Revyster, Programkladde, Idéer) is read and saved through the helpers in "Private JSON documents" near the top of `update-data.php`; each store's `*_mutate()` is a thin wrapper around `json_store_mutate()`. **Never write into a live document** (`fopen 'c+'`, `ftruncate`), and don't add a store with its own lock/write code.

- **Save**: temp file beside the target (`.<name>.tmp`) → every byte checked → `fsync` → `rename`. A full disk or a container stopped mid-save leaves the old version, and readers need no lock.
- **Lock**: its own file, `.<name>.lock`, because the document is a new file after every save. Held until the handle from `json_store_lock()` is closed, so **keep the return value** (dropping it releases the lock at once).
- **A file that is there but can't be read (an empty one too) is an error**, `500 storage_damaged`, for reads and saves alike, and the path goes to the `web` log. Never fall back to defaults: the next save would erase what may still be recoverable. Only lists across many documents skip a damaged one (`json_store_load_lenient()`). `site.js` shows the message as a toast; restoring: README.md → "A damaged data file".
- **Errors are exceptions** (`StoreError`, the message is the error code): an uncaught one becomes a 500 with that code. Catch it only to undo a step (an uploaded file, a moved receipt) and rethrow, or where a background sync must not take the page down (`streg_maybe_sync`, `faelles_maybe_sync`, `fravaer_maybe_import`).
- **Two documents in one action**: save the copy first and remove the original last, with a repeat that finds the copy (`budget_approve`). A stop in between then leaves something twice, never nowhere.
- Outside these helpers, with their own temp file + rename: Koordinator's logins and passwords, Bandet's settings, lead sheets, and `github_api()`.

## `update-data.php` dispatch order

`action:'login'` maps a password to a level (`password_level()`, `hash_equals`; `$LEVEL_RANK` satyr 1 → admin 4). The passwords come from `site_password($level)`: admin only from `ADMIN_PASSWORD`; satyr/revyst/boss from Koordinator's `KOORD_DATA_DIR/passwords.json` (`koord_passwords_save`, see `koordinator.md`), falling back to the constant when the file is missing, unreadable or has no value (satyr `''` = off). It reads the file itself (cached per request) and never `respond()`s, because `teknik_download_secret()` (keyed on the effective revyst/boss/admin passwords, so a change voids signed links) runs before the POST check.

**Limit on guessing** (`login_guess_wait()`, before anything else happens with a password, on every action): 30 *different* wrong passwords from one address within 10 minutes → every request from it gets `429 too_many_guesses` + `Retry-After` for 10 minutes, a correct password too (letting it through would confirm the guess). Only different ones count, so a room on the same wifi with last year's password isn't locked out. The address is the last `X-Forwarded-For` entry (Traefik strips what the visitor sends; IPv6 counts per /64). State is one small file per address in the `web` container's `/tmp/matrevy-login-guesses`, holding shortened hashes only; a restart of `web` clears it. If the folder can't be used, nobody is refused.

0. `GET ?teknik_dl=<token>` (before the POST-only check) → `teknik_serve_download()`; the signed token is the authorization.
1. Legacy `{pin, scenes, cast}` → `save`/`manus`.
2. `login`.
3. `upload`/`delete`: binary files at client-chosen paths, level from `upload_path_level()`: `ARCHIVE_PATH_RE` (`archive/<folder>/{cover.jpg,manus.pdf,Manuskript.pdf}`) and `ARCHIVE_SNAPSHOT_RE` → admin, `WIKI_ATTACHMENT_PATH_RE` → boss. Checked before any write and re-checked inside the handlers. An empty snapshot never overwrites one with content (`archive_snapshot_count()`; answers `ok` + `kept: true`, so a re-run of Afslut revyen continues).
4. `$BUDGET_ACTIONS`, `$FORMS_ACTIONS`, `$FAELLES_ACTIONS`, `$BAND_ACTIONS`, `$KOSTUME_ACTIONS`, `$REKVISIT_ACTIONS`, `$NINJAS_ACTIONS`, `$LOKALER_ACTIONS`, `$FRAVAER_ACTIONS`, `$TEKNIK_ACTIONS`, `$SANGERE_ACTIONS`, `$ALBUMS_ACTIONS`, `$VIDEOER_ACTIONS` (its `videoer_import` path guard is `videoer_incoming_path()`, see `videoer.md`), `$KOORD_ACTIONS`, `$PROGRAMKLADDE_ACTIONS`, `$IDEER_ACTIONS` (private stores).
5. `$POST_ACTIONS` (revyst, append-only, must never accept a client-supplied full array): `posts_create` (image at `POST_IMAGE_PATH_RE`), `comments_create`, `manuscripts_create`, `manuscripts_update`.
6. Boss: `manuscripts_sync_selection` (only `{id, selected}` pairs; moves files between `submitted`/`sketches`/`songs`), `manus_read`, `manus_regenerate_pdfs`, `manus_pdf_status`, `manus_custom_aktoversigt` (scene uids → a job file, `{jobId}`) / `manus_custom_aktoversigt_status` (`jobId` must match `^[a-f0-9]{16}$`, the path guard), `manuscripts_remove`, `manuscripts_set_durations`, `manus_set_stars`, `manus_set_cast`, `manus_set_sangboss`, `program_read`. `resource_read` has its own level per resource (live file + sha of `posts` from revyst, `calendar`/`wiki`/`masterplan`/`lokaler`/`fravaer` from boss; a fixed map, `data: null` for a missing file). Admin: `manuscripts_delete` (one `{pdfPath, texPath, id?}`, `ARCHIVE_MANUS_ANY_RE`).
7. `save` → `$RESOURCES` (per-resource min level + validator + writer), full replace:
   - **boss**: `manus` (optional `baseScenesSha`/`baseCastSha` → 409 `stale`), `calendar`, `posts`, `wiki`, `program` (each optional `baseSha` via `payload_base_sha()` → 409 `stale`; returns the new `sha`), `config` (boss for the revyst flags and `teknikUploadsClosed`; `currentProductionFolder` and the ready flags admin-only).
   - **admin**: `manuscripts` (only Koordinator's reset), `archive`, `bosses`, `masterplan`, `lokaler`, `fravaer` (optional `baseSha` → 409 `stale`, return the new `sha`; `fravaer` keeps the live `connection`; `lokaler`/`fravaer` are created if missing), `gantt`, `revyugen`, `production`.

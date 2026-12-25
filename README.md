# Matematikrevyen Website

Internal website for the cast and crew of Matematikrevyen. Live at **https://matematikrevy.dk**.

Plain HTML/CSS/JS with one PHP file as the write API. There's no framework and no build step for the site itself. `CLAUDE.md` holds the architecture notes, with per-page detail in `.claude/rules/`.

## Pages

| Page | File | Who can use it |
| --- | --- | --- |
| Forside | `index.html` | Public (posts need login) |
| Kalender | `kalender.html` | Public; boss edits events; admin edits Revyperiode/Revyugen |
| Arkiv | `arkiv.html` | Revyst; admin edits |
| Wiki | `wiki.html` | Revyst; boss edits |
| Manus | `manus.html` | Revyst uploads and shares ideas on the idea board; boss/admin run the production |
| Budget | `budget.html` | Revyst submits receipts; admin manages |
| Formularer | `forms.html` | Revyst fills in; boss builds |
| Fællesspisning | `faellesspisning.html` | Revyst |
| Øveplan (under "Redskaber") | `schedule.html` | Revyst; saved in your own browser only |
| Kostumetinder (under "Redskaber") | `kostumetinder.html` | Revyst; costume sheet for the current revy |
| Ninjas, Mics & Cues (under "Redskaber") | `ninjas.html` | Revyst; ninja plan (props in and out, stage drawings, curtain and fire watch, who is free), mic plan and cue sheet, one per revy |
| Rekvisitten (under "Redskaber") | `rekvisitten.html` | Revyst; the prop crew's sheets per revy (Rekvisitter, Hvem hvornår?, Indkøbsliste, Brændimprenering, Regnskab) |
| Teknikken (under "Redskaber") | `teknikken.html` | Revyst; under udvikling |
| Lydfiler (under "Redskaber") | `lydfiler.html` | Revyst; practice audio for the singers, deleted after the revy |
| Program (under "Redskaber") | `program.html` | Revyst; scratch copy of the programme's Medvirkende and Ordliste (bosses copy changes into Manus by hand) |
| Koordinator | `koordinator.html` | Admin |

There are four levels: public, revyst, boss and admin. Each level beyond public has a shared password, handed out verbally. Logging in happens top right.

## Repository layout

```
/
├── *.html               One file per page (page-template.html is the starting point for new ones)
├── css/                 style.css (shared) + one stylesheet per page
├── js/
│   ├── site.js          Header, nav, login — SITE_PAGES registers every page
│   ├── site-utils.js    Shared helpers (saving, dates, modals, field pickers)
│   ├── <page>.js        One script per page
│   └── manus-data.js    Manus's save shadow (code, not generated)
├── manus/               revy.sty + LaTeX templates for sketches and songs
├── img/                 Static images
├── scripts/
│   ├── embed-scenes.js  data/*.json → js/*-data.js + calendar.ics
│   ├── generate-pdfs.js Manuscript, Aktoversigt, Rolleoversigt and Program PDFs
│   └── check-pages.js   Opens every page and reports errors (see "Checking a change")
├── server/
│   ├── update-data.php  The write API (login, saves, uploads, Budget/Forms/Fællesspisning)
│   ├── Dockerfile.site  Web container (Apache + PHP, serves the site and the API)
│   ├── Dockerfile.worker, worker.sh   Worker container (reruns the two scripts on demand)
│   ├── mirror.sh        Mirror container (pushes archive/ to GitHub; built from Dockerfile.worker too)
│   ├── apache-site.conf, apache-matrevy.conf, php.ini
│   └── config.docker.php   Reads passwords and paths from environment variables
├── docker-compose.yml   The three containers, as deployed by Coolify
└── data/README.md       Schemas for every data file
```

The live data (`data/`, `posts/`, `wiki/`, `calendar.ics` and the generated `js/*-data.js` files) is on the server, not in git. For local work, pull a copy with `rsync` and run `node scripts/embed-scenes.js` (CLAUDE.md, "Local development"); git ignores those copies.

`archive/` is different: the mirror container copies the server's archive into it (one-way), about 5 minutes after the last change, so old and current productions stay browsable on GitHub. Don't edit it in the repo. Because the mirror pushes to `main`, run `git pull --rebase` before you push.

## How it runs

Everything runs on **web-1**, a Hetzner server (`188.245.30.36`) managed with **Coolify**, as one Docker Compose app built from this repo's `main` branch:

- **web:** Apache + PHP. Serves every page and `update-data.php`.
- **worker:** TeX Live + Node. Regenerates `js/*-data.js` and `calendar.ics` within a couple of seconds of any save, and builds the PDFs when someone clicks "Generér PDF'er" on Manus (about 15 seconds). It runs LaTeX on uploaded manuscripts, so it has no access to the private data, the passwords or the GitHub key.
- **mirror:** Pushes `archive/` to GitHub once archive changes have been quiet for 5 minutes (needs `ARCHIVE_SYNC_DEPLOY_KEY` in Coolify).

Data lives on the server's disk under `/srv/matrevy/data`:

| Folder | Contents | Web-served? |
| --- | --- | --- |
| `site/data`, `site/archive`, `site/posts`, `site/wiki` | Public site data (JSON, PDFs, images) | Yes, except `posts.json`, `masterplan.json` and `fravaer.json`, which need a login |
| `site/generated` | `js/*-data.js` and `calendar.ics`, written by the worker | Yes |
| `budget`, `forms`, `faellesspisning` | Private data (names, phone numbers, receipts) | **Never** |

Arkiv's revy videos (Videoer) live on their own Hetzner Volume instead, mounted at `/mnt/videoer` (see "Videoer volume" under Drift). Never web-served; they only stream through signed links.

The admin password is an environment variable in Coolify. The satyr, revyst and boss passwords are set by an admin on Koordinator → Arkivering ("Adgangskoder", stored privately in `/srv/matrevy/data/koordinator/passwords.json`); their Coolify environment variables are only the fallback, used when that card has no value. No password is ever in the repo.

### DNS (Simply.com)

DNS for `matematikrevy.dk` is at Simply.com (DNS-only plan; nothing else is hosted there):

| Name | Type | Value |
| --- | --- | --- |
| `matematikrevy.dk` | A | `188.245.30.36` |
| `www` | CNAME | `matematikrevy.dk.` (the server redirects `www` to the main domain) |
| `matematikrevy.dk` | MX | `mx1.forwardemail.net.` and `mx2.forwardemail.net.` (priority 10) |
| `matematikrevy.dk` | TXT | `forward-email=<address>`: Forward Email (forwardemail.net, free plan) forwards all mail for `@matematikrevy.dk` to that address. Receive-only; no mailboxes, no sending as `@matematikrevy.dk`. To change where mail goes, edit this TXT record. |

TLS certificates come from Let's Encrypt automatically, through Coolify's Traefik proxy.

## Deploying

Push to `main`. Coolify rebuilds and redeploys the containers within a few minutes. Saving data on the site doesn't involve git at all.

To change the satyr, revyst or boss password, use the "Adgangskoder" card on Koordinator → Arkivering (no redeploy). An empty field there, or a deleted `passwords.json`, falls back to the Coolify value. To change the admin password, edit `ADMIN_PASSWORD` in Coolify, then redeploy.

## Local development

```
rsync -a web-1:/srv/matrevy/data/site/{data,archive,posts,wiki} ./
node scripts/embed-scenes.js
```

Then open the HTML files directly (`file://`) or serve the folder with any static server. Over `file://` you're treated as admin, but saving doesn't work, because the API only accepts requests from the live site. To build PDFs locally, run `npm install` and then `node scripts/generate-pdfs.js` (needs `pdflatex`).

## Checking a change

Pushing to `main` puts a change live, so run this first:

```
node scripts/check-pages.js               # every page, about half a minute
node scripts/check-pages.js manus budget  # only these pages
```

It opens every page and its tabs at every login level, on a desktop and a phone screen, and lists script errors, server errors, empty pages, pages that scroll sideways and saves that fail. It works on a temporary copy with the live site's public data and made-up private content, so nothing on the site or in your folder is changed. It can't tell whether something looks right, so also try the thing you changed.

It needs PHP, git, an internet connection and a test browser. Install the browser once with `npx playwright install chromium`.

## Adding a new page

1. Copy `page-template.html` to a new file and set the title.
2. Register it once in `SITE_PAGES` in `js/site.js` with its access level (and `group: 'redskaber'` if it belongs under Redskaber). The nav updates itself on every page.

## A new production

Koordinator → **Arkivering**: generate the PDFs, then **Afslut revyen** (archives the year, empties Manus, Fravær and Fællesspisning (whose food amounts are saved on the active budget, so check that it's this revy's), files Lokalebooking under the revy and deletes the signed booking forms), then **Start ny revy** (name and folder for the next one). When the new sign-up form exists, connect it on Koordinator → **Revyster**.

## Drift (operations)

Most upkeep is automatic: Ubuntu installs security updates, Coolify updates itself, and backups run nightly. That leaves about 10 minutes a month.

### Routine

| When | Task | How |
| --- | --- | --- |
| Monthly | Check disk and memory | Coolify's server page, or `ssh web-1 'df -h / && free -h'` |
| Monthly | Check that backups ran | `ssh web-1 tail -20 /var/log/backup-srv.log` |
| Monthly | Reboot if updates need it | `ssh web-1 cat /var/run/reboot-required`, then `reboot` at a quiet hour |
| Quarterly | Practise a restore | See below |
| Each new revy season | Change the passwords | Satyr/revyst/boss: Koordinator → Arkivering → Adgangskoder. Admin: Coolify environment variable, then Redeploy |
| Every summer | Move to newer PHP, TeX Live and Node | See "New versions of PHP, TeX Live and Node" below |

### New versions of PHP, TeX Live and Node

The versions are locked, so an update never surprises you in the middle of a revy. Each is one `FROM` line:

| What | File | Locked to | Gets by itself | Move on before |
| --- | --- | --- | --- | --- |
| PHP | `server/Dockerfile.site` | `php:8.3-apache-trixie` (PHP 8.3, Debian 13) | Security fixes, when a deploy rebuilds it | End of 2027, when PHP 8.3 stops getting fixes |
| TeX Live | `server/Dockerfile.worker` | `TL2026-2026-12-20-medium` (one exact weekly build) | Nothing | No deadline |
| Node | `server/Dockerfile.worker` | `node:24-trixie-slim` (Node 24, Debian 13) | Security fixes, when a deploy rebuilds it | April 2028, when Node 24 stops getting fixes |

To move on, in the quiet months and one at a time:

1. Change the version in the `FROM` line. TeX Live's weekly builds are listed at [gitlab.com/islandoftex/images/texlive](https://gitlab.com/islandoftex/images/texlive/container_registry/573747); pick one ending in `-medium`. A new TeX Live year comes out each March.
2. Check that the server has at least 5 GB free (`ssh web-1 df -h /`), because the old version stays on the disk next to the new one until Docker's cleanup.
3. Push, and wait until the site is up again.
4. PHP: click through the site and look for `PHP Warning` or `PHP Deprecated` in the `web` logs in Coolify. TeX Live and Node: click "Generér PDF'er" on Manus and read through the PDFs.
5. If something is wrong, put the old version back and push again.

### Videoer volume

Arkiv's Videoer tab keeps the recorded revyer (about 1.5 GB each) on a **Hetzner Volume**, not the 38 GB root disk. It is outside `/srv`, so the nightly backup skips it on purpose: the originals are kept elsewhere.

Setting it up (once):

1. Hetzner Cloud console → Volumes → Create: same location as web-1, ext4, attached to web-1 (80 GB to start; volumes can grow but never shrink).
2. On web-1, format it if Hetzner didn't (with "Manual" mounting it can arrive blank: `lsblk -f` shows no FSTYPE; check `wipefs -n` prints nothing first), then mount it at `/mnt/videoer` by UUID (`blkid` shows it), with `nofail` so a missing volume never stops the boot. (Done 2026-11-23: volume `HC_Volume_107595295`, 80 GB, label `videoer`.)
   ```bash
   mkfs.ext4 -L videoer /dev/disk/by-id/scsi-0HC_Volume_<id>   # only on a blank volume
   mkdir -p /mnt/videoer
   echo 'UUID=<uuid> /mnt/videoer ext4 defaults,nofail,discard 0 2' >> /etc/fstab
   mount -a
   mkdir -p /mnt/videoer/store/incoming
   touch /mnt/videoer/store/.matrevy-volume
   chown -R 33:33 /mnt/videoer/store    # www-data inside the container
   ```
3. Redeploy in Coolify (or restart the `web` container), so it binds the mounted folder. `docker-compose.yml` mounts `/mnt/videoer/store` at `/videoer`.

The `.matrevy-volume` file is the safety check: without it (the volume didn't mount, so Docker bound an empty folder on the root disk) every Videoer action refuses with "Videodisken på serveren er ikke tilgængelig", instead of filling the root disk. The space shown on the page is the volume's size, so nothing needs changing when it grows.

Growing it: resize the volume in the Hetzner console, then `resize2fs /dev/disk/by-id/scsi-0HC_Volume_<id>` on web-1 (online, no restart).

Importing old videos: copy them to the incoming folder (`rsync -P film.mp4 web-1:/mnt/videoer/store/incoming/`; the folder must stay owned by uid 33, so the page can move files out of it), then on the year in Videoer (edit mode, admin) press "Importér fra serveren". Videos must be MP4 with H.264 video and AAC audio. If the page says a video isn't optimised for streaming, fix it once with `ffmpeg -i ind.mp4 -c copy -movflags +faststart ud.mp4` (seconds, no re-encoding). Subtitles are uploaded per video on the page (.sbv as YouTube exports them, .srt or .vtt; they're stored as .vtt and can be downloaded again from the CC icon in edit mode).

### Backups

`/srv` (all matrevy data, public and private) is backed up every night at 03:30 with **restic** to Backblaze B2. It keeps 7 daily, 4 weekly and 12 monthly snapshots. `/srv/matrevy/data/teknikken` (Teknikken's temporary videos and slides, up to 5 GB in total), `/srv/matrevy/data/sangere` (Lydfiler's temporary practice audio, up to 500 MB) and `/srv/matrevy/data/albums` (Albums' songs, up to 12 GB; the originals are kept elsewhere, and B2's free tier is 10 GB) are excluded, and so is `/srv/jamesband/data/gallery/videos` (James Band's gallery videos, up to 500 MB each; originals kept elsewhere). All of `/srv/haralds` (Haralds Følge: haralds.folge.dk, dokumenter.folge.dk, famos.folge.dk and the m-u-h.dk archive) is also excluded until it's decided what of it to keep; the originals are still on Simply (folge.dk) and in Haralds Følge's local `simply-export/`. What the board changes there meanwhile (calendar, uploaded PDFs, its password) has no backup. Videoer's videos are on `/mnt/videoer`, outside `/srv`, and are not backed up either (originals kept elsewhere). The nightly job is `/usr/local/bin/backup-srv`, whose line reads `restic backup /srv --exclude /srv/matrevy/data/archive-git --tag nightly --exclude /srv/matrevy/data/teknikken --exclude /srv/matrevy/data/sangere --exclude /srv/matrevy/data/albums --exclude /srv/jamesband/data/gallery/videos --exclude /srv/haralds`. The credentials are in `/root/.restic-env` on web-1. The bucket (`carl-web1-backup`) has a custom lifecycle rule that deletes hidden files 7 days after they're hidden. Without it, B2 keeps every file that restic's prune deletes and charges for it (in November 2026 that was 5.5 GB of dead data). Restic's own snapshots are what you roll back with, so the rule doesn't shorten the restore window; the 7 days are only a safety net if the repository itself gets deleted. Set the same rule on any new bucket. Keep `RESTIC_PASSWORD` in the password manager, because without it the backups can't be decrypted.

Restore a single folder:

```bash
ssh web-1
. /root/.restic-env
restic snapshots
restic restore <snapshot-id> --target /tmp/restore --include /srv/matrevy/data/budget
# inspect /tmp/restore, copy back, then fix ownership:
chown -R 33:33 /srv/matrevy/data
```

### A damaged data file

If a page says "En af sidens datafiler kan ikke læses", one of the private JSON files is empty or cut off. The site won't show it as empty or save over it, so nothing gets worse while you fix it. The `web` log in Coolify names the file (`json_store: cannot read /data/...`; `/data` is `/srv/matrevy/data` on the server).

1. Look at the file first: `ls -la` and `tail -c 300`. If only the end is missing, it may be quicker to repair by hand.
2. Otherwise restore that one file as above, with `--include` set to its path, and copy it back. Keep the damaged one under another name until you've checked the page. Changes since the last nightly backup are lost.
3. `chown 33:33` the file and reload the page. Nothing needs restarting.

### When something breaks

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `502 Bad Gateway` or `no available server` | The app crashed on start or isn't healthy | Logs in Coolify. `web` must answer `/health.php`. |
| No HTTPS certificate | DNS doesn't point at the server, or Traefik gave up | `dig +short matematikrevy.dk` should print `188.245.30.36`; then Redeploy |
| "En af sidens datafiler kan ikke læses" | A private JSON file is empty or cut off | See "A damaged data file" above |
| Saves fail with "Failed to fetch" | PHP fatal or the container is down | `web` logs in Coolify |
| `{"error":"missing_config", ...}` | An environment variable isn't set | Add it in Coolify and Redeploy |
| `Permission denied` under `/data` | Wrong owner on the host folder | `chown -R 33:33 /srv/matrevy/data` (Apache and the worker run as user 33) |
| Saved data doesn't show up | Worker stopped or failing | `worker` logs in Coolify; a lingering `/srv/matrevy/data/site/.embed-requested` means the worker isn't running |
| "Generér PDF'er" fails | No scenes in the production yet, or a LaTeX package missing from the medium TeX image | Worker log. For a missing package, change `-medium` to `-full` in `server/Dockerfile.worker`'s TeX Live version (several GB more, so check the disk first). |
| Archive not updating on GitHub | No or wrong deploy key, or a push failed | `mirror` logs (`archive sync: …`). Check `ARCHIVE_SYNC_DEPLOY_KEY` in Coolify and that the deploy key has write access |
| Disk filling up | Old Docker images | Coolify removes them each night when the disk is over 70% full. To do it now: **Servers → localhost → Docker Cleanup → Run cleanup**, or `docker system prune -af` |
| "Der er prøvet for mange forkerte adgangskoder fra dit netværk" | 30 different wrong passwords came from that network within 10 minutes | Wait 10 minutes, use another network (e.g. mobile data), or restart `web` in Coolify |
| Locked out of SSH | Key lost or config mistake | Hetzner Console → server → **Console** gives a browser terminal |

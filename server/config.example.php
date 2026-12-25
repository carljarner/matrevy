<?php
// Copy this file to config.php (gitignored, never commit it) and fill in real values.
// Reference for the config values. In production (Coolify on web-1) config.php
// is generated from config.docker.php + environment variables; a hand-written
// config.php like this one is only for running update-data.php elsewhere.

// Fine-grained GitHub PAT scoped to just this repo, Contents: read & write only.
define('GITHUB_TOKEN', 'github_pat_XXXXXXXXXXXXXXXXXXXXXXXX');

define('GITHUB_OWNER', 'carljarner');
define('GITHUB_REPO', 'matrevy');

// The three shared site passwords, handed out verbally.
// - REVYST_PASSWORD unlocks the revyst-level pages and (later) revyst-level writes.
// - BOSS_PASSWORD additionally unlocks Øveplan/Koordinator and editing Manus/Kalender.
// - ADMIN_PASSWORD unlocks everything, including all saves.
// Admins can override REVYST_/BOSS_/SATYR_PASSWORD from Koordinator → Arkivering
// ("Adgangskoder", stored in KOORD_DATA_DIR/passwords.json); these values are
// then only the fallback. ADMIN_PASSWORD can only be set here.
define('REVYST_PASSWORD', 'skift-mig-revyst');
define('BOSS_PASSWORD', 'skift-mig-boss');
define('ADMIN_PASSWORD', 'skift-mig-admin');

// Optional fourth password, below revyst: SATYR_PASSWORD only unlocks Budget's
// submit form and Fællesspisning's summary without names. Leave it out to
// disable the satyr login (unless Koordinator sets one).
// define('SATYR_PASSWORD', 'skift-mig-satyr');

// Absolute path on the server for the PRIVATE budget datastore
// (expense requests, paid ledger, receipt images). This data is deliberately
// kept OUT of the public GitHub repo — it holds names, phone numbers and
// receipt photos. The directory must be writable by PHP, and ideally sit
// OUTSIDE the public web root; if it must live under the web root, drop an
// `.htaccess` with `Require all denied` (Apache 2.4) / `Deny from all` in it.
// Each budget gets its own subdirectory here, named by its stable
// `budgetId` (`<budgetId>/budget.json`, `requests.json`, `expenses.json`,
// `receipts/`), created on first use. A `years.json` manifest
// ({activeBudgetId, years:[{budgetId, year, label, createdAt}, ...]}) lives
// at this same root, listing every budget and which one is currently
// active (where new revyst submissions/receipts land) — `year` is just a
// display/grouping field, not unique, so multiple budgets can share a
// calendar year (distinguished by `label`, which IS kept unique). There is
// no budget to start from on a brand-new deploy — bootstrap the first one
// via the admin actions `budget_create_year` then `budget_set_active_year`
// (e.g. from Budget's own "Start nyt budgetår" button) before anything else
// here will work; budget_submit responds 409 with "no_active_year" until then.
define('BUDGET_DATA_DIR', '/absolute/path/to/matrevy-budget-data');

// Absolute path on the server for the PRIVATE forms datastore
// ("Formularer" page — self-hosted sign-up forms replacing the Google
// Forms coordinators built each year). Holds form/template definitions
// and every submitted response, which may contain names, phone numbers,
// and other personal answers — kept OUT of the public GitHub repo, same
// posture as BUDGET_DATA_DIR above. Must exist and be PHP-writable,
// ideally outside the public web root (or behind an .htaccess deny).
// Layout: templates.json at this root, plus forms/<formId>/{definition,
// responses}.json per form, created on first use — no bootstrap step
// needed (unlike Budget, there's no "active year" to seed first).
define('FORMS_DATA_DIR', '/absolute/path/to/matrevy-forms-data');

// Absolute path on the server for the PRIVATE Fællesspisning
// datastore (communal-meal rehearsal-day sign-up sheet). Holds a single
// JSON document (the extra-field list plus every signed-up row: name,
// food preferences, and which rehearsal days each person is eating on) —
// kept OUT of the public GitHub repo, same posture as BUDGET_DATA_DIR/
// FORMS_DATA_DIR above. Must exist and be PHP-writable, ideally outside
// the public web root (or behind an .htaccess deny).
// Layout: a single faellesspisning.json at this root, created on first
// write — no bootstrap step, no manifest, no per-item subdirectories
// (unlike Forms/Budget: this feature has exactly one document total).
define('FAELLESSPISNING_DATA_DIR', '/absolute/path/to/matrevy-faellesspisning-data');

// Absolute path on the server for the PRIVATE Bandet datastore (the band's
// Sangoversigt sheet + sheet-music PDFs/MuseScore files, one folder per
// revy). Same posture as the stores above — sheet music is often
// copyrighted, so never a web-served folder. Must be PHP-writable.
// Layout: <revyFolder>/band.json + <revyFolder>/files/<rowId>/<fileId>.<ext>,
// all created on first write.
define('BAND_DATA_DIR', '/absolute/path/to/matrevy-band-data');

// Absolute path on the server for the PRIVATE Kostumetinder datastore (the
// costume sheet: who needs what, who has it — carries names). Never a
// web-served folder. Must be PHP-writable. Layout: <revyFolder>/kostumer.json,
// created on first write.
define('KOSTUME_DATA_DIR', '/absolute/path/to/matrevy-kostume-data');

// Absolute path on the server for the PRIVATE Ninjas, Mics & Cues datastore
// (the ninja plan and mic plan: names per scene). Never a web-served folder.
// Must be PHP-writable. Layout: <revyFolder>/ninjas.json, created on first
// write.
define('NINJAS_DATA_DIR', '/absolute/path/to/matrevy-ninjas-data');

// Absolute path on the server for the PRIVATE store of Koordinator's signed
// room-booking forms (PDFs with names/signatures). Never a web-served
// folder. Must be PHP-writable. Layout: files.json + files/<fileId>.pdf,
// created on first upload.
define('LOKALER_DATA_DIR', '/absolute/path/to/matrevy-lokaler-data');

// Absolute path on the server for the PRIVATE Rekvisitten datastore (prop
// list, who-when, shopping list, accounts — names). Never a web-served
// folder. Must be PHP-writable. Layout: <revyFolder>/rekvisitten.json,
// created on first write.
define('REKVISIT_DATA_DIR', '/absolute/path/to/matrevy-rekvisit-data');

// Absolute path on the server for Teknikken's file store (videos, slides,
// images, 5 GB in total). Never a web-served folder. Must be PHP-writable
// with room to spare (uploads are refused below 2 GB free). Layout:
// teknikken.json + files/<fileId> + uploads/, created on first write.
define('TEKNIK_DATA_DIR', '/absolute/path/to/matrevy-teknikken-data');

// Absolute path on the server for Sangere's file store (the singers'
// practice audio, 500 MB in total; same code and layout as Teknikken's,
// with sangere.json). Never a web-served folder. Must be PHP-writable.
define('SANGERE_DATA_DIR', '/absolute/path/to/matrevy-sangere-data');

// Absolute path on the server for Albums' file store (the revy songs, one
// folder per album, 12 GB in total; same code and layout as Teknikken's,
// with albums.json). Permanent, unlike Teknikken/Sangere. Never a
// web-served folder. Must be PHP-writable.
define('ALBUMS_DATA_DIR', '/absolute/path/to/matrevy-albums-data');

// Absolute path on the server for Videoer's file store (the recorded
// revyer, 1-2 GB each; same code and layout as Teknikken's, with
// videoer.json, plus incoming/ for admin imports). On its own volume in
// production: the store refuses every action until the folder holds a
// `.matrevy-volume` marker file, and its quota is the volume's size.
// Never a web-served folder. Must be PHP-writable.
define('VIDEOER_DATA_DIR', '/absolute/path/to/matrevy-videoer-data');

// Absolute path on the server for Koordinator's account logins (Google,
// YouTube, Spotify: e-mail, password, phone). Secret: never a web-served
// folder, admin-only actions. Layout: logins.json, created on first save.
define('KOORD_DATA_DIR', '/absolute/path/to/matrevy-koordinator-data');

// Absolute path on the server for the Program page's scratch copy of
// Medvirkende/Ordliste (Redskaber; revyst-editable, coupled to nothing).
// Never a web-served folder. Layout: programkladde.json, created on the
// first save.
define('PROGRAMKLADDE_DATA_DIR', '/absolute/path/to/matrevy-programkladde-data');

// Absolute path on the server for Manus's idea board (texts with an
// optional sender's name). Never a web-served folder. Layout: ideer.json,
// created on the first save.
define('IDEER_DATA_DIR', '/absolute/path/to/matrevy-ideer-data');

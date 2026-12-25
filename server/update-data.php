<?php
// Matematikrevyen API: login check + resource saves.
//
// Request shape (POST JSON):
//   { "action": "login", "password": "..." }
//     -> { "ok": true, "level": "revyst" | "admin" }
//   { "action": "save", "password": "...", "resource": "manus",
//     "payload": { ... resource-specific ... } }
//     -> { "ok": true }
//
// Passwords are the shared site passwords: ADMIN_PASSWORD only from
// config.php (Coolify env), satyr/revyst/boss from Koordinator's
// KOORD_DATA_DIR/passwords.json with SATYR_/REVYST_/BOSS_PASSWORD in
// config.php as the fallback (site_password()). Saves write JSON files in
// data/ to the server's disk under SITE_DATA_DIR through github_api() (a
// local stand-in for the GitHub Contents API, kept so every caller and the
// stale-sha 409 work unchanged); the worker container then regenerates the
// embedded *-data.js globals and, on request, the manuscript PDFs.
//
// Legacy shape { pin, scenes, cast } (the original manus-tool save)
// is still accepted and mapped onto action=save/resource=manus.
//
// Deployed by Coolify on web-1 (CLAUDE.md → Hosting & data flow): server/Dockerfile.site
// builds it into the site image with config.docker.php, which reads every
// value from environment variables. Never commit config.php.

require __DIR__ . '/config.php';

// Every stored/returned timestamp (posts, comments) is a floating local
// Danish time, no UTC offset — same convention as the calendar .ics feed.
date_default_timezone_set('Europe/Copenhagen');

// CORS: only the live site is allowed to call this endpoint.
$allowedOrigin = 'https://matematikrevy.dk';
header("Access-Control-Allow-Origin: $allowedOrigin");
header('Access-Control-Allow-Methods: POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');
header('Content-Type: application/json; charset=utf-8');

// A PHP fatal error partway through a request (as opposed to one of our own
// respond() calls) would otherwise produce a raw, header-less error page —
// which a cross-origin fetch() can't distinguish from a network outage
// (browsers report "Failed to fetch" for any response missing the CORS
// header, masking the real status/body). The headers above are only queued,
// not yet flushed, so as long as nothing has been echoed yet we can still
// turn a fatal error into a clean JSON response that carries them.
register_shutdown_function(function () {
  $err = error_get_last();
  if ($err && in_array($err['type'], [E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR], true) && !headers_sent()) {
    http_response_code(500);
    echo json_encode(['ok' => false, 'error' => 'server_fatal_error']);
  }
});

// A private document that can't be read or saved (StoreError, see "Private
// JSON documents") ends the request with its error code, unless the caller
// caught it. Anything else goes on to be the fatal error it always was.
set_exception_handler(function ($e) {
  if (!($e instanceof StoreError) || headers_sent()) throw $e;
  respond(500, ['error' => $e->getMessage()]);
});

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
  http_response_code(204);
  exit;
}

function respond($code, $data) {
  http_response_code($code);
  echo json_encode($data);
  exit;
}

// ── Private JSON documents ───────────────────────────────────
// How every private store (Budget, Formularer, Fællesspisning, Bandet, ...)
// reads and saves its JSON files. The rules:
//   - The real file is never written into. The new version goes to a temp
//     file beside it and takes its place in one step (rename), and only when
//     every byte is on the disk. A full disk or a stopped container leaves
//     the old version, and a reader never sees half a file.
//   - A file that is there but can't be read is an error, for reading and
//     saving alike. Taking it for an empty one would show an empty page and
//     let the next save erase what may still be recoverable. That goes for
//     an empty file too: nothing here ever writes one.
//   - Saves take turns on a lock file beside the document (.<name>.lock),
//     not on the document itself, which is a new file after every save.

// The message is the error code the browser gets.
class StoreError extends Exception {}

function json_store_decode($path, $raw) {
  $doc = is_string($raw) ? json_decode($raw, true) : null;
  if (is_array($doc)) return $doc;
  error_log('json_store: cannot read ' . $path);
  throw new StoreError('storage_damaged');
}

// The document, or null if there is no file.
function json_store_read($path) {
  if (!is_file($path)) return null;
  $raw = @file_get_contents($path);
  if ($raw === false) {
    clearstatcache(true, $path);
    if (!is_file($path)) return null; // deleted in between
  }
  return json_store_decode($path, $raw);
}

// No lock: the file is always a whole version.
function json_store_load($path, $default) {
  return json_store_read($path) ?? $default;
}

// For lists and lookups across many documents, where one that can't be read
// must not close the whole page: it counts as missing.
function json_store_load_lenient($path, $default) {
  try {
    return json_store_load($path, $default);
  } catch (StoreError $e) {
    return $default;
  }
}

// Waits for its turn. The lock lasts until the returned handle is closed
// (or the request ends).
function json_store_lock($path, $error) {
  $lockPath = dirname($path) . '/.' . basename($path) . '.lock';
  for ($attempt = 0; $attempt < 5; $attempt++) {
    $lock = @fopen($lockPath, 'c');
    if ($lock === false) break;
    if (!flock($lock, LOCK_EX)) { fclose($lock); break; }
    // The folder can be deleted while we wait (a budget, a form), and a
    // lock on a deleted file keeps nobody out.
    clearstatcache(true, $lockPath);
    if (@fileinode($lockPath) === fstat($lock)['ino']) return $lock;
    fclose($lock);
  }
  error_log('json_store: cannot lock ' . $path);
  throw new StoreError($error);
}

// Swaps in a new version. Only call it while holding the lock: the temp
// file's fixed name relies on it (and means that an interrupted save leaves
// at most one behind, which the next save overwrites).
function json_store_put($path, $bytes, $mode) {
  $tmp = dirname($path) . '/.' . basename($path) . '.tmp';
  $fh = @fopen($tmp, 'w');
  $ok = $fh !== false
    && @chmod($tmp, $mode)
    && @fwrite($fh, $bytes) === strlen($bytes)
    && @fflush($fh)
    && @fsync($fh);
  if ($fh !== false) $ok = fclose($fh) && $ok;
  if ($ok && @rename($tmp, $path)) return true;
  @unlink($tmp);
  error_log('json_store: cannot save ' . $path);
  return false;
}

function json_store_encode($doc) {
  return json_encode($doc, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
}

// Locked read-change-save of one document. $mutate gets the document (or
// $default, which may be a closure) and returns the one to save, which is
// also the return value. If it respond()s or throws, nothing is written.
// $stamp sets `updatedAt`. $error is the store's own code for "can't save".
function json_store_mutate($path, $default, $mutate, $error, $stamp = false, $mode = 0644) {
  $lock = json_store_lock($path, $error);
  try {
    $doc = json_store_read($path) ?? ($default instanceof Closure ? $default() : $default);
    $doc = $mutate($doc);
    $json = false;
    if (is_array($doc)) {
      if ($stamp) $doc['updatedAt'] = date('c');
      $json = json_store_encode($doc);
    }
    if ($json === false) {
      error_log('json_store: nothing valid to save in ' . $path);
      throw new StoreError($error);
    }
    if (!json_store_put($path, $json . "\n", $mode)) throw new StoreError($error);
    return $doc;
  } finally {
    fclose($lock);
  }
}

// Teknikken's signed download links (teknik_download_url) are the one GET
// this endpoint answers: a plain browser navigation, so big files download
// natively instead of through fetch(). The token is the authorization.
if ($_SERVER['REQUEST_METHOD'] === 'GET' && isset($_GET['teknik_dl'])) {
  teknik_serve_download($_GET['teknik_dl']);
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
  respond(405, ['error' => 'method_not_allowed']);
}

$body = json_decode(file_get_contents('php://input'), true);
if (!is_array($body)) {
  respond(400, ['error' => 'invalid_json']);
}

// Legacy manus-tool shape -> new shape.
if (isset($body['pin']) && !isset($body['action'])) {
  $body = [
    'action' => 'save',
    'password' => $body['pin'],
    'resource' => 'manus',
    'payload' => ['scenes' => $body['scenes'] ?? null, 'cast' => $body['cast'] ?? null],
  ];
}

// ── Authentication: shared password -> level ────────────────
// Satyr/revyst/boss are set by an admin on Koordinator → Arkivering
// ("Adgangskoder", KOORD_DATA_DIR/passwords.json); a missing file or an
// empty value falls back to the config.php constant (Coolify env). Admin is
// only ever the constant. Also called before the POST check (Teknikken's
// signed GET), so this reads the file itself and never respond()s: any
// problem with the file silently means "use the constants".

function site_passwords_path() {
  if (!defined('KOORD_DATA_DIR') || !is_string(KOORD_DATA_DIR) || KOORD_DATA_DIR === '') return null;
  return rtrim(KOORD_DATA_DIR, '/') . '/passwords.json';
}

// The changeable levels, highest first (also the card's order).
function site_password_levels() {
  return ['boss', 'revyst', 'satyr'];
}

function site_password_constant($level) {
  $name = strtoupper($level) . '_PASSWORD';
  return defined($name) && is_string(constant($name)) ? (string) constant($name) : '';
}

// The stored doc ({satyr?, revyst?, boss?, updatedAt?}), [] if none.
// $fresh skips the per-request cache (the save re-reads under its lock).
function site_passwords_doc($fresh = false) {
  static $cache = null;
  if ($cache !== null && !$fresh) return $cache;
  $doc = [];
  $path = site_passwords_path();
  if ($path !== null && is_file($path)) {
    $decoded = json_decode((string) @file_get_contents($path), true);
    if (is_array($decoded)) $doc = $decoded;
  }
  $cache = $doc;
  return $doc;
}

// Effective password for a level; '' only for satyr = satyr login off.
function site_password($level) {
  if ($level === 'admin') return site_password_constant('admin');
  $doc = site_passwords_doc();
  $value = $doc[$level] ?? null;
  if (is_string($value) && $value !== '') return $value;
  return site_password_constant($level);
}

function password_level($pw) {
  if (!is_string($pw) || $pw === '') return null;
  $admin = site_password('admin');
  if ($admin !== '' && hash_equals($admin, $pw)) return 'admin';
  $boss = site_password('boss');
  if ($boss !== '' && hash_equals($boss, $pw)) return 'boss';
  $revyst = site_password('revyst');
  if ($revyst !== '' && hash_equals($revyst, $pw)) return 'revyst';
  // Satyr: the lowest login (Budget's submit form + Fællesspisning's
  // anonymous summary). Optional, off while it has no password.
  $satyr = site_password('satyr');
  if ($satyr !== '' && hash_equals($satyr, $pw)) return 'satyr';
  return null;
}

// ── Limit on guessing passwords ─────────────────────────────
// After login_guess_limit() DIFFERENT wrong passwords from one address
// within login_guess_window() seconds, that address is refused for as long,
// whatever it sends: a correct password that still got through would tell
// the guesser it was right. Only different ones count, so a room of revyster
// on the same wifi whose browsers all still have last year's password adds
// up to one. Kept in the container's temp folder: it's short-lived, and a
// deploy or restart clears it.
function login_guess_limit() { return 30; }
function login_guess_window() { return 10 * 60; }

// The visitor's network address, as bytes in hex. The container is only
// reachable through Traefik, which replaces any X-Forwarded-For the visitor
// sent with their real address. An IPv6 connection owns a whole /64, so that
// counts as one address.
function login_client_address() {
  $forwarded = explode(',', (string) ($_SERVER['HTTP_X_FORWARDED_FOR'] ?? ''));
  $bytes = @inet_pton(trim(end($forwarded)));
  if ($bytes === false) $bytes = @inet_pton((string) ($_SERVER['REMOTE_ADDR'] ?? ''));
  if ($bytes === false) return 'unknown';
  if (strlen($bytes) === 16) {
    $isMappedIpv4 = substr($bytes, 0, 12) === str_repeat("\0", 10) . "\xff\xff";
    $bytes = $isMappedIpv4 ? substr($bytes, 12) : substr($bytes, 0, 8);
  }
  return bin2hex($bytes);
}

// Seconds this address still has to wait (0 = go on), after counting $pw if
// it was wrong. Checked and counted under one lock, so guesses sent at the
// same time can't slip past the limit together. If the temp folder can't be
// used, nobody is held back: a full disk must not lock everyone out.
function login_guess_wait($pw, $wrong) {
  $address = login_client_address();
  $dir = sys_get_temp_dir() . '/matrevy-login-guesses';
  $path = $dir . '/' . hash('sha256', $address) . '.json';
  $isNew = !is_file($path);
  if ($isNew && !$wrong) return 0; // the normal case: nothing to look up
  $now = time();
  $window = login_guess_window();
  if ($isNew) {
    if (!is_dir($dir)) @mkdir($dir, 0700, true);
    foreach (glob($dir . '/*.json') ?: [] as $old) {
      if ((int) @filemtime($old) < $now - 2 * $window) @unlink($old);
    }
  }
  $fh = @fopen($path, 'c+');
  if ($fh === false) return 0;
  if (!flock($fh, LOCK_EX)) { fclose($fh); return 0; }
  $doc = json_decode((string) stream_get_contents($fh), true);
  $until = is_array($doc) ? (int) ($doc['until'] ?? 0) : 0;
  $wait = max(0, $until - $now);
  if ($wait === 0 && $wrong) {
    $guesses = [];
    // A served wait starts the count over.
    foreach ((is_array($doc) && $until === 0 && is_array($doc['guesses'] ?? null)) ? $doc['guesses'] : [] as $key => $at) {
      if ((int) $at > $now - $window) $guesses[$key] = (int) $at;
    }
    // Enough of a hash to tell guesses apart, too little to find the
    // password from (a wrong one is often a typo of the right one).
    $guesses['g' . substr(hash('sha256', $address . '|' . $pw), 0, 6)] = $now;
    $until = count($guesses) >= login_guess_limit() ? $now + $window : 0;
    rewind($fh);
    ftruncate($fh, 0);
    fwrite($fh, json_encode(['until' => $until, 'guesses' => $guesses]));
    fflush($fh);
  }
  flock($fh, LOCK_UN);
  fclose($fh);
  return $wait;
}

$password = $body['password'] ?? '';
$level = password_level($password);
if (is_string($password) && $password !== '') {
  $wait = login_guess_wait($password, $level === null);
  if ($wait > 0) {
    header('Retry-After: ' . $wait);
    respond(429, ['error' => 'too_many_guesses']);
  }
}
if ($level === null) {
  respond(401, ['error' => 'invalid_password']);
}

$LEVEL_RANK = ['satyr' => 1, 'revyst' => 2, 'boss' => 3, 'admin' => 4];

// Constants referenced by handlers dispatched below (upload/delete, and the
// archive save validator). They MUST be declared above the dispatch: PHP
// registers top-level `const` in execution order, not at compile time, so a
// declaration placed lower in the file is undefined when an early-dispatched
// handler runs. (Budget handlers avoid consts entirely — see budget_*() fns.)
// Manuskript.pdf (capitalized) is generate-pdfs.js's CI-generated output,
// distinct from manus.pdf (lowercase) — Arkiv's own browser-uploaded field.
// Both are allow-listed here so a Koordinator year-close can point a new
// archive entry's manusPdf straight at the real generated file.
const ARCHIVE_PATH_RE = '#^archive/[A-Za-z0-9_-]+/(cover\.jpg|manus\.pdf|Manuskript\.pdf)$#';
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
// A closing production year's final scenes.json/cast.json snapshot (see
// Koordinator's year-close flow, manus-resource reset step) — admin-level,
// same posture as ARCHIVE_PATH_RE above.
const ARCHIVE_SNAPSHOT_RE = '#^archive/[A-Za-z0-9_-]+/snapshot/(scenes|cast)\.json$#';
// Posts images are written inline from posts_create (revyst-level), not via
// the admin-gated upload action — this is the only guard on that path, so it
// must live above the dispatch same as ARCHIVE_PATH_RE (see comment above).
const POST_IMAGE_PATH_RE = '#^posts/[0-9a-f]+/image\.jpg$#';
// Manuscript pdf/tex live under archive/<folder>/{submitted,sketches,songs}/
// — "submitted" is where an upload lands immediately (manuscripts_create)
// and where a deselected submission returns to; "sketches"/"songs" (reusing
// Arkiv's existing plural per-year folder-naming convention, not the pool's
// old singular "sketch"/"sang") are where a *selected* one moves. All three
// are server-built from data/config.json's currentProductionFolder (never a
// client-supplied path) but still checked unconditionally, same posture as
// every regex above.
const ARCHIVE_MANUS_SUBMITTED_RE = '#^archive/[A-Za-z0-9_-]+/submitted/[^/]+\.(pdf|tex)$#';
const ARCHIVE_MANUS_SKETCHES_RE  = '#^archive/[A-Za-z0-9_-]+/sketches/[^/]+\.(pdf|tex)$#';
const ARCHIVE_MANUS_SONGS_RE     = '#^archive/[A-Za-z0-9_-]+/songs/[^/]+\.(pdf|tex)$#';
// Union of the three — used only where "is this any valid manus-archive
// path" is the question (save_manuscripts' shape validator, which doesn't
// care which of the three folders a given record currently sits in). Every
// path-construction site instead checks against one of the three specific
// regexes above, so a freshly built path is always checked against exactly
// the folder it's meant to land in.
const ARCHIVE_MANUS_ANY_RE = '#^archive/[A-Za-z0-9_-]+/(submitted|sketches|songs)/[^/]+\.(pdf|tex)$#';
// A chapter's attached pdf/tex files — client-picked path (like ARCHIVE_PATH_RE),
// wired into upload_path_level() below at 'boss' level, matching the wiki
// resource's own save level. Must live above the dispatch for the same
// const-ordering reason as every regex above.
const WIKI_ATTACHMENT_PATH_RE = '#^wiki/[A-Za-z0-9_-]+/[^/]+\.(pdf|tex)$#';

$action = $body['action'] ?? '';

if ($action === 'login') {
  respond(200, ['ok' => true, 'level' => $level]);
}
if ($action === 'upload' || $action === 'delete') {
  // The required level depends on which allow-listed prefix the path matches
  // — see upload_path_level() and assert_allowed_upload_path() below. A path
  // matching no allow-listed prefix is a 400 here, before any level check,
  // same as an unknown resource elsewhere.
  $requiredLevel = upload_path_level($body['path'] ?? '');
  if ($requiredLevel === null) {
    respond(400, ['error' => 'bad_path']);
  }
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$requiredLevel]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  if ($action === 'upload') handle_upload($body);
  else handle_delete($body);
}

// ── Budget actions (private datastore) ────────────
// These read/write local files under BUDGET_DATA_DIR (never the
// public repo). Each handler validates + responds/exits.
$BUDGET_ACTIONS = [
  'budget_submit'           => 'satyr',  // revyster (and satyrer) submit reimbursement requests
  'budget_active_year_info' => 'satyr',  // read-only: just the active year number + label, for the submit form's title
  'budget_active_categories'=> 'satyr',  // read-only: active year's expense categories, for the submit form's dropdown
  'budget_read'             => 'boss',  // boss gets the management view read-only; every write below stays admin
  'budget_receipt'          => 'boss',
  'budget_approve'          => 'admin',
  'budget_request_reject'   => 'admin',
  'budget_save_sheet'       => 'admin', // editable planned/income budget sheet
  'budget_expense_add'      => 'admin', // admin-entered direct expense
  'budget_expense_update'   => 'admin', // edit a paid expense (category locked); also toggles `deleted`
  'budget_expense_remove'   => 'admin', // permanently remove an already soft-deleted expense + its receipt
  'budget_request_update'   => 'admin', // edit a pending request
  'budget_request_split'    => 'admin', // duplicate a pending request (one receipt, multiple expenses)
  'budget_categories_save'  => 'admin', // replace a year's expense/income category lists (add/rename/delete)
  'budget_create_year'      => 'admin', // create a new (inactive) budget year, seeded from the active year's planned amounts
  'budget_set_active_year'  => 'admin', // flip which year new revyst submissions/uploads land in
  'budget_delete_year'      => 'admin', // permanently delete a whole budget year — irreversible
  'budget_rename_year'      => 'admin', // rename/relabel an existing budget year, data carries over unchanged
  'streg_read'              => 'boss',  // stregregnskab: read one budget's bar-tally sheet
  'streg_save_rows'         => 'admin', // replace the whole name/tally-count rows list (now only "Nulstil", with an empty array)
  'streg_upsert_row'        => 'admin', // create or patch one row (the grid's auto-save)
  'streg_delete_row'        => 'admin', // delete one row, idempotent
  'streg_save_categories'   => 'admin', // replace the drink-category list + prices (add/rename/reorder/remove)
  'streg_save_connection'   => 'admin', // connect/disconnect a Formularer form for name rows
];
if (isset($BUDGET_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$BUDGET_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  handle_budget($action, $body);
}

// ── Forms actions (private datastore, "Formularer" page) ──
// Self-hosted sign-up forms — same privacy posture as Budget above (never
// the public repo). Management (forms_admin_*/forms_save/forms_delete/
// templates_*) is boss-level, not admin-level: this is production-
// coordination tooling like Manus/Kalender/Wiki, not financial control —
// see the forms feature plan for the full reasoning.
$FORMS_ACTIONS = [
  'forms_list_open'  => 'revyst', // open forms, summary only (no fields)
  'forms_get'        => 'revyst', // one OPEN form's schema, for fill-in
  'forms_submit'     => 'revyst', // append-only response
  'forms_admin_list' => 'boss',   // all forms (any status), summary + response count
  'forms_admin_read' => 'boss',   // one form's full definition + all responses
  'forms_save'       => 'boss',   // create (no id) or update (id given) a form
  'forms_reorder'    => 'boss',   // Oversigt's drag-and-drop row order
  'forms_delete'     => 'boss',
  'forms_delete_response' => 'boss', // remove one response, not the whole form
  'forms_delete_column' => 'admin', // erase one column's answers from every response, then hide it
  'templates_list'   => 'boss',
  'templates_save'   => 'boss',   // create (no id) or update (id given) a template
  'templates_delete' => 'boss',
];
if (isset($FORMS_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$FORMS_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  handle_forms($action, $body, $level);
}

// ── Fællesspisning actions (private datastore) ──
// Communal-meal rehearsal-day sign-up sheet — same privacy posture as
// Budget/Forms above (never the public repo, since rows carry names/food
// preferences). A single shared document: any logged-in cast/crew member
// can edit any existing row; adding/deleting rows and managing day columns
// is boss-gated (rows normally arrive through the connected form);
// connecting a Formularer form is admin-only (not even visible to boss —
// see faellesRender's own siteHasLevel('admin') check in
// faellesspisning.js).
$FAELLES_ACTIONS = [
  'faelles_summary'         => 'satyr',  // the sheet without names (satyr's per-day summary) — also lazily syncs
  'faelles_read'            => 'revyst', // {rows, connection, extraDays, hiddenDays, updatedAt} — also lazily syncs a connected form
  'faelles_upsert_row'      => 'revyst', // create (no rowId, boss only) or update (rowId given) one row
  'faelles_delete_row'      => 'boss',   // idempotent — ok even if already gone
  'faelles_save_connection' => 'boss',   // connect (formId given) or disconnect (formId: null) a Formularer form
  'faelles_set_attendance_mode' => 'boss', // 'out' (new rows auto-signed-up) or 'in' (new rows start unchecked) — only rows created afterwards
  'faelles_set_notice'      => 'boss',   // the two short lines shown centered above the sheet ('' = none)
  'faelles_save_column_widths' => 'boss', // dragged Navn/Madforbehold widths (px), full replace
  'faelles_add_day'         => 'boss',   // add a Fællesspisning-only day column (never the public `calendar` resource)
  'faelles_delete_day'      => 'boss',   // remove one — the only way to correct a mistaken add
  'faelles_hide_day'        => 'boss',   // hide a real calendar-sourced day column from this sheet only — the event itself is untouched
  'faelles_set_period'      => 'boss',   // which dates the day columns are taken from Kalender for (endDate null = no end)
  'faelles_set_close_time'  => 'admin',  // the time a day column closes on its own date (non-admins can't change a closed day)
  'faelles_set_egenbetaling' => 'admin', // the total split over every meal; shown per person on Budget's Stregregnskab, never on this page
  'faelles_archive'         => 'admin',  // Afslut revyen: save the food shares on the active budget, then empty the sheet
];
if (isset($FAELLES_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$FAELLES_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  // Creating a row (no rowId) is boss-only; a revyst only edits existing rows.
  if ($action === 'faelles_upsert_row' && ($body['rowId'] ?? null) === null
      && $LEVEL_RANK[$level] < $LEVEL_RANK['boss']) {
    respond(403, ['error' => 'insufficient_level']);
  }
  handle_faelles($action, $body, $level);
}

// ── Bandet actions (private band folder per revy) ──
// The band's Sangoversigt sheet + sheet-music files (pdf/MuseScore), one
// document per Arkiv folder under BAND_DATA_DIR — private like the stores
// above (sheet music is often copyrighted arrangements, so never a
// web-served folder, never mirrored to GitHub). Open at the revyst tier
// like a shared Drive folder — but only for the active band folder (chosen
// by a boss in Boss-indstillinger, else the current production): every
// other folder (older revys, extra instances, the Arkiv tab's _arkiv store)
// is read-only below boss (band_folder_writable()).
$BAND_ACTIONS = [
  'band_read'             => 'revyst', // {rows, instruments, updatedAt} for one revy folder
  'band_upsert_row'       => 'revyst', // create (no id) or merge fields into one song/section row
  'band_delete_row'       => 'revyst', // idempotent — also deletes the row's files
  'band_reorder'          => 'revyst', // full permutation of row ids
  'band_save_instruments' => 'revyst', // full replace of the small instrument table
  'band_save_column_labels' => 'revyst', // the sheet's own (renamable) column titles
  'band_save_column_widths' => 'revyst', // the sheet's dragged column widths (px)
  'band_save_columns'       => 'revyst', // add/remove sheet columns (custom + hidden built-ins)
  'band_upload_file'      => 'revyst', // one file into one row's folder
  'band_delete_file'      => 'revyst', // idempotent
  'band_rename_file'      => 'revyst', // the shown/download name only; bytes and extension stay
  'band_file'             => 'revyst', // streams one file's bytes (not JSON)
  'band_archive_read'     => 'revyst', // every song of every revy (+ the _arkiv store), for the Arkiv tab
  'band_instances_read'   => 'revyst', // extra band folders beside Arkiv's revys (e.g. "MatGalla 2025")
  'band_instance_create'  => 'boss',
  'band_instance_update'  => 'boss', // name/year only — the folder never changes
  'band_instance_delete'  => 'boss', // registry entry + its whole band folder
  'band_set_active_folder' => 'boss', // which folder ordinary revyster may edit
  'band_leadsheet_read'   => 'revyst', // one song's lead sheet (or null) + the row's titles/key
  'band_leadsheet_save'   => 'revyst', // full replace of one song's lead sheet (last save wins)
  'band_save_print_acts'  => 'revyst', // the Leadsheets tab's print order: song ids per act (full replace)
];
if (isset($BAND_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$BAND_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  if (!band_action_is_read($action) && $LEVEL_RANK[$level] < $LEVEL_RANK['boss']
      && !band_folder_writable($body['folder'] ?? '')) {
    respond(403, ['error' => 'read_only']);
  }
  handle_band($action, $body);
}

// ── Kostumetinder actions (costume sheet per revy) ──
// A Sangoversigt-style sheet ("Jeg mangler" / "Jeg har det" …) with names,
// so it lives in the private KOSTUME_DATA_DIR. One sheet per revy folder:
// any revy can be read at the revyst tier; writes below boss only reach
// the current production's folder (like Rekvisitten).
$KOSTUME_ACTIONS = [
  'kostume_read'               => 'revyst',
  'kostume_upsert_row'         => 'revyst', // create (no id) or merge fields into one row
  'kostume_delete_row'         => 'revyst', // idempotent
  'kostume_reorder'            => 'revyst', // full permutation of row ids
  'kostume_save_column_labels' => 'revyst',
  'kostume_save_column_widths' => 'revyst',
  'kostume_save_columns'       => 'revyst', // add/remove columns (custom + hidden built-ins)
];
if (isset($KOSTUME_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$KOSTUME_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  $kostumeFolder = rekvisit_folder_from_body($body);
  if ($action !== 'kostume_read' && $LEVEL_RANK[$level] < $LEVEL_RANK['boss']
      && $kostumeFolder !== manus_current_production_folder()) {
    respond(403, ['error' => 'read_only']);
  }
  handle_kostume($action, $kostumeFolder, $body);
}

// ── Rekvisitten actions (five prop-crew sheets per revy) ──
// Rekvisitter / Hvem, hvornår? / Indkøbsliste / Brændimprenering (a view
// of Rekvisitter's rows) / Regnskab, one document per revy folder in the
// private REKVISIT_DATA_DIR. Any revy can be read at the revyst tier;
// writes below boss only reach the current production's folder.
$REKVISIT_ACTIONS = [
  'rekvisit_read'               => 'revyst',
  'rekvisit_upsert_row'         => 'revyst', // {sheet, row:{id?, …fields}, afterId?}
  'rekvisit_delete_row'         => 'revyst', // idempotent
  'rekvisit_reorder'            => 'revyst', // full permutation of a sheet's row ids
  'rekvisit_save_column_labels' => 'revyst',
  'rekvisit_save_column_widths' => 'revyst',
  'rekvisit_save_columns'       => 'revyst', // custom + hidden built-ins
  'rekvisit_set_note'           => 'boss',   // the text line above a sheet
  'rekvisit_set_group_label'    => 'boss',   // Rekvisitter's Instruktør/Rekvisit band titles
  'rekvisit_add_day'            => 'revyst', // Hvem, hvornår? extra day
  'rekvisit_delete_day'         => 'revyst',
  'rekvisit_hide_day'           => 'revyst', // hide a Kalender date on this sheet
];
if (isset($REKVISIT_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$REKVISIT_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  $rekvisitFolder = rekvisit_folder_from_body($body);
  if ($action !== 'rekvisit_read' && $LEVEL_RANK[$level] < $LEVEL_RANK['boss']
      && $rekvisitFolder !== manus_current_production_folder()) {
    respond(403, ['error' => 'read_only']);
  }
  // The Bosser tab (its titles/widths/note and the boss* fields it edits
  // on Hvem, hvornår?'s rows) is boss-only; rekvisit_read strips it below.
  $rekvisitIsBoss = $LEVEL_RANK[$level] >= $LEVEL_RANK['boss'];
  if (!$rekvisitIsBoss) {
    $rekvisitRowIn = $body['row'] ?? null;
    if (($body['sheet'] ?? '') === 'bosser'
        || (is_array($rekvisitRowIn) && array_intersect(array_keys($rekvisitRowIn), rekvisit_boss_keys()))) {
      respond(403, ['error' => 'insufficient_level']);
    }
  }
  handle_rekvisit($action, $rekvisitFolder, $body, $rekvisitIsBoss);
}

// ── Ninjas, Mics & Cues actions (ninjaplan, mic plan + cue sheet per revy) ──
// Names per scene, so it lives in the private NINJAS_DATA_DIR. Fully open
// at the revyst tier for the current production (the page's Rediger
// toggle is UI only); one document per revy folder, and writes below boss
// only reach the current production's (like Rekvisitten). Every write
// touches one cell or one row, so people editing different ones never
// collide.
$NINJAS_ACTIONS = [
  'ninjas_read'             => 'revyst',
  'ninjas_set_mic_cell'     => 'revyst', // one {rowKey, micId} cell; '' clears
  'ninjas_set_cue'          => 'revyst', // one {rowKey, field} cue cell; '' clears
  'ninjas_save_mics'        => 'revyst', // full replace of the mic columns
  'ninjas_upsert_extra_row' => 'revyst', // a hand-added row (Bandintro …)
  'ninjas_delete_extra_row' => 'revyst', // idempotent — also clears its cells
  // Ninjaplan: per scene who carries what in and out, and a stage drawing.
  'ninjas_plan_upsert_row'  => 'revyst', // {rowKey, list, row:{id, …fields}, create?, afterId?}
  'ninjas_plan_delete_row'  => 'revyst', // idempotent — also takes it off the drawing
  'ninjas_plan_reorder'     => 'revyst', // full permutation of one list's row ids
  'ninjas_plan_copy_list'   => 'revyst', // Rekvisit ind → an empty Rekvisit ud
  'ninjas_plan_save_stage'  => 'revyst', // the changed and removed objects of one drawing
  'ninjas_plan_save_vagt'   => 'revyst', // one tæppevagt/brandvagt
  'ninjas_plan_delete_vagt' => 'revyst', // idempotent
];
if (isset($NINJAS_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$NINJAS_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  $ninjasFolder = rekvisit_folder_from_body($body);
  if ($action !== 'ninjas_read' && $LEVEL_RANK[$level] < $LEVEL_RANK['boss']
      && $ninjasFolder !== manus_current_production_folder()) {
    respond(403, ['error' => 'read_only']);
  }
  handle_ninjas($action, $ninjasFolder, $body);
}

// ── Lokaler actions (Koordinator's signed room-booking forms) ──
// Signed PDFs carry names and signatures, so they live in the private
// LOKALER_DATA_DIR, never a web-served folder. Admin-only like the rest of
// Koordinator. The booking grid itself is the public `lokaler` resource.
$LOKALER_ACTIONS = [
  'lokaler_files_read'  => 'admin', // {files:[{id, name, size, uploadedAt}]}
  'lokaler_upload_file' => 'admin', // one PDF
  'lokaler_rename_file' => 'admin', // the shown/download name only
  'lokaler_delete_file' => 'admin', // idempotent
  'lokaler_file'        => 'admin', // streams one file's bytes (not JSON)
  'lokaler_archive'     => 'admin', // Afslut revyen: file the sheet under its revy, delete every PDF
];
if (isset($LOKALER_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$LOKALER_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  handle_lokaler($action, $body);
}

// ── Fravær actions (Koordinator's absence sheet) ──
// The sheet itself is the public `fravaer` resource (data/fravaer.json);
// this only connects/disconnects the Formularer form its lines are
// imported from. Hoisted functions only (early dispatch).
$FRAVAER_ACTIONS = [
  'fravaer_save_connection' => 'admin', // connect (imports right away) or {formId:null} to disconnect
  'fravaer_reset'           => 'admin', // Afslut revyen: no rows, no form
];
if (isset($FRAVAER_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$FRAVAER_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  if ($action === 'fravaer_reset') fravaer_reset();
  fravaer_save_connection($body);
}

// ── Koordinator's account logins (Google, YouTube, Spotify) ──
// E-mail, password and phone per account, shown on Arkivering's right
// column. Secret, so it lives in the private KOORD_DATA_DIR and only an
// admin can read or write it. Hoisted functions only (early dispatch).
$KOORD_ACTIONS = [
  'koord_logins_read' => 'admin', // {title, accounts: [{id, title, email, password, phone}]}
  'koord_logins_save' => 'admin', // full replace of the list
  // Tjeklister & Fællesbeskeder: Keep-style notes, one note per write.
  'koord_notes_read' => 'admin',    // {notes: [...]}
  'koord_notes_upsert' => 'admin',  // {note} without id = create (placed before beforeId)
  'koord_notes_delete' => 'admin',  // {id}, idempotent
  'koord_notes_move' => 'admin',    // {id, column, beforeId|null}
  'koord_notes_archive' => 'admin', // {folder, name}: Afslut revyen files the current notes under that revy
  // Adgangskoder: the satyr/revyst/boss passwords (admin stays Coolify-only).
  'koord_passwords_read' => 'admin', // {satyr, revyst, boss, source, updatedAt}
  'koord_passwords_save' => 'admin', // {adminPassword, satyr, revyst, boss}; '' = Coolify's value
  // Arkivering's "Tjekliste efter Ny Revy".
  'koord_checklist_read' => 'admin', // {rev, intro, items: [{id, title, text}]}, items null = never saved
  'koord_checklist_save' => 'admin', // full replace, {rev, intro, items}; another rev → 409 stale
  // Revyster: who does what, one document per revy ({folder} in every call).
  'koord_revyster_read' => 'admin',    // the document + the names it's built from (sign-ups, Bandet, Rekvisitten, Bosser)
  'koord_revyster_fields' => 'admin',  // {formId} → a form's questions, for connecting it; no answers
  'koord_revyster_save' => 'admin',    // full replace, {rev, sections, connection|null}; another rev → 409 stale
  'koord_revyster_archive' => 'admin', // Afslut revyen keeps the revy's own copy of Forside's Bosser
];
if (isset($KOORD_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$KOORD_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  if ($action === 'koord_logins_read') koord_logins_read();
  if ($action === 'koord_logins_save') koord_logins_save($body);
  if ($action === 'koord_notes_read') koord_notes_read();
  if ($action === 'koord_notes_upsert') koord_notes_upsert($body);
  if ($action === 'koord_notes_delete') koord_notes_delete($body);
  if ($action === 'koord_notes_archive') koord_notes_archive($body);
  if ($action === 'koord_passwords_read') koord_passwords_read();
  if ($action === 'koord_passwords_save') koord_passwords_save($body);
  if ($action === 'koord_checklist_read') koord_checklist_read();
  if ($action === 'koord_checklist_save') koord_checklist_save($body);
  if ($action === 'koord_revyster_read') koord_revyster_read($body);
  if ($action === 'koord_revyster_fields') koord_revyster_fields($body);
  if ($action === 'koord_revyster_save') koord_revyster_save($body);
  if ($action === 'koord_revyster_archive') koord_revyster_archive($body);
  koord_notes_move($body);
}

// ── Program (Redskaber) actions: a scratch copy of the programme lists ──
// Medvirkende/Ordliste as free text that every revyst can edit, so bosses
// can collect additions and copy them into Manus's Program tab by hand.
// Coupled to nothing (not program.json, not the PDFs, not Afslut revyen);
// named programkladde so it can't be mixed up with Manus's `program`
// resource. Private PROGRAMKLADDE_DATA_DIR. Hoisted functions only.
$PROGRAMKLADDE_ACTIONS = [
  'programkladde_read' => 'revyst', // {medvirkende, ordliste, sha}
  'programkladde_save' => 'revyst', // {medvirkende, ordliste, baseSha} → {sha}; 409 stale
];
if (isset($PROGRAMKLADDE_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$PROGRAMKLADDE_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  if ($action === 'programkladde_read') programkladde_read();
  programkladde_save($body);
}

// ── Idéer actions (Manus's idea board) ──
// Short texts with an optional sender, one board for the whole site: not
// per revy, and not touched by Afslut revyen, so ideas that weren't used
// are still there for the next one. Every revyst can add, edit and delete
// any idea (shared passwords, so nobody owns one). Private IDEER_DATA_DIR,
// since it holds names. Every write is one idea. Hoisted functions only.
$IDEER_ACTIONS = [
  'ideer_read'   => 'revyst', // {ideas: [...]}, newest first
  'ideer_save'   => 'revyst', // {text, afsender} creates; with {id, rev} replaces → {idea}; 409 stale, 404 not_found
  'ideer_delete' => 'revyst', // {id}, idempotent
];
if (isset($IDEER_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$IDEER_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  if ($action === 'ideer_read') ideer_read();
  if ($action === 'ideer_save') ideer_save($body);
  ideer_delete($body);
}

// ── Teknikken actions (the tech crew's Drive-like file store) ──
// Videos, slides and images in a nested folder tree, in the private
// TEKNIK_DATA_DIR. One store for the whole site, not per revy, and never
// archived. Fully open at the revyst tier. Capped at 5 GB in total; uploads
// are chunked, downloads go through the signed GET branch above.
$TEKNIK_ACTIONS = [
  'teknik_read'          => 'revyst', // {folders, files, quotaBytes}
  'teknik_create_folder' => 'revyst',
  'teknik_rename_folder' => 'revyst',
  'teknik_delete_folder' => 'revyst', // idempotent — the whole subtree and its files
  'teknik_rename_file'   => 'revyst', // the shown/download name only; the extension stays
  'teknik_delete_file'   => 'revyst', // idempotent
  'teknik_move_file'     => 'revyst', // {fileId, folderId} — null = the top level
  'teknik_move_folder'   => 'revyst', // {folderId, parentId} — null = the top level; never into its own subtree
  'teknik_upload_start'  => 'revyst', // {folderId, name, size} → uploadId
  'teknik_upload_chunk'  => 'revyst', // {uploadId, offset, contentBase64}, ≤8 MB, in order
  'teknik_upload_finish' => 'revyst', // records the file
  'teknik_upload_abort'  => 'revyst', // idempotent
  'teknik_download_url'  => 'revyst', // a signed ?teknik_dl= link, valid 10 min
  'teknik_folder_download_url' => 'revyst', // same, for a folder (null = all) as one .zip
  'teknik_clear_all'     => 'admin',  // Koordinator's "Afslut revyen": every folder and file
];
if (isset($TEKNIK_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$TEKNIK_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  handle_teknik($action, $body);
}

// ── Sangere actions (the singers' practice audio) ──
// Teknikken's store code on its own store (teknik_stores()['sangere']):
// SANGERE_DATA_DIR, 500 MB, no Afsender, never archived, emptied by
// Koordinator's "Afslut revyen". Each sangere_x runs teknik_x.
$SANGERE_ACTIONS = [
  'sangere_read'          => 'revyst',
  'sangere_create_folder' => 'revyst',
  'sangere_rename_folder' => 'revyst',
  'sangere_delete_folder' => 'revyst',
  'sangere_rename_file'   => 'revyst',
  'sangere_delete_file'   => 'revyst',
  'sangere_move_file'     => 'revyst',
  'sangere_upload_start'  => 'revyst',
  'sangere_upload_chunk'  => 'revyst',
  'sangere_upload_finish' => 'revyst',
  'sangere_upload_abort'  => 'revyst',
  'sangere_download_url'  => 'revyst',
  'sangere_folder_download_url' => 'revyst',
  'sangere_clear_all'     => 'admin',
  'sangere_set_guide'     => 'boss',   // {guide: {title, intro, steps:[{title, text}]}} — the page's guide card
];
if (isset($SANGERE_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$SANGERE_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  $GLOBALS['TEKNIK_STORE'] = 'sangere';
  if ($action === 'sangere_set_guide') sangere_set_guide($body);
  handle_teknik('teknik_' . substr($action, strlen('sangere_')), $body);
}

// ── Albums actions (the revy songs as a members-only music player) ──
// Teknikken's store code on its own store (teknik_stores()['albums']):
// ALBUMS_DATA_DIR, 12 GB, one flat folder per album tied to an Arkiv year
// (`archiveFolder`), tracks ordered by `order`. Permanent: never emptied
// by "Afslut revyen", never mirrored, kept in the nightly backup. Revyster
// listen; boss creates albums, uploads, edits and downloads.
$ALBUMS_ACTIONS = [
  'albums_read'                => 'revyst', // {folders (albums), files (tracks), quotaBytes, streamUrls, streamExpiresAt}
  'albums_stream_urls'         => 'revyst', // {folderId?} → {urls: {fileId: query}, expiresAt}, signed inline for 12-36 h
  'albums_count_play'          => 'revyst', // {fileId} → {plays}: one play, sent once a song has been listened to for 30 s (or half of a shorter one)
  'albums_download_url'        => 'boss',   // {fileId} → a signed ?teknik_dl= link (attachment)
  'albums_folder_download_url' => 'boss',   // {folderId} → the album as one numbered .zip
  'albums_create'              => 'boss',   // {archiveFolder} — one album per Arkiv year
  'albums_delete'              => 'boss',   // {folderId} — the album and all its tracks
  'albums_rename_file'         => 'boss',   // {fileId, name} — the track title; the extension stays
  'albums_delete_file'         => 'boss',
  'albums_reorder'             => 'boss',   // {folderId, fileIds} — every track of the album, in the new order
  'albums_set_imported_plays'  => 'boss',   // {fileId, plays} — plays from Spotify/SoundCloud, shown added to the ones counted here
  'albums_upload_start'        => 'boss',   // {folderId, name, size, durationSec?}
  'albums_upload_chunk'        => 'boss',
  'albums_upload_finish'       => 'boss',   // appends the track last in its album
  'albums_upload_abort'        => 'boss',
];
if (isset($ALBUMS_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$ALBUMS_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  $GLOBALS['TEKNIK_STORE'] = 'albums';
  if ($action === 'albums_read') albums_read($body);
  if ($action === 'albums_create') albums_create($body);
  if ($action === 'albums_delete') handle_teknik('teknik_delete_folder', $body);
  if ($action === 'albums_reorder') albums_reorder($body);
  if ($action === 'albums_count_play') albums_count_play($body);
  if ($action === 'albums_set_imported_plays') albums_set_imported_plays($body);
  if ($action === 'albums_stream_urls') albums_stream_urls($body);
  if ($action === 'albums_download_url') $body['inline'] = false;
  handle_teknik('teknik_' . substr($action, strlen('albums_')), $body);
}

// ── Videoer actions (the recorded revyer, with scene chapters) ──
// Teknikken's store code on its own store (teknik_stores()['videoer']):
// VIDEOER_DATA_DIR on a Hetzner Volume (not under /srv, so never backed
// up; the originals are kept elsewhere), quota = the volume's size. One
// flat folder per Arkiv year (`archiveFolder`), like Albums. A video is a
// teknik file plus `order`, `durationSec`, `chapters`, `chaptersVersion`
// and `subtitleFileId` (a .vtt in the same store, `subtitleFor` = the
// video). Permanent: never emptied by "Afslut revyen", never mirrored.
// Revyster watch; boss creates, uploads, edits chapters and subtitles;
// admin imports files rsynced to the volume's incoming/ and deletes.
$VIDEOER_ACTIONS = [
  'videoer_read'          => 'revyst', // {folders (years), files (videos + subtitles), quotaBytes, usedBytes, streamUrls, streamExpiresAt}
  'videoer_stream_urls'   => 'revyst', // {folderId?} → {urls, expiresAt}, signed inline for 12-36 h
  'videoer_download_url'  => 'boss',   // {fileId} → a signed ?teknik_dl= link (attachment)
  'videoer_create'        => 'boss',   // {archiveFolder} — one entry per Arkiv year
  'videoer_delete'        => 'admin',  // {folderId} — the year, its videos and subtitles (the page's ✕, two steps)
  'videoer_rename_file'   => 'boss',   // {fileId, name} — the video's title; the extension stays
  'videoer_delete_file'   => 'admin',  // {fileId} — the video and its subtitles (unused by the page: ✕ removes the year)
  'videoer_reorder'       => 'boss',   // {folderId, fileIds} — every video of the year, in the new order
  'videoer_set_chapters'  => 'boss',   // {fileId, chapters: [{t, uid, label}], baseVersion} → 409 stale if changed meanwhile
  'videoer_set_subtitles' => 'boss',   // {fileId, vtt} — WebVTT text (≤2 MB); '' removes them
  'videoer_set_duration'  => 'boss',   // {fileId, durationSec} — for imports, measured on first play
  'videoer_upload_start'  => 'boss',   // {folderId, name, size, durationSec?, replaces?} — mp4/m4v only; replaces = the video it takes over from (scenes, subtitles; the old file is deleted at finish)
  'videoer_upload_chunk'  => 'boss',
  'videoer_upload_finish' => 'boss',   // appends the video last in its year
  'videoer_upload_abort'  => 'boss',
  'videoer_list_incoming' => 'admin',  // the .mp4/.m4v files rsynced to incoming/
  'videoer_import'        => 'admin',  // {name, folderId, title, replaces?} — moves incoming/<name> into the store
];
if (isset($VIDEOER_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$VIDEOER_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  $GLOBALS['TEKNIK_STORE'] = 'videoer';
  if ($action === 'videoer_read') videoer_read($body);
  if ($action === 'videoer_stream_urls') albums_stream_urls($body);
  if ($action === 'videoer_create') albums_create($body);
  if ($action === 'videoer_delete') handle_teknik('teknik_delete_folder', $body);
  if ($action === 'videoer_delete_file') videoer_delete_file($body);
  if ($action === 'videoer_reorder') albums_reorder($body);
  if ($action === 'videoer_set_chapters') videoer_set_chapters($body);
  if ($action === 'videoer_set_subtitles') videoer_set_subtitles($body);
  if ($action === 'videoer_set_duration') videoer_set_duration($body);
  if ($action === 'videoer_list_incoming') videoer_list_incoming($body);
  if ($action === 'videoer_import') videoer_import($body);
  if ($action === 'videoer_download_url') $body['inline'] = false;
  if ($action === 'videoer_upload_start') videoer_check_upload_name($body);
  handle_teknik('teknik_' . substr($action, strlen('videoer_')), $body);
}

// ── Posts actions (public, git-backed dashboard forum on Forside) ──
// posts_create is revyst-level append-only (mirrors budget_submit's shape,
// against the public data/posts.json instead of the private budget store)
// — deliberately NOT in $RESOURCES below, since that table always trusts
// the caller with a full-array replace, which a revyst-level client must
// never be given (they could edit/delete anyone's post by omission).
$POST_ACTIONS = [
  'posts_create'       => 'revyst',
  'comments_create'    => 'revyst',
  'manuscripts_create' => 'revyst',
  // Revyst-level like manuscripts_create — but unlike it, this targets an
  // *existing* submission by id (overwrite, not append). Safe at revyst
  // because it's still single-record, and only ever touches a submission
  // still sitting in submitted/ (see manuscripts_update's own eligibility
  // check) — never something boss has already pulled into the show.
  'manuscripts_update' => 'revyst',
];
if (isset($POST_ACTIONS[$action])) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK[$POST_ACTIONS[$action]]) {
    respond(403, ['error' => 'insufficient_level']);
  }
  if ($action === 'posts_create') posts_create($body);
  else if ($action === 'comments_create') comments_create($body);
  else if ($action === 'manuscripts_create') manuscripts_create($body);
  else manuscripts_update($body);
}

// manuscripts_sync_selection is boss-level (not revyst, unlike the actions
// above) — it moves files, so it isn't safely append-only-trustable at
// revyst. Not in $RESOURCES either, since it never accepts a full-array
// replace, only {id, selected} pairs.
if ($action === 'manuscripts_sync_selection') {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK['boss']) {
    respond(403, ['error' => 'insufficient_level']);
  }
  manuscripts_sync_selection($body);
}

// Read one shared resource (its own level per resource, see the function).
if ($action === 'resource_read') resource_read($body, $level, $LEVEL_RANK);

// Manus's merge-before-save read, its save-free PDF trigger, the custom
// Aktoversigt job + its status poll, removing one
// pool record ("Fjern"), setting pool submissions' durations, Stjerneark's per-click save and the Program tab's
// merge read, and the Cast list's Revyst flag (manus_set_cast) and Sangboss
// (manus_set_sangboss) — boss-level like the `manus`/`manuscripts`
// resources. Single-purpose actions rather than full-array saves, so a tab
// with stale data can't overwrite anything through them.
if (in_array($action, ['manus_read', 'manus_regenerate_pdfs', 'manus_pdf_status', 'manus_custom_aktoversigt', 'manus_custom_aktoversigt_status', 'manuscripts_remove', 'manuscripts_set_durations', 'manus_set_stars', 'manus_set_cast', 'manus_set_sangboss', 'program_read'], true)) {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK['boss']) {
    respond(403, ['error' => 'insufficient_level']);
  }
  if ($action === 'manus_read') manus_read();
  else if ($action === 'manus_custom_aktoversigt') manus_custom_aktoversigt($body);
  else if ($action === 'manus_custom_aktoversigt_status') manus_custom_aktoversigt_status($body);
  else if ($action === 'manus_regenerate_pdfs') manus_regenerate_pdfs();
  else if ($action === 'manus_pdf_status') manus_pdf_status();
  else if ($action === 'manus_set_stars') manus_set_stars($body);
  else if ($action === 'manus_set_cast') manus_set_cast($body);
  else if ($action === 'manus_set_sangboss') manus_set_sangboss($body);
  else if ($action === 'program_read') program_read();
  else if ($action === 'manuscripts_set_durations') manuscripts_set_durations($body);
  else manuscripts_remove($body);
}

// manuscripts_delete is admin-level (stricter than the `manuscripts`
// resource's boss-level save_manuscripts) — permanently deletes a
// submission's pdf/tex files from the repo AND its JSON record (if one
// still exists) in one request, unlike save_manuscripts (record-only) or
// manuscripts_sync_selection (files moved, never deleted). Not in
// $RESOURCES: only accepts a single {pdfPath, texPath, id?}, never a
// full-array replace.
if ($action === 'manuscripts_delete') {
  if ($LEVEL_RANK[$level] < $LEVEL_RANK['admin']) {
    respond(403, ['error' => 'insufficient_level']);
  }
  manuscripts_delete($body);
}

if ($action !== 'save') {
  respond(400, ['error' => 'unknown_action']);
}

// ── Local stand-in for the GitHub Contents API ───────────────
// The site's writable public files (data/, archive/, posts/, wiki/) live on
// the server's disk under SITE_DATA_DIR instead of in the GitHub repo (see
// CLAUDE.md → Hosting & data flow). This keeps github_api()'s old signature and return
// shape (status, decoded body with base64 `content` + `sha`), so
// update_file()/put_file()/delete_file() and every direct caller below work
// unchanged — including the stale-sha 409 that guards concurrent edits.
// `sha` is the sha1 of the file's bytes, read and compared under one lock.
//
// After a write it drops flag files for the worker container
// (server/worker.sh) and, the last one, the mirror container
// (server/mirror.sh), which replace the two GitHub Actions:
//   .embed-requested       any change under data/  -> rerun embed-scenes.js
//   .regen-pdfs-requested  message has [regen-pdfs] -> rerun generate-pdfs.js
//   .archive-sync-requested any change under archive/ -> mirror archive/ to
//                           the GitHub repo once writes have gone quiet
//                           (data/config.json -> right away)
function github_api($method, $path, $payload = null) {
  if (strpos($path, 'contents/') !== 0) {
    respond(500, ['error' => 'unsupported_api_path']);
  }
  $rel = substr($path, strlen('contents/'));
  // Callers already validate paths against strict allow-list regexes; this
  // is a second, generic guard that nothing can escape SITE_DATA_DIR.
  $segments = explode('/', $rel);
  if ($rel === '' || strpos($rel, "\0") !== false
      || in_array('', $segments, true) || in_array('.', $segments, true) || in_array('..', $segments, true)) {
    respond(400, ['error' => 'bad_path']);
  }
  $root = rtrim(SITE_DATA_DIR, '/');
  $full = $root . '/' . $rel;

  $lock = fopen($root . '/.write.lock', 'c');
  if ($lock === false) {
    respond(500, ['error' => 'lock_failed']);
  }
  flock($lock, $method === 'GET' ? LOCK_SH : LOCK_EX);
  try {
    $exists = is_file($full);
    $current = $exists ? file_get_contents($full) : null;
    $sha = $exists ? sha1($current) : null;

    if ($method === 'GET') {
      if (!$exists) return [404, ['message' => 'Not Found']];
      return [200, ['path' => $rel, 'sha' => $sha, 'content' => base64_encode($current)]];
    }

    // Same rule as GitHub: updating or deleting an existing file needs the
    // sha it was read at; a mismatch means someone else wrote in between.
    $givenSha = $payload['sha'] ?? null;
    if ($exists && $givenSha !== $sha) return [409, ['message' => 'sha mismatch']];

    if ($method === 'PUT') {
      $bytes = base64_decode((string) ($payload['content'] ?? ''), true);
      if ($bytes === false) return [422, ['message' => 'invalid base64']];
      $dir = dirname($full);
      if (!is_dir($dir) && !mkdir($dir, 0775, true)) return [500, ['message' => 'mkdir failed']];
      // Write to a temp file and rename, so a reader (Apache, the worker)
      // never sees a half-written file.
      $tmp = $full . '.tmp-' . bin2hex(random_bytes(4));
      if (file_put_contents($tmp, $bytes) === false || !rename($tmp, $full)) {
        @unlink($tmp);
        return [500, ['message' => 'write failed']];
      }
      $status = $exists ? 200 : 201;
      $result = ['content' => ['path' => $rel, 'sha' => sha1($bytes)]];
    } elseif ($method === 'DELETE') {
      if (!$exists) return [404, ['message' => 'Not Found']];
      if (!unlink($full)) return [500, ['message' => 'delete failed']];
      $status = 200;
      $result = ['commit' => null];
    } else {
      return [405, ['message' => 'method not supported']];
    }

    if (strpos($rel, 'data/') === 0) {
      touch($root . '/.embed-requested');
    }
    if (strpos($rel, 'archive/') === 0) {
      touch($root . '/.archive-sync-requested');
    }
    // config.json decides what the GitHub mirror shows of the current
    // production (pdfLinksVisibleToRevyst, rolesVisibleToRevyst,
    // currentProductionFolder), so sync
    // now: a backdated flag counts as already quiet in mirror.sh.
    if ($rel === 'data/config.json') {
      touch($root . '/.archive-sync-requested', time() - 86400);
    }
    if (strpos((string) ($payload['message'] ?? ''), '[regen-pdfs]') !== false) {
      touch($root . '/.regen-pdfs-requested');
    }
    return [$status, $result];
  } finally {
    flock($lock, LOCK_UN);
    fclose($lock);
  }
}

// Fetches the current file, applies $mutate to its decoded JSON, and writes
// it back with the sha it was read at (so a stale write 409s instead of
// silently clobbering a concurrent edit).
// Returns the new sha. $expectedSha (optional): the sha the client built its edit from. A
// mismatch means someone else saved since, so answer 409 `stale` instead of
// writing — the client re-reads, merges and retries (see Manus's save).
function update_file($filePath, $mutate, $commitMessage, $expectedSha = null) {
  [$getStatus, $current] = github_api('GET', 'contents/' . $filePath);
  if ($getStatus !== 200) {
    respond(502, ['error' => 'github_read_failed', 'file' => $filePath, 'status' => $getStatus]);
  }
  if ($expectedSha !== null && $expectedSha !== $current['sha']) {
    respond(409, ['error' => 'stale', 'file' => $filePath]);
  }

  $decoded = base64_decode($current['content']);
  $json = json_decode($decoded, true);
  if ($json === null) {
    respond(500, ['error' => 'existing_file_unparseable', 'file' => $filePath]);
  }

  $json = $mutate($json);

  [$putStatus, $putResult] = github_api('PUT', 'contents/' . $filePath, [
    'message' => $commitMessage,
    'content' => base64_encode(json_encode($json, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n"),
    'sha' => $current['sha'],
  ]);

  if ($putStatus === 409) {
    respond(409, ['error' => 'conflict', 'file' => $filePath]);
  }
  if ($putStatus < 200 || $putStatus >= 300) {
    respond(502, ['error' => 'github_write_failed', 'file' => $filePath, 'status' => $putStatus]);
  }
  return $putResult['content']['sha'] ?? null;
}

// ── File uploads (binary content at boss/admin-chosen paths) ────
// github_api() can write any file under SITE_DATA_DIR (the whole public
// site data: data/, archive/, posts/, wiki/), so matching against an
// allow-listed path regex is the only thing standing between an arbitrary
// "path" in the request body and overwriting any of it. Keep both regexes strict.
// A function, not a `const` array, so it's safely callable from the early
// upload/delete dispatch regardless of where in the file it's defined (PHP
// hoists function declarations, unlike top-level `const` — see the
// const-ordering note above ARCHIVE_PATH_RE).
function upload_path_level($path) {
  if (!is_string($path)) return null;
  if (preg_match(ARCHIVE_PATH_RE, $path)) return 'admin';
  if (preg_match(ARCHIVE_SNAPSHOT_RE, $path)) return 'admin';
  if (preg_match(WIKI_ATTACHMENT_PATH_RE, $path)) return 'boss';
  return null;
}

// Re-validated inside handle_upload/handle_delete themselves — never trust the
// path format just because upload_path_level() already looked at it once.
function assert_allowed_upload_path($path) {
  if (upload_path_level($path) === null) {
    respond(400, ['error' => 'bad_path']);
  }
}

// Creates $filePath if absent, otherwise overwrites it in place.
function put_file($filePath, $contentBase64, $commitMessage) {
  [$getStatus, $current] = github_api('GET', 'contents/' . $filePath);
  if ($getStatus !== 200 && $getStatus !== 404) {
    respond(502, ['error' => 'github_read_failed', 'file' => $filePath, 'status' => $getStatus]);
  }
  $payload = ['message' => $commitMessage, 'content' => $contentBase64];
  if ($getStatus === 200) {
    $payload['sha'] = $current['sha']; // update existing file
  }
  [$putStatus, ] = github_api('PUT', 'contents/' . $filePath, $payload);
  if ($putStatus === 409) {
    respond(409, ['error' => 'conflict', 'file' => $filePath]);
  }
  if ($putStatus < 200 || $putStatus >= 300) {
    respond(502, ['error' => 'github_write_failed', 'file' => $filePath, 'status' => $putStatus]);
  }
}

function delete_file($filePath, $commitMessage) {
  [$getStatus, $current] = github_api('GET', 'contents/' . $filePath);
  if ($getStatus === 404) return; // already gone, treat as success
  if ($getStatus !== 200) {
    respond(502, ['error' => 'github_read_failed', 'file' => $filePath, 'status' => $getStatus]);
  }
  [$delStatus, ] = github_api('DELETE', 'contents/' . $filePath, [
    'message' => $commitMessage,
    'sha' => $current['sha'],
  ]);
  if ($delStatus < 200 || $delStatus >= 300) {
    respond(502, ['error' => 'github_delete_failed', 'file' => $filePath, 'status' => $delStatus]);
  }
}

function handle_upload($body) {
  $path = $body['path'] ?? '';
  assert_allowed_upload_path($path);
  $contentBase64 = $body['contentBase64'] ?? '';
  if (!is_string($contentBase64) || $contentBase64 === '') {
    respond(400, ['error' => 'invalid_shape']);
  }
  $raw = base64_decode($contentBase64, true);
  if ($raw === false) {
    respond(400, ['error' => 'bad_base64']);
  }
  if (strlen($raw) > MAX_UPLOAD_BYTES) {
    respond(413, ['error' => 'too_large']);
  }
  // Afslut revyen takes the snapshot first and empties Manus later, so a
  // retry after a failed step sends the emptied files. Keep the good
  // snapshot and answer ok, so the retry carries on with the other steps.
  if (preg_match(ARCHIVE_SNAPSHOT_RE, $path) && archive_snapshot_count($raw) === 0) {
    [$status, $current] = github_api('GET', 'contents/' . $path);
    if ($status === 200 && archive_snapshot_count(base64_decode($current['content'])) > 0) {
      respond(200, ['ok' => true, 'path' => $path, 'kept' => true]);
    }
  }
  put_file($path, $contentBase64, 'Upload ' . $path);
  respond(200, ['ok' => true, 'path' => $path]);
}

// How many scenes (scenes.json) or names (cast.json) a snapshot holds; 0
// for an emptied file and for anything unreadable.
function archive_snapshot_count($raw) {
  $json = json_decode($raw, true);
  if (!is_array($json)) return 0;
  if (is_array($json['cast'] ?? null)) return count($json['cast']);
  $count = 0;
  foreach ((is_array($json['acts'] ?? null) ? $json['acts'] : []) as $act) {
    if (is_array($act['scenes'] ?? null)) $count += count($act['scenes']);
  }
  return $count;
}

function handle_delete($body) {
  $path = $body['path'] ?? '';
  assert_allowed_upload_path($path);
  delete_file($path, 'Slet ' . $path);
  respond(200, ['ok' => true, 'path' => $path]);
}

// ── Budget datastore (private, local files under BUDGET_DATA_DIR) ─
// Unlike the resource savers below (which write the public site data),
// the budget feature stores expense requests, the paid
// ledger and receipt photos as plain files outside every web-served folder —
// names, phone numbers and receipts must NOT be public. No sha/409
// dance: each read-modify-write holds the file's lock (json_store_mutate).

// Categories are now per-year data (categories.json, see budget_load_categories
// below) rather than a fixed list — this only supplies the exact original 14
// expense + 2 income rows, used solely to (a) lazy-seed a year that predates
// this feature and (b) bootstrap a brand-new year when there's no active year
// to copy from. A function, not a `const` array: the budget-action dispatch
// near the top of this file calls budget_submit() before execution reaches a
// top-level `const` array declaration (which — unlike a scalar const — is
// only defined once its line runs), so a const here would be undefined at
// call time. Functions are hoisted, so this always works.
// The one budget expense category key that can never be deleted — it's the
// join point between Afventende udlæg's approval flow (budget_approve
// requires a drink-type breakdown for a request under this category) and
// stregregnskab's own derived "Indkøb" column (see stregComputeIndkobByKey
// client-side). A function, not a bare literal repeated everywhere, so
// every comparison site agrees even if this key ever needed to change.
function budget_streg_category_key() {
  return 'stregnskab';
}

function budget_default_categories() {
  $expenseLabels = [
    'rekvisitter' => 'Rekvisitter og kostumer', 'makeup' => 'Makeup', 'texnik' => 'TeXnik',
    'snacks' => 'Snacks', 'kage' => 'Kage', 'mad' => 'Mad', 'sammenholdet' => 'Sammenholdet',
    'fest' => 'Efterfest', 'diverse' => 'Diverse', 'rengoring' => 'Rengøring',
    'tur' => 'Revyttetur', 'manus' => 'Manusmøder', 'tshirts' => 'T-shirts', 'stregnskab' => 'Stregnskab',
  ];
  $expense = [];
  foreach ($expenseLabels as $key => $label) {
    // abbrev = key initially — reproduces the pre-feature "<key>_<n>" receipt
    // filenames exactly, so nothing on disk needs migrating.
    $expense[] = ['key' => $key, 'label' => $label, 'abbrev' => $key];
  }
  return [
    'expense' => $expense,
    'income'  => [
      ['key' => 'billetsalg', 'label' => 'Billetsalg (efter kontingent)'],
      ['key' => 'andet',      'label' => 'Andet'],
    ],
  ];
}

// Reads a year's categories.json, lazily seeding it (via the same locked
// budget_mutate used everywhere else, so a concurrent first-read can't
// double-seed or clobber a file that appears in between) if it's missing or
// lacks one of the lists. Every handler that needs a year's categories calls
// THIS — never inline json_decode elsewhere — so the seed behavior is
// conservative and defined in exactly one place.
function budget_load_categories($budgetId) {
  $json = budget_load($budgetId, 'categories.json', null);
  if (is_array($json) && isset($json['expense']) && isset($json['income'])) return $json;
  return budget_mutate($budgetId, 'categories.json', null, function ($json) {
    if (is_array($json) && isset($json['expense']) && isset($json['income'])) return $json;
    return budget_default_categories();
  });
}

// ASCII-folds æøå, lowercases, joins on underscore (not hyphen — the result
// must satisfy budget_receipt_re()'s filename regex), and dedupes against
// $knownKeys (by reference, so a whole batch of new labels in one save can't
// collide with each other either, not just with pre-existing keys).
function budget_slugify_key($label, &$knownKeys) {
  $map = ['æ' => 'ae', 'ø' => 'oe', 'å' => 'aa', 'Æ' => 'ae', 'Ø' => 'oe', 'Å' => 'aa'];
  $s = strtolower(strtr($label, $map));
  $s = preg_replace('/[^a-z0-9]+/', '_', $s);
  $s = trim($s, '_');
  if ($s === '') $s = 'kategori';
  $base = $s;
  $n = 2;
  while (isset($knownKeys[$s])) { $s = $base . '_' . $n; $n++; }
  $knownKeys[$s] = true;
  return $s;
}

// Generates a stable, unique storage key (budgetId) for a NEW budget —
// mirrors budget_slugify_key()'s slug+dedupe approach, seeded with the year
// number so a fresh id can never collide with a legacy budget's own id
// (before multiple budgets per year were possible, a budget's id WAS simply
// its bare year number as a string, e.g. "2026" — every id generated here
// always contains an underscore right after the year, so it's safe against
// that by construction; no migration of existing directories is needed).
// $knownIds is passed by reference so a batch can't collide with itself
// either, same convention as budget_slugify_key.
function budget_slugify_budget_id($year, $label, &$knownIds) {
  $map = ['æ' => 'ae', 'ø' => 'oe', 'å' => 'aa', 'Æ' => 'ae', 'Ø' => 'oe', 'Å' => 'aa'];
  $s = strtolower(strtr($label, $map));
  $s = preg_replace('/[^a-z0-9]+/', '_', $s);
  $s = trim($s, '_');
  if ($s === '') $s = 'budget';
  $base = $year . '_' . $s;
  $budgetId = $base;
  $n = 2;
  while (isset($knownIds[$budgetId])) { $budgetId = $base . '_' . $n; $n++; }
  $knownIds[$budgetId] = true;
  return $budgetId;
}

// Receipt-filename component for a category key: its current abbrev, or the
// key itself if somehow not found (unreachable in normal operation — every
// caller validates the key against this year's category list first).
function budget_category_abbrev($categories, $key) {
  foreach (($categories['expense'] ?? []) as $c) {
    if (($c['key'] ?? null) === $key) {
      return (($c['abbrev'] ?? '') !== '') ? $c['abbrev'] : $key;
    }
  }
  return $key;
}

// Full expense-category definition (incl. its own subcategories, if any) for
// $key, or null if it doesn't exist in $categories. Used everywhere a
// category's subcategories need to be looked up before validating a
// breakdown against them.
function budget_expense_category_def($categories, $key) {
  foreach (($categories['expense'] ?? []) as $c) {
    if (($c['key'] ?? null) === $key) return $c;
  }
  return null;
}

// Shared validation for a "breakdown" map — {subKey: amount} — against a
// list of currently-valid keys, used by both Stregregnskab's own
// stregBreakdown (drink-type keys from streg.json) and the general
// per-category subBreakdown (subcategory keys from categories.json). When
// $amount is given (non-null), the map is also required to be non-empty and
// sum to within 1 øre of it — the "complete" check budget_approve enforces
// before letting an expense through. When $amount is null, only shape/key
// validation runs — the lighter check budget_request_update uses to accept
// partial in-progress edits before the request is ready to approve.
// Returns ['errorCode' => ?string, 'breakdown' => array] — errorCode is
// 'invalid_shape' (not an array, or a bad/unknown key or non-numeric/
// negative value), 'breakdown_required' (empty/all-invalid, only checked
// when $amount is given), or 'breakdown_mismatch' (sum off by >1 øre, only
// checked when $amount is given).
function budget_validate_breakdown_sum($breakdown, $validKeys, $amount) {
  if (!is_array($breakdown)) return ['errorCode' => 'invalid_shape', 'breakdown' => []];
  $clean = [];
  $sum = 0.0;
  foreach ($breakdown as $k => $v) {
    if (!is_string($k) || !in_array($k, $validKeys, true) || !is_numeric($v) || (float) $v < 0) {
      return ['errorCode' => 'invalid_shape', 'breakdown' => []];
    }
    $clean[$k] = round((float) $v, 2);
    $sum += (float) $v;
  }
  if ($amount !== null) {
    if (empty($clean)) return ['errorCode' => 'breakdown_required', 'breakdown' => []];
    if (abs($sum - (float) $amount) > 0.01) return ['errorCode' => 'breakdown_mismatch', 'breakdown' => []];
  }
  return ['errorCode' => null, 'breakdown' => $clean];
}

// The ONLY guard between a request's "file" field and reading an arbitrary
// file off the host. Receipts are named "<key>_<n>.<ext>" (paid) or
// "pending/<id>.<ext>" (submitted), ext being jpg (re-encoded images) or
// pdf (uploaded as-is — see budget_receipt_ext). Keep it strict.
// A function, not a `const`: the budget-action dispatch runs before any
// top-level `const` line in this file has executed (PHP registers const
// declarations in execution order), so a const here would be undefined at
// call time — see budget_category_keys() for the same reason.
function budget_receipt_re() {
  return '#^(pending/)?[A-Za-z0-9_]+\.(jpg|pdf)$#';
}

// Validates a client-supplied receipt extension, defaulting to 'jpg' (every
// caller pre-dating PDF support omits this field entirely).
function budget_receipt_ext($body) {
  $ext = $body['receiptExt'] ?? 'jpg';
  if ($ext !== 'jpg' && $ext !== 'pdf') respond(400, ['error' => 'invalid_shape']);
  return $ext;
}

// ~5 MB cap on a decoded receipt (mirrors MAX_UPLOAD_BYTES, inlined for the
// same const-ordering reason).
function budget_max_upload_bytes() {
  return 5 * 1024 * 1024;
}

function budget_dir() {
  if (!defined('BUDGET_DATA_DIR') || !is_string(BUDGET_DATA_DIR) || BUDGET_DATA_DIR === '') {
    respond(500, ['error' => 'budget_not_configured']);
  }
  return rtrim(BUDGET_DATA_DIR, '/');
}

function budget_ensure_dir($dir) {
  if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
    respond(500, ['error' => 'budget_storage_unavailable']);
  }
}

// Every budget gets its own subdirectory under BUDGET_DATA_DIR
// (budget.json/requests.json/expenses.json/receipts/ per budget) — see
// years.json below for the cross-budget manifest. $budgetId is the stable
// storage key (see years.json's own comment below) — always an
// already-validated string (see budget_resolve_budget_id) by the time it
// reaches here, never taken raw from a client request.
function budget_year_dir($budgetId) {
  return budget_dir() . '/' . $budgetId;
}

// Read-only load of one of the JSON files; returns $default if missing.
// $budgetId is null for the one file that lives at BUDGET_DATA_DIR root
// (years.json, see budget_load_years) and a string for every per-budget file.
function budget_load($budgetId, $name, $default) {
  return json_store_load(($budgetId === null ? budget_dir() : budget_year_dir($budgetId)) . '/' . $name, $default);
}

// Locked read-modify-write of one JSON file. $mutate receives the decoded
// array (or $default) and returns the array to persist. $budgetId: see
// budget_load() above.
function budget_mutate($budgetId, $name, $default, $mutate) {
  $dir = $budgetId === null ? budget_dir() : budget_year_dir($budgetId);
  budget_ensure_dir($dir);
  return json_store_mutate($dir . '/' . $name, $default, $mutate, 'budget_storage_unavailable');
}

function budget_receipts_dir($budgetId) {
  $dir = budget_year_dir($budgetId) . '/receipts';
  budget_ensure_dir($dir);
  budget_ensure_dir($dir . '/pending');
  return $dir;
}

// The cross-budget manifest — {activeBudgetId, years: [{budgetId, year,
// label, createdAt}]} — lives at BUDGET_DATA_DIR root (budgetId=null),
// sibling to the per-budget subdirectories, never inside one of them.
// `budgetId` is the stable storage key/directory name (mirrors Arkiv's own
// `folder`, per CLAUDE.md); `year` is a plain display/grouping field and,
// unlike before this feature, is NOT unique — multiple budgets can share a
// calendar year (e.g. a regular run and a jubilee edition), distinguished
// by `label` instead (which IS kept unique — see budget_create_year/
// budget_rename_year). budget_normalize_years_shape() upgrades a
// pre-existing (pre-multi-budget) years.json on the fly — see its own
// comment — so every read/write here always sees the current shape
// regardless of what's actually on disk.
function budget_load_years() {
  return budget_normalize_years_shape(budget_load(null, 'years.json', ['activeBudgetId' => null, 'years' => []]));
}

// Upgrades a possibly-legacy years.json shape: data from before this
// multi-budgets-per-year feature has {activeYear, years:[{year, label,
// createdAt}]} with no budgetId anywhere — the year number WAS the id (and
// the on-disk directory name), so every legacy entry's budgetId defaults to
// its own year, stringified, which is byte-identical to its existing
// directory name — no directory renames or data migration needed. Called
// both from budget_load_years() (every read) and at the top of every
// years.json budget_mutate() callback (which reads the raw file straight
// off disk, bypassing budget_load_years' own normalization), so a write
// against old-shape data can never silently drop or misinterpret it.
function budget_normalize_years_shape($json) {
  if (!is_array($json)) $json = [];
  $years = is_array($json['years'] ?? null) ? $json['years'] : [];
  foreach ($years as &$y) {
    if (!isset($y['budgetId']) || !is_string($y['budgetId']) || $y['budgetId'] === '') {
      $y['budgetId'] = (string) ($y['year'] ?? '');
    }
  }
  unset($y);
  $json['years'] = $years;
  // array_key_exists, not isset: budget_set_active_year's "Intet valgt"
  // path writes activeBudgetId:null deliberately, and isset() treats a
  // present-but-null value as absent — which used to send that
  // deliberate null straight back through the legacy migration below,
  // reviving a stale activeYear (or an old activeBudgetId) on every
  // following read/write instead of leaving it cleared.
  if (!array_key_exists('activeBudgetId', $json)) {
    $legacyActiveYear = $json['activeYear'] ?? null;
    $json['activeBudgetId'] = is_int($legacyActiveYear) ? (string) $legacyActiveYear : null;
  } elseif ($json['activeBudgetId'] !== null && (!is_string($json['activeBudgetId']) || $json['activeBudgetId'] === '')) {
    $json['activeBudgetId'] = null;
  }
  return $json;
}

// Finds one budget's full years.json entry ({budgetId, year, label,
// createdAt}) by its budgetId — used wherever a caller has an id and needs
// the display year/label that go with it (budget_read, budget_active_year_info).
function budget_find_year_entry($budgetId, $years) {
  foreach (($years['years'] ?? []) as $y) {
    if (($y['budgetId'] ?? null) === $budgetId) return $y;
  }
  return null;
}

// The budget revyst submissions/uploads land in — always server-resolved,
// never trusted from a client request (see budget_submit).
function budget_active_budget_id($years = null) {
  if ($years === null) $years = budget_load_years();
  $budgetId = $years['activeBudgetId'] ?? null;
  if (!is_string($budgetId) || $budgetId === '') respond(500, ['error' => 'no_active_year']);
  return $budgetId;
}

function budget_valid_budget_id($budgetId, $years) {
  if (!is_string($budgetId) || $budgetId === '') return false;
  foreach (($years['years'] ?? []) as $y) {
    if (($y['budgetId'] ?? null) === $budgetId) return true;
  }
  return false;
}

// Revyst: exposes only the active budget's year number + label from
// years.json — no personal data — so the submit-form page title can read
// "Budget for MatRevy <year>" without needing admin-level budget_read access.
function budget_active_year_info($body) {
  $years = budget_load_years();
  $budgetId = $years['activeBudgetId'] ?? null;
  if (!is_string($budgetId) || $budgetId === '') respond(200, ['ok' => true, 'year' => null, 'label' => null]);
  $entry = budget_find_year_entry($budgetId, $years);
  respond(200, ['ok' => true, 'year' => $entry ? ($entry['year'] ?? null) : null, 'label' => $entry ? ($entry['label'] ?? null) : null]);
}

// Every admin-level budget action accepts an optional {budgetId} to target
// a budget other than the active one (e.g. correcting a past year's ledger
// via "Tilføj udgift" without touching where new revyst submissions land)
// — validated against years.json's real list, defaulting to the active
// budget when omitted. budget_submit is the one caller that must NEVER use
// this; it always resolves the active budget directly instead.
function budget_resolve_budget_id($body, $years = null) {
  if ($years === null) $years = budget_load_years();
  if (array_key_exists('budgetId', $body) && $body['budgetId'] !== null) {
    $budgetId = $body['budgetId'];
    if (!is_string($budgetId) || !budget_valid_budget_id($budgetId, $years)) {
      respond(400, ['error' => 'invalid_year']);
    }
    return $budgetId;
  }
  return budget_active_budget_id($years);
}

// Decode + size-check a base64 receipt, returning the raw bytes.
function budget_decode_receipt($contentBase64) {
  if (!is_string($contentBase64) || $contentBase64 === '') {
    respond(400, ['error' => 'invalid_shape']);
  }
  $raw = base64_decode($contentBase64, true);
  if ($raw === false) respond(400, ['error' => 'bad_base64']);
  if (strlen($raw) > budget_max_upload_bytes()) respond(413, ['error' => 'too_large']);
  return $raw;
}

function handle_budget($action, $body) {
  switch ($action) {
    case 'budget_submit':           return budget_submit($body);
    case 'budget_active_year_info': return budget_active_year_info($body);
    case 'budget_active_categories':return budget_active_categories($body);
    case 'budget_read':             return budget_read($body);
    case 'budget_receipt':          return budget_receipt($body);
    case 'budget_approve':          return budget_approve($body);
    case 'budget_request_reject':   return budget_request_reject($body);
    case 'budget_save_sheet':       return budget_save_sheet($body);
    case 'budget_expense_add':      return budget_expense_add($body);
    case 'budget_expense_update':   return budget_expense_update($body);
    case 'budget_expense_remove':   return budget_expense_remove($body);
    case 'budget_request_update':   return budget_request_update($body);
    case 'budget_request_split':    return budget_request_split($body);
    case 'budget_categories_save':  return budget_categories_save($body);
    case 'budget_create_year':      return budget_create_year($body);
    case 'budget_set_active_year':  return budget_set_active_year($body);
    case 'budget_delete_year':      return budget_delete_year($body);
    case 'budget_rename_year':      return budget_rename_year($body);
    case 'streg_read':              return streg_read($body);
    case 'streg_save_rows':         return streg_save_rows($body);
    case 'streg_upsert_row':        return streg_upsert_row($body);
    case 'streg_delete_row':        return streg_delete_row($body);
    case 'streg_save_categories':    return streg_save_categories($body);
    case 'streg_save_connection':   return streg_save_connection($body);
  }
  respond(400, ['error' => 'unknown_action']);
}

// Next bilag number for a category: one more than the highest ever given
// out there, so a number is never used for two receipts. The highest is
// among the category's expenses or, when that one has left it (removed for
// good, or moved to another category), in expenses.json's `lastN`
// ({category: n}, see budget_keep_n). $json is that document, read under its
// lock: a number read before the lock could also be given to an expense
// saved in the meantime. ↔ previewBilag in js/budget.js.
function budget_next_n($json, $category) {
  $maxN = (int) ($json['lastN'][$category] ?? 0);
  foreach ($json['expenses'] ?? [] as $e) {
    if (($e['category'] ?? null) === $category) $maxN = max($maxN, (int) ($e['n'] ?? 0));
  }
  return $maxN + 1;
}

// Remembers the number of an expense that is about to leave its category.
function budget_keep_n($json, $expense) {
  $category = $expense['category'] ?? null;
  if (!is_string($category)) return $json;
  $json['lastN'][$category] = max((int) ($json['lastN'][$category] ?? 0), (int) ($expense['n'] ?? 0));
  return $json;
}

// Adds a paid expense and returns it with its `n`, `bilag` and
// `receiptFile`. Shared by budget_approve and budget_expense_add.
// $placeReceipt gets the bilag, puts the receipt in place under that name
// and returns the file name ('' = none); $undoReceipt gets the file name if
// the expense couldn't be saved after all.
function budget_add_expense($budgetId, $abbrev, $expense, $placeReceipt, $undoReceipt) {
  $receiptFile = '';
  try {
    budget_mutate($budgetId, 'expenses.json', ['expenses' => []],
      function ($json) use ($abbrev, $placeReceipt, &$expense, &$receiptFile) {
        if (!isset($json['expenses']) || !is_array($json['expenses'])) $json['expenses'] = [];
        $expense['n'] = budget_next_n($json, $expense['category']);
        $expense['bilag'] = $abbrev . '_' . $expense['n'];
        $receiptFile = $placeReceipt($expense['bilag']);
        $expense['receiptFile'] = $receiptFile;
        $json['expenses'][] = $expense;
        return $json;
      });
  } catch (StoreError $e) {
    if ($receiptFile !== '') $undoReceipt($receiptFile);
    throw $e;
  }
  return $expense;
}

// Revyst appends ONE reimbursement request (+ its receipt). The client never
// sends the whole list, so revyster can't read or overwrite others' requests.
// Always resolves the active budget server-side — a client-supplied budgetId
// is never accepted here, unlike every admin-level handler below (a revyst
// caller must never be able to write into an arbitrary past budget).
//
// Category is deliberately NOT validated against this year's current list:
// the submit form loads categories once on open, and an admin can delete a
// category in the moments before a submitter clicks send. That submission
// must still be accepted — it lands in Afventende udlæg with an unresolvable
// category, and budget_request_update/budget_approve below refuse to let it
// become an approved expense until an admin assigns it a real one. Rejecting
// it here instead would just lose the submitter's work entirely.
function budget_submit($body) {
  $years = budget_load_years();
  $budgetId = $years['activeBudgetId'] ?? null;
  // A real, expected state (see budget_set_active_year's null-budgetId
  // path) rather than a server fault — respond 409, not
  // budget_active_budget_id()'s generic 500, so the submit form can show a
  // clear "not accepting requests right now" message instead of a scary error.
  if (!is_string($budgetId) || $budgetId === '') respond(409, ['error' => 'no_active_year']);
  $category = $body['category'] ?? '';
  $amount   = $body['amount'] ?? null;
  $name     = $body['name'] ?? '';
  $phone    = $body['phone'] ?? '';
  $comment  = $body['comment'] ?? '';
  $receipt  = $body['receiptBase64'] ?? '';
  if (!is_string($category) || trim($category) === '' || mb_strlen(trim($category)) > 60
      || !is_numeric($amount) || (float) $amount <= 0
      || !is_string($name) || trim($name) === ''
      || !is_string($phone) || trim($phone) === ''
      || !is_string($comment)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $category = trim($category);
  $raw = budget_decode_receipt($receipt);
  $ext = budget_receipt_ext($body);

  $id = dechex(time()) . bin2hex(random_bytes(4));
  $receiptsDir = budget_receipts_dir($budgetId);
  if (@file_put_contents($receiptsDir . '/pending/' . $id . '.' . $ext, $raw) === false) {
    respond(500, ['error' => 'budget_storage_unavailable']);
  }

  $request = [
    'id'          => $id,
    'category'    => $category,
    'amount'      => round((float) $amount, 2),
    'name'        => trim($name),
    'phone'       => trim($phone),
    'comment'     => trim($comment),
    'receiptFile' => 'pending/' . $id . '.' . $ext,
    'createdAt'   => date('c'),
  ];
  try {
    budget_mutate($budgetId, 'requests.json', ['requests' => []], function ($json) use ($request) {
      if (!isset($json['requests']) || !is_array($json['requests'])) $json['requests'] = [];
      $json['requests'][] = $request;
      return $json;
    });
  } catch (StoreError $e) {
    @unlink($receiptsDir . '/' . $request['receiptFile']); // nothing points at it
    throw $e;
  }
  respond(200, ['ok' => true, 'id' => $id]);
}

// Admin: return everything needed to render the management view for one
// budget (no binaries) — plus the cross-budget manifest itself
// (activeBudgetId/years), so the client can build its year-switcher from
// this same call without a separate round trip. $body['budgetId']
// (optional) picks which budget's budget/requests/expenses to return;
// defaults to the active budget.
function budget_read($body) {
  $years = budget_load_years();
  $requestedBudgetId = (array_key_exists('budgetId', $body) && $body['budgetId'] !== null) ? $body['budgetId'] : null;
  // Nothing to resolve/read: either a brand-new deploy (no years.json yet,
  // no budget has ever been created) or there's deliberately no active
  // budget right now (see budget_set_active_year's null-budgetId path) and
  // the caller didn't ask for a specific one either — respond with an
  // explicit "nothing yet" shape instead of budget_resolve_budget_id's
  // normal 500 (via budget_active_budget_id), so the client can render
  // just the "Start nyt budgetår" control. A caller that DOES pass an
  // explicit budgetId (e.g. the admin browsing a past budget, or
  // re-resolving after the active one was deleted) still resolves
  // normally below even with no active budget — only budget_submit (which
  // always needs a real active budget, never a client-chosen one) is
  // blocked outright by having no active budget.
  if (!is_string($years['activeBudgetId'] ?? null) && $requestedBudgetId === null) {
    respond(200, [
      'ok' => true, 'budgetId' => null, 'year' => null, 'activeBudgetId' => null, 'years' => $years['years'] ?? [],
      'budget' => null, 'requests' => null, 'expenses' => null,
    ]);
  }
  $budgetId = budget_resolve_budget_id($body, $years);
  $entry = budget_find_year_entry($budgetId, $years);
  respond(200, [
    'ok'             => true,
    'budgetId'       => $budgetId,
    'year'           => $entry ? ($entry['year'] ?? null) : null,
    'activeBudgetId' => $years['activeBudgetId'] ?? null,
    'years'          => $years['years'] ?? [],
    'budget'         => budget_load($budgetId, 'budget.json', ['planned' => new stdClass(), 'income' => [], 'updatedAt' => null]),
    'requests'       => budget_load($budgetId, 'requests.json', ['requests' => []]),
    'expenses'       => budget_load($budgetId, 'expenses.json', ['expenses' => []]),
    'categories'     => budget_load_categories($budgetId),
  ]);
}

// Revyst: the active budget's expense categories only (no income, no
// personal data) — for the submit form's category dropdown. Mirrors
// budget_active_year_info: always the active budget, never a
// client-supplied one, since a revyst caller must never read an arbitrary
// past budget. Also mirrors its graceful no-active-budget handling
// (year:null, empty list) rather than budget_active_budget_id()'s 500, so
// the submit form can render a clear "not accepting requests right now"
// state instead of an error.
function budget_active_categories($body) {
  $years = budget_load_years();
  $budgetId = $years['activeBudgetId'] ?? null;
  if (!is_string($budgetId) || $budgetId === '') respond(200, ['ok' => true, 'year' => null, 'expense' => []]);
  $entry = budget_find_year_entry($budgetId, $years);
  $categories = budget_load_categories($budgetId);
  respond(200, ['ok' => true, 'year' => $entry ? ($entry['year'] ?? null) : null, 'expense' => $categories['expense'] ?? []]);
}

// Admin: stream a receipt image (fetched with the password, so receipts are
// never exposed at a public URL). Overrides the JSON content-type header.
function budget_receipt($body) {
  $budgetId = budget_resolve_budget_id($body);
  $file = $body['file'] ?? '';
  if (!is_string($file) || !preg_match(budget_receipt_re(), $file)) {
    respond(400, ['error' => 'bad_path']);
  }
  $path = budget_year_dir($budgetId) . '/receipts/' . $file;
  if (!is_file($path)) respond(404, ['error' => 'not_found']);
  $ext = strtolower(pathinfo($file, PATHINFO_EXTENSION));
  header('Content-Type: ' . ($ext === 'pdf' ? 'application/pdf' : 'image/jpeg'));
  header('Content-Length: ' . filesize($path));
  readfile($path);
  exit;
}

// Admin: approve a pending request → assign the next bilag number for its
// category, rename the receipt to "<abbrev>_<n>.<ext>", move it into the
// ledger. $body['budgetId'] (optional) picks which budget's pending
// requests to approve into; defaults to the active budget. Re-validates
// the request's category against this budget's current list (see
// budget_submit) and refuses to approve if it's no longer valid.
//
// All of it happens under the request list's lock, and the request leaves
// the list last: a refusal or a failed save keeps it exactly as it was, so
// an approval can never lose it.
function budget_approve($body) {
  $budgetId = budget_resolve_budget_id($body);
  $id       = $body['id'] ?? '';
  $paidBy   = $body['paidBy'] ?? '';
  $transfer = $body['transfer'] ?? 0;
  $settled  = $body['settled'] ?? false;
  $date     = $body['date'] ?? date('Y-m-d');
  if (!is_string($id) || $id === ''
      || !is_string($paidBy) || trim($paidBy) === ''
      || !is_numeric($transfer) || (float) $transfer < 0
      || !is_bool($settled)
      || !is_string($date) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $date)) {
    respond(400, ['error' => 'invalid_shape']);
  }

  $expense = null;
  budget_mutate($budgetId, 'requests.json', ['requests' => []],
    function ($json) use ($budgetId, $id, $paidBy, $transfer, $settled, $date, &$expense) {
      $found = null;
      $keep = [];
      foreach (($json['requests'] ?? []) as $r) {
        if (($r['id'] ?? null) === $id) { $found = $r; continue; }
        $keep[] = $r;
      }
      if ($found === null) respond(404, ['error' => 'not_found']);
      $expense = budget_expense_from_request($budgetId, $found, $paidBy, $transfer, $settled, $date);
      $json['requests'] = $keep;
      return $json;
    });
  respond(200, ['ok' => true, 'expense' => $expense]);
}

// budget_approve's first half: saves the request as a paid expense and
// returns that. The expense keeps the request's id, so if removing the
// request failed last time, approving it again finds the saved expense
// instead of paying it twice.
function budget_expense_from_request($budgetId, $found, $paidBy, $transfer, $settled, $date) {
  foreach (budget_load($budgetId, 'expenses.json', ['expenses' => []])['expenses'] ?? [] as $e) {
    if (($e['id'] ?? null) === $found['id']) return $e;
  }

  $category = $found['category'];
  $categories = budget_load_categories($budgetId);
  $validExpenseKeys = array_column($categories['expense'] ?? [], 'key');
  if (!in_array($category, $validExpenseKeys, true)) {
    // Category no longer exists (deleted after the request was submitted,
    // or was never valid — see budget_submit). The admin must reassign a
    // real one via budget_request_update first.
    respond(409, ['error' => 'invalid_category']);
  }
  $categoryDef = budget_expense_category_def($categories, $category);

  // A Stregnskab-category request can't be approved until its amount has
  // been broken down by drink type — that breakdown is what lets
  // stregregnskab's own Priser card derive "Indkøb" per drink type instead
  // of it being hand-typed (see stregComputeIndkobByKey client-side). A
  // request under any OTHER category that has its own admin-defined
  // subcategories needs the same treatment, generalized: divided by those
  // subcategories instead of drink types, stored under subBreakdown instead
  // of stregBreakdown (never both on the same expense).
  $stregBreakdown = null;
  $subBreakdown = null;
  if ($category === budget_streg_category_key()) {
    $stregDoc = budget_load($budgetId, 'streg.json', streg_default_doc());
    $stregKeys = array_column(streg_categories($stregDoc), 'key');
    $result = budget_validate_breakdown_sum($found['stregBreakdown'] ?? [], $stregKeys, (float) $found['amount']);
    if ($result['errorCode'] !== null) {
      $code = $result['errorCode'] === 'breakdown_required' ? 'streg_breakdown_required'
        : ($result['errorCode'] === 'breakdown_mismatch' ? 'streg_breakdown_mismatch' : $result['errorCode']);
      respond(409, ['error' => $code]);
    }
    $stregBreakdown = $result['breakdown'];
  } elseif (!empty($categoryDef['subcategories'])) {
    $subKeys = array_column($categoryDef['subcategories'], 'key');
    $result = budget_validate_breakdown_sum($found['subBreakdown'] ?? [], $subKeys, (float) $found['amount']);
    if ($result['errorCode'] !== null) {
      $code = $result['errorCode'] === 'breakdown_required' ? 'sub_breakdown_required'
        : ($result['errorCode'] === 'breakdown_mismatch' ? 'sub_breakdown_mismatch' : $result['errorCode']);
      respond(409, ['error' => $code]);
    }
    $subBreakdown = $result['breakdown'];
  }

  $expense = [
    'id'          => $found['id'],
    'category'    => $category,
    'n'           => null, // these two and receiptFile: budget_add_expense
    'bilag'       => null,
    'amount'      => $found['amount'],
    'date'        => $date,
    'paidBy'      => trim($paidBy),
    'transfer'    => round((float) $transfer, 2),
    'settled'     => $settled,
    'comment'     => $found['comment'] ?? '',
    'name'        => $found['name'] ?? '',
    'phone'       => $found['phone'] ?? '',
    'receiptFile' => '',
    'approvedAt'  => date('c'),
    // null for every non-Stregnskab expense — see stregComputeIndkobByKey
    // client-side, which sums this across expenses.json to derive "Indkøb".
    'stregBreakdown' => $stregBreakdown,
    // null unless $category has its own subcategories — see
    // computeSpentBySubcategory client-side, which sums this across
    // expenses.json to derive each subcategory's own Brugt/Rest.
    'subBreakdown' => $subBreakdown,
  ];
  // Rename the receipt pending/<id>.<ext> → <abbrev>_<n>.<ext> (best-effort)
  // — ext follows whatever the pending file actually is (jpg or pdf), never
  // hardcoded, so a PDF receipt doesn't get silently renamed to .jpg.
  $receiptsDir = budget_receipts_dir($budgetId);
  $oldPath = $receiptsDir . '/' . ($found['receiptFile'] ?? '');
  return budget_add_expense($budgetId, budget_category_abbrev($categories, $category), $expense,
    function ($bilag) use ($found, $receiptsDir, $oldPath) {
      if (!preg_match(budget_receipt_re(), $found['receiptFile'] ?? '') || !is_file($oldPath)) return '';
      $receiptFile = $bilag . '.' . strtolower(pathinfo($found['receiptFile'], PATHINFO_EXTENSION));
      return @rename($oldPath, $receiptsDir . '/' . $receiptFile) ? $receiptFile : '';
    },
    function ($receiptFile) use ($receiptsDir, $oldPath) {
      @rename($receiptsDir . '/' . $receiptFile, $oldPath);
    });
}

// Admin: reject/delete a pending request and its receipt. $body['budgetId']
// (optional) picks which budget; defaults to the active budget.
function budget_request_reject($body) {
  $budgetId = budget_resolve_budget_id($body);
  $id = $body['id'] ?? '';
  if (!is_string($id) || $id === '') respond(400, ['error' => 'invalid_shape']);
  $removed = null;
  budget_mutate($budgetId, 'requests.json', ['requests' => []], function ($json) use ($id, &$removed) {
    $keep = [];
    foreach (($json['requests'] ?? []) as $r) {
      if (($r['id'] ?? null) === $id) { $removed = $r; continue; }
      $keep[] = $r;
    }
    $json['requests'] = $keep;
    return $json;
  });
  if ($removed !== null && preg_match(budget_receipt_re(), $removed['receiptFile'] ?? '')) {
    @unlink(budget_year_dir($budgetId) . '/receipts/' . $removed['receiptFile']);
  }
  respond(200, ['ok' => true]);
}

// Admin: overwrite the editable budget sheet — the planned amount per category
// plus the income/revenue list. Spent/balance are derived client-side from the
// ledger, never stored here. $body['budgetId'] (optional) picks which
// budget; defaults to the active budget.
function budget_save_sheet($body) {
  $budgetId = budget_resolve_budget_id($body);
  $planned = $body['planned'] ?? null;
  $income  = $body['income'] ?? null;
  if (!is_array($planned) || !is_array($income)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $categories = budget_load_categories($budgetId);
  $expenseKeys = array_column($categories['expense'] ?? [], 'key');
  $incomeKeys  = array_column($categories['income']  ?? [], 'key');
  // A category with subcategories no longer gets its own `planned` entry
  // from the client (its Planlagt is derived as the sum of its
  // subcategories' own entries instead) — but a sub-key is just another
  // valid key in this same flat map, so the allowed key set is simply the
  // union of both.
  $subKeys = [];
  foreach (($categories['expense'] ?? []) as $c) {
    foreach (($c['subcategories'] ?? []) as $s) {
      if (isset($s['key'])) $subKeys[] = $s['key'];
    }
  }
  $allowedPlannedKeys = array_merge($expenseKeys, $subKeys);
  $cleanPlanned = [];
  foreach ($planned as $key => $val) {
    if (!in_array($key, $allowedPlannedKeys, true) || !is_numeric($val) || (float) $val < 0) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $cleanPlanned[$key] = round((float) $val, 2);
  }
  $cleanIncome = [];
  foreach ($income as $line) {
    // Label is intentionally not accepted/stored here any more — it lives
    // solely in categories.json now, resolved live, so it can't drift out
    // of sync with a rename made via the "Rediger kategorier" modal.
    if (!is_array($line)
        || !isset($line['key']) || !is_string($line['key']) || !in_array($line['key'], $incomeKeys, true)
        || !isset($line['amount']) || !is_numeric($line['amount']) || (float) $line['amount'] < 0) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $entry = [
      'key'    => $line['key'],
      'amount' => round((float) $line['amount'], 2),
    ];
    // Optional free-text description (e.g. what the "Andet" income covers).
    if (isset($line['note']) && is_string($line['note']) && trim($line['note']) !== '') {
      $entry['note'] = trim($line['note']);
    }
    $cleanIncome[] = $entry;
  }

  budget_mutate($budgetId, 'budget.json', ['planned' => new stdClass(), 'income' => [], 'updatedAt' => null],
    function ($json) use ($cleanPlanned, $cleanIncome) {
      // Encode planned as an object even when empty (json_encode turns [] into
      // an array, but the schema — and the client — expect an object).
      $json['planned'] = empty($cleanPlanned) ? new stdClass() : $cleanPlanned;
      $json['income'] = $cleanIncome;
      $json['updatedAt'] = date('c');
      return $json;
    });
  respond(200, ['ok' => true]);
}

// Admin: add an expense directly to the ledger (no revyst request), optionally
// with a receipt photo. Assigns the next bilag number for the category, exactly
// like budget_approve. $body['budgetId'] (optional) picks which budget to
// add into — this is what lets "Tilføj udgift" target a past budget while
// it's being viewed, independent of which one is currently active.
function budget_expense_add($body) {
  $budgetId = budget_resolve_budget_id($body);
  $category = $body['category'] ?? '';
  $amount   = $body['amount'] ?? null;
  $date     = $body['date'] ?? date('Y-m-d');
  $paidBy   = $body['paidBy'] ?? '';
  $transfer = $body['transfer'] ?? 0;
  $settled  = $body['settled'] ?? false;
  $comment  = $body['comment'] ?? '';
  $name     = $body['name'] ?? '';
  $phone    = $body['phone'] ?? '';
  $receipt  = $body['receiptBase64'] ?? '';
  $categories = budget_load_categories($budgetId);
  $validExpenseKeys = array_column($categories['expense'] ?? [], 'key');
  if (!in_array($category, $validExpenseKeys, true)
      || !is_numeric($amount) || (float) $amount <= 0
      || !is_string($date) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $date)
      || !is_string($paidBy) || trim($paidBy) === ''
      || !is_numeric($transfer) || (float) $transfer < 0
      || !is_bool($settled)
      || !is_string($comment) || !is_string($name) || !is_string($phone)
      || !is_string($receipt)) {
    respond(400, ['error' => 'invalid_shape']);
  }

  // Same breakdown rules as budget_approve: a Stregnskab expense must be
  // divided by drink type (stregBreakdown, what Stregregnskab's Priser
  // derives Indkøb from), a category with its own subcategories across them
  // (subBreakdown), any other category neither.
  $categoryDef = budget_expense_category_def($categories, $category);
  $stregBreakdown = null;
  $subBreakdown = null;
  if ($category === budget_streg_category_key()) {
    if (array_key_exists('subBreakdown', $body)) respond(400, ['error' => 'invalid_shape']);
    $stregKeys = array_column(streg_categories(budget_load($budgetId, 'streg.json', streg_default_doc())), 'key');
    $result = budget_validate_breakdown_sum($body['stregBreakdown'] ?? [], $stregKeys, (float) $amount);
    if ($result['errorCode'] !== null) {
      $code = $result['errorCode'] === 'breakdown_required' ? 'streg_breakdown_required'
        : ($result['errorCode'] === 'breakdown_mismatch' ? 'streg_breakdown_mismatch' : $result['errorCode']);
      respond(400, ['error' => $code]);
    }
    $stregBreakdown = $result['breakdown'];
  } elseif (array_key_exists('stregBreakdown', $body)) {
    respond(400, ['error' => 'invalid_shape']);
  } elseif (!empty($categoryDef['subcategories'])) {
    $subKeys = array_column($categoryDef['subcategories'], 'key');
    $result = budget_validate_breakdown_sum($body['subBreakdown'] ?? [], $subKeys, (float) $amount);
    if ($result['errorCode'] !== null) {
      $code = $result['errorCode'] === 'breakdown_required' ? 'sub_breakdown_required'
        : ($result['errorCode'] === 'breakdown_mismatch' ? 'sub_breakdown_mismatch' : $result['errorCode']);
      respond(400, ['error' => $code]);
    }
    $subBreakdown = $result['breakdown'];
  }

  $raw = $receipt === '' ? null : budget_decode_receipt($receipt);
  $ext = $raw === null ? '' : budget_receipt_ext($body);
  $receiptsDir = budget_receipts_dir($budgetId);

  $expense = [
    'id'          => dechex(time()) . bin2hex(random_bytes(4)),
    'category'    => $category,
    'n'           => null, // these two and receiptFile: budget_add_expense
    'bilag'       => null,
    'amount'      => round((float) $amount, 2),
    'date'        => $date,
    'paidBy'      => trim($paidBy),
    'transfer'    => round((float) $transfer, 2),
    'settled'     => $settled,
    'comment'     => trim($comment),
    'name'        => trim($name),
    'phone'       => trim($phone),
    'receiptFile' => '',
    'approvedAt'  => date('c'),
    'stregBreakdown' => $stregBreakdown,
    'subBreakdown' => $subBreakdown,
  ];
  $expense = budget_add_expense($budgetId, budget_category_abbrev($categories, $category), $expense,
    function ($bilag) use ($receiptsDir, $raw, $ext) {
      if ($raw === null) return '';
      $receiptFile = $bilag . '.' . $ext;
      if (@file_put_contents($receiptsDir . '/' . $receiptFile, $raw) === false) {
        @unlink($receiptsDir . '/' . $receiptFile);
        throw new StoreError('budget_storage_unavailable');
      }
      return $receiptFile;
    },
    function ($receiptFile) use ($receiptsDir) {
      @unlink($receiptsDir . '/' . $receiptFile); // nothing points at it
    });
  respond(200, ['ok' => true, 'expense' => $expense]);
}

// Admin: edit an existing paid expense. An optional `category` moves it to
// another category: it gets the next bilag number there (n/bilag rewritten,
// receipt renamed to match, the old number left as a gap) and the
// breakdown the new category needs (see the breakdown block below).
// $body['budgetId'] (optional) picks which budget's ledger to edit;
// defaults to the active budget.
function budget_expense_update($body) {
  $budgetId = budget_resolve_budget_id($body);
  $id       = $body['id'] ?? '';
  $amount   = $body['amount'] ?? null;
  $date     = $body['date'] ?? '';
  $paidBy   = $body['paidBy'] ?? '';
  $transfer = $body['transfer'] ?? 0;
  $settled  = $body['settled'] ?? false;
  $comment  = $body['comment'] ?? '';
  $name     = $body['name'] ?? '';
  $phone    = $body['phone'] ?? '';
  // Soft-delete flag: Slet sets it true (crossed out, excluded from Brugt,
  // receipt kept); Gendan sets it back to false. Defaults false so every
  // pre-existing caller of this action is unaffected.
  $deleted  = $body['deleted'] ?? false;
  // Optional subBreakdown re-split: omitted (the key absent from $body)
  // leaves whatever's already on file untouched — same "omitted = don't
  // touch" posture as budget_request_update's own stregBreakdown handling.
  // When given, it's re-validated to still sum to the (possibly just-
  // edited) `amount` — unlike Stregnskab's own stregBreakdown, which isn't
  // editable through this action at all (a known, pre-existing gap; only
  // this new, general mechanism does better here).
  $subBreakdownIn = array_key_exists('subBreakdown', $body) ? $body['subBreakdown'] : null;
  // Note: unless a `stregBreakdown` is sent (only required when moving an
  // expense INTO Stregnskab), editing a Stregnskab expense's `amount`
  // doesn't re-validate or adjust its existing stregBreakdown, same
  // accepted looseness as every other field here (comment/name/phone are
  // equally editable with no cross-checks). stregComputeIndkobByKey
  // (budget.js) simply reflects whatever stregBreakdown is on file.
  if (!is_string($id) || $id === ''
      || !is_numeric($amount) || (float) $amount <= 0
      || !is_string($date) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $date)
      || !is_string($paidBy) || trim($paidBy) === ''
      || !is_numeric($transfer) || (float) $transfer < 0
      || !is_bool($settled)
      || !is_string($comment) || !is_string($name) || !is_string($phone)
      || !is_bool($deleted)) {
    respond(400, ['error' => 'invalid_shape']);
  }

  // Optional recategorisation (a paid expense approved under the wrong
  // category). Omitted or equal to the current category = no change.
  $categoryIn = $body['category'] ?? null;
  $stregBreakdownIn = array_key_exists('stregBreakdown', $body) ? $body['stregBreakdown'] : null;
  if ($categoryIn !== null && (!is_string($categoryIn) || $categoryIn === '')) {
    respond(400, ['error' => 'invalid_shape']);
  }

  $expenses0 = budget_load($budgetId, 'expenses.json', ['expenses' => []])['expenses'] ?? [];
  $current = null;
  foreach ($expenses0 as $e0) {
    if (($e0['id'] ?? null) === $id) { $current = $e0; break; }
  }
  if ($current === null) respond(404, ['error' => 'not_found']);
  $oldCategory = $current['category'] ?? null;
  $newCategory = $categoryIn ?? $oldCategory;
  $categoryChanged = $newCategory !== $oldCategory;

  $categories = budget_load_categories($budgetId);
  if ($categoryChanged && !in_array($newCategory, array_column($categories['expense'] ?? [], 'key'), true)) {
    respond(409, ['error' => 'invalid_category']);
  }

  // Breakdowns follow the (possibly new) category, the same rules as
  // budget_approve: Stregnskab needs a stregBreakdown, a category with
  // subcategories a subBreakdown, any other category neither. Moving to a
  // category that needs one requires it in the same call; moving away clears
  // the one that no longer applies. A given breakdown is re-validated to sum
  // to the (possibly just-edited) amount.
  $setStreg = false; $cleanStregBreakdown = null;
  $setSub = false;   $cleanSubBreakdown = null;
  $mapBreakdownError = function ($errorCode, $prefix) {
    if ($errorCode === 'breakdown_required') return $prefix . '_breakdown_required';
    if ($errorCode === 'breakdown_mismatch') return $prefix . '_breakdown_mismatch';
    return $errorCode;
  };
  if ($newCategory === budget_streg_category_key()) {
    if ($subBreakdownIn !== null) respond(400, ['error' => 'invalid_shape']);
    if ($stregBreakdownIn !== null) {
      $stregKeys = array_column(streg_categories(budget_load($budgetId, 'streg.json', streg_default_doc())), 'key');
      $result = budget_validate_breakdown_sum($stregBreakdownIn, $stregKeys, (float) $amount);
      if ($result['errorCode'] !== null) respond(400, ['error' => $mapBreakdownError($result['errorCode'], 'streg')]);
      $setStreg = true;
      $cleanStregBreakdown = $result['breakdown'];
    } elseif ($categoryChanged) {
      respond(400, ['error' => 'streg_breakdown_required']);
    }
    if ($categoryChanged) $setSub = true;
  } else {
    if ($stregBreakdownIn !== null) respond(400, ['error' => 'invalid_shape']);
    $categoryDef = budget_expense_category_def($categories, $newCategory);
    $subKeys = array_column($categoryDef['subcategories'] ?? [], 'key');
    if ($subBreakdownIn !== null) {
      if (empty($subKeys)) respond(400, ['error' => 'invalid_shape']);
      $result = budget_validate_breakdown_sum($subBreakdownIn, $subKeys, (float) $amount);
      if ($result['errorCode'] !== null) respond(400, ['error' => $mapBreakdownError($result['errorCode'], 'sub')]);
      $setSub = true;
      $cleanSubBreakdown = $result['breakdown'];
    } elseif ($categoryChanged) {
      if (!empty($subKeys)) respond(400, ['error' => 'sub_breakdown_required']);
      $setSub = true;
    }
    if ($categoryChanged) $setStreg = true;
  }
  $newAbbrev = $categoryChanged ? budget_category_abbrev($categories, $newCategory) : null;

  $found = false;
  $renamed = null; // [old, new] receipt path
  try {
    budget_mutate($budgetId, 'expenses.json', ['expenses' => []],
      function ($json) use ($id, $amount, $date, $paidBy, $transfer, $settled, $comment, $name, $phone, $deleted,
                            $categoryChanged, $newCategory, $newAbbrev, $budgetId,
                            $setStreg, $cleanStregBreakdown, $setSub, $cleanSubBreakdown, &$found, &$renamed) {
        // Bind &$e to a real variable, not the ($json['expenses'] ?? []) expression
        // — foreach-by-reference over a `??` result mutates a throwaway copy, so the
        // edit would silently not persist (handler still returns ok:true).
        $expenses = $json['expenses'] ?? [];
        // The new category's next bilag number, computed under the lock.
        $newN = $categoryChanged ? budget_next_n($json, $newCategory) : null;
        foreach ($expenses as &$e) {
          if (($e['id'] ?? null) === $id) {
            if ($categoryChanged) {
              $json = budget_keep_n($json, $e);
              $e['category'] = $newCategory;
              $e['n']        = $newN;
              $e['bilag']    = $newAbbrev . '_' . $newN;
              // Rename the receipt to match the new bilag (best-effort, like
              // budget_approve; never overwrites an existing file). The old
              // number is left as a gap, the same as a deletion.
              $oldRel = $e['receiptFile'] ?? '';
              if ($oldRel !== '' && preg_match(budget_receipt_re(), $oldRel) && strpos($oldRel, 'pending/') !== 0) {
                $receiptsDir = budget_receipts_dir($budgetId);
                $ext = strtolower(pathinfo($oldRel, PATHINFO_EXTENSION));
                $newRel = $newAbbrev . '_' . $newN . '.' . $ext;
                if (preg_match(budget_receipt_re(), $newRel)
                    && is_file($receiptsDir . '/' . $oldRel)
                    && !file_exists($receiptsDir . '/' . $newRel)
                    && @rename($receiptsDir . '/' . $oldRel, $receiptsDir . '/' . $newRel)) {
                  $e['receiptFile'] = $newRel;
                  $renamed = [$receiptsDir . '/' . $oldRel, $receiptsDir . '/' . $newRel];
                }
              }
            }
            if ($setStreg) $e['stregBreakdown'] = $cleanStregBreakdown;
            $e['amount']   = round((float) $amount, 2);
            $e['date']     = $date;
            $e['paidBy']   = trim($paidBy);
            $e['transfer'] = round((float) $transfer, 2);
            $e['settled']  = $settled;
            $e['comment']  = trim($comment);
            $e['name']     = trim($name);
            $e['phone']    = trim($phone);
            $e['deleted']  = $deleted;
            if ($deleted) {
              $e['deletedAt'] = date('c');
            } else {
              unset($e['deletedAt']);
            }
            if ($setSub) $e['subBreakdown'] = $cleanSubBreakdown;
            $found = true;
            break;
          }
        }
        unset($e);
        $json['expenses'] = $expenses;
        return $json;
      });
  } catch (StoreError $e) {
    // The ledger still has the old name.
    if ($renamed !== null) @rename($renamed[1], $renamed[0]);
    throw $e;
  }
  if (!$found) respond(404, ['error' => 'not_found']);
  respond(200, ['ok' => true]);
}

// Admin: permanently remove an already soft-deleted expense — the only
// path that actually erases the ledger record and its receipt file. Never
// renumbers other receipts in the category, and the number isn't used again
// (budget_keep_n), so a gap left behind here is expected, not a bug to fix up.
// $body['budgetId'] (optional) picks which budget; defaults to the active
// budget.
function budget_expense_remove($body) {
  $budgetId = budget_resolve_budget_id($body);
  $id = $body['id'] ?? '';
  if (!is_string($id) || $id === '') respond(400, ['error' => 'invalid_shape']);
  $removed = null;
  budget_mutate($budgetId, 'expenses.json', ['expenses' => []], function ($json) use ($id, &$removed) {
    $keep = [];
    foreach (($json['expenses'] ?? []) as $e) {
      if (($e['id'] ?? null) === $id) { $removed = $e; continue; }
      $keep[] = $e;
    }
    $json['expenses'] = $keep;
    if ($removed !== null) $json = budget_keep_n($json, $removed);
    return $json;
  });
  if ($removed === null) respond(404, ['error' => 'not_found']);
  if (preg_match(budget_receipt_re(), $removed['receiptFile'] ?? '')) {
    @unlink(budget_year_dir($budgetId) . '/receipts/' . $removed['receiptFile']);
  }
  respond(200, ['ok' => true]);
}

// Admin: edit a pending request. Category may change (no bilag assigned yet; the
// receipt stays pending/<id>.<ext> regardless). $body['budgetId'] (optional)
// picks which budget; defaults to the active budget. Since budget_submit no
// longer validates category, this is the one place that enforces it — the
// actual reassignment step that clears an "orphaned" (deleted-category) request.
//
// Optional `stregBreakdown` ({[stregCategoryKey]: amount}): only meaningful
// when the (possibly just-changed) category is the Stregnskab one — see
// budget_streg_category_key(). Optional `subBreakdown` ({[subCategoryKey]:
// amount}): the same idea, generalized to any OTHER category that has its
// own admin-defined subcategories (categories.json), never both fields
// meaningful at once. Either way: if the client omits the field entirely,
// any existing breakdown is left untouched (so fixing e.g. just the phone
// number doesn't force a breakdown re-submit); if the category no longer
// matches that breakdown's own kind, the breakdown is dropped (meaningless
// there). Neither is required to sum to `amount` here — budget_approve is
// what actually enforces completeness, since an admin should be free to
// save partial progress before the request is ready to approve.
function budget_request_update($body) {
  $budgetId = budget_resolve_budget_id($body);
  $id       = $body['id'] ?? '';
  $category = $body['category'] ?? '';
  $amount   = $body['amount'] ?? null;
  $name     = $body['name'] ?? '';
  $phone    = $body['phone'] ?? '';
  $comment  = $body['comment'] ?? '';
  $breakdownIn = array_key_exists('stregBreakdown', $body) ? $body['stregBreakdown'] : null;
  $subBreakdownIn = array_key_exists('subBreakdown', $body) ? $body['subBreakdown'] : null;
  $categories = budget_load_categories($budgetId);
  $validExpenseKeys = array_column($categories['expense'] ?? [], 'key');
  if (!is_string($id) || $id === ''
      || !in_array($category, $validExpenseKeys, true)
      || !is_numeric($amount) || (float) $amount <= 0
      || !is_string($name) || trim($name) === ''
      || !is_string($phone) || trim($phone) === ''
      || !is_string($comment)) {
    respond(400, ['error' => 'invalid_shape']);
  }

  $cleanBreakdown = null;
  if ($category === budget_streg_category_key() && $breakdownIn !== null) {
    $stregDoc = budget_load($budgetId, 'streg.json', streg_default_doc());
    $stregKeys = array_column(streg_categories($stregDoc), 'key');
    $result = budget_validate_breakdown_sum($breakdownIn, $stregKeys, null);
    if ($result['errorCode'] !== null) respond(400, ['error' => 'invalid_shape']);
    $cleanBreakdown = $result['breakdown'];
  }

  $categoryDef = budget_expense_category_def($categories, $category);
  $categoryHasSubs = !empty($categoryDef['subcategories']);
  $cleanSubBreakdown = null;
  if ($categoryHasSubs && $subBreakdownIn !== null) {
    $subKeys = array_column($categoryDef['subcategories'], 'key');
    $result = budget_validate_breakdown_sum($subBreakdownIn, $subKeys, null);
    if ($result['errorCode'] !== null) respond(400, ['error' => 'invalid_shape']);
    $cleanSubBreakdown = $result['breakdown'];
  }

  $found = false;
  budget_mutate($budgetId, 'requests.json', ['requests' => []],
    function ($json) use ($id, $category, $amount, $name, $phone, $comment, $cleanBreakdown, $cleanSubBreakdown, $categoryHasSubs, &$found) {
      // Bind &$r to a real variable, not the ($json['requests'] ?? []) expression
      // — foreach-by-reference over a `??` result mutates a throwaway copy, so the
      // edit would silently not persist (handler still returns ok:true).
      $requests = $json['requests'] ?? [];
      foreach ($requests as &$r) {
        if (($r['id'] ?? null) === $id) {
          $r['category'] = $category;
          $r['amount']   = round((float) $amount, 2);
          $r['name']     = trim($name);
          $r['phone']    = trim($phone);
          $r['comment']  = trim($comment);
          if ($category !== budget_streg_category_key()) {
            unset($r['stregBreakdown']);
          } elseif ($cleanBreakdown !== null) {
            $r['stregBreakdown'] = $cleanBreakdown;
          }
          if (!$categoryHasSubs) {
            unset($r['subBreakdown']);
          } elseif ($cleanSubBreakdown !== null) {
            $r['subBreakdown'] = $cleanSubBreakdown;
          }
          $found = true;
          break;
        }
      }
      unset($r);
      $json['requests'] = $requests;
      return $json;
    });
  if (!$found) respond(404, ['error' => 'not_found']);
  respond(200, ['ok' => true]);
}

// Admin: split one pending request into two, for a single receipt that
// actually covers more than one expense (e.g. two categories on one
// grocery bill). The admin picks the new expense's own category and how
// much of the original amount belongs to it; that amount is subtracted
// from the original request (left otherwise untouched — same name/phone/
// comment) and a new request is appended for the split-off amount, with
// its own chosen category and a **copy** of the receipt file (a fresh
// file under pending/, so approving/rejecting either half never touches
// the other's file). $body['budgetId'] (optional) picks which budget;
// defaults to the active budget.
function budget_request_split($body) {
  $budgetId = budget_resolve_budget_id($body);
  $id       = $body['id'] ?? '';
  $category = $body['category'] ?? '';
  $amount   = $body['amount'] ?? null;
  $validExpenseKeys = array_column(budget_load_categories($budgetId)['expense'] ?? [], 'key');
  if (!is_string($id) || $id === ''
      || !in_array($category, $validExpenseKeys, true)
      || !is_numeric($amount) || (float) $amount <= 0) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $amount = round((float) $amount, 2);

  $receiptsDir = budget_receipts_dir($budgetId);
  $foundId = false;
  $success = false;
  $created = null;
  try {
    budget_mutate($budgetId, 'requests.json', ['requests' => []],
      function ($json) use ($id, $category, $amount, $receiptsDir, &$foundId, &$success, &$created) {
        $requests = $json['requests'] ?? [];
        $originalIndex = null;
        foreach ($requests as $i => $r) {
          if (($r['id'] ?? null) === $id) { $originalIndex = $i; break; }
        }
        if ($originalIndex === null) return $json;
        $foundId = true;
        $original = $requests[$originalIndex];
        // Must leave something behind on the original — otherwise this is
        // just a disguised category change, which budget_request_update
        // already covers.
        if ($amount >= (float) ($original['amount'] ?? 0)) return $json;
        $success = true;

        $requests[$originalIndex]['amount'] = round((float) $original['amount'] - $amount, 2);
        // A previously-saved stregBreakdown on the original can no longer sum
        // correctly against its new, smaller amount — clear it rather than
        // leave a stale value sitting there (budget_approve's own sum check
        // would catch it either way, but this avoids a confusing UI state).
        unset($requests[$originalIndex]['stregBreakdown']);

        $newId = dechex(time()) . bin2hex(random_bytes(4));
        $newReceiptFile = '';
        $oldPath = $receiptsDir . '/' . ($original['receiptFile'] ?? '');
        if (preg_match(budget_receipt_re(), $original['receiptFile'] ?? '') && is_file($oldPath)) {
          $ext = strtolower(pathinfo($original['receiptFile'], PATHINFO_EXTENSION));
          $candidate = 'pending/' . $newId . '.' . $ext;
          if (@copy($oldPath, $receiptsDir . '/' . $candidate)) $newReceiptFile = $candidate;
        }

        $duplicate = [
          'id'          => $newId,
          'category'    => $category,
          'amount'      => $amount,
          'name'        => $original['name'] ?? '',
          'phone'       => $original['phone'] ?? '',
          'comment'     => $original['comment'] ?? '',
          'receiptFile' => $newReceiptFile,
          'createdAt'   => date('c'),
        ];
        $created = $duplicate;
        $requests[] = $duplicate;
        $json['requests'] = $requests;
        return $json;
      });
  } catch (StoreError $e) {
    if (($created['receiptFile'] ?? '') !== '') @unlink($receiptsDir . '/' . $created['receiptFile']); // the copy
    throw $e;
  }
  if (!$foundId) respond(404, ['error' => 'not_found']);
  if (!$success) respond(400, ['error' => 'invalid_amount']);
  respond(200, ['ok' => true, 'request' => $created]);
}

// Admin: replace a budget's expense + income category lists in one atomic
// write — the save handler behind the "Rediger kategorier" modal. Deleting a
// category is simply omitting it from the payload; no server-side block on
// deleting an in-use one (the client warns first). $body['budgetId']
// (optional) picks which budget to edit; defaults to the active budget.
function budget_categories_save($body) {
  $budgetId = budget_resolve_budget_id($body);
  $expenseIn = $body['expense'] ?? null;
  $incomeIn  = $body['income'] ?? null;
  if (!is_array($expenseIn) || !is_array($incomeIn) || count($expenseIn) === 0 || count($incomeIn) === 0) {
    respond(400, ['error' => 'invalid_shape']);
  }

  $current = budget_load_categories($budgetId);
  $currentExpenseByKey = [];
  foreach (($current['expense'] ?? []) as $c) { $currentExpenseByKey[$c['key']] = $c; }
  $expensesLedger = budget_load($budgetId, 'expenses.json', ['expenses' => []])['expenses'] ?? [];

  // Sub-category keys share the SAME flat key namespace as top-level
  // category keys (seeded here, and kept up to date by budget_slugify_key's
  // own by-reference dedupe as new keys — top-level or sub — are minted
  // below) — this is what lets `planned`/`subBreakdown` look a key up
  // unambiguously without also carrying its parent key everywhere.
  $knownExpenseKeys = array_fill_keys(array_keys($currentExpenseByKey), true);
  foreach ($currentExpenseByKey as $c) {
    foreach (($c['subcategories'] ?? []) as $s) {
      if (isset($s['key'])) $knownExpenseKeys[$s['key']] = true;
    }
  }
  $usedExpenseKeys = [];
  $usedSubKeysGlobal = [];
  $usedAbbrevsLower = [];
  $cleanExpense = [];
  foreach ($expenseIn as $item) {
    if (!is_array($item)
        || !isset($item['label']) || !is_string($item['label']) || trim($item['label']) === '' || mb_strlen(trim($item['label'])) > 60
        || !isset($item['abbrev']) || !is_string($item['abbrev']) || !preg_match('/^[A-Za-z0-9_]{1,20}$/', $item['abbrev'])) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $label = trim($item['label']);
    $abbrev = $item['abbrev'];
    $keyIn = (isset($item['key']) && is_string($item['key']) && $item['key'] !== '') ? $item['key'] : null;

    if ($keyIn !== null) {
      // A client-supplied key must already exist in this year's stored
      // list — a stale key means a concurrent edit happened elsewhere;
      // reject the whole save rather than silently inventing a row under
      // an untrusted key.
      if (!isset($currentExpenseByKey[$keyIn])) respond(409, ['error' => 'stale_categories']);
      $key = $keyIn;
      $storedAbbrev = $currentExpenseByKey[$keyIn]['abbrev'] ?? $keyIn;
      if ($storedAbbrev !== $abbrev) {
        foreach ($expensesLedger as $e) {
          if (($e['category'] ?? null) === $keyIn && empty($e['deleted'])) {
            respond(409, ['error' => 'abbrev_locked', 'category' => $keyIn]);
          }
        }
      }
    } else {
      $key = budget_slugify_key($label, $knownExpenseKeys);
    }
    if (isset($usedExpenseKeys[$key])) respond(400, ['error' => 'duplicate_category']);
    $usedExpenseKeys[$key] = true;
    // Abbrev uniqueness (case-insensitive) is a hard requirement, not
    // polish: budget_next_n() numbers per category KEY, but the receipt
    // filename is "<abbrev>_<n>" — two keys sharing an abbrev would each
    // restart their own n sequence while writing into the same filename
    // space, silently overwriting one category's receipt with another's.
    $abbrevLower = strtolower($abbrev);
    if (isset($usedAbbrevsLower[$abbrevLower])) respond(400, ['error' => 'duplicate_abbrev']);
    $usedAbbrevsLower[$abbrevLower] = true;

    // Sub-categories: a plain {key?, label} list, no abbrev — bilag
    // numbering/receipt filenames stay keyed on the parent only. The
    // protected Stregnskab category can never carry any (it already has
    // its own separate drink-type breakdown via streg.json).
    $subIn = isset($item['subcategories']) && is_array($item['subcategories']) ? $item['subcategories'] : [];
    if ($key === budget_streg_category_key() && !empty($subIn)) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $currentSubByKey = ($keyIn !== null) ? array_column($currentExpenseByKey[$keyIn]['subcategories'] ?? [], null, 'key') : [];
    $cleanSub = [];
    foreach ($subIn as $s) {
      if (!is_array($s) || !isset($s['label']) || !is_string($s['label'])
          || trim($s['label']) === '' || mb_strlen(trim($s['label'])) > 60) {
        respond(400, ['error' => 'invalid_shape']);
      }
      $sLabel = trim($s['label']);
      $sKeyIn = (isset($s['key']) && is_string($s['key']) && $s['key'] !== '') ? $s['key'] : null;
      if ($sKeyIn !== null) {
        // Must already exist under THIS SAME parent — a sub-key that
        // exists under a different parent (impossible in steady state
        // since sub-keys are globally unique, but a stale/adversarial
        // payload could still name one) is rejected the same way.
        if (!isset($currentSubByKey[$sKeyIn])) respond(409, ['error' => 'stale_categories']);
        $sKey = $sKeyIn;
      } else {
        $sKey = budget_slugify_key($sLabel, $knownExpenseKeys);
      }
      if (isset($usedSubKeysGlobal[$sKey]) || isset($usedExpenseKeys[$sKey])) respond(400, ['error' => 'duplicate_category']);
      $usedSubKeysGlobal[$sKey] = true;
      $cleanSub[] = ['key' => $sKey, 'label' => $sLabel];
    }

    $cleanExpense[] = ['key' => $key, 'label' => $label, 'abbrev' => $abbrev, 'subcategories' => $cleanSub];
  }

  // "Stregnskab" is a structural join point with stregregnskab's own
  // approval-gated Indkøb derivation (see budget_streg_category_key) — it
  // can be renamed like any other category, but never omitted/deleted.
  if (isset($currentExpenseByKey[budget_streg_category_key()]) && !isset($usedExpenseKeys[budget_streg_category_key()])) {
    respond(409, ['error' => 'category_protected', 'category' => budget_streg_category_key()]);
  }

  $currentIncomeByKey = [];
  foreach (($current['income'] ?? []) as $c) { $currentIncomeByKey[$c['key']] = $c; }
  $knownIncomeKeys = array_fill_keys(array_keys($currentIncomeByKey), true);
  $usedIncomeKeys = [];
  $cleanIncome = [];
  foreach ($incomeIn as $item) {
    if (!is_array($item) || !isset($item['label']) || !is_string($item['label'])
        || trim($item['label']) === '' || mb_strlen(trim($item['label'])) > 60) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $label = trim($item['label']);
    $keyIn = (isset($item['key']) && is_string($item['key']) && $item['key'] !== '') ? $item['key'] : null;
    if ($keyIn !== null) {
      if (!isset($currentIncomeByKey[$keyIn])) respond(409, ['error' => 'stale_categories']);
      $key = $keyIn;
    } else {
      $key = budget_slugify_key($label, $knownIncomeKeys);
    }
    if (isset($usedIncomeKeys[$key])) respond(400, ['error' => 'duplicate_category']);
    $usedIncomeKeys[$key] = true;
    $cleanIncome[] = ['key' => $key, 'label' => $label];
  }

  $result = budget_mutate($budgetId, 'categories.json', budget_default_categories(),
    function ($json) use ($cleanExpense, $cleanIncome) {
      return ['expense' => $cleanExpense, 'income' => $cleanIncome];
    });
  respond(200, ['ok' => true, 'categories' => $result]);
}

// Finds the existing budget "closest in time" to $targetYear — smallest
// |year diff|, ties broken by the most recently created — so seeding a new
// budget always draws from the most relevant prior budget regardless of
// which one (if any) is currently active. Returns null when $years is empty.
function budget_find_closest_year_entry($years, $targetYear) {
  $best = null;
  $bestDiff = null;
  foreach ($years as $y) {
    $diff = abs((int)($y['year'] ?? 0) - $targetYear);
    if ($best === null || $diff < $bestDiff
        || ($diff === $bestDiff && ($y['createdAt'] ?? '') > ($best['createdAt'] ?? ''))) {
      $best = $y;
      $bestDiff = $diff;
    }
  }
  return $best;
}

// Admin: create a new, empty budget — seeds its `planned` amounts and its
// categories.json as a copy of the existing budget *closest in time* to the
// new one's year (a deliberate starting point so the admin doesn't retype
// every category/amount from scratch; falls back to
// budget_default_categories() if there's no existing budget yet, i.e. true
// first-ever bootstrap), leaves income/expenses/requests empty, and appends
// it to years.json under a freshly-generated budgetId. Does NOT change
// which budget is active — call budget_set_active_year separately to
// actually route new revyst submissions into it (so "Start nyt budgetår" in
// the client is just these two calls in sequence). `year` no longer needs
// to be unique — multiple budgets can share a calendar year (e.g. a regular
// run and a jubilee edition), each in its own budgetId-keyed directory —
// but `label` does, so the two stay distinguishable everywhere they're
// shown by label alone (the year switcher, "Aktivt budget", the page title).
function budget_create_year($body) {
  $year = $body['year'] ?? null;
  $label = $body['label'] ?? '';
  if (!is_int($year) || $year < 2000 || $year > 2100
      || !is_string($label) || trim($label) === '') {
    respond(400, ['error' => 'invalid_shape']);
  }
  $label = trim($label);
  $years = budget_load_years();
  foreach (($years['years'] ?? []) as $y) {
    if (mb_strtolower($y['label'] ?? '') === mb_strtolower($label)) {
      respond(409, ['error' => 'label_exists']);
    }
  }
  $knownIds = [];
  foreach (($years['years'] ?? []) as $y) { $knownIds[$y['budgetId'] ?? ''] = true; }
  $budgetId = budget_slugify_budget_id($year, $label, $knownIds);

  $sourceEntry = budget_find_closest_year_entry($years['years'] ?? [], $year);
  $sourceBudgetId = $sourceEntry['budgetId'] ?? null;
  $hasSource = is_string($sourceBudgetId) && $sourceBudgetId !== '';
  $seedPlanned = $hasSource
    ? (budget_load($sourceBudgetId, 'budget.json', ['planned' => []])['planned'] ?? [])
    : [];
  if (empty($seedPlanned)) $seedPlanned = new stdClass();
  $seedCategories = $hasSource ? budget_load_categories($sourceBudgetId) : budget_default_categories();

  budget_mutate($budgetId, 'budget.json', ['planned' => new stdClass(), 'income' => [], 'updatedAt' => null],
    function ($json) use ($seedPlanned) {
      $json['planned'] = $seedPlanned;
      $json['income'] = [];
      $json['updatedAt'] = date('c');
      return $json;
    });
  budget_mutate($budgetId, 'requests.json', ['requests' => []], function ($json) { return ['requests' => []]; });
  budget_mutate($budgetId, 'expenses.json', ['expenses' => []], function ($json) { return ['expenses' => []]; });
  budget_mutate($budgetId, 'categories.json', budget_default_categories(), function ($json) use ($seedCategories) {
    return $seedCategories;
  });
  budget_mutate(null, 'years.json', ['activeBudgetId' => null, 'years' => []], function ($json) use ($budgetId, $year, $label) {
    $json = budget_normalize_years_shape($json);
    $json['years'][] = ['budgetId' => $budgetId, 'year' => $year, 'label' => $label, 'createdAt' => date('c')];
    return $json;
  });
  respond(200, ['ok' => true, 'budgetId' => $budgetId, 'year' => $year]);
}

// Admin: flip which budget new revyst submissions/receipts land in. Works
// equally for a brand-new budget (right after budget_create_year) or for
// re-activating an already-existing past one (e.g. correcting a mistaken
// switch) — it never creates anything itself. `budgetId: null` is also
// accepted, deliberately (the "Intet valgt" option in the Skift-modal's
// dropdown) — it blocks revyst submissions (budget_submit/
// budget_active_categories both require a real active budget) without
// deleting anything; every budget, including whichever was last active,
// stays fully browsable via budget_read's explicit-budgetId path.
function budget_set_active_year($body) {
  if (!array_key_exists('budgetId', $body)) respond(400, ['error' => 'invalid_shape']);
  $budgetId = $body['budgetId'];
  if ($budgetId !== null) {
    if (!is_string($budgetId)) respond(400, ['error' => 'invalid_shape']);
    $years = budget_load_years();
    if (!budget_valid_budget_id($budgetId, $years)) respond(400, ['error' => 'unknown_year']);
  }
  budget_mutate(null, 'years.json', ['activeBudgetId' => null, 'years' => []], function ($json) use ($budgetId) {
    $json = budget_normalize_years_shape($json);
    $json['activeBudgetId'] = $budgetId;
    return $json;
  });
  respond(200, ['ok' => true, 'activeBudgetId' => $budgetId]);
}

// Recursively removes a directory and everything in it. No built-in PHP
// equivalent of `rm -rf` — used only by budget_delete_year, and only ever on
// a path built from budget_year_dir($budgetId) with an already-validated
// $budgetId (never a client-supplied path), same "server builds the path"
// posture as the rest of this file's filesystem writes.
function budget_rrmdir($dir) {
  if (!is_dir($dir)) return;
  foreach (scandir($dir) as $item) {
    if ($item === '.' || $item === '..') continue;
    $path = $dir . '/' . $item;
    if (is_dir($path)) budget_rrmdir($path);
    else @unlink($path);
  }
  @rmdir($dir);
}

// Admin: permanently deletes an entire budget — its directory
// (budget.json/requests.json/expenses.json/receipts/, including every
// receipt photo) and its years.json entry. Cannot be undone; the client is
// expected to have already confirmed this explicitly (twice, per the UI) —
// nothing here asks again. If the deleted budget was active, activeBudgetId
// is cleared (never left pointing at a directory that no longer exists) —
// which puts the page back in its "no active budget" state until a new or
// existing budget is activated (though every other budget, if any remain,
// stays fully browsable regardless — see budget_read).
function budget_delete_year($body) {
  $budgetId = $body['budgetId'] ?? null;
  if (!is_string($budgetId) || $budgetId === '') respond(400, ['error' => 'invalid_shape']);
  $years = budget_load_years();
  if (!budget_valid_budget_id($budgetId, $years)) respond(404, ['error' => 'not_found']);

  budget_rrmdir(budget_year_dir($budgetId));

  $wasActive = ($years['activeBudgetId'] ?? null) === $budgetId;
  budget_mutate(null, 'years.json', ['activeBudgetId' => null, 'years' => []], function ($json) use ($budgetId, $wasActive) {
    $json = budget_normalize_years_shape($json);
    $json['years'] = array_values(array_filter($json['years'] ?? [], function ($y) use ($budgetId) {
      return ($y['budgetId'] ?? null) !== $budgetId;
    }));
    if ($wasActive) $json['activeBudgetId'] = null;
    return $json;
  });
  respond(200, ['ok' => true]);
}

// Admin: renames/relabels an existing budget — a pure years.json metadata
// update now: budgetId is the stable storage key, fully decoupled from
// year/label (see budget_slugify_budget_id), so unlike before this
// multi-budgets-per-year feature, changing the year number or label never
// needs a directory rename — every existing request/expense/receipt is
// completely unaffected. `label` must still be unique across every budget
// (year no longer needs to be — see budget_create_year), checked against
// every OTHER entry.
function budget_rename_year($body) {
  $budgetId = $body['budgetId'] ?? null;
  $year = $body['year'] ?? null;
  $label = $body['label'] ?? '';
  if (!is_string($budgetId) || $budgetId === ''
      || !is_int($year) || $year < 2000 || $year > 2100
      || !is_string($label) || trim($label) === '') {
    respond(400, ['error' => 'invalid_shape']);
  }
  $label = trim($label);
  $years = budget_load_years();
  if (!budget_valid_budget_id($budgetId, $years)) respond(404, ['error' => 'not_found']);
  foreach (($years['years'] ?? []) as $y) {
    if (($y['budgetId'] ?? null) !== $budgetId && mb_strtolower($y['label'] ?? '') === mb_strtolower($label)) {
      respond(409, ['error' => 'label_exists']);
    }
  }

  budget_mutate(null, 'years.json', ['activeBudgetId' => null, 'years' => []],
    function ($json) use ($budgetId, $year, $label) {
      $json = budget_normalize_years_shape($json);
      $list = $json['years'];
      foreach ($list as &$y) {
        if (($y['budgetId'] ?? null) === $budgetId) {
          $y['year'] = $year;
          $y['label'] = $label;
        }
      }
      unset($y);
      $json['years'] = $list;
      return $json;
    });
  respond(200, ['ok' => true, 'budgetId' => $budgetId, 'year' => $year]);
}

// ── Stregregnskab (bar tally accounting) — lives inside Budget's own
// per-budget storage, not a separate datastore: one names × drink-category
// grid per budget year, `streg.json` sibling to budget.json/requests.json/
// expenses.json under budget_year_dir($budgetId), read/written via the
// already-generic budget_load()/budget_mutate() above. Every action here
// resolves $budgetId via budget_resolve_budget_id($body) exactly like every
// other admin budget action, so switching "Viser budget for" also switches
// which year's stregregnskab is shown.
//
// "Indkøb" (per-category purchase total), STREGPRIS PR STYK (price per
// tally), and each row's Betaling are all derived client-side only — never
// stored here. Indkøb sums approved Stregnskab-category expenses' own
// stregBreakdown (see budget_approve above and stregComputeIndkobByKey in
// budget.js); the other two divide/multiply that against `rows[].counts`.
// A category is only ever added/removed, never renamed in place (same
// posture as Fællesspisning's day columns); deleting one leaves any row's
// existing counts[key] alone server-side, the client just stops rendering
// that column. Seeded with the three drink categories every year starts
// with in practice (Øl/Cider/Soda) — a brand-new stregregnskab isn't
// useful with an empty column list, and the admin can rename/reorder/
// remove/add from there via the Pris pr. streg card same as any other.
function streg_default_doc() {
  return [
    'categories' => [
      ['key' => 'ol', 'label' => 'Øl'],
      ['key' => 'cider', 'label' => 'Cider'],
      ['key' => 'soda', 'label' => 'Soda'],
    ],
    'rows' => [], 'connection' => null, 'updatedAt' => null,
  ];
}

function streg_categories($doc) {
  return (isset($doc['categories']) && is_array($doc['categories'])) ? $doc['categories'] : [];
}

// rowId/categoryId-agnostic hex id, same generator as every other feature
// (forms_id()/faelles_id()).
function streg_valid_id($id) {
  return is_string($id) && $id !== '' && preg_match('/^[0-9a-f]+$/', $id) === 1;
}

function streg_id() {
  return dechex(time()) . bin2hex(random_bytes(4));
}

function streg_read($body) {
  $budgetId = budget_resolve_budget_id($body);
  $doc = budget_load($budgetId, 'streg.json', streg_default_doc());
  $doc = streg_maybe_sync($budgetId, $doc);
  respond(200, [
    'ok'         => true,
    'budgetId'   => $budgetId,
    'categories' => streg_categories($doc),
    'rows'       => $doc['rows'] ?? [],
    'connection' => $doc['connection'] ?? null,
    'mad'        => $doc['mad'] ?? null, // food shares saved by faelles_archive
    'updatedAt'  => $doc['updatedAt'] ?? null,
  ]);
}

// Admin: replaces the whole rows list (navn + counts + paid per row) in one
// atomic write — the save handler behind the stregregnskab grid's own
// Nulstil/Gem bar (mirrors streg_save_categories's shape/validation almost
// exactly, and the same "send the full next array" convention used
// throughout this file). A client-supplied `id` that still matches a
// currently-existing row keeps that row's identity — `createdAt` and, most
// importantly, `source` (a row synced in from a connected Formularer form
// keeps that link, so a later sync still recognizes it as already
// present) are carried over from the current doc; `navn`/`counts`/`paid`
// always reflect exactly what the client sent. An omitted or stale `id`
// mints a fresh one via streg_id(). Any row currently on file whose id
// isn't present in the payload is simply dropped — "Nulstil" (clear the
// whole sheet) is just this same action called with an empty `rows` array.
function streg_save_rows($body) {
  $budgetId = budget_resolve_budget_id($body);
  $rowsIn = $body['rows'] ?? null;
  if (!is_array($rowsIn)) respond(400, ['error' => 'invalid_shape']);
  foreach ($rowsIn as $item) {
    if (!is_array($item)
        || !isset($item['navn']) || !is_string($item['navn']) || trim($item['navn']) === '' || mb_strlen(trim($item['navn'])) > 120
        || !isset($item['counts']) || !is_array($item['counts'])) {
      respond(400, ['error' => 'invalid_shape']);
    }
    foreach ($item['counts'] as $k => $v) {
      if (!is_string($k) || $k === '' || !is_numeric($v) || (float) $v < 0) {
        respond(400, ['error' => 'invalid_shape']);
      }
    }
  }

  $doc = budget_mutate($budgetId, 'streg.json', streg_default_doc(),
    function ($json) use ($rowsIn) {
      $knownKeys = array_column(streg_categories($json), 'key');
      $currentById = [];
      foreach (($json['rows'] ?? []) as $row) { $currentById[$row['id']] = $row; }
      $now = date('c');
      $nextRows = [];
      foreach ($rowsIn as $item) {
        $counts = [];
        foreach ($item['counts'] as $k => $v) {
          if (in_array($k, $knownKeys, true)) $counts[$k] = (int) round((float) $v);
        }
        $idIn = (isset($item['id']) && is_string($item['id']) && streg_valid_id($item['id'])) ? $item['id'] : null;
        $existing = ($idIn !== null && isset($currentById[$idIn])) ? $currentById[$idIn] : null;
        $paid = !empty($item['paid']);
        if ($existing) {
          $row = [
            'id' => $existing['id'], 'navn' => trim($item['navn']), 'counts' => $counts, 'paid' => $paid,
            'createdAt' => $existing['createdAt'] ?? $now, 'updatedAt' => $now,
          ];
          if (isset($existing['source'])) $row['source'] = $existing['source'];
          $nextRows[] = $row;
        } else {
          $nextRows[] = ['id' => streg_id(), 'navn' => trim($item['navn']), 'counts' => $counts, 'paid' => $paid, 'createdAt' => $now, 'updatedAt' => $now];
        }
      }
      $json['rows'] = $nextRows;
      $json['updatedAt'] = $now;
      return $json;
    });
  respond(200, ['ok' => true, 'rows' => $doc['rows'], 'updatedAt' => $doc['updatedAt']]);
}

// Admin: the grid's auto-save — create (no rowId) or patch (rowId given)
// one row, so two admins editing different rows (or different cells of
// the same row) never overwrite each other. Only the fields actually sent
// change: `navn` and `paid` replace, `counts` merges per category key (0
// removes the key). A new row needs a non-empty `navn`. Unknown category
// keys are dropped, like streg_save_rows. Mirrors faelles_upsert_row.
function streg_upsert_row($body) {
  $budgetId = budget_resolve_budget_id($body);
  $rowId = $body['rowId'] ?? null;
  if ($rowId !== null && !streg_valid_id($rowId)) respond(400, ['error' => 'invalid_shape']);
  $navn = null;
  if (array_key_exists('navn', $body)) {
    if (!is_string($body['navn']) || trim($body['navn']) === '' || mb_strlen(trim($body['navn'])) > 120) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $navn = trim($body['navn']);
  }
  if ($rowId === null && $navn === null) respond(400, ['error' => 'invalid_shape']);
  $countsIn = $body['counts'] ?? [];
  if (!is_array($countsIn)) respond(400, ['error' => 'invalid_shape']);
  foreach ($countsIn as $k => $v) {
    if (!is_string($k) || $k === '' || !is_numeric($v) || (float) $v < 0) respond(400, ['error' => 'invalid_shape']);
  }
  $paid = array_key_exists('paid', $body) ? !empty($body['paid']) : null;

  $savedRow = null;
  $doc = budget_mutate($budgetId, 'streg.json', streg_default_doc(),
    function ($json) use ($rowId, $navn, $countsIn, $paid, &$savedRow) {
      $knownKeys = array_column(streg_categories($json), 'key');
      $now = date('c');
      $applyCounts = function ($counts) use ($countsIn, $knownKeys) {
        $counts = is_array($counts) ? $counts : [];
        foreach ($countsIn as $k => $v) {
          if (!in_array($k, $knownKeys, true)) continue;
          $n = (int) round((float) $v);
          if ($n > 0) $counts[$k] = $n;
          else unset($counts[$k]);
        }
        return $counts;
      };
      if (!isset($json['rows']) || !is_array($json['rows'])) $json['rows'] = [];
      if ($rowId !== null) {
        $found = false;
        foreach ($json['rows'] as &$row) {
          if ($row['id'] !== $rowId) continue;
          if ($navn !== null) $row['navn'] = $navn;
          if ($paid !== null) $row['paid'] = $paid;
          $row['counts'] = $applyCounts($row['counts'] ?? []);
          $row['updatedAt'] = $now;
          $savedRow = $row;
          $found = true;
          break;
        }
        unset($row);
        if (!$found) respond(404, ['error' => 'not_found']);
      } else {
        $savedRow = [
          'id' => streg_id(), 'navn' => $navn, 'counts' => $applyCounts([]), 'paid' => (bool) $paid,
          'createdAt' => $now, 'updatedAt' => $now,
        ];
        $json['rows'][] = $savedRow;
      }
      $json['updatedAt'] = $now;
      return $json;
    });
  respond(200, ['ok' => true, 'row' => $savedRow, 'updatedAt' => $doc['updatedAt']]);
}

// Admin: removes one row. Idempotent — two admins deleting the same row
// is not an error.
function streg_delete_row($body) {
  $budgetId = budget_resolve_budget_id($body);
  $rowId = $body['rowId'] ?? '';
  if (!streg_valid_id($rowId)) respond(400, ['error' => 'invalid_shape']);
  budget_mutate($budgetId, 'streg.json', streg_default_doc(), function ($json) use ($rowId) {
    $json['rows'] = array_values(array_filter($json['rows'] ?? [], function ($r) use ($rowId) {
      return ($r['id'] ?? null) !== $rowId;
    }));
    $json['updatedAt'] = date('c');
    return $json;
  });
  respond(200, ['ok' => true]);
}

// Admin: replaces the whole category list (key/label) in one atomic write,
// order preserved exactly as given — the save handler behind the Pris pr.
// streg card's own Gem button (mirrors budget_categories_save's shape/
// validation almost exactly, simplified: no abbrev/paid-expense-lock
// concept here, since a streg category never gates a filename the way a
// budget category's abbrev does). A client-supplied key must already exist
// in this budget's current list — a stale key means a concurrent edit
// happened elsewhere; reject the whole save rather than silently inventing
// a row under an untrusted key, same as budget_categories_save. Omitting
// `key` creates a new category, slugified via budget_slugify_key() (never
// client-chosen). Reordering is simply sending the array in the new order —
// the array order IS the display order, both here and in the stregregnskab
// grid's own columns. Deleting a category is simply omitting it from the
// payload; any row's counts[key] for it are left alone server-side (same
// "don't cross-validate against a removed column" posture as
// Fællesspisning's day deletion) — the client just stops rendering it.
//
// No `price` field any more — "Indkøb" is derived client-side from approved
// Stregnskab-category expenses' own stregBreakdown (see
// stregComputeIndkobByKey in budget.js and budget_approve above), never
// hand-typed or stored here.
function streg_save_categories($body) {
  $budgetId = budget_resolve_budget_id($body);
  $categoriesIn = $body['categories'] ?? null;
  if (!is_array($categoriesIn) || count($categoriesIn) === 0) {
    respond(400, ['error' => 'invalid_shape']);
  }

  $current = budget_load($budgetId, 'streg.json', streg_default_doc());
  $currentByKey = [];
  foreach (streg_categories($current) as $c) { $currentByKey[$c['key']] = $c; }
  $knownKeys = array_fill_keys(array_keys($currentByKey), true);

  $usedKeys = [];
  $cleanCategories = [];
  foreach ($categoriesIn as $item) {
    if (!is_array($item)
        || !isset($item['label']) || !is_string($item['label']) || trim($item['label']) === '' || mb_strlen(trim($item['label'])) > 60) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $label = trim($item['label']);
    $keyIn = (isset($item['key']) && is_string($item['key']) && $item['key'] !== '') ? $item['key'] : null;
    if ($keyIn !== null) {
      if (!isset($currentByKey[$keyIn])) respond(409, ['error' => 'stale_categories']);
      $key = $keyIn;
    } else {
      $key = budget_slugify_key($label, $knownKeys);
    }
    if (isset($usedKeys[$key])) respond(400, ['error' => 'duplicate_category']);
    $usedKeys[$key] = true;
    $cleanCategories[] = ['key' => $key, 'label' => $label];
  }

  $doc = budget_mutate($budgetId, 'streg.json', streg_default_doc(),
    function ($json) use ($cleanCategories) {
      $json['categories'] = $cleanCategories;
      $json['updatedAt'] = date('c');
      return $json;
    });
  respond(200, ['ok' => true, 'categories' => $doc['categories'], 'updatedAt' => $doc['updatedAt']]);
}

// `formId: null` means "disconnect". Only a Navn-field mapping exists here
// (unlike Fællesspisning's Navn+Madforbehold pair) — tally counts have no
// form-field equivalent, they're always typed in directly at the bar.
function streg_validate_connection($body) {
  $formId = array_key_exists('formId', $body) ? $body['formId'] : null;
  if ($formId === null) return ['disconnect' => true];
  if (!is_string($formId) || !forms_valid_id($formId)) return null;
  $navnFieldId = $body['navnFieldId'] ?? '';
  if (!is_string($navnFieldId) || $navnFieldId === '' || mb_strlen($navnFieldId) > 80) return null;
  $formTitle = $body['formTitle'] ?? '';
  if (!is_string($formTitle)) $formTitle = '';
  return ['disconnect' => false, 'connection' => [
    'formId' => $formId,
    'navnFieldId' => $navnFieldId,
    'formTitle' => mb_substr(trim($formTitle), 0, 200),
    'syncedCount' => 0,
  ]];
}

// Pulls every response from the connected form and upserts it into rows by
// `source.responseId`, exactly mirroring faelles_sync_connection() — except
// only `navn` is ever written; an existing synced row's `counts` are left
// untouched on re-sync (the tally counts are this feature's own data, the
// form is only ever the source of truth for who's on the list). Reuses
// Forms' own storage (forms_form_dir) and its generic answer-to-string
// helper (faelles_forms_answer_to_text, despite the name a plain Forms-
// value stringifier, not Fællesspisning-specific) directly — this is one
// PHP file, not a per-page-loaded JS file, so there's no duplication
// convention to honour here.
function streg_sync_connection($budgetId, $connection) {
  return budget_mutate($budgetId, 'streg.json', streg_default_doc(), function ($doc) use ($connection) {
    $formId = $connection['formId'] ?? '';
    if (!forms_valid_id($formId)) return $doc;
    $navnFieldId = $connection['navnFieldId'] ?? '';
    $responsesDoc = forms_load(forms_form_dir($formId) . '/responses.json', ['responses' => []]);
    $responses = is_array($responsesDoc['responses'] ?? null) ? $responsesDoc['responses'] : [];

    $doc['rows'] = $doc['rows'] ?? [];
    $bySource = [];
    foreach ($doc['rows'] as $idx => $row) {
      if (isset($row['source']['formId'], $row['source']['responseId']) && $row['source']['formId'] === $formId) {
        $bySource[$row['source']['responseId']] = $idx;
      }
    }

    $now = date('c');
    foreach ($responses as $resp) {
      $rid = $resp['id'] ?? null;
      if (!is_string($rid) || $rid === '') continue;
      $answers = is_array($resp['answers'] ?? null) ? $resp['answers'] : [];
      $navn = trim(faelles_forms_answer_to_text($answers[$navnFieldId] ?? null));
      if ($navn === '') continue; // nothing meaningful to sync for this response
      if (isset($bySource[$rid])) {
        $idx = $bySource[$rid];
        if ($doc['rows'][$idx]['navn'] !== $navn) {
          $doc['rows'][$idx]['navn'] = $navn;
          $doc['rows'][$idx]['updatedAt'] = $now;
        }
      } else {
        $doc['rows'][] = [
          'id' => streg_id(),
          'navn' => $navn,
          'counts' => [],
          'source' => ['formId' => $formId, 'responseId' => $rid],
          'createdAt' => $now,
          'updatedAt' => $now,
        ];
      }
    }

    $connection['syncedCount'] = count($responses);
    $doc['connection'] = $connection;
    $doc['updatedAt'] = $now;
    return $doc;
  });
}

// Cheap pre-check (no lock) so an ordinary streg_read doesn't pay for a
// locked write when there's nothing new to sync — mirrors
// faelles_maybe_sync exactly.
function streg_maybe_sync($budgetId, $doc) {
  $connection = $doc['connection'] ?? null;
  if (!is_array($connection) || !forms_valid_id($connection['formId'] ?? '')) return $doc;
  try {
    $responsesDoc = forms_load(forms_form_dir($connection['formId']) . '/responses.json', ['responses' => []]);
    $respCount = count(is_array($responsesDoc['responses'] ?? null) ? $responsesDoc['responses'] : []);
    $syncedCount = is_int($connection['syncedCount'] ?? null) ? $connection['syncedCount'] : -1;
    if ($respCount === $syncedCount) return $doc;
    return streg_sync_connection($budgetId, $connection);
  } catch (StoreError $e) {
    return $doc; // the form's answers can't be read, or the sheet not saved: show it as it is
  }
}

// Connecting immediately runs streg_sync_connection() so existing responses
// land right away, not just on the next streg_read. Disconnecting only
// clears `connection` — rows already synced in stay.
function streg_save_connection($body) {
  $budgetId = budget_resolve_budget_id($body);
  $clean = streg_validate_connection($body);
  if ($clean === null) respond(400, ['error' => 'invalid_shape']);

  if (!empty($clean['disconnect'])) {
    $doc = budget_mutate($budgetId, 'streg.json', streg_default_doc(), function ($json) {
      $json['connection'] = null;
      $json['updatedAt'] = date('c');
      return $json;
    });
    respond(200, ['ok' => true, 'connection' => null, 'rows' => $doc['rows'] ?? [], 'updatedAt' => $doc['updatedAt']]);
  }

  $doc = budget_mutate($budgetId, 'streg.json', streg_default_doc(), function ($json) use ($clean) {
    $json['connection'] = $clean['connection'];
    $json['updatedAt'] = date('c');
    return $json;
  });
  $doc = streg_sync_connection($budgetId, $doc['connection']);
  respond(200, ['ok' => true, 'connection' => $doc['connection'], 'rows' => $doc['rows'] ?? [], 'updatedAt' => $doc['updatedAt']]);
}

// ── Forms datastore (private store, same posture as Budget) ──
// Self-hosted replacement for the Google Forms coordinators build every
// year (cast/crew sign-up, rehearsal availability, ...). Definitions,
// reusable templates, and submitted responses all live under
// FORMS_DATA_DIR — never the public repo, since responses may carry names/
// phone numbers. Unlike Budget, there is no "active year" to resolve: any
// number of forms can be open at once, and every call targets one specific
// formId the client already has, so there's no per-year directory/manifest
// here — each form is just its own subdirectory keyed by a stable formId.
// See CLAUDE.md's Budget section / the forms feature plan for the full
// rationale (co-located private store, boss-level management, flat
// per-form layout).

function forms_dir() {
  if (!defined('FORMS_DATA_DIR') || !is_string(FORMS_DATA_DIR) || FORMS_DATA_DIR === '') {
    respond(500, ['error' => 'forms_not_configured']);
  }
  return rtrim(FORMS_DATA_DIR, '/');
}

function forms_ensure_dir($dir) {
  if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
    respond(500, ['error' => 'forms_storage_unavailable']);
  }
}

// formId/templateId are always server-generated hex strings (see
// forms_id()) and are used directly to build filesystem paths — validated
// strictly here (never trusted raw from a client) to rule out path
// traversal. Unlike Budget's budgetId, forms has no years.json-style
// manifest to cross-check an id against, so this regex is the only guard.
function forms_valid_id($id) {
  return is_string($id) && $id !== '' && preg_match('/^[0-9a-f]+$/', $id) === 1;
}

function forms_form_dir($formId) {
  return forms_dir() . '/forms/' . $formId;
}

function forms_templates_path() {
  return forms_dir() . '/templates.json';
}

// Read-only load of one JSON file; returns $default if missing.
function forms_load($path, $default) {
  return json_store_load($path, $default);
}

// Locked read-modify-write of one JSON file, structurally identical to
// budget_mutate() minus the per-budget directory indirection.
function forms_mutate($path, $default, $mutate) {
  forms_ensure_dir(dirname($path));
  return json_store_mutate($path, $default, $mutate, 'forms_storage_unavailable');
}

function forms_id() {
  return dechex(time()) . bin2hex(random_bytes(4));
}

// Every form directory under forms_dir()/forms — filters out anything that
// doesn't look like a real, server-generated form (defensive against stray
// files on the host), same spirit as forms_valid_id().
function forms_all_form_ids() {
  $dir = forms_dir() . '/forms';
  if (!is_dir($dir)) return [];
  $ids = [];
  foreach (scandir($dir) as $item) {
    if ($item === '.' || $item === '..') continue;
    if (!forms_valid_id($item)) continue;
    if (is_file($dir . '/' . $item . '/definition.json')) $ids[] = $item;
  }
  return $ids;
}

function forms_valid_field_type($type) {
  return in_array($type, ['text', 'textarea', 'select', 'checkboxes', 'yesno',
    'scale', 'grid_single', 'grid_multi'], true);
}

// Validates a manual {value,label} option list (select/checkboxes' manual
// source, and grid columns which are always manual) — returns the clean
// list, or null if empty/malformed. The client always keeps value===label
// (there's no separate machine-value input any more), but this only
// enforces shape, not that equality, since nothing downstream depends on it.
function forms_validate_options($optionsIn) {
  $options = is_array($optionsIn) ? $optionsIn : [];
  $clean = [];
  foreach ($options as $o) {
    if (!is_array($o)) return null;
    $value = $o['value'] ?? '';
    $label = $o['label'] ?? '';
    if (!is_string($value) || $value === '' || mb_strlen($value) > 200) return null;
    if (!is_string($label) || $label === '' || mb_strlen($label) > 200) return null;
    $clean[] = ['value' => $value, 'label' => $label];
  }
  return count($clean) > 0 ? $clean : null;
}

// Validates + returns a clean FieldSpec, or null on any violation. $seenIds
// (by reference) rejects a duplicate field id within the same form/template
// — response answers are keyed by field id, so a collision would silently
// merge two questions' answers together. It also doubles as the lookup a
// LATER field's dependsOn needs: every entry holds the earlier field's own
// clean spec (not just a bool), overwritten in below once this field's
// $clean is built, so "is this fieldId valid and does it come before me"
// falls out of the same map for free — a forward/self reference simply
// isn't in there yet when a later field tries to resolve it.
function forms_validate_field_spec($f, &$seenIds) {
  if (!is_array($f)) return null;
  $id = $f['id'] ?? '';
  $type = $f['type'] ?? '';
  $label = $f['label'] ?? '';
  if (!is_string($id) || $id === '' || mb_strlen($id) > 60 || isset($seenIds[$id])) return null;
  if (!forms_valid_field_type($type)) return null;
  if (!is_string($label) || trim($label) === '' || mb_strlen($label) > 200) return null;
  $seenIds[$id] = true; // placeholder — real spec patched in below, once $clean exists

  $clean = [
    'id' => $id,
    'type' => $type,
    'label' => trim($label),
    'required' => !empty($f['required']),
  ];

  if ($type === 'text' || $type === 'textarea') {
    $placeholder = $f['placeholder'] ?? '';
    if (!is_string($placeholder) || mb_strlen($placeholder) > 200) return null;
    $clean['placeholder'] = $placeholder;
  } else if ($type === 'select' || $type === 'checkboxes') {
    $source = $f['optionsSource'] ?? 'manual';
    if (!in_array($source, ['manual', 'scenes', 'rehearsals'], true)) return null;
    $clean['optionsSource'] = $source;
    if ($source === 'manual') {
      $cleanOptions = forms_validate_options($f['options'] ?? []);
      if ($cleanOptions === null) return null;
      $clean['options'] = $cleanOptions;
    } else {
      // scenes/rehearsals — resolved client-side from live SCENES_DATA/
      // CALENDAR_DATA at render time, never stored here (see the forms
      // feature plan). sourceFilter is opaque server-side, just shape-capped.
      $filter = $f['sourceFilter'] ?? null;
      $clean['sourceFilter'] = is_array($filter) ? $filter : null;
    }
  } else if ($type === 'scale') {
    $min = $f['scaleMin'] ?? null;
    $max = $f['scaleMax'] ?? null;
    if (!is_int($min) || !is_int($max) || $min < 0 || $max > 10 || $min >= $max) return null;
    $minLabel = $f['scaleMinLabel'] ?? '';
    $maxLabel = $f['scaleMaxLabel'] ?? '';
    if (!is_string($minLabel) || mb_strlen($minLabel) > 60) return null;
    if (!is_string($maxLabel) || mb_strlen($maxLabel) > 60) return null;
    $clean['scaleMin'] = $min;
    $clean['scaleMax'] = $max;
    $clean['scaleMinLabel'] = $minLabel;
    $clean['scaleMaxLabel'] = $maxLabel;
  } else if ($type === 'grid_single' || $type === 'grid_multi') {
    $rowsIn = is_array($f['rows'] ?? null) ? $f['rows'] : [];
    if (count($rowsIn) === 0) return null;
    $seenRowIds = [];
    $rows = [];
    foreach ($rowsIn as $r) {
      if (!is_array($r)) return null;
      $rid = $r['id'] ?? '';
      $rlabel = $r['label'] ?? '';
      if (!is_string($rid) || $rid === '' || mb_strlen($rid) > 60 || isset($seenRowIds[$rid])) return null;
      if (!is_string($rlabel) || trim($rlabel) === '' || mb_strlen($rlabel) > 200) return null;
      $seenRowIds[$rid] = true;
      $rows[] = ['id' => $rid, 'label' => trim($rlabel)];
    }
    $clean['rows'] = $rows;
    $cleanOptions = forms_validate_options($f['options'] ?? []);
    if ($cleanOptions === null) return null;
    $clean['options'] = $cleanOptions;
  }

  // Optional conditional-visibility rule: shows this field only when an
  // EARLIER field's answer is one of a fixed value set — see forms.js's
  // formsEarlierDependencyCandidates/formsDependencyMatches for the
  // client-side half, and forms_dependency_hidden below for how a hidden
  // field's own `required` gets exempted on submit.
  if (array_key_exists('dependsOn', $f) && $f['dependsOn'] !== null) {
    $dep = $f['dependsOn'];
    if (!is_array($dep)) return null;
    $depId = $dep['fieldId'] ?? '';
    $depValues = $dep['values'] ?? null;
    // Must already be in $seenIds — i.e. a real, earlier field (a forward
    // or self reference isn't in there yet) — and of a type whose answer
    // is a fixed, matchable token set (see FORMS_DEPENDENCY_CONTROL_TYPES
    // client-side; scenes/rehearsals-sourced select/checkboxes excluded
    // too, since their options only ever resolve live client-side — this
    // server has no stored list to validate dependsOn.values against).
    if (!is_string($depId) || !isset($seenIds[$depId]) || !is_array($seenIds[$depId])) return null;
    $controlling = $seenIds[$depId];
    if (!in_array($controlling['type'], ['select', 'checkboxes', 'scale', 'yesno'], true)) return null;
    if (($controlling['type'] === 'select' || $controlling['type'] === 'checkboxes')
        && ($controlling['optionsSource'] ?? 'manual') !== 'manual') return null;
    if (!is_array($depValues) || count($depValues) === 0 || count($depValues) > 50) return null;
    $allowed = forms_dependency_allowed_values($controlling);
    $cleanValues = [];
    foreach ($depValues as $v) {
      if (!in_array($v, $allowed, true)) return null;
      $cleanValues[] = $v;
    }
    $clean['dependsOn'] = ['fieldId' => $depId, 'values' => $cleanValues];
  }

  $seenIds[$id] = $clean; // patch the placeholder — see this function's own comment above
  return $clean;
}

// The set of raw answer tokens $field (an already-clean FieldSpec) can
// actually produce — mirrors forms.js's own formsDependencyOptionsForField,
// used to validate a dependsOn.values list against whichever earlier field
// it names.
function forms_dependency_allowed_values($field) {
  $type = $field['type'];
  if ($type === 'yesno') return [true, false];
  if ($type === 'scale') {
    $out = [];
    for ($n = $field['scaleMin']; $n <= $field['scaleMax']; $n++) $out[] = $n;
    return $out;
  }
  $out = [];
  foreach (($field['options'] ?? []) as $o) { $out[] = $o['value']; }
  return $out;
}

// True when $dep's condition is NOT met by $answersSoFar (the clean answers
// already processed earlier in field order, by forms_submit's own loop) —
// i.e. this field should be treated as hidden: never required, never
// stored. Mirrors forms.js's own formsDependencyMatches, inverted. Fails
// open (never hides) on a malformed dependsOn, since forms_validate_field_spec
// already guarantees a saved definition's dependsOn is well-formed — this
// only guards against a stored definition older than that guarantee.
function forms_dependency_hidden($dep, $answersSoFar) {
  $fid = $dep['fieldId'] ?? null;
  $values = is_array($dep['values'] ?? null) ? $dep['values'] : [];
  if (!is_string($fid) || count($values) === 0) return false;
  if (!array_key_exists($fid, $answersSoFar)) return true; // controlling question unanswered
  $answer = $answersSoFar[$fid];
  if (is_array($answer)) {
    foreach ($answer as $a) { if (in_array($a, $values, true)) return false; }
    return true;
  }
  return !in_array($answer, $values, true);
}

// Validates + returns a clean Section ({id, title, description, fields}),
// or null on any violation. $seenIds is the SAME map forms_save/
// templates_save thread through every field on the whole form — a field id
// must stay unique across sections too, since a submitted response is still
// one flat {fieldId: value} map regardless of which section asked it.
function forms_validate_section($s, &$seenIds) {
  if (!is_array($s)) return null;
  $id = $s['id'] ?? '';
  $title = $s['title'] ?? '';
  $description = $s['description'] ?? '';
  $fieldsIn = $s['fields'] ?? [];
  if (!is_string($id) || $id === '' || mb_strlen($id) > 60) return null;
  if (!is_string($title) || trim($title) === '' || mb_strlen($title) > 120) return null;
  if (!is_string($description) || mb_strlen($description) > 2000) return null;
  if (!is_array($fieldsIn)) return null;

  $fields = [];
  foreach ($fieldsIn as $f) {
    $clean = forms_validate_field_spec($f, $seenIds);
    if ($clean === null) return null;
    $fields[] = $clean;
  }
  return ['id' => $id, 'title' => trim($title), 'description' => $description, 'fields' => $fields];
}

// Validates one submitted answer for $field. Returns ['ok'=>true,
// 'present'=>bool, 'value'=>...] on success — 'present' is false only for
// an omitted OPTIONAL answer (nothing to store, not an error) — or
// ['ok'=>false] on any violation (required-but-missing, wrong shape, too
// long). A plain null/empty return can't distinguish those two cases for
// yesno (a real answer there IS a bool, including false), hence the
// explicit shape rather than reusing null as a sentinel.
// Deliberately does NOT cross-check select/checkboxes values against the
// field's live scenes/rehearsals options — same posture as budget_submit's
// category validation (see its comment above): rejecting here risks losing
// a submitter's work over a race between page-load and submit; malformed
// answers just land in the response for an admin to notice.
function forms_validate_answer($field, $raw) {
  $type = (string) ($field['type'] ?? '');
  $required = !empty($field['required']);

  if ($type === 'checkboxes') {
    $value = is_array($raw) ? array_values($raw) : [];
    foreach ($value as $v) {
      if (!is_string($v) || mb_strlen($v) > 300) return ['ok' => false];
    }
    if (count($value) === 0) return ['ok' => true, 'present' => false];
    return ['ok' => true, 'present' => true, 'value' => $value];
  }

  if ($type === 'yesno') {
    if ($raw === null) {
      return $required ? ['ok' => false] : ['ok' => true, 'present' => false];
    }
    if (!is_bool($raw)) return ['ok' => false];
    return ['ok' => true, 'present' => true, 'value' => $raw];
  }

  if ($type === 'text' || $type === 'textarea' || $type === 'select') {
    if ($raw !== null && !is_string($raw)) return ['ok' => false];
    $value = is_string($raw) ? trim($raw) : '';
    $maxLen = $type === 'textarea' ? 5000 : 300;
    if (mb_strlen($value) > $maxLen) return ['ok' => false];
    if ($value === '') return ['ok' => true, 'present' => false];
    return ['ok' => true, 'present' => true, 'value' => $value];
  }

  if ($type === 'scale') {
    if ($raw === null) {
      return $required ? ['ok' => false] : ['ok' => true, 'present' => false];
    }
    if (!is_int($raw)) return ['ok' => false];
    $min = is_int($field['scaleMin'] ?? null) ? $field['scaleMin'] : 1;
    $max = is_int($field['scaleMax'] ?? null) ? $field['scaleMax'] : 5;
    if ($raw < $min || $raw > $max) return ['ok' => false];
    return ['ok' => true, 'present' => true, 'value' => $raw];
  }

  if ($type === 'grid_single' || $type === 'grid_multi') {
    $rows = is_array($field['rows'] ?? null) ? $field['rows'] : [];
    $rawMap = is_array($raw) ? $raw : [];
    $value = [];
    $anyPresent = false;
    foreach ($rows as $row) {
      $rid = $row['id'] ?? null;
      if (!is_string($rid) || $rid === '') continue;
      $cell = array_key_exists($rid, $rawMap) ? $rawMap[$rid] : null;
      if ($type === 'grid_single') {
        if ($cell === null || $cell === '') {
          if ($required) return ['ok' => false];
          continue;
        }
        if (!is_string($cell) || mb_strlen($cell) > 300) return ['ok' => false];
        $value[$rid] = $cell;
        $anyPresent = true;
      } else {
        $cellArr = is_array($cell) ? array_values($cell) : [];
        foreach ($cellArr as $v) {
          if (!is_string($v) || mb_strlen($v) > 300) return ['ok' => false];
        }
        if (count($cellArr) === 0) {
          if ($required) return ['ok' => false];
          continue;
        }
        $value[$rid] = $cellArr;
        $anyPresent = true;
      }
    }
    if (!$anyPresent) return ['ok' => true, 'present' => false];
    return ['ok' => true, 'present' => true, 'value' => $value];
  }

  return ['ok' => false]; // unknown field type in a stored definition — reject defensively
}

function forms_list_open($body) {
  $out = [];
  foreach (forms_all_form_ids() as $id) {
    $def = json_store_load_lenient(forms_form_dir($id) . '/definition.json', null);
    if (!is_array($def) || ($def['status'] ?? null) !== 'open') continue;
    $out[] = [
      'id' => $id,
      'title' => $def['title'] ?? '',
      'description' => $def['description'] ?? '',
      'deadline' => $def['deadline'] ?? null,
      'productionYear' => $def['productionYear'] ?? null,
      // Needed client-side to sort this list the same way Oversigt does
      // (formsCompareOrder) — Oversigt's own drag-and-drop reorder writes
      // this straight into definition.json (forms_reorder).
      'order' => $def['order'] ?? null,
    ];
  }
  respond(200, ['ok' => true, 'forms' => $out]);
}

// Revyst: fetch one OPEN form's schema to render the fill-in view. A closed
// or unknown formId is refused outright — a revyst caller must never be
// able to preview a draft/closed form by guessing its id (that's what
// forms_admin_read is for, boss-level, status-independent).
function forms_get($body) {
  $id = $body['formId'] ?? '';
  if (!forms_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  $def = forms_load(forms_form_dir($id) . '/definition.json', null);
  if (!is_array($def)) respond(404, ['error' => 'not_found']);
  if (($def['status'] ?? null) !== 'open') respond(403, ['error' => 'form_closed']);
  respond(200, [
    'ok' => true, 'id' => $id,
    'title' => $def['title'] ?? '', 'description' => $def['description'] ?? '',
    'deadline' => $def['deadline'] ?? null, 'fields' => $def['fields'] ?? [],
    'sections' => $def['sections'] ?? [],
  ]);
}

// Revyst appends ONE response — the client never sends/sees the full
// responses list, mirrors budget_submit's append-only shape exactly.
function forms_submit($body) {
  $formId = $body['formId'] ?? '';
  if (!forms_valid_id($formId)) respond(400, ['error' => 'invalid_shape']);
  $def = forms_load(forms_form_dir($formId) . '/definition.json', null);
  if (!is_array($def)) respond(404, ['error' => 'not_found']);
  if (($def['status'] ?? null) !== 'open') respond(409, ['error' => 'form_closed']);

  $answersIn = $body['answers'] ?? null;
  if (!is_array($answersIn)) respond(400, ['error' => 'invalid_shape']);

  $fields = is_array($def['fields'] ?? null) ? $def['fields'] : [];
  foreach ((is_array($def['sections'] ?? null) ? $def['sections'] : []) as $s) {
    if (is_array($s['fields'] ?? null)) $fields = array_merge($fields, $s['fields']);
  }
  $clean = [];
  foreach ($fields as $field) {
    $fid = $field['id'] ?? null;
    if (!is_string($fid) || $fid === '') continue;

    // A field hidden by its own dependsOn (an earlier answer that doesn't
    // match) is skipped entirely — never required, and never trusted even
    // if the client sent something for it anyway, since dependsOn is
    // purely a display rule the server can independently re-derive from
    // the same $clean answers processed so far (see forms_dependency_hidden).
    $dep = $field['dependsOn'] ?? null;
    if (is_array($dep) && forms_dependency_hidden($dep, $clean)) continue;

    $raw = array_key_exists($fid, $answersIn) ? $answersIn[$fid] : null;
    $result = forms_validate_answer($field, $raw);
    if (!$result['ok']) respond(400, ['error' => 'invalid_shape']);
    if (!$result['present']) {
      if (!empty($field['required'])) respond(400, ['error' => 'invalid_shape']);
      continue; // optional & empty/absent — nothing to store
    }
    $clean[$fid] = $result['value'];
  }
  if (count($clean) === 0) respond(400, ['error' => 'empty_response']);

  $id = forms_id();
  forms_mutate(forms_form_dir($formId) . '/responses.json', ['responses' => []], function ($json) use ($id, $clean) {
    if (!isset($json['responses']) || !is_array($json['responses'])) $json['responses'] = [];
    $json['responses'][] = ['id' => $id, 'submittedAt' => date('c'), 'answers' => $clean];
    return $json;
  });
  // Koordinator's Fravær sheet imports new answers of its connected form.
  // The answer is saved by now, so a failure here must not look like one
  // (the next answer imports this one too).
  try {
    fravaer_maybe_import($formId);
  } catch (StoreError $e) { /* logged by json_store_* */ }
  respond(200, ['ok' => true, 'id' => $id]);
}

// Boss: every form (any status), summary only — response counts are cheap
// to compute at this scale (a handful of forms), keeps the dashboard table
// light without a second round trip per form.
function forms_admin_list($body) {
  $out = [];
  foreach (forms_all_form_ids() as $id) {
    $def = json_store_load_lenient(forms_form_dir($id) . '/definition.json', null);
    if (!is_array($def)) continue;
    $responses = json_store_load_lenient(forms_form_dir($id) . '/responses.json', ['responses' => []]);
    $out[] = [
      'id' => $id,
      'title' => $def['title'] ?? '',
      'status' => $def['status'] ?? 'closed',
      'deadline' => $def['deadline'] ?? null,
      'productionYear' => $def['productionYear'] ?? null,
      'visibility' => forms_visibility($def),
      'fieldCount' => count($def['fields'] ?? []),
      'responseCount' => count($responses['responses'] ?? []),
      'updatedAt' => $def['updatedAt'] ?? null,
      'order' => array_key_exists('order', $def) ? $def['order'] : null,
    ];
  }
  respond(200, ['ok' => true, 'forms' => $out]);
}

// Boss: persists Oversigt's drag-and-drop row order. `formIds` is the
// client's own current (year-filtered) view, already in its new order —
// order is only ever compared between forms shown in the same filtered
// table, so this never needs to touch a form from another year. Stamps
// 0..N-1 straight into each form's own definition.json; forms_save (see
// below) carries the existing value through on every future edit so a
// builder save can't silently wipe a manual reorder.
function forms_reorder($body) {
  $formIds = $body['formIds'] ?? null;
  if (!is_array($formIds) || count($formIds) === 0 || count($formIds) > 500) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $seen = [];
  foreach ($formIds as $id) {
    if (!is_string($id) || !forms_valid_id($id) || isset($seen[$id])) respond(400, ['error' => 'invalid_shape']);
    $seen[$id] = true;
    if (!is_file(forms_form_dir($id) . '/definition.json')) respond(404, ['error' => 'not_found']);
  }
  foreach (array_values($formIds) as $index => $id) {
    forms_mutate(forms_form_dir($id) . '/definition.json', [], function ($json) use ($index) {
      if (!is_array($json) || empty($json)) return $json; // shouldn't happen, existence checked above
      $json['order'] = $index;
      return $json;
    });
  }
  respond(200, ['ok' => true]);
}

// A form's Synlighed — 'boss' (default, every management-level visitor can
// see its responses) or 'admin' (responses restricted to admin login only;
// the form's own definition stays boss-editable regardless — see
// forms_admin_read below). Normalizes anything else (missing, or a stale/
// invalid value) back to 'boss', same defensive posture as forms_save's
// own validation.
function forms_visibility($def) {
  $v = $def['visibility'] ?? 'boss';
  return in_array($v, ['boss', 'admin'], true) ? $v : 'boss';
}

// Boss: everything needed to render the management view for one form (full
// definition + every response) in one round trip, mirrors budget_read.
// `$level` is the caller's own resolved level (always 'boss' or 'admin'
// here, per $FORMS_ACTIONS' own boss-minimum gate) — a boss-level caller
// still gets the definition back (so Rediger/the status-toggle chip keep
// working on any form), but `responses` is withheld when the form's own
// Synlighed restricts it to admin, and `responsesRestricted:true` tells the
// client to show that explicitly rather than reading as "no responses yet".
function forms_admin_read($body, $level) {
  $id = $body['formId'] ?? '';
  if (!forms_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  $def = forms_load(forms_form_dir($id) . '/definition.json', null);
  if (!is_array($def)) respond(404, ['error' => 'not_found']);
  $restricted = forms_visibility($def) === 'admin' && $level !== 'admin';
  $responses = $restricted ? [] : (forms_load(forms_form_dir($id) . '/responses.json', ['responses' => []])['responses'] ?? []);
  respond(200, [
    'ok' => true,
    'definition' => array_merge(['id' => $id], $def),
    'responses' => $responses,
    'responsesRestricted' => $restricted,
  ]);
}

// Boss: create (no id) or update (id given) a form definition — a full
// replace either way, same "resend the whole record" convention as Manus/
// Kalender/Budget categories. Also used to close/reopen a form (client
// resends the current definition with status flipped) and to create a form
// from a template (client clones the template's fields into a fresh draft
// and calls this with no id).
// Synlighed (who can see the answers) only follows an admin's save; a boss's
// keeps the form's own, whatever it sent. Otherwise a boss could open an
// admin-only form's answers by saving it as 'boss' first.
function forms_save($body, $level) {
  $title = $body['title'] ?? '';
  $description = $body['description'] ?? '';
  $status = $body['status'] ?? 'closed';
  $visibility = $body['visibility'] ?? 'boss';
  $deadline = array_key_exists('deadline', $body) ? $body['deadline'] : null;
  $productionYear = array_key_exists('productionYear', $body) ? $body['productionYear'] : null;
  $fromTemplateId = array_key_exists('fromTemplateId', $body) ? $body['fromTemplateId'] : null;
  $fieldsIn = $body['fields'] ?? [];
  $sectionsIn = $body['sections'] ?? [];

  if (!is_string($title) || trim($title) === '' || mb_strlen($title) > 120
      || !is_string($description) || mb_strlen($description) > 2000
      || !in_array($status, ['open', 'closed'], true)
      || !in_array($visibility, ['boss', 'admin'], true)
      // Deadline is a bare date, or a date+time pair (siteCreateDateTimeField's
      // own 'YYYY-MM-DDTHH:MM' shape) — the time half is always optional.
      || ($deadline !== null && (!is_string($deadline) || !preg_match('/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/', $deadline)))
      || ($productionYear !== null && !is_int($productionYear))
      || ($fromTemplateId !== null && !forms_valid_id($fromTemplateId))
      || !is_array($fieldsIn) || !is_array($sectionsIn)) {
    respond(400, ['error' => 'invalid_shape']);
  }

  $seenIds = [];
  $fields = [];
  foreach ($fieldsIn as $f) {
    $clean = forms_validate_field_spec($f, $seenIds);
    if ($clean === null) respond(400, ['error' => 'invalid_field']);
    $fields[] = $clean;
  }
  $sections = [];
  foreach ($sectionsIn as $s) {
    $clean = forms_validate_section($s, $seenIds);
    if ($clean === null) respond(400, ['error' => 'invalid_section']);
    $sections[] = $clean;
  }

  $id = $body['id'] ?? null;
  $now = date('c');
  if ($id !== null) {
    if (!is_string($id) || !forms_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
    if (!is_array(forms_load(forms_form_dir($id) . '/definition.json', null))) respond(404, ['error' => 'not_found']);
  } else {
    $id = forms_id();
  }

  $formDir = forms_form_dir($id);
  // $live = the form as it is right now ([] for a new one). Everything the
  // builder doesn't send is carried through from it, under the lock:
  //   order          only Oversigt's drag-and-drop writes it (forms_reorder);
  //                  null = sorts after every manually-ordered form
  //   hiddenColumns  only forms_delete_column writes it; dropping it would
  //                  bring an erased column back into view
  $definition = forms_mutate($formDir . '/definition.json', [],
    function ($live) use ($title, $description, $status, $visibility, $level, $deadline, $productionYear, $fromTemplateId, $fields, $sections, $now) {
      return [
        'title' => trim($title),
        'description' => $description,
        'status' => $status,
        'visibility' => $level === 'admin' ? $visibility : forms_visibility($live),
        'deadline' => $deadline,
        'productionYear' => $productionYear,
        'fromTemplateId' => $fromTemplateId,
        'fields' => $fields,
        'sections' => $sections,
        'createdAt' => $live['createdAt'] ?? $now,
        'updatedAt' => $now,
        'order' => $live['order'] ?? null,
        'hiddenColumns' => is_array($live['hiddenColumns'] ?? null) ? array_values($live['hiddenColumns']) : [],
      ];
    });
  // Under the lock too, so it can't replace an answer arriving meanwhile.
  if (!is_file($formDir . '/responses.json')) {
    forms_mutate($formDir . '/responses.json', ['responses' => []], function ($json) { return $json; });
  }

  respond(200, ['ok' => true, 'id' => $id, 'definition' => array_merge(['id' => $id], $definition)]);
}

// Boss: permanently deletes a form — its definition AND every response.
// Cannot be undone; no server-side confirmation, same posture as
// budget_delete_year (client's job).
function forms_delete($body) {
  $id = $body['formId'] ?? '';
  if (!forms_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  $dir = forms_form_dir($id);
  if (!is_dir($dir)) respond(404, ['error' => 'not_found']);
  budget_rrmdir($dir); // generic recursive delete, not budget-specific despite the name
  respond(200, ['ok' => true]);
}

// Boss: remove exactly ONE response from a form (as opposed to forms_delete,
// which removes the whole form + every response) — lets a boss clear out
// individual test/junk submissions, and is also how a form with responses
// becomes editable again (the builder locks question/section editing while
// responseCount > 0, see formsRenderBuilderScreen).
function forms_delete_response($body) {
  $formId = $body['formId'] ?? '';
  if (!forms_valid_id($formId)) respond(400, ['error' => 'invalid_shape']);
  $responseId = $body['responseId'] ?? '';
  if (!forms_valid_id($responseId)) respond(400, ['error' => 'invalid_shape']);
  $dir = forms_form_dir($formId);
  if (!is_dir($dir)) respond(404, ['error' => 'not_found']);
  forms_mutate($dir . '/responses.json', ['responses' => []], function ($json) use ($responseId) {
    $list = is_array($json['responses'] ?? null) ? $json['responses'] : [];
    $json['responses'] = array_values(array_filter($list, function ($r) use ($responseId) {
      return ($r['id'] ?? null) !== $responseId;
    }));
    return $json;
  });
  respond(200, ['ok' => true]);
}

// Admin: erase one Svar column (a question, or one row of a grid question)
// from every response, for sensitive answers that must go without losing
// the rest of each response. The key is checked against the stored
// definition, so only a real column can be named. Responses stay even when
// nothing is left in them: connected sheets (Fællesspisning, Stregregnskab,
// Fravær) know them by id. The question stays on the form; the key goes
// into `hiddenColumns`, which the client hides only while the column has
// no answers, so a later answer to a still-open form shows up again.
function forms_delete_column($body) {
  $formId = $body['formId'] ?? '';
  if (!forms_valid_id($formId)) respond(400, ['error' => 'invalid_shape']);
  $colKey = $body['colKey'] ?? '';
  if (!is_string($colKey) || $colKey === '' || mb_strlen($colKey) > 200) respond(400, ['error' => 'invalid_shape']);
  $dir = forms_form_dir($formId);
  $def = forms_load($dir . '/definition.json', null);
  if (!is_array($def)) respond(404, ['error' => 'not_found']);

  $parts = explode('::', $colKey);
  if (count($parts) > 2) respond(400, ['error' => 'invalid_shape']);
  $fieldId = $parts[0];
  $rowId = $parts[1] ?? null;
  $fields = is_array($def['fields'] ?? null) ? $def['fields'] : [];
  foreach ((is_array($def['sections'] ?? null) ? $def['sections'] : []) as $s) {
    if (is_array($s['fields'] ?? null)) $fields = array_merge($fields, $s['fields']);
  }
  $field = null;
  foreach ($fields as $f) {
    if (is_array($f) && ($f['id'] ?? null) === $fieldId) { $field = $f; break; }
  }
  if ($field === null) respond(400, ['error' => 'invalid_shape']);
  $isGrid = in_array($field['type'] ?? '', ['grid_single', 'grid_multi'], true);
  // A grid's columns are its rows; any other question is exactly one column.
  if ($isGrid !== ($rowId !== null)) respond(400, ['error' => 'invalid_shape']);
  if ($isGrid) {
    $rowIds = array_map(function ($r) { return $r['id'] ?? null; }, is_array($field['rows'] ?? null) ? $field['rows'] : []);
    if (!in_array($rowId, $rowIds, true)) respond(400, ['error' => 'invalid_shape']);
  }

  forms_mutate($dir . '/responses.json', ['responses' => []], function ($json) use ($fieldId, $rowId) {
    $list = is_array($json['responses'] ?? null) ? $json['responses'] : [];
    foreach ($list as &$r) {
      if (!is_array($r['answers'] ?? null)) continue;
      if ($rowId === null) {
        unset($r['answers'][$fieldId]);
      } elseif (is_array($r['answers'][$fieldId] ?? null)) {
        unset($r['answers'][$fieldId][$rowId]);
        if (count($r['answers'][$fieldId]) === 0) unset($r['answers'][$fieldId]);
      }
      // An emptied answers map must stay a JSON object, not become [] (also
      // one emptied by an earlier delete, which decodes back as an array).
      if (count($r['answers']) === 0) $r['answers'] = new stdClass();
    }
    unset($r);
    $json['responses'] = $list;
    return $json;
  });
  forms_mutate($dir . '/definition.json', [], function ($json) use ($colKey) {
    if (!is_array($json) || empty($json)) return $json;
    $hidden = is_array($json['hiddenColumns'] ?? null) ? array_values($json['hiddenColumns']) : [];
    if (!in_array($colKey, $hidden, true)) $hidden[] = $colKey;
    $json['hiddenColumns'] = $hidden;
    return $json;
  });
  respond(200, ['ok' => true]);
}

function templates_list($body) {
  $json = forms_load(forms_templates_path(), ['templates' => []]);
  respond(200, ['ok' => true, 'templates' => $json['templates'] ?? []]);
}

// Boss: create (no id) or update (id given) a reusable template — same
// full-replace convention as forms_save.
function templates_save($body) {
  $title = $body['title'] ?? '';
  $description = $body['description'] ?? '';
  $fieldsIn = $body['fields'] ?? [];
  $sectionsIn = $body['sections'] ?? [];
  if (!is_string($title) || trim($title) === '' || mb_strlen($title) > 120
      || !is_string($description) || mb_strlen($description) > 2000
      || !is_array($fieldsIn) || !is_array($sectionsIn)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $seenIds = [];
  $fields = [];
  foreach ($fieldsIn as $f) {
    $clean = forms_validate_field_spec($f, $seenIds);
    if ($clean === null) respond(400, ['error' => 'invalid_field']);
    $fields[] = $clean;
  }
  $sections = [];
  foreach ($sectionsIn as $s) {
    $clean = forms_validate_section($s, $seenIds);
    if ($clean === null) respond(400, ['error' => 'invalid_section']);
    $sections[] = $clean;
  }

  $id = $body['id'] ?? null;
  if ($id !== null && (!is_string($id) || !forms_valid_id($id))) respond(400, ['error' => 'invalid_shape']);

  $now = date('c');
  $newId = $id;
  $notFound = false;
  forms_mutate(forms_templates_path(), ['templates' => []],
    function ($json) use ($id, $title, $description, $fields, $sections, $now, &$newId, &$notFound) {
      if (!isset($json['templates']) || !is_array($json['templates'])) $json['templates'] = [];
      if ($id !== null) {
        $found = false;
        foreach ($json['templates'] as &$t) {
          if (($t['id'] ?? null) === $id) {
            $t['title'] = trim($title);
            $t['description'] = $description;
            $t['fields'] = $fields;
            $t['sections'] = $sections;
            $t['updatedAt'] = $now;
            $found = true;
            break;
          }
        }
        unset($t);
        if (!$found) $notFound = true;
      } else {
        $newId = forms_id();
        $json['templates'][] = [
          'id' => $newId, 'title' => trim($title), 'description' => $description,
          'fields' => $fields, 'sections' => $sections, 'createdAt' => $now, 'updatedAt' => $now,
        ];
      }
      return $json;
    });
  if ($notFound) respond(404, ['error' => 'not_found']);
  respond(200, ['ok' => true, 'id' => $newId]);
}

function templates_delete($body) {
  $id = $body['id'] ?? '';
  if (!forms_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  $found = false;
  forms_mutate(forms_templates_path(), ['templates' => []], function ($json) use ($id, &$found) {
    $keep = [];
    foreach (($json['templates'] ?? []) as $t) {
      if (($t['id'] ?? null) === $id) { $found = true; continue; }
      $keep[] = $t;
    }
    $json['templates'] = $keep;
    return $json;
  });
  if (!$found) respond(404, ['error' => 'not_found']);
  respond(200, ['ok' => true]);
}

function handle_forms($action, $body, $level) {
  switch ($action) {
    case 'forms_list_open':  return forms_list_open($body);
    case 'forms_get':        return forms_get($body);
    case 'forms_submit':     return forms_submit($body);
    case 'forms_admin_list': return forms_admin_list($body);
    case 'forms_admin_read': return forms_admin_read($body, $level);
    case 'forms_save':       return forms_save($body, $level);
    case 'forms_reorder':    return forms_reorder($body);
    case 'forms_delete':     return forms_delete($body);
    case 'forms_delete_response': return forms_delete_response($body);
    case 'forms_delete_column': return forms_delete_column($body);
    case 'templates_list':   return templates_list($body);
    case 'templates_save':   return templates_save($body);
    case 'templates_delete': return templates_delete($body);
  }
  respond(400, ['error' => 'unknown_action']);
}

// ── Fællesspisning datastore (private store, same posture as Budget/Forms) ──
// Communal-meal rehearsal-day sign-up sheet. A single JSON document lives
// under FAELLESSPISNING_DATA_DIR — never the public repo, since rows carry
// names and food preferences. Unlike Forms/Sheets (many documents, one per
// form/sheet) there is exactly one document total — no manifest, no id
// routing — so every action just opens the same fixed path. Optionally
// `connection`-ed to one Formularer form (see faelles_save_connection/
// faelles_sync_connection below) — once connected, every faelles_read
// lazily pulls in any new responses, so a boss never has to manually
// re-import.

function faelles_dir() {
  if (!defined('FAELLESSPISNING_DATA_DIR') || !is_string(FAELLESSPISNING_DATA_DIR) || FAELLESSPISNING_DATA_DIR === '') {
    respond(500, ['error' => 'faellesspisning_not_configured']);
  }
  return rtrim(FAELLESSPISNING_DATA_DIR, '/');
}

function faelles_ensure_dir($dir) {
  if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
    respond(500, ['error' => 'faellesspisning_storage_unavailable']);
  }
}

function faelles_doc_path() {
  return faelles_dir() . '/faellesspisning.json';
}

function faelles_default_doc() {
  return ['rows' => [], 'connection' => null, 'extraDays' => [], 'hiddenDays' => [], 'attendanceMode' => 'out', 'updatedAt' => null];
}

// The sheet's opt-in/opt-out setting for rows created from now on: 'out'
// (default — a new row is checked for every day from its createdAt on) or
// 'in' (a new row starts with every day unchecked). Each row gets its own
// copy stamped at creation (faelles_upsert_row/faelles_sync_connection), so
// switching it never changes a row that already exists; a row without the
// field predates the setting and counts as 'out'.
function faelles_attendance_mode($doc) {
  return (($doc['attendanceMode'] ?? null) === 'in') ? 'in' : 'out';
}

// The short boss-editable text centered above the sheet. Never set = the
// default below; a boss can clear it to '' (shows nothing).
// The never-set default follows the closing time ("kl. 14", "kl. 14.30").
function faelles_notice($doc) {
  if (isset($doc['notice']) && is_string($doc['notice'])) return $doc['notice'];
  $time = faelles_close_time($doc);
  $label = substr($time, 3) === '00' ? (string) (int) substr($time, 0, 2) : ((int) substr($time, 0, 2)) . '.' . substr($time, 3);
  return 'Madtilmelding lukker kl. ' . $label . ' på dagen';
}

// Admin-set "HH:MM" (Danish time — PHP's timezone is Europe/Copenhagen)
// at which a day column closes on its own date: from then on, and on every
// later date, only an admin can change that day's checkboxes (enforced in
// faelles_upsert_row, mirrored by faellesIsDayClosed client-side).
function faelles_close_time_re() {
  return '/^([01]\d|2[0-3]):[0-5]\d$/';
}

function faelles_close_time($doc) {
  $t = $doc['closeTime'] ?? null;
  return (is_string($t) && preg_match(faelles_close_time_re(), $t) === 1) ? $t : '14:00';
}

function faelles_is_date_closed($date, $closeTime) {
  $today = date('Y-m-d');
  if ($date < $today) return true;
  return $date === $today && date('H:i') >= $closeTime;
}

// Day id → ISO date for every possible day column: the document's own
// extraDays plus the public calendar's events. Read straight from disk, no
// lock; a missing/unreadable calendar just means its ids aren't known (and
// so not locked), same "don't validate against a live list" posture as
// faelles_validate_day_overrides.
function faelles_day_dates($doc) {
  $dates = [];
  foreach (faelles_extra_days($doc) as $d) {
    if (isset($d['id'], $d['date']) && is_string($d['date'])) $dates[(string) $d['id']] = $d['date'];
  }
  if (defined('SITE_DATA_DIR') && is_string(SITE_DATA_DIR) && SITE_DATA_DIR !== '') {
    $raw = @file_get_contents(rtrim(SITE_DATA_DIR, '/') . '/data/calendar.json');
    $events = is_string($raw) ? json_decode($raw, true) : null;
    if (is_array($events) && isset($events['events']) && is_array($events['events'])) $events = $events['events'];
    if (is_array($events)) {
      foreach ($events as $ev) {
        if (is_array($ev) && isset($ev['id'], $ev['date']) && is_string($ev['date'])) $dates[(string) $ev['id']] = $ev['date'];
      }
    }
  }
  return $dates;
}

// True if going from $old to $new overrides changes any day that has
// closed (a key added, removed or flipped).
function faelles_touches_closed_day($doc, $old, $new) {
  $closeTime = faelles_close_time($doc);
  $dates = null;
  foreach (array_unique(array_merge(array_map('strval', array_keys($old)), array_map('strval', array_keys($new)))) as $key) {
    $had = array_key_exists($key, $old);
    $has = array_key_exists($key, $new);
    if ($had === $has && (!$had || $old[$key] === $new[$key])) continue;
    if ($dates === null) $dates = faelles_day_dates($doc);
    if (isset($dates[$key]) && faelles_is_date_closed($dates[$key], $closeTime)) return true;
  }
  return false;
}

// The second, non-bold line under the notice; same rules as faelles_notice.
// Admin-set total (kr) that the people eating pay between them, split
// evenly over every ticked meal in the sheet. Budget's Stregregnskab works
// out each person's share client-side; 0 = not set.
function faelles_egenbetaling($doc) {
  $v = $doc['egenbetaling'] ?? 0;
  return (is_int($v) || is_float($v)) && $v > 0 ? round((float) $v, 2) : 0;
}

function faelles_sub_notice($doc) {
  return (isset($doc['subNotice']) && is_string($doc['subNotice'])) ? $doc['subNotice'] : '(I bliver automatisk tilføjet madarket gennem tilmeldingsformularen)';
}

// Boss-dragged widths of the two fixed columns ({navn?, madforbehold?} px);
// a missing key = the page's default width.
function faelles_column_widths($doc) {
  return (object) (is_array($doc['columnWidths'] ?? null) ? $doc['columnWidths'] : []);
}

// A document written before extraDays/hiddenDays existed has no such key —
// back-fill rather than migrate on disk, same posture as
// budget_normalize_years_shape.
function faelles_extra_days($doc) {
  return (isset($doc['extraDays']) && is_array($doc['extraDays'])) ? $doc['extraDays'] : [];
}

// The dates Kalender's days are taken from (Boss Box -> Periode). Kalender
// keeps every past revy's days, so the sheet needs a start; the end is
// optional (null). Afslut revyen (faelles_archive) starts the next sheet the
// day after it, with no end. Extra days aren't limited by it: they were added
// to this sheet by hand and go when it's emptied. The fallbacks are the 2026
// sheet's, which was made before the period was stored.
function faelles_start_date($doc) {
  $d = $doc['startDate'] ?? null;
  return (is_string($d) && preg_match('/^\d{4}-\d{2}-\d{2}$/', $d) === 1) ? $d : '2026-07-01';
}

function faelles_end_date($doc) {
  if (!array_key_exists('endDate', $doc)) return isset($doc['startDate']) ? null : '2026-12-31';
  $d = $doc['endDate'];
  return (is_string($d) && preg_match('/^\d{4}-\d{2}-\d{2}$/', $d) === 1) ? $d : null;
}

// Ids of calendar-sourced day columns hidden from this sheet only — the
// real data/calendar.json event is never touched (see faelles_hide_day).
function faelles_hidden_days($doc) {
  return (isset($doc['hiddenDays']) && is_array($doc['hiddenDays'])) ? $doc['hiddenDays'] : [];
}

function faelles_load() {
  return json_store_load(faelles_doc_path(), faelles_default_doc());
}

// rowId is always a server-generated hex string (see faelles_id()).
function faelles_valid_id($id) {
  return is_string($id) && $id !== '' && preg_match('/^[0-9a-f]+$/', $id) === 1;
}

function faelles_id() {
  return dechex(time()) . bin2hex(random_bytes(4));
}

// Locked read-modify-write against the single document — safe against
// concurrent revyst edits to different rows, unlike a whole-document
// replace (the pattern Ark/Sheets used, and specifically why this feature
// isn't just a copy of it: many revyster toggle different rows at once).
function faelles_mutate($mutate) {
  faelles_ensure_dir(faelles_dir());
  return json_store_mutate(faelles_doc_path(), faelles_default_doc(), $mutate, 'faellesspisning_storage_unavailable');
}

// Fixed shape — just Navn (required) and Madforbehold (optional), no more
// boss-configurable extra fields (there used to be an extra-field editor
// here; the sheet never needed more than these two, so it's gone).
function faelles_validate_answers($answersIn) {
  if (!is_array($answersIn)) return null;
  foreach ($answersIn as $key => $_) {
    if ($key !== 'navn' && $key !== 'madforbehold') return null;
  }
  $navn = $answersIn['navn'] ?? '';
  $madforbehold = $answersIn['madforbehold'] ?? '';
  if (!is_string($navn) || trim($navn) === '' || mb_strlen($navn) > 120) return null;
  if (!is_string($madforbehold) || mb_strlen($madforbehold) > 500) return null;
  return ['navn' => $navn, 'madforbehold' => $madforbehold];
}

// Opt-out model: a day column defaults to checked (attending) for a row
// once that row's own createdAt date has passed, and unchecked before it —
// `dayOverrides` ({dayId: bool}) holds only the explicit deviations from
// that default (an opted-out future day, or a manually opted-in day
// predating the row), so a brand-new/legacy row with no overrides at all
// is exactly "everyone auto-signed-up from the day they filled out the
// form," with no migration needed for rows that predate this field. No
// cross-check against CALENDAR_DATA (which day ids currently exist) — same
// "don't validate against a live external list" posture as
// forms_submit/budget_submit, since rejecting risks losing a submitter's
// work over a race between page-load and submit.
//
// A key is checked via its string form, not is_string($key) — PHP coerces
// a purely-numeric array key (e.g. a day id that happens to look like
// "123") to an int, which is_string() would then wrongly reject.
function faelles_validate_day_overrides($overridesIn) {
  if (!is_array($overridesIn)) return null;
  $overrides = [];
  $count = 0;
  foreach ($overridesIn as $key => $value) {
    $keyStr = (string) $key;
    if ($keyStr === '' || mb_strlen($keyStr) > 80) return null;
    if (!is_bool($value)) return null;
    $overrides[$keyStr] = $value;
    if (++$count > 100) return null;
  }
  return $overrides;
}

// Always JSON-object-shaped on the wire (even empty/all-numeric-keyed),
// never a JSON array — json_encode only emits an object for an array with
// non-sequential-int keys, so an empty override map, or one that happens
// to land on keys "0","1",..., would otherwise silently serialize as `[]`.
function faelles_overrides_for_json($overrides) {
  return (object) $overrides;
}

// Rows as read from disk: json_decode(..., true) turns a saved `{}` back
// into an empty PHP array, which would go out as `[]` and land in the
// browser as a JS array, where a checkbox's `dayOverrides[id] = false`
// is a named property JSON.stringify drops, so the change never saved.
// Every response that hands out rows goes through this.
function faelles_rows_for_json($rows) {
  return array_map(function ($row) {
    $row['dayOverrides'] = faelles_overrides_for_json(is_array($row['dayOverrides'] ?? null) ? $row['dayOverrides'] : []);
    return $row;
  }, $rows);
}

// title/date for a Fællesspisning-only day column (faelles_add_day).
function faelles_validate_extra_day($body) {
  $title = $body['title'] ?? '';
  $date = $body['date'] ?? '';
  if (!is_string($title) || trim($title) === '' || mb_strlen($title) > 120) return null;
  if (!is_string($date) || preg_match('/^\d{4}-\d{2}-\d{2}$/', $date) !== 1) return null;
  return ['title' => trim($title), 'date' => $date];
}

// Stringifies a Forms answer value regardless of field type — plain text
// for text/textarea/select, comma-joined for checkboxes/grid_multi,
// Ja/Nej for yesno, etc. — so a connection can map Navn/Madforbehold to
// any Forms field type and still get a sensible string instead of an
// array or the literal word "Array" being stored.
function faelles_forms_answer_to_text($value) {
  if ($value === null) return '';
  if (is_string($value)) return trim($value);
  if (is_bool($value)) return $value ? 'Ja' : 'Nej';
  if (is_int($value) || is_float($value)) return (string) $value;
  if (is_array($value)) {
    $parts = [];
    foreach ($value as $v) {
      $t = faelles_forms_answer_to_text($v);
      if ($t !== '') $parts[] = $t;
    }
    return implode(', ', $parts);
  }
  return '';
}

// Validates a `faelles_save_connection` body. `formId: null` (or omitted)
// means "disconnect" — distinct from a malformed connection request,
// which is rejected outright. `formId` is validated with Forms' own
// forms_valid_id() since it's actually used to build a filesystem path
// (forms_form_dir) during sync — same path-traversal-guard reasoning as
// Forms' own internal use of that regex.
function faelles_validate_connection($body) {
  $formId = array_key_exists('formId', $body) ? $body['formId'] : null;
  if ($formId === null) return ['disconnect' => true];
  if (!is_string($formId) || !forms_valid_id($formId)) return null;
  $navnFieldId = $body['navnFieldId'] ?? '';
  $madforboholdFieldId = $body['madforboholdFieldId'] ?? '';
  if (!is_string($navnFieldId) || $navnFieldId === '' || mb_strlen($navnFieldId) > 80) return null;
  if (!is_string($madforboholdFieldId) || $madforboholdFieldId === '' || mb_strlen($madforboholdFieldId) > 80) return null;
  $formTitle = $body['formTitle'] ?? '';
  if (!is_string($formTitle)) $formTitle = '';
  return ['disconnect' => false, 'connection' => [
    'formId' => $formId,
    'navnFieldId' => $navnFieldId,
    'madforboholdFieldId' => $madforboholdFieldId,
    'formTitle' => mb_substr(trim($formTitle), 0, 200),
    'syncedCount' => 0,
  ]];
}

// Pulls every response from the connected form and upserts it into rows —
// a response already synced before (tracked via each row's own
// `source: {formId, responseId}`) is updated in place, never duplicated.
// Always runs inside faelles_mutate(), so it's safe against a concurrent
// grid edit. Deliberately never removes/un-syncs a row if its response is
// no longer returned by the form (Forms has no per-response delete today
// anyway) — this is a one-way "the form is the source of truth for these
// rows" sync, not a full reconciliation; a row a boss deleted by hand
// will reappear on the next sync as long as the response still exists,
// same trade-off the old one-shot import made.
function faelles_sync_connection($connection) {
  return faelles_mutate(function ($doc) use ($connection) {
    $formId = $connection['formId'] ?? '';
    if (!forms_valid_id($formId)) return $doc;
    $navnFieldId = $connection['navnFieldId'] ?? '';
    $madforboholdFieldId = $connection['madforboholdFieldId'] ?? '';
    $responsesDoc = forms_load(forms_form_dir($formId) . '/responses.json', ['responses' => []]);
    $responses = is_array($responsesDoc['responses'] ?? null) ? $responsesDoc['responses'] : [];

    $bySource = [];
    foreach ($doc['rows'] as $idx => $row) {
      if (isset($row['source']['formId'], $row['source']['responseId']) && $row['source']['formId'] === $formId) {
        $bySource[$row['source']['responseId']] = $idx;
      }
    }

    $now = date('c');
    foreach ($responses as $resp) {
      $rid = $resp['id'] ?? null;
      if (!is_string($rid) || $rid === '') continue;
      $answers = is_array($resp['answers'] ?? null) ? $resp['answers'] : [];
      $navn = trim(faelles_forms_answer_to_text($answers[$navnFieldId] ?? null));
      if ($navn === '') continue; // nothing meaningful to sync for this response
      $madforbehold = faelles_forms_answer_to_text($answers[$madforboholdFieldId] ?? null);
      if (isset($bySource[$rid])) {
        $idx = $bySource[$rid];
        if ($doc['rows'][$idx]['answers']['navn'] !== $navn || $doc['rows'][$idx]['answers']['madforbehold'] !== $madforbehold) {
          $doc['rows'][$idx]['answers']['navn'] = $navn;
          $doc['rows'][$idx]['answers']['madforbehold'] = $madforbehold;
          $doc['rows'][$idx]['updatedAt'] = $now;
        }
      } else {
        $doc['rows'][] = [
          'id' => faelles_id(),
          'answers' => ['navn' => $navn, 'madforbehold' => $madforbehold],
          'dayOverrides' => faelles_overrides_for_json([]),
          'source' => ['formId' => $formId, 'responseId' => $rid],
          'attendanceMode' => faelles_attendance_mode($doc),
          'createdAt' => $now,
          'updatedAt' => $now,
        ];
      }
    }

    $connection['syncedCount'] = count($responses);
    $doc['connection'] = $connection;
    $doc['updatedAt'] = $now;
    return $doc;
  });
}

// Cheap pre-check (no lock) so an ordinary page view doesn't pay for a
// locked write when there's nothing new to sync — only calls
// faelles_sync_connection() (which re-reads under the lock and does the
// real per-response reconciliation) when the connected form's response
// count has moved since the last sync.
function faelles_maybe_sync($doc) {
  $connection = $doc['connection'] ?? null;
  if (!is_array($connection) || !forms_valid_id($connection['formId'] ?? '')) return $doc;
  try {
    $responsesDoc = forms_load(forms_form_dir($connection['formId']) . '/responses.json', ['responses' => []]);
    $respCount = count(is_array($responsesDoc['responses'] ?? null) ? $responsesDoc['responses'] : []);
    $syncedCount = is_int($connection['syncedCount'] ?? null) ? $connection['syncedCount'] : -1;
    if ($respCount === $syncedCount) return $doc;
    return faelles_sync_connection($connection);
  } catch (StoreError $e) {
    return $doc; // the form's answers can't be read, or the sheet not saved: show it as it is
  }
}

// Revyst: also lazily syncs a connected form's responses (see
// faelles_maybe_sync) — so simply opening the page is what makes "every
// new response gets written to the sheet" automatic, no manual re-import
// button anywhere in the normal flow.
function faelles_read($body) {
  $doc = faelles_load();
  $doc = faelles_maybe_sync($doc);
  respond(200, ['ok' => true, 'rows' => faelles_rows_for_json($doc['rows']), 'connection' => $doc['connection'], 'extraDays' => faelles_extra_days($doc), 'hiddenDays' => faelles_hidden_days($doc), 'startDate' => faelles_start_date($doc), 'endDate' => faelles_end_date($doc), 'attendanceMode' => faelles_attendance_mode($doc), 'notice' => faelles_notice($doc), 'subNotice' => faelles_sub_notice($doc), 'closeTime' => faelles_close_time($doc), 'columnWidths' => faelles_column_widths($doc), 'egenbetaling' => faelles_egenbetaling($doc), 'updatedAt' => $doc['updatedAt']]);
}

// Satyr: the same document as faelles_read, but every row stripped to what
// the per-day summary needs (attendance + Madforbehold). No names, no
// form source, no connection.
function faelles_summary($body) {
  $doc = faelles_load();
  $doc = faelles_maybe_sync($doc);
  $rows = array_map(function ($row) {
    $answers = is_array($row['answers'] ?? null) ? $row['answers'] : [];
    return [
      'id' => $row['id'] ?? '',
      'createdAt' => $row['createdAt'] ?? null,
      'attendanceMode' => $row['attendanceMode'] ?? null,
      'dayOverrides' => $row['dayOverrides'] ?? [],
      'answers' => ['madforbehold' => is_string($answers['madforbehold'] ?? null) ? $answers['madforbehold'] : ''],
    ];
  }, $doc['rows']);
  respond(200, ['ok' => true, 'rows' => faelles_rows_for_json($rows), 'extraDays' => faelles_extra_days($doc), 'hiddenDays' => faelles_hidden_days($doc), 'startDate' => faelles_start_date($doc), 'endDate' => faelles_end_date($doc), 'notice' => faelles_notice($doc), 'subNotice' => faelles_sub_notice($doc), 'closeTime' => faelles_close_time($doc)]);
}

// Create (no rowId; boss, checked at dispatch) or update (rowId given;
// revyst) one row from an ordinary grid edit. `answers` is merged onto the
// existing row's answers (only overwriting keys actually sent),
// `dayOverrides` is a full replace —
// a checkbox handler always has the complete current override map on hand,
// so that's safe. A row created/refreshed by a connected form goes through
// faelles_sync_connection() instead, which writes rows directly (see
// there for why `source` tagging happens there, not here). `createdAt` is
// left untouched on an update — it's the row's own "day they filled out
// the form," the anchor the opt-out default is computed from client-side,
// and must never move just because an existing row was edited later. The
// same goes for `attendanceMode`, stamped from the document's setting only
// on create.
//
// A non-admin can't change the override of a day that has closed
// (faelles_touches_closed_day) → 403 day_closed; Navn/Madforbehold stay
// editable.
function faelles_upsert_row($body, $level) {
  $rowId = $body['rowId'] ?? null;
  if ($rowId !== null && (!is_string($rowId) || !faelles_valid_id($rowId))) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $answers = faelles_validate_answers($body['answers'] ?? []);
  $overrides = faelles_validate_day_overrides($body['dayOverrides'] ?? []);
  if ($answers === null || $overrides === null) respond(400, ['error' => 'invalid_shape']);

  $savedRow = null;
  $isAdmin = $level === 'admin';
  $doc = faelles_mutate(function ($doc) use ($rowId, $answers, $overrides, $isAdmin, &$savedRow) {
    $now = date('c');
    $found = false;
    foreach ($doc['rows'] as &$row) {
      if ($rowId !== null && $row['id'] === $rowId) {
        $old = is_array($row['dayOverrides'] ?? null) ? $row['dayOverrides'] : [];
        if (!$isAdmin && faelles_touches_closed_day($doc, $old, $overrides)) respond(403, ['error' => 'day_closed']);
        $row['answers'] = array_merge($row['answers'], $answers);
        $row['dayOverrides'] = faelles_overrides_for_json($overrides);
        $row['updatedAt'] = $now;
        $savedRow = $row;
        $found = true;
        break;
      }
    }
    unset($row);
    if ($rowId !== null && !$found) respond(404, ['error' => 'not_found']);
    if ($rowId === null) {
      if (!$isAdmin && faelles_touches_closed_day($doc, [], $overrides)) respond(403, ['error' => 'day_closed']);
      $savedRow = [
        'id' => faelles_id(),
        'answers' => $answers,
        'dayOverrides' => faelles_overrides_for_json($overrides),
        'attendanceMode' => faelles_attendance_mode($doc),
        'createdAt' => $now,
        'updatedAt' => $now,
      ];
      $doc['rows'][] = $savedRow;
    }
    $doc['updatedAt'] = $now;
    return $doc;
  });
  respond(200, ['ok' => true, 'row' => $savedRow, 'updatedAt' => $doc['updatedAt']]);
}

// Boss (any row). Idempotent: still {ok:true} if already gone,
// since two people deleting the same stale row is a realistic race here.
function faelles_delete_row($body) {
  $rowId = $body['rowId'] ?? '';
  if (!faelles_valid_id($rowId)) respond(400, ['error' => 'invalid_shape']);
  faelles_mutate(function ($doc) use ($rowId) {
    $doc['rows'] = array_values(array_filter($doc['rows'], function ($r) use ($rowId) {
      return $r['id'] !== $rowId;
    }));
    $doc['updatedAt'] = date('c');
    return $doc;
  });
  respond(200, ['ok' => true]);
}

// Boss: connect (formId given) or disconnect (formId: null) a Formularer
// form. Connecting immediately runs faelles_sync_connection() so existing
// responses land right away, not just on the next faelles_read.
// Disconnecting only clears `connection` — rows already synced in stay,
// since deleting them would be a surprising side effect of what reads as
// a purely forward-looking "stop syncing" action.
// A form whose answers only admins may see (Synlighed) can only be connected
// by an admin: the sync copies two of its fields into a sheet everyone reads.
function faelles_save_connection($body, $level) {
  $clean = faelles_validate_connection($body);
  if ($clean === null) respond(400, ['error' => 'invalid_shape']);

  if (!empty($clean['disconnect'])) {
    $doc = faelles_mutate(function ($doc) {
      $doc['connection'] = null;
      $doc['updatedAt'] = date('c');
      return $doc;
    });
    respond(200, ['ok' => true, 'connection' => null, 'rows' => faelles_rows_for_json($doc['rows']), 'updatedAt' => $doc['updatedAt']]);
  }

  $form = forms_load(forms_form_dir($clean['connection']['formId']) . '/definition.json', null);
  if ($level !== 'admin' && is_array($form) && forms_visibility($form) === 'admin') {
    respond(403, ['error' => 'insufficient_level']);
  }

  $doc = faelles_mutate(function ($doc) use ($clean) {
    $doc['connection'] = $clean['connection'];
    $doc['updatedAt'] = date('c');
    return $doc;
  });
  $doc = faelles_sync_connection($doc['connection']);
  respond(200, ['ok' => true, 'connection' => $doc['connection'], 'rows' => faelles_rows_for_json($doc['rows']), 'updatedAt' => $doc['updatedAt']]);
}

// Boss: sets the opt-in/opt-out default for rows created from now on (see
// faelles_attendance_mode) — existing rows keep their own stamped mode.
function faelles_set_attendance_mode($body) {
  $mode = $body['mode'] ?? null;
  if ($mode !== 'in' && $mode !== 'out') respond(400, ['error' => 'invalid_shape']);
  $doc = faelles_mutate(function ($doc) use ($mode) {
    $doc['attendanceMode'] = $mode;
    $doc['updatedAt'] = date('c');
    return $doc;
  });
  respond(200, ['ok' => true, 'attendanceMode' => faelles_attendance_mode($doc), 'updatedAt' => $doc['updatedAt']]);
}

// Boss: sets the text lines shown centered above the sheet (see
// faelles_notice/faelles_sub_notice). Each of `notice`/`subNotice` is
// optional; only the ones sent are changed.
function faelles_set_notice($body) {
  $changes = [];
  foreach (['notice', 'subNotice'] as $key) {
    if (!array_key_exists($key, $body)) continue;
    $value = $body[$key];
    if (!is_string($value) || mb_strlen($value) > 200) respond(400, ['error' => 'invalid_shape']);
    $changes[$key] = trim($value);
  }
  if (!$changes) respond(400, ['error' => 'invalid_shape']);
  $doc = faelles_mutate(function ($doc) use ($changes) {
    foreach ($changes as $key => $value) $doc[$key] = $value;
    $doc['updatedAt'] = date('c');
    return $doc;
  });
  respond(200, ['ok' => true, 'notice' => faelles_notice($doc), 'subNotice' => faelles_sub_notice($doc), 'updatedAt' => $doc['updatedAt']]);
}

// Boss: {startDate, endDate|null}, both ISO dates.
function faelles_set_period($body) {
  $start = $body['startDate'] ?? null;
  $end = $body['endDate'] ?? null;
  foreach ([$start, $end] as $i => $d) {
    if ($i === 1 && $d === null) continue;
    if (!is_string($d) || preg_match('/^(\d{4})-(\d{2})-(\d{2})$/', $d, $m) !== 1 || !checkdate((int) $m[2], (int) $m[3], (int) $m[1])) {
      respond(400, ['error' => 'invalid_shape']);
    }
  }
  if ($end !== null && $end < $start) respond(400, ['error' => 'end_before_start']);
  $doc = faelles_mutate(function ($doc) use ($start, $end) {
    $doc['startDate'] = $start;
    $doc['endDate'] = $end;
    $doc['updatedAt'] = date('c');
    return $doc;
  });
  respond(200, ['ok' => true, 'startDate' => faelles_start_date($doc), 'endDate' => faelles_end_date($doc), 'updatedAt' => $doc['updatedAt']]);
}

// Admin: sets the time a day column closes on its own date (see
// faelles_close_time). The reply's notice follows it while never set.
function faelles_set_close_time($body) {
  $time = $body['closeTime'] ?? null;
  if (!is_string($time) || preg_match(faelles_close_time_re(), $time) !== 1) respond(400, ['error' => 'invalid_shape']);
  $doc = faelles_mutate(function ($doc) use ($time) {
    $doc['closeTime'] = $time;
    $doc['updatedAt'] = date('c');
    return $doc;
  });
  respond(200, ['ok' => true, 'closeTime' => faelles_close_time($doc), 'notice' => faelles_notice($doc), 'updatedAt' => $doc['updatedAt']]);
}

// Admin: {amount} in kr (0 clears it), stored rounded to øre.
function faelles_set_egenbetaling($body) {
  $amount = $body['amount'] ?? null;
  if (!(is_int($amount) || is_float($amount)) || !is_finite((float) $amount) || $amount < 0 || $amount > 10000000) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $doc = faelles_mutate(function ($doc) use ($amount) {
    $doc['egenbetaling'] = round((float) $amount, 2);
    $doc['updatedAt'] = date('c');
    return $doc;
  });
  respond(200, ['ok' => true, 'egenbetaling' => faelles_egenbetaling($doc), 'updatedAt' => $doc['updatedAt']]);
}

// Boss: {columnWidths:{navn?, madforbehold?}} — full replace, like
// band_save_column_widths; shared by everyone viewing the sheet.
function faelles_save_column_widths($body) {
  $widths = $body['columnWidths'] ?? null;
  if (!is_array($widths)) respond(400, ['error' => 'invalid_shape']);
  $clean = [];
  foreach ($widths as $key => $px) {
    if (!in_array($key, ['navn', 'madforbehold'], true) || !is_int($px) || $px < 40 || $px > 1000) respond(400, ['error' => 'invalid_shape']);
    $clean[$key] = $px;
  }
  $doc = faelles_mutate(function ($doc) use ($clean) {
    $doc['columnWidths'] = $clean;
    $doc['updatedAt'] = date('c');
    return $doc;
  });
  respond(200, ['ok' => true, 'columnWidths' => faelles_column_widths($doc), 'updatedAt' => $doc['updatedAt']]);
}

// Boss: adds a Fællesspisning-only day column — never written to the
// public `calendar` resource (see the "+" button's own comment in
// faellesspisning.js), so this does NOT create a Kalender event.
function faelles_add_day($body) {
  $clean = faelles_validate_extra_day($body);
  if ($clean === null) respond(400, ['error' => 'invalid_shape']);
  $day = null;
  $doc = faelles_mutate(function ($doc) use ($clean, &$day) {
    $doc['extraDays'] = faelles_extra_days($doc);
    $day = ['id' => faelles_id(), 'date' => $clean['date'], 'title' => $clean['title']];
    $doc['extraDays'][] = $day;
    $doc['updatedAt'] = date('c');
    return $doc;
  });
  respond(200, ['ok' => true, 'day' => $day, 'extraDays' => $doc['extraDays'], 'updatedAt' => $doc['updatedAt']]);
}

// Boss: removes a Fællesspisning-only day column — the only way to
// correct a mistaken add, since it was never written to Kalender. Any
// row's `dayOverrides` entry referencing it is left alone (same "don't
// cross-validate against the live day-id list" posture as
// faelles_validate_day_overrides) — it just becomes an orphaned, invisible
// id until that row is next edited.
function faelles_delete_day($body) {
  $dayId = $body['dayId'] ?? '';
  if (!faelles_valid_id($dayId)) respond(400, ['error' => 'invalid_shape']);
  $doc = faelles_mutate(function ($doc) use ($dayId) {
    $doc['extraDays'] = array_values(array_filter(faelles_extra_days($doc), function ($d) use ($dayId) {
      return $d['id'] !== $dayId;
    }));
    $doc['updatedAt'] = date('c');
    return $doc;
  });
  respond(200, ['ok' => true, 'extraDays' => $doc['extraDays'], 'updatedAt' => $doc['updatedAt']]);
}

// Boss: hides a real (calendar-sourced) day column from just this sheet —
// data/calendar.json, and Kalender's own display of the event, are left
// completely untouched, only this document's own `hiddenDays` gains the
// id. Not a `faelles_valid_id()` hex string like a row/extra-day id — a
// calendar event's id comes from calendar.js's own generator (arbitrary
// alphanumeric), so this just bounds it as a plain non-empty string, same
// posture as faelles_validate_day_overrides. No cross-check against which day ids
// currently exist in the calendar either — a stale/already-removed id is
// harmless to hide, same "don't validate against a live external list"
// posture used throughout this file.
function faelles_hide_day($body) {
  $dayId = $body['dayId'] ?? '';
  if (!is_string($dayId) || $dayId === '' || mb_strlen($dayId) > 80) respond(400, ['error' => 'invalid_shape']);
  $doc = faelles_mutate(function ($doc) use ($dayId) {
    $doc['hiddenDays'] = faelles_hidden_days($doc);
    if (!in_array($dayId, $doc['hiddenDays'], true)) $doc['hiddenDays'][] = $dayId;
    $doc['updatedAt'] = date('c');
    return $doc;
  });
  respond(200, ['ok' => true, 'hiddenDays' => $doc['hiddenDays'], 'updatedAt' => $doc['updatedAt']]);
}

// The Egenbetaling as it stands, for faelles_archive: {egenbetaling, startDate,
// people: [{navn, source?, meals}]}, or null when there's nothing to split.
// Same day columns and default attendance as faellesspisning.js/budget.js
// (stregMadColumns/stregMadIsChecked, keep in sync), except that it stops at
// today: the revy is over, so a later day in Kalender is the next one's.
function faelles_mad_snapshot($doc) {
  $total = faelles_egenbetaling($doc);
  if ($total <= 0) return null;

  $idsByDate = [];
  foreach (faelles_extra_days($doc) as $d) {
    if (isset($d['id'], $d['date'])) $idsByDate[$d['date']]['extra'][] = (string) $d['id'];
  }
  // Without the calendar every share would be wrong, and the sheet is about
  // to be emptied, so stop rather than guess.
  $raw = @file_get_contents(rtrim(SITE_DATA_DIR, '/') . '/data/calendar.json');
  $events = is_string($raw) ? json_decode($raw, true) : null;
  if (is_array($events) && isset($events['events']) && is_array($events['events'])) $events = $events['events'];
  if (!is_array($events)) respond(500, ['error' => 'calendar_unavailable']);
  $hidden = array_map('strval', faelles_hidden_days($doc));
  $start = faelles_start_date($doc);
  $end = faelles_end_date($doc);
  foreach ($events as $ev) {
    if (!is_array($ev) || !isset($ev['id'], $ev['date']) || !in_array($ev['category'] ?? '', ['ove', 'forestilling'], true)) continue;
    if ($ev['date'] < $start || ($end !== null && $ev['date'] > $end)) continue;
    if (!in_array((string) $ev['id'], $hidden, true)) $idsByDate[$ev['date']]['calendar'][] = (string) $ev['id'];
  }

  $today = date('Y-m-d');

  $people = [];
  foreach (($doc['rows'] ?? []) as $row) {
    $overrides = is_array($row['dayOverrides'] ?? null) ? $row['dayOverrides'] : [];
    $joined = is_string($row['createdAt'] ?? null) && $row['createdAt'] !== '' ? substr($row['createdAt'], 0, 10) : $today;
    $meals = 0;
    foreach ($idsByDate as $date => $ids) {
      if ($date > $today) continue;
      $checked = ($row['attendanceMode'] ?? null) !== 'in' && $date >= $joined;
      // The first id with an override decides, Kalender's before the extra days.
      foreach (array_merge($ids['calendar'] ?? [], $ids['extra'] ?? []) as $id) {
        if (array_key_exists($id, $overrides)) { $checked = (bool) $overrides[$id]; break; }
      }
      if ($checked) $meals++;
    }
    if ($meals === 0) continue;
    $person = ['navn' => (string) ($row['answers']['navn'] ?? ''), 'meals' => $meals];
    if (isset($row['source'])) $person['source'] = $row['source'];
    $people[] = $person;
  }
  return $people ? ['egenbetaling' => $total, 'startDate' => $start, 'people' => $people, 'savedAt' => date('c')] : null;
}

// Koordinator's Afslut revyen. Saves what everyone owes for food on the
// active budget (streg.json's `mad`, names and meal counts only), then empties the
// sheet (rows, form, extra/hidden days and Egenbetaling) and starts it over
// from tomorrow, so this revy's days are gone too. The page's own
// settings (texts, closing time, default attendance, column widths) stay.
// Both happen under the sheet's lock and the budget is written first, so a
// failure there leaves the sheet untouched. Idempotent: an empty sheet has no
// Egenbetaling, so a re-run never overwrites the saved shares.
function faelles_archive() {
  faelles_maybe_sync(faelles_load());
  $saved = null;
  faelles_mutate(function ($doc) use (&$saved) {
    $mad = faelles_mad_snapshot($doc);
    if ($mad !== null) {
      $years = budget_load_years();
      $budgetId = $years['activeBudgetId'] ?? null;
      if (!budget_valid_budget_id($budgetId, $years)) respond(409, ['error' => 'no_active_budget']);
      budget_mutate($budgetId, 'streg.json', streg_default_doc(), function ($json) use ($mad) {
        // Another revy's shares: the active budget was never switched.
        if (isset($json['mad']['startDate']) && $json['mad']['startDate'] !== $mad['startDate']) {
          respond(409, ['error' => 'mad_already_saved']);
        }
        $json['mad'] = $mad;
        return $json;
      });
      $saved = $budgetId;
    }
    $kept = array_intersect_key($doc, array_flip(['notice', 'subNotice', 'closeTime', 'attendanceMode', 'columnWidths']));
    return array_merge(faelles_default_doc(), $kept, ['startDate' => date('Y-m-d', strtotime('+1 day')), 'endDate' => null, 'updatedAt' => date('c')]);
  });
  respond(200, ['ok' => true, 'budgetId' => $saved]);
}

function handle_faelles($action, $body, $level) {
  switch ($action) {
    case 'faelles_read':            return faelles_read($body);
    case 'faelles_summary':         return faelles_summary($body);
    case 'faelles_upsert_row':      return faelles_upsert_row($body, $level);
    case 'faelles_delete_row':      return faelles_delete_row($body);
    case 'faelles_save_connection': return faelles_save_connection($body, $level);
    case 'faelles_set_attendance_mode': return faelles_set_attendance_mode($body);
    case 'faelles_set_notice':      return faelles_set_notice($body);
    case 'faelles_save_column_widths': return faelles_save_column_widths($body);
    case 'faelles_add_day':         return faelles_add_day($body);
    case 'faelles_delete_day':      return faelles_delete_day($body);
    case 'faelles_hide_day':        return faelles_hide_day($body);
    case 'faelles_set_period':      return faelles_set_period($body);
    case 'faelles_set_close_time':  return faelles_set_close_time($body);
    case 'faelles_set_egenbetaling': return faelles_set_egenbetaling($body);
    case 'faelles_archive':         return faelles_archive();
  }
  respond(400, ['error' => 'unknown_action']);
}

// ── Bandet datastore (private, local files under BAND_DATA_DIR) ──
// One document per revy, keyed by its Arkiv folder:
//   BAND_DATA_DIR/<folder>/band.json             {rows, instruments, updatedAt}
//   BAND_DATA_DIR/<folder>/files/<rowId>/<fileId>.<ext>
// rows is one flat ordered list of {type:'section', title} headings and
// {type:'song', …sheet columns…, files:[…]} rows — each song row *is* a
// folder in the page's Noder tab. Files are stored under server-generated
// ids; the original filename is metadata only, so no client-chosen string
// ever becomes part of a path. Dispatched early (above), so everything here
// is a hoisted function rather than a top-level const.

function band_dir() {
  if (!defined('BAND_DATA_DIR') || !is_string(BAND_DATA_DIR) || BAND_DATA_DIR === '') {
    respond(500, ['error' => 'band_not_configured']);
  }
  return rtrim(BAND_DATA_DIR, '/');
}

// Same charset as Arkiv's slugifyFolderName() output.
function band_valid_folder($folder) {
  return is_string($folder) && preg_match('/^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/', $folder) === 1;
}

// The archive store (songs created in the page's Arkiv tab, not tied to
// any revy). Its leading underscore can never match band_valid_folder(),
// so it can't collide with an Arkiv year folder.
function band_archive_folder() {
  return '_arkiv';
}

function band_folder_from_body($body) {
  $folder = $body['folder'] ?? '';
  if ($folder !== band_archive_folder() && !band_valid_folder($folder)) respond(400, ['error' => 'bad_folder']);
  return $folder;
}

// Actions that never write — allowed on every folder at the revyst tier.
function band_action_is_read($action) {
  return in_array($action, ['band_read', 'band_file', 'band_archive_read', 'band_instances_read', 'band_leadsheet_read'], true);
}

// Below boss, only the active folder can be written; older revys, extra
// instances and the _arkiv store are read-only.
function band_folder_writable($folder) {
  if (!is_string($folder) || $folder === '' || $folder === band_archive_folder()) return false;
  return $folder === band_active_folder();
}

// BAND_DATA_DIR/settings.json = {activeFolder}. Unset → the current
// production's folder (data/config.json), so a fresh install just works.
function band_settings_path() {
  return band_dir() . '/settings.json';
}

function band_active_folder() {
  $path = band_settings_path();
  $doc = is_file($path) ? json_decode((string) file_get_contents($path), true) : null;
  $folder = is_array($doc) ? ($doc['activeFolder'] ?? null) : null;
  if (is_string($folder) && band_valid_folder($folder)) return $folder;
  return manus_current_production_folder() ?? '';
}

// null = back to following the current production.
function band_write_active_folder($folder) {
  band_ensure_dir(band_dir());
  $tmp = band_settings_path() . '.tmp';
  $json = json_encode(['activeFolder' => $folder], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
  if (@file_put_contents($tmp, $json, LOCK_EX) === false || !@rename($tmp, band_settings_path())) {
    respond(500, ['error' => 'band_storage_unavailable']);
  }
}

// {folder} — any valid revy/instance folder (the client offers the picker's
// list; a folder without a band.json yet reads as the default document).
function band_set_active_folder($body) {
  $folder = $body['folder'] ?? '';
  if (!band_valid_folder($folder)) respond(400, ['error' => 'bad_folder']);
  band_write_active_folder($folder);
  respond(200, ['ok' => true, 'activeFolder' => band_active_folder()]);
}

function band_valid_id($id) {
  return is_string($id) && preg_match('/^[0-9a-f]{8,40}$/', $id) === 1;
}

function band_id() {
  return dechex(time()) . bin2hex(random_bytes(4));
}

function band_allowed_exts() {
  return ['pdf', 'mscz', 'mscx'];
}

function band_max_upload_bytes() {
  return 15 * 1024 * 1024;
}

function band_song_text_fields() {
  return ['originaltitel', 'revytitel', 'originalToneart', 'revytoneart', 'arrangement', 'instruktoer', 'sangere'];
}

function band_song_status_fields() {
  return ['arrangementKlar'];
}

function band_ensure_dir($dir) {
  if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
    respond(500, ['error' => 'band_storage_unavailable']);
  }
}

function band_doc_path($folder) {
  return band_dir() . '/' . $folder . '/band.json';
}

function band_row_files_dir($folder, $rowId) {
  return band_dir() . '/' . $folder . '/files/' . $rowId;
}

// The instrument table from last year's sheet — only used when no other
// revy has one to copy from.
function band_seed_instruments($folder) {
  $seed = [
    ['Vokal', 'C'], ['Klaver', 'C'], ['Guitar', 'C'], ['Bas', 'C'], ['Trommer', ''],
    ['Trompet', 'Bb'], ['Alt Sax', 'Eb'], ['Tenor Sax', 'Bb'],
  ];
  $out = [];
  foreach ($seed as $i => $pair) {
    $out[] = ['id' => band_default_id($folder, 'instrument' . $i), 'navn' => '', 'name' => $pair[0], 'stemme' => $pair[1]];
  }
  return $out;
}

// Ids for a not-yet-written default document must be stable across reads:
// the page can act on a default row (rename a section, reorder) before
// anything is saved, and band_mutate() rebuilds the default at that point.
function band_default_id($folder, $salt) {
  return substr(sha1($folder . '/' . $salt), 0, 16);
}

// Only a revy being set up now inherits another revy's Bandmedlemmer: the
// active folder, the current production and extra instances (a Galla). An
// older Arkiv year without a document must not show this year's band.
function band_folder_inherits_members($folder) {
  if ($folder === band_active_folder() || $folder === manus_current_production_folder()) return true;
  foreach (band_instances_load() as $inst) {
    if (($inst['folder'] ?? null) === $folder) return true;
  }
  return false;
}

// A revy without a document yet: the three section headings from last
// year's sheet, and (for a revy being set up now) the instrument table of
// the most recently edited other revy (the band rarely changes year to year).
function band_default_doc($folder) {
  if ($folder === band_archive_folder()) {
    return ['rows' => [], 'instruments' => [], 'updatedAt' => null];
  }
  $rows = [];
  foreach (['Revysange', 'Pausefisk, sketchsange eller dansenumre', 'Bandintroer og -jingles'] as $i => $title) {
    $rows[] = ['id' => band_default_id($folder, 'section' . $i), 'type' => 'section', 'title' => $title];
  }
  if (!band_folder_inherits_members($folder)) {
    return ['rows' => $rows, 'instruments' => [], 'updatedAt' => null];
  }
  $instruments = null;
  $latest = '';
  foreach (glob(band_dir() . '/*/band.json') ?: [] as $path) {
    $other = basename(dirname($path));
    if ($other === $folder || $other === band_archive_folder()) continue;
    $doc = json_decode((string) @file_get_contents($path), true);
    if (!is_array($doc) || empty($doc['instruments']) || !is_array($doc['instruments'])) continue;
    $updatedAt = is_string($doc['updatedAt'] ?? null) ? $doc['updatedAt'] : '';
    if ($instruments === null || strcmp($updatedAt, $latest) > 0) {
      $instruments = $doc['instruments'];
      $latest = $updatedAt;
    }
  }
  return ['rows' => $rows, 'instruments' => $instruments ?? band_seed_instruments($folder), 'updatedAt' => null];
}

function band_load($folder) {
  return json_store_read(band_doc_path($folder)) ?? band_default_doc($folder);
}

// Locked read-modify-write of one revy's document.
function band_mutate($folder, $mutate) {
  band_ensure_dir(band_dir() . '/' . $folder);
  $default = function () use ($folder) { return band_default_doc($folder); };
  return json_store_mutate(band_doc_path($folder), $default, $mutate, 'band_storage_unavailable', true);
}

function band_read($body) {
  $folder = band_folder_from_body($body);
  $doc = band_load($folder);
  respond(200, [
    'ok' => true,
    'rows' => $doc['rows'] ?? [],
    'instruments' => $doc['instruments'] ?? [],
    'columnLabels' => (object) ($doc['columnLabels'] ?? []),
    'columnWidths' => (object) ($doc['columnWidths'] ?? []),
    'customColumns' => band_custom_columns($doc),
    'hiddenColumns' => band_hidden_columns($doc),
    'leadsheetKeys' => (object) band_leadsheet_keys($folder),
    'printActs' => (object) band_print_acts($doc),
    'updatedAt' => $doc['updatedAt'] ?? null,
  ]);
}

// ── Sheet columns: built-ins can be hidden, custom ones added ──
// customColumns [{key, label, type:'text'|'status'}] — values live on each
// song row under `key` like a built-in column's. hiddenColumns = built-in
// keys not shown; their values are kept, so re-adding brings them back.
// originaltitel can't be hidden (the Arkiv tab is keyed on it).
function band_custom_key_valid($key) {
  return is_string($key) && preg_match('/^c[0-9a-f]{8,40}$/', $key) === 1;
}

function band_custom_columns($doc) {
  $out = [];
  foreach (is_array($doc['customColumns'] ?? null) ? $doc['customColumns'] : [] as $col) {
    if (is_array($col) && band_custom_key_valid($col['key'] ?? null)) $out[] = $col;
  }
  return $out;
}

function band_custom_keys($doc, $type = null) {
  $keys = [];
  foreach (band_custom_columns($doc) as $col) {
    if ($type === null || ($col['type'] ?? 'text') === $type) $keys[] = $col['key'];
  }
  return $keys;
}

function band_hideable_columns() {
  return array_values(array_diff(array_merge(band_song_text_fields(), band_song_status_fields()), ['originaltitel']));
}

function band_hidden_columns($doc) {
  $hidden = is_array($doc['hiddenColumns'] ?? null) ? $doc['hiddenColumns'] : [];
  return array_values(array_intersect($hidden, band_hideable_columns()));
}

// {folder, customColumns:[{key?, label, type}], hiddenColumns:[keys]} — full
// replace. A custom column without a key is new; one left out is deleted
// together with its values, title and width.
function band_save_columns($body) {
  $folder = band_folder_from_body($body);
  $customIn = $body['customColumns'] ?? null;
  $hiddenIn = $body['hiddenColumns'] ?? null;
  if (!is_array($customIn) || !is_array($hiddenIn) || count($customIn) > 30) respond(400, ['error' => 'invalid_shape']);
  $custom = [];
  foreach ($customIn as $col) {
    $key = is_array($col) ? ($col['key'] ?? null) : null;
    $label = is_array($col) && is_string($col['label'] ?? null) ? trim($col['label']) : '';
    $type = is_array($col) ? ($col['type'] ?? 'text') : '';
    if (($key !== null && !band_custom_key_valid($key)) || $label === '' || mb_strlen($label) > 100
        || !in_array($type, ['text', 'status'], true)) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $custom[] = ['key' => $key ?? ('c' . band_id() . bin2hex(random_bytes(2))), 'label' => $label, 'type' => $type];
  }
  $hidden = [];
  foreach ($hiddenIn as $key) {
    if (!in_array($key, band_hideable_columns(), true)) respond(400, ['error' => 'invalid_shape']);
    if (!in_array($key, $hidden, true)) $hidden[] = $key;
  }
  $doc = band_mutate($folder, function ($doc) use ($custom, $hidden) {
    $keep = array_column($custom, 'key');
    $removed = array_diff(band_custom_keys($doc), $keep);
    if ($removed) {
      foreach ($doc['rows'] as &$row) {
        foreach ($removed as $key) unset($row[$key]);
      }
      unset($row);
      foreach (['columnLabels', 'columnWidths'] as $mapKey) {
        $map = (array) ($doc[$mapKey] ?? []);
        foreach ($removed as $key) unset($map[$key]);
        $doc[$mapKey] = (object) $map;
      }
    }
    $doc['customColumns'] = $custom;
    $doc['hiddenColumns'] = $hidden;
    return $doc;
  });
  respond(200, ['ok' => true, 'customColumns' => band_custom_columns($doc), 'hiddenColumns' => band_hidden_columns($doc)]);
}

// Validates the client's partial row. Returns the fields to merge (only the
// keys actually sent), or null on a bad shape.
function band_validate_row_fields($type, $rowIn, $doc) {
  $out = [];
  if ($type === 'section') {
    if (array_key_exists('title', $rowIn)) {
      if (!is_string($rowIn['title']) || mb_strlen($rowIn['title']) > 200) return null;
      $out['title'] = $rowIn['title'];
    }
    return $out;
  }
  foreach (array_merge(band_song_text_fields(), band_custom_keys($doc, 'text')) as $key) {
    if (!array_key_exists($key, $rowIn)) continue;
    if (!is_string($rowIn[$key]) || mb_strlen($rowIn[$key]) > 1000) return null;
    $out[$key] = $rowIn[$key];
  }
  foreach (array_merge(band_song_status_fields(), band_custom_keys($doc, 'status')) as $key) {
    if (!array_key_exists($key, $rowIn)) continue;
    if (!in_array($rowIn[$key], ['', 'delvis', 'klar'], true)) return null;
    $out[$key] = $rowIn[$key];
  }
  return $out;
}

function band_blank_song() {
  $row = ['type' => 'song'];
  foreach (band_song_text_fields() as $key) $row[$key] = '';
  foreach (band_song_status_fields() as $key) $row[$key] = '';
  $row['files'] = [];
  return $row;
}

// {folder, row:{id?, type, …fields}, afterId?} — create appends at the end
// (or right after afterId, when given); update merges only the sent fields.
function band_upsert_row($body) {
  $folder = band_folder_from_body($body);
  $rowIn = $body['row'] ?? null;
  if (!is_array($rowIn)) respond(400, ['error' => 'invalid_shape']);
  $rowId = $rowIn['id'] ?? null;
  if ($rowId !== null && !band_valid_id($rowId)) respond(400, ['error' => 'invalid_shape']);
  $type = $rowIn['type'] ?? 'song';
  if ($type !== 'song' && $type !== 'section') respond(400, ['error' => 'invalid_shape']);
  // Validated against the current custom columns (a column removed in the
  // same instant just drops that one value).
  $fields = band_validate_row_fields($type, $rowIn, band_load($folder));
  if ($fields === null) respond(400, ['error' => 'invalid_shape']);
  $afterId = $body['afterId'] ?? null;
  if ($afterId !== null && !band_valid_id($afterId)) respond(400, ['error' => 'invalid_shape']);

  $savedRow = null;
  band_mutate($folder, function ($doc) use ($rowId, $type, $fields, $afterId, &$savedRow) {
    if ($rowId !== null) {
      foreach ($doc['rows'] as &$row) {
        if ($row['id'] === $rowId) {
          if ($row['type'] !== $type) respond(400, ['error' => 'invalid_shape']);
          $row = array_merge($row, $fields);
          $savedRow = $row;
          break;
        }
      }
      unset($row);
      if ($savedRow === null) respond(404, ['error' => 'not_found']);
      return $doc;
    }
    $base = $type === 'section' ? ['type' => 'section', 'title' => ''] : band_blank_song();
    $savedRow = array_merge(['id' => band_id()], $base, $fields);
    $insertAt = count($doc['rows']);
    if ($afterId !== null) {
      foreach ($doc['rows'] as $i => $row) {
        if ($row['id'] === $afterId) { $insertAt = $i + 1; break; }
      }
    }
    array_splice($doc['rows'], $insertAt, 0, [$savedRow]);
    return $doc;
  });
  respond(200, ['ok' => true, 'row' => $savedRow]);
}

function band_remove_dir($dir) {
  if (!is_dir($dir)) return;
  foreach (glob($dir . '/*') ?: [] as $file) {
    if (is_file($file)) @unlink($file);
  }
  @rmdir($dir);
}

function band_delete_row($body) {
  $folder = band_folder_from_body($body);
  $rowId = $body['rowId'] ?? '';
  if (!band_valid_id($rowId)) respond(400, ['error' => 'invalid_shape']);
  band_mutate($folder, function ($doc) use ($rowId) {
    $doc['rows'] = array_values(array_filter($doc['rows'], function ($r) use ($rowId) {
      return $r['id'] !== $rowId;
    }));
    // ...and out of the Leadsheets tab's print order.
    if (is_array($doc['printActs'] ?? null)) {
      foreach ($doc['printActs'] as $code => $ids) {
        $doc['printActs'][$code] = array_values(array_filter((array) $ids, function ($id) use ($rowId) {
          return $id !== $rowId;
        }));
      }
    }
    return $doc;
  });
  band_remove_dir(band_row_files_dir($folder, $rowId));
  @unlink(band_leadsheet_path($folder, $rowId));
  respond(200, ['ok' => true]);
}

// {folder, order:[ids]} — must name exactly the current rows, so a reorder
// built on a stale page can't silently drop a row someone else just added.
function band_reorder($body) {
  $folder = band_folder_from_body($body);
  $order = $body['order'] ?? null;
  if (!is_array($order)) respond(400, ['error' => 'invalid_shape']);
  foreach ($order as $id) {
    if (!band_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  }
  $doc = band_mutate($folder, function ($doc) use ($order) {
    $byId = [];
    foreach ($doc['rows'] as $row) $byId[$row['id']] = $row;
    if (count($order) !== count($byId) || count(array_unique($order)) !== count($order)) {
      respond(409, ['error' => 'stale_rows']);
    }
    $next = [];
    foreach ($order as $id) {
      if (!isset($byId[$id])) respond(409, ['error' => 'stale_rows']);
      $next[] = $byId[$id];
    }
    $doc['rows'] = $next;
    return $doc;
  });
  respond(200, ['ok' => true, 'rows' => $doc['rows']]);
}

// {folder, instruments:[{id?, navn, name, stemme}]} — the Bandmedlemmer
// table (member's name, instrument, which key they read in). Full replace; a missing id
// is a new row.
function band_save_instruments($body) {
  $folder = band_folder_from_body($body);
  $list = $body['instruments'] ?? null;
  if (!is_array($list) || count($list) > 100) respond(400, ['error' => 'invalid_shape']);
  $clean = [];
  foreach ($list as $item) {
    if (!is_array($item)) respond(400, ['error' => 'invalid_shape']);
    $id = $item['id'] ?? null;
    $navn = $item['navn'] ?? '';
    $name = $item['name'] ?? '';
    $stemme = $item['stemme'] ?? '';
    if ($id !== null && !band_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
    foreach ([$navn, $name, $stemme] as $value) {
      if (!is_string($value) || mb_strlen($value) > 200) respond(400, ['error' => 'invalid_shape']);
    }
    $clean[] = ['id' => $id ?? band_id() . bin2hex(random_bytes(2)), 'navn' => $navn, 'name' => $name, 'stemme' => $stemme];
  }
  $doc = band_mutate($folder, function ($doc) use ($clean) {
    $doc['instruments'] = $clean;
    return $doc;
  });
  respond(200, ['ok' => true, 'instruments' => $doc['instruments']]);
}

// Column keys whose title can be renamed: every sheet column plus the
// Bandmedlemmer table's three.
function band_column_label_keys($doc) {
  return array_merge(band_song_text_fields(), band_song_status_fields(), band_custom_keys($doc), ['instrumentNavn', 'instrumentName', 'instrumentStemme']);
}

// {folder, columnLabels:{key: title}} — full replace; only renamed columns
// are stored (a missing key shows the page's default title).
function band_save_column_labels($body) {
  $folder = band_folder_from_body($body);
  $labels = $body['columnLabels'] ?? null;
  if (!is_array($labels)) respond(400, ['error' => 'invalid_shape']);
  $allowed = band_column_label_keys(band_load($folder));
  $clean = [];
  foreach ($labels as $key => $label) {
    if (!in_array($key, $allowed, true)) respond(400, ['error' => 'invalid_shape']);
    if (!is_string($label) || mb_strlen($label) > 100) respond(400, ['error' => 'invalid_shape']);
    if (trim($label) !== '') $clean[$key] = $label;
  }
  $doc = band_mutate($folder, function ($doc) use ($clean) {
    $doc['columnLabels'] = (object) $clean;
    return $doc;
  });
  respond(200, ['ok' => true, 'columnLabels' => (object) $doc['columnLabels']]);
}

// {folder, columnWidths:{key: px}} — full replace; only resized columns are
// stored (a missing key uses the page's default width). Shared per band
// folder, like the old spreadsheet's column widths.
function band_save_column_widths($body) {
  $folder = band_folder_from_body($body);
  $widths = $body['columnWidths'] ?? null;
  if (!is_array($widths)) respond(400, ['error' => 'invalid_shape']);
  $keys = array_merge(band_song_text_fields(), band_song_status_fields(), band_custom_keys(band_load($folder)));
  $clean = [];
  foreach ($widths as $key => $px) {
    if (!in_array($key, $keys, true) || !is_int($px) || $px < 40 || $px > 1000) respond(400, ['error' => 'invalid_shape']);
    $clean[$key] = $px;
  }
  $doc = band_mutate($folder, function ($doc) use ($clean) {
    $doc['columnWidths'] = (object) $clean;
    return $doc;
  });
  respond(200, ['ok' => true, 'columnWidths' => (object) $doc['columnWidths']]);
}

// {folder, rowId, name, contentBase64}. The file is written first (outside
// the document lock), then recorded; if the row vanished meanwhile the file
// is removed again.
function band_upload_file($body) {
  $folder = band_folder_from_body($body);
  $rowId = $body['rowId'] ?? '';
  $name = $body['name'] ?? '';
  if (!band_valid_id($rowId) || !is_string($name) || trim($name) === '' || mb_strlen($name) > 200) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $name = str_replace(['/', '\\', "\0"], '_', $name);
  $ext = strtolower(pathinfo($name, PATHINFO_EXTENSION));
  if (!in_array($ext, band_allowed_exts(), true)) respond(400, ['error' => 'bad_extension']);
  $raw = base64_decode((string) ($body['contentBase64'] ?? ''), true);
  if ($raw === false || $raw === '') respond(400, ['error' => 'invalid_content']);
  if (strlen($raw) > band_max_upload_bytes()) respond(413, ['error' => 'too_large']);

  $existing = band_load($folder);
  $rowExists = false;
  foreach ($existing['rows'] ?? [] as $row) {
    if ($row['id'] === $rowId && $row['type'] === 'song') { $rowExists = true; break; }
  }
  if (!$rowExists) respond(404, ['error' => 'not_found']);

  $fileId = band_id();
  $dir = band_row_files_dir($folder, $rowId);
  band_ensure_dir($dir);
  $path = $dir . '/' . $fileId . '.' . $ext;
  $tmp = $path . '.tmp';
  if (@file_put_contents($tmp, $raw) === false || !@rename($tmp, $path)) {
    @unlink($tmp);
    respond(500, ['error' => 'band_storage_unavailable']);
  }

  $meta = ['id' => $fileId, 'name' => $name, 'ext' => $ext, 'size' => strlen($raw), 'uploadedAt' => date('c')];
  $savedRow = null;
  try {
    band_mutate($folder, function ($doc) use ($rowId, $meta, $path, &$savedRow) {
      foreach ($doc['rows'] as &$row) {
        if ($row['id'] === $rowId && $row['type'] === 'song') {
          if (!isset($row['files']) || !is_array($row['files'])) $row['files'] = [];
          $row['files'][] = $meta;
          $savedRow = $row;
          break;
        }
      }
      unset($row);
      if ($savedRow === null) {
        @unlink($path);
        respond(404, ['error' => 'not_found']);
      }
      return $doc;
    });
  } catch (StoreError $e) {
    @unlink($path); // nothing points at it
    throw $e;
  }
  respond(200, ['ok' => true, 'row' => $savedRow, 'file' => $meta]);
}

function band_find_file_meta($doc, $rowId, $fileId) {
  foreach ($doc['rows'] ?? [] as $row) {
    if ($row['id'] !== $rowId) continue;
    foreach ($row['files'] ?? [] as $file) {
      if (($file['id'] ?? '') === $fileId) return $file;
    }
  }
  return null;
}

function band_delete_file($body) {
  $folder = band_folder_from_body($body);
  $rowId = $body['rowId'] ?? '';
  $fileId = $body['fileId'] ?? '';
  if (!band_valid_id($rowId) || !band_valid_id($fileId)) respond(400, ['error' => 'invalid_shape']);
  $removed = null;
  $savedRow = null;
  band_mutate($folder, function ($doc) use ($rowId, $fileId, &$removed, &$savedRow) {
    foreach ($doc['rows'] as &$row) {
      if ($row['id'] !== $rowId || !isset($row['files']) || !is_array($row['files'])) continue;
      $kept = [];
      foreach ($row['files'] as $file) {
        if (($file['id'] ?? '') === $fileId) $removed = $file;
        else $kept[] = $file;
      }
      $row['files'] = $kept;
      $savedRow = $row;
      break;
    }
    unset($row);
    return $doc;
  });
  if ($removed !== null && in_array($removed['ext'] ?? '', band_allowed_exts(), true)) {
    @unlink(band_row_files_dir($folder, $rowId) . '/' . $fileId . '.' . $removed['ext']);
  }
  respond(200, ['ok' => true, 'row' => $savedRow]);
}

// {folder, rowId, fileId, name} — `name` without extension; the stored
// extension is kept (the file on disk is keyed by id, so nothing moves).
function band_rename_file($body) {
  $folder = band_folder_from_body($body);
  $rowId = $body['rowId'] ?? '';
  $fileId = $body['fileId'] ?? '';
  $name = is_string($body['name'] ?? null) ? trim(str_replace(['/', '\\', "\0"], '-', $body['name'])) : '';
  if (!band_valid_id($rowId) || !band_valid_id($fileId) || $name === '' || mb_strlen($name) > 190) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $savedRow = null;
  band_mutate($folder, function ($doc) use ($rowId, $fileId, $name, &$savedRow) {
    foreach ($doc['rows'] as &$row) {
      if ($row['id'] !== $rowId || !isset($row['files']) || !is_array($row['files'])) continue;
      foreach ($row['files'] as $i => $file) {
        if (($file['id'] ?? '') !== $fileId) continue;
        $row['files'][$i]['name'] = $name . '.' . $file['ext'];
        $savedRow = $row;
      }
      break;
    }
    unset($row);
    if ($savedRow === null) respond(404, ['error' => 'not_found']);
    return $doc;
  });
  respond(200, ['ok' => true, 'row' => $savedRow]);
}

// Streams one file (fetched with the password, so files are never at a
// public URL). Overrides the JSON content-type header, like budget_receipt().
function band_file($body) {
  $folder = band_folder_from_body($body);
  $rowId = $body['rowId'] ?? '';
  $fileId = $body['fileId'] ?? '';
  if (!band_valid_id($rowId) || !band_valid_id($fileId)) respond(400, ['error' => 'invalid_shape']);
  $meta = band_find_file_meta(band_load($folder), $rowId, $fileId);
  if ($meta === null || !in_array($meta['ext'] ?? '', band_allowed_exts(), true)) respond(404, ['error' => 'not_found']);
  $path = band_row_files_dir($folder, $rowId) . '/' . $fileId . '.' . $meta['ext'];
  if (!is_file($path)) respond(404, ['error' => 'not_found']);
  $asciiName = preg_replace('/[^A-Za-z0-9._ -]/', '_', $meta['name']);
  header('Content-Type: ' . ($meta['ext'] === 'pdf' ? 'application/pdf' : 'application/octet-stream'));
  header('Content-Length: ' . filesize($path));
  header('Content-Disposition: attachment; filename="' . $asciiName . '"; filename*=UTF-8\'\'' . rawurlencode($meta['name']));
  readfile($path);
  exit;
}

// Arkiv tab: every titled song row across every revy's document plus the
// _arkiv store, as {folder, rowId, title, files}. The client merges equal
// titles into one card. A revy whose document can't be read is left out
// (its own tabs show the error).
function band_archive_read($body) {
  $songs = [];
  foreach (glob(band_dir() . '/*/band.json') ?: [] as $path) {
    $folder = basename(dirname($path));
    if ($folder !== band_archive_folder() && !band_valid_folder($folder)) continue;
    $doc = json_decode((string) @file_get_contents($path), true);
    if (!is_array($doc) || !is_array($doc['rows'] ?? null)) continue;
    foreach ($doc['rows'] as $row) {
      if (($row['type'] ?? '') !== 'song') continue;
      $title = trim((string) ($row['originaltitel'] ?? ''));
      if ($title === '') $title = trim((string) ($row['revytitel'] ?? ''));
      if ($title === '') continue;
      $songs[] = ['folder' => $folder, 'rowId' => $row['id'], 'title' => $title, 'files' => $row['files'] ?? []];
    }
  }
  respond(200, ['ok' => true, 'songs' => $songs]);
}

// ── Extra band instances (Galla etc.) ──
// Arkiv's revys are the default band folders; anything else the band plays
// (e.g. the yearly Galla) is registered here as {folder, name, year}. Each
// one's data is an ordinary band folder, so every row/file action and the
// Arkiv tab work on it unchanged. `folder` is slugified from the name once
// and never recomputed, so a rename can't orphan its data.
function band_instances_path() {
  return band_dir() . '/instances.json';
}

function band_instances_load() {
  $doc = json_store_load(band_instances_path(), []);
  return is_array($doc['instances'] ?? null) ? $doc['instances'] : [];
}

// Locked read-modify-write of the registry's list.
function band_instances_mutate($mutate) {
  band_ensure_dir(band_dir());
  return json_store_mutate(band_instances_path(), [], function ($doc) use ($mutate) {
    $list = $mutate(is_array($doc['instances'] ?? null) ? $doc['instances'] : []);
    return ['instances' => array_values($list)];
  }, 'band_storage_unavailable')['instances'];
}

// Port of koordinator.js's slugifyFolderName(), plus band_valid_folder()'s
// constraints (alphanumeric first char, max length).
function band_slugify_folder($name) {
  $s = strtr(trim($name), ['æ' => 'ae', 'ø' => 'oe', 'å' => 'aa', 'Æ' => 'Ae', 'Ø' => 'Oe', 'Å' => 'Aa']);
  $s = preg_replace('/\s+/', '_', $s);
  $s = preg_replace('/[^A-Za-z0-9_-]/', '', $s);
  $s = preg_replace('/^[_-]+|[_-]+$/', '', $s);
  $s = substr($s, 0, 70);
  return $s === '' ? 'Band' : $s;
}

function band_validate_instance_fields($body) {
  $name = is_string($body['name'] ?? null) ? trim(preg_replace('/\s+/', ' ', $body['name'])) : '';
  $year = $body['year'] ?? null;
  if (is_string($year) && preg_match('/^\d{4}$/', $year)) $year = (int) $year;
  if ($name === '' || mb_strlen($name) > 80 || !is_int($year) || $year < 1900 || $year > 2200) {
    respond(400, ['error' => 'invalid_shape']);
  }
  return [$name, $year];
}

function band_instances_read($body) {
  respond(200, ['ok' => true, 'instances' => band_instances_load(), 'activeFolder' => band_active_folder()]);
}

// {name, year, avoid?:[folders]} — `avoid` = Arkiv's year folders, which
// only the client knows; the slug gets a _2, _3, … suffix past any clash.
function band_instance_create($body) {
  [$name, $year] = band_validate_instance_fields($body);
  $avoid = [];
  foreach ((is_array($body['avoid'] ?? null) ? $body['avoid'] : []) as $folder) {
    if (is_string($folder) && strlen($folder) <= 100) $avoid[] = strtolower($folder);
  }
  $created = null;
  $list = band_instances_mutate(function ($list) use ($name, $year, $avoid, &$created) {
    $taken = $avoid;
    $taken[] = strtolower(band_archive_folder());
    foreach ($list as $inst) $taken[] = strtolower($inst['folder']);
    foreach (glob(band_dir() . '/*', GLOB_ONLYDIR) ?: [] as $dir) $taken[] = strtolower(basename($dir));
    $base = band_slugify_folder($name);
    $folder = $base;
    for ($n = 2; in_array(strtolower($folder), $taken, true); $n++) $folder = $base . '_' . $n;
    if (!band_valid_folder($folder)) respond(400, ['error' => 'bad_folder']);
    $created = ['folder' => $folder, 'name' => $name, 'year' => $year, 'createdAt' => date('c')];
    $list[] = $created;
    return $list;
  });
  respond(200, ['ok' => true, 'instance' => $created, 'instances' => $list]);
}

function band_instance_update($body) {
  $folder = $body['folder'] ?? '';
  if (!band_valid_folder($folder)) respond(400, ['error' => 'bad_folder']);
  [$name, $year] = band_validate_instance_fields($body);
  $list = band_instances_mutate(function ($list) use ($folder, $name, $year) {
    foreach ($list as &$inst) {
      if ($inst['folder'] === $folder) {
        $inst['name'] = $name;
        $inst['year'] = $year;
        return $list;
      }
    }
    unset($inst);
    respond(404, ['error' => 'not_found']);
  });
  respond(200, ['ok' => true, 'instances' => $list]);
}

function band_remove_tree($dir) {
  if (!is_dir($dir) || is_link($dir)) return;
  foreach (scandir($dir) ?: [] as $entry) {
    if ($entry === '.' || $entry === '..') continue;
    $path = $dir . '/' . $entry;
    if (is_dir($path) && !is_link($path)) band_remove_tree($path);
    else @unlink($path);
  }
  @rmdir($dir);
}

// Only a registered instance — never one of Arkiv's revys or _arkiv. The
// registry entry goes first, so a half-finished delete never leaves a
// listed instance without its data.
function band_instance_delete($body) {
  $folder = $body['folder'] ?? '';
  if (!band_valid_folder($folder)) respond(400, ['error' => 'bad_folder']);
  $found = false;
  $list = band_instances_mutate(function ($list) use ($folder, &$found) {
    $kept = [];
    foreach ($list as $inst) {
      if ($inst['folder'] === $folder) $found = true;
      else $kept[] = $inst;
    }
    return $kept;
  });
  if (!$found) respond(404, ['error' => 'not_found']);
  // A deleted active instance hands edit rights back to the current production.
  if (band_active_folder() === $folder) band_write_active_folder(null);
  band_remove_tree(band_dir() . '/' . $folder);
  respond(200, ['ok' => true, 'instances' => $list, 'activeFolder' => band_active_folder()]);
}

// ── Lead sheets (the Leadsheets tab; editor = vendor/leadsheets/) ──
// One sheet per song row: BAND_DATA_DIR/<folder>/leadsheets/<rowId>.json,
// the Lead Sheets editor's own JSON ({id, title, artist, key, elements, …}).
// A song without a file is an empty sheet the page builds from the row, so
// nothing is written until someone saves. Not for the _arkiv store.
function band_leadsheet_path($folder, $rowId) {
  return band_dir() . '/' . $folder . '/leadsheets/' . $rowId . '.json';
}

// {rowId: key} of the folder's saved sheets that have a key set (the
// Leadsheets cards show it moved by the row's Revytoneart).
function band_leadsheet_keys($folder) {
  $out = [];
  foreach (glob(band_dir() . '/' . $folder . '/leadsheets/*.json') ?: [] as $path) {
    $id = basename($path, '.json');
    if (!band_valid_id($id)) continue;
    $sheet = json_decode((string) file_get_contents($path), true);
    $key = is_array($sheet) && is_string($sheet['key'] ?? null) ? trim($sheet['key']) : '';
    if ($key !== '') $out[$id] = $key;
  }
  return $out;
}

function band_leadsheet_max_bytes() {
  return 1024 * 1024;
}

// {folder, rowId} -> the song row, or a 400/404.
function band_leadsheet_song($body) {
  $folder = band_folder_from_body($body);
  if ($folder === band_archive_folder()) respond(400, ['error' => 'bad_folder']);
  $rowId = $body['rowId'] ?? '';
  if (!band_valid_id($rowId)) respond(400, ['error' => 'invalid_shape']);
  foreach (band_load($folder)['rows'] ?? [] as $row) {
    if (($row['id'] ?? '') === $rowId && ($row['type'] ?? '') === 'song') return [$folder, $rowId, $row];
  }
  respond(404, ['error' => 'not_found']);
}

function band_leadsheet_read($body) {
  [$folder, $rowId, $row] = band_leadsheet_song($body);
  // null = never saved; the page then starts a new sheet, so one that can't
  // be read has to be an error, or the first save would replace it.
  $sheet = json_store_load(band_leadsheet_path($folder, $rowId), null);
  $rank = $GLOBALS['LEVEL_RANK'];
  respond(200, [
    'ok' => true,
    'sheet' => $sheet,
    'row' => [
      'originaltitel' => (string) ($row['originaltitel'] ?? ''),
      'revytitel' => (string) ($row['revytitel'] ?? ''),
      'revytoneart' => (string) ($row['revytoneart'] ?? ''),
    ],
    'isInstance' => in_array($folder, array_column(band_instances_load(), 'folder'), true),
    'writable' => $rank[$GLOBALS['level']] >= $rank['boss'] || band_folder_writable($folder),
  ]);
}

// {folder, rowId, sheet} — full replace. Write rights were checked at
// dispatch (band_folder_writable() below boss).
function band_leadsheet_save($body) {
  [$folder, $rowId] = band_leadsheet_song($body);
  $sheet = $body['sheet'] ?? null;
  if (!is_array($sheet) || !is_array($sheet['elements'] ?? null) || !array_is_list($sheet['elements'])) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $sheet['id'] = $rowId;
  $sheet['updated_at'] = date('c');
  $json = json_encode($sheet, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
  if ($json === false) respond(400, ['error' => 'invalid_shape']);
  if (strlen($json) > band_leadsheet_max_bytes()) respond(413, ['error' => 'too_large']);
  $dir = band_dir() . '/' . $folder . '/leadsheets';
  band_ensure_dir($dir);
  $path = band_leadsheet_path($folder, $rowId);
  $tmp = $path . '.' . bin2hex(random_bytes(4)) . '.tmp';
  if (@file_put_contents($tmp, $json . "\n", LOCK_EX) === false || !@rename($tmp, $path)) {
    @unlink($tmp);
    respond(500, ['error' => 'band_storage_unavailable']);
  }
  respond(200, ['ok' => true, 'updatedAt' => $sheet['updated_at']]);
}

// ── Print order (the Leadsheets tab's "Samlet PDF" card) ──
// band.json printActs = {<act code>: [song row ids]} — which songs go into
// the combined lead sheet PDF, act by act, in order. A song in no act is
// "Ikke placeret". Act codes mirror Manus's fixed skeleton (BAND_PRINT_ACTS
// in band.js).
function band_print_act_codes() {
  return ['1', '2', '3', 'E'];
}

// The stored order, limited to known acts and to song rows that still exist
// (each song in at most one place).
function band_print_acts($doc) {
  $songs = [];
  foreach ($doc['rows'] ?? [] as $row) {
    if (($row['type'] ?? '') === 'song') $songs[$row['id']] = true;
  }
  $stored = is_array($doc['printActs'] ?? null) ? $doc['printActs'] : [];
  $seen = [];
  $out = [];
  foreach (band_print_act_codes() as $code) {
    $out[$code] = [];
    foreach (is_array($stored[$code] ?? null) ? $stored[$code] : [] as $id) {
      if (!is_string($id) || !isset($songs[$id]) || isset($seen[$id])) continue;
      $seen[$id] = true;
      $out[$code][] = $id;
    }
  }
  return $out;
}

// {folder, printActs:{code:[ids]}} — full replace (last save wins); ids
// that aren't songs (any more) are dropped rather than refused.
function band_save_print_acts($body) {
  $folder = band_folder_from_body($body);
  $acts = $body['printActs'] ?? null;
  if (!is_array($acts)) respond(400, ['error' => 'invalid_shape']);
  foreach ($acts as $code => $ids) {
    if (!in_array((string) $code, band_print_act_codes(), true) || !is_array($ids)) respond(400, ['error' => 'invalid_shape']);
    foreach ($ids as $id) {
      if (!band_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
    }
  }
  $doc = band_mutate($folder, function ($doc) use ($acts) {
    $doc['printActs'] = $acts;
    $doc['printActs'] = band_print_acts($doc);
    return $doc;
  });
  respond(200, ['ok' => true, 'printActs' => (object) band_print_acts($doc)]);
}

function handle_band($action, $body) {
  switch ($action) {
    case 'band_read':             return band_read($body);
    case 'band_upsert_row':       return band_upsert_row($body);
    case 'band_delete_row':       return band_delete_row($body);
    case 'band_reorder':          return band_reorder($body);
    case 'band_save_instruments': return band_save_instruments($body);
    case 'band_save_column_labels': return band_save_column_labels($body);
    case 'band_save_column_widths': return band_save_column_widths($body);
    case 'band_save_columns':       return band_save_columns($body);
    case 'band_upload_file':      return band_upload_file($body);
    case 'band_delete_file':      return band_delete_file($body);
    case 'band_rename_file':      return band_rename_file($body);
    case 'band_file':             return band_file($body);
    case 'band_archive_read':     return band_archive_read($body);
    case 'band_instances_read':   return band_instances_read($body);
    case 'band_instance_create':  return band_instance_create($body);
    case 'band_instance_update':  return band_instance_update($body);
    case 'band_instance_delete':  return band_instance_delete($body);
    case 'band_set_active_folder': return band_set_active_folder($body);
    case 'band_leadsheet_read':   return band_leadsheet_read($body);
    case 'band_leadsheet_save':   return band_leadsheet_save($body);
    case 'band_save_print_acts':  return band_save_print_acts($body);
  }
  respond(400, ['error' => 'unknown_action']);
}

// ── Kostumetinder datastore (private, local files under KOSTUME_DATA_DIR) ──
//   KOSTUME_DATA_DIR/<folder>/kostumer.json
//     {rows, columnLabels, columnWidths, customColumns, hiddenColumns, updatedAt}
// One sheet per revy; the folder comes from the body (validated at
// dispatch, which also limits writes below boss). rows = [{id, jegMangler, scene, navn, jegHarDet, note,
// status, …custom keys}] — status '' (Søger) / 'laant' / 'returneret'. A trimmed copy of the band_* sheet handlers (no sections,
// files or extra instances). Dispatched early, so hoisted functions only.

function kostume_dir() {
  if (!defined('KOSTUME_DATA_DIR') || !is_string(KOSTUME_DATA_DIR) || KOSTUME_DATA_DIR === '') {
    respond(500, ['error' => 'kostume_not_configured']);
  }
  return rtrim(KOSTUME_DATA_DIR, '/');
}

function kostume_text_fields() {
  return ['jegMangler', 'scene', 'navn', 'jegHarDet', 'note'];
}

// The rightmost Søger/Lånt/Returneret toggle; '' = Søger (the default).
function kostume_status_values() {
  return ['', 'laant', 'returneret'];
}

// Can't be hidden: a sheet always keeps at least this column.
function kostume_locked_column() {
  return 'jegMangler';
}

function kostume_default_row_count() {
  return 10;
}

function kostume_ensure_dir($dir) {
  if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
    respond(500, ['error' => 'kostume_storage_unavailable']);
  }
}

function kostume_doc_path($folder) {
  return kostume_dir() . '/' . $folder . '/kostumer.json';
}

// Stable across reads (like band_default_id()), so a default row can be
// edited or moved before anything is written.
function kostume_default_id($folder, $salt) {
  return substr(sha1('kostume/' . $folder . '/' . $salt), 0, 16);
}

function kostume_blank_row() {
  $row = [];
  foreach (kostume_text_fields() as $key) $row[$key] = '';
  $row['status'] = '';
  return $row;
}

function kostume_default_doc($folder) {
  $rows = [];
  for ($i = 0; $i < kostume_default_row_count(); $i++) {
    $rows[] = array_merge(['id' => kostume_default_id($folder, 'row' . $i)], kostume_blank_row());
  }
  return ['rows' => $rows, 'updatedAt' => null];
}

function kostume_load($folder) {
  return json_store_read(kostume_doc_path($folder)) ?? kostume_default_doc($folder);
}

function kostume_mutate($folder, $mutate) {
  kostume_ensure_dir(kostume_dir() . '/' . $folder);
  $default = function () use ($folder) { return kostume_default_doc($folder); };
  return json_store_mutate(kostume_doc_path($folder), $default, $mutate, 'kostume_storage_unavailable', true);
}

function kostume_valid_id($id) {
  return is_string($id) && preg_match('/^[0-9a-f]{8,40}$/', $id) === 1;
}

function kostume_id() {
  return dechex(time()) . bin2hex(random_bytes(4));
}

function kostume_custom_key_valid($key) {
  return is_string($key) && preg_match('/^c[0-9a-f]{8,40}$/', $key) === 1;
}

// customColumns [{key, label}] — text only; values live on each row under key.
function kostume_custom_columns($doc) {
  $out = [];
  foreach (is_array($doc['customColumns'] ?? null) ? $doc['customColumns'] : [] as $col) {
    if (is_array($col) && kostume_custom_key_valid($col['key'] ?? null)) $out[] = $col;
  }
  return $out;
}

function kostume_custom_keys($doc) {
  return array_column(kostume_custom_columns($doc), 'key');
}

function kostume_hideable_columns() {
  return array_values(array_diff(array_merge(kostume_text_fields(), ['status']), [kostume_locked_column()]));
}

function kostume_hidden_columns($doc) {
  $hidden = is_array($doc['hiddenColumns'] ?? null) ? $doc['hiddenColumns'] : [];
  return array_values(array_intersect($hidden, kostume_hideable_columns()));
}

// Every column key (labels/widths); status is validated on its own.
function kostume_value_keys($doc) {
  return array_merge(kostume_text_fields(), ['status'], kostume_custom_keys($doc));
}

function kostume_read($folder, $body) {
  $doc = kostume_load($folder);
  respond(200, [
    'ok' => true,
    'folder' => $folder,
    'rows' => $doc['rows'] ?? [],
    'columnLabels' => (object) ($doc['columnLabels'] ?? []),
    'columnWidths' => (object) ($doc['columnWidths'] ?? []),
    'customColumns' => kostume_custom_columns($doc),
    'hiddenColumns' => kostume_hidden_columns($doc),
    'updatedAt' => $doc['updatedAt'] ?? null,
  ]);
}

// {row:{id?, …fields}, afterId?} — create appends at the end (or right after
// afterId); update merges only the sent fields.
function kostume_upsert_row($folder, $body) {
  $rowIn = $body['row'] ?? null;
  if (!is_array($rowIn)) respond(400, ['error' => 'invalid_shape']);
  $rowId = $rowIn['id'] ?? null;
  if ($rowId !== null && !kostume_valid_id($rowId)) respond(400, ['error' => 'invalid_shape']);
  $fields = [];
  if (array_key_exists('status', $rowIn)) {
    if (!in_array($rowIn['status'], kostume_status_values(), true)) respond(400, ['error' => 'invalid_shape']);
    $fields['status'] = $rowIn['status'];
  }
  foreach (kostume_value_keys(kostume_load($folder)) as $key) {
    if ($key === 'status' || !array_key_exists($key, $rowIn)) continue;
    if (!is_string($rowIn[$key]) || mb_strlen($rowIn[$key]) > 1000) respond(400, ['error' => 'invalid_shape']);
    $fields[$key] = $rowIn[$key];
  }
  $afterId = $body['afterId'] ?? null;
  if ($afterId !== null && !kostume_valid_id($afterId)) respond(400, ['error' => 'invalid_shape']);

  $savedRow = null;
  kostume_mutate($folder, function ($doc) use ($rowId, $fields, $afterId, &$savedRow) {
    if ($rowId !== null) {
      foreach ($doc['rows'] as &$row) {
        if ($row['id'] === $rowId) {
          $row = array_merge($row, $fields);
          $savedRow = $row;
          break;
        }
      }
      unset($row);
      if ($savedRow === null) respond(404, ['error' => 'not_found']);
      return $doc;
    }
    $savedRow = array_merge(['id' => kostume_id()], kostume_blank_row(), $fields);
    $insertAt = count($doc['rows']);
    if ($afterId !== null) {
      foreach ($doc['rows'] as $i => $row) {
        if ($row['id'] === $afterId) { $insertAt = $i + 1; break; }
      }
    }
    array_splice($doc['rows'], $insertAt, 0, [$savedRow]);
    return $doc;
  });
  respond(200, ['ok' => true, 'row' => $savedRow]);
}

function kostume_delete_row($folder, $body) {
  $rowId = $body['rowId'] ?? '';
  if (!kostume_valid_id($rowId)) respond(400, ['error' => 'invalid_shape']);
  kostume_mutate($folder, function ($doc) use ($rowId) {
    $doc['rows'] = array_values(array_filter($doc['rows'], function ($r) use ($rowId) {
      return $r['id'] !== $rowId;
    }));
    return $doc;
  });
  respond(200, ['ok' => true]);
}

// {order:[ids]} — must name exactly the current rows (409 stale_rows).
function kostume_reorder($folder, $body) {
  $order = $body['order'] ?? null;
  if (!is_array($order)) respond(400, ['error' => 'invalid_shape']);
  foreach ($order as $id) {
    if (!kostume_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  }
  $doc = kostume_mutate($folder, function ($doc) use ($order) {
    $byId = [];
    foreach ($doc['rows'] as $row) $byId[$row['id']] = $row;
    if (count($order) !== count($byId) || count(array_unique($order)) !== count($order)) {
      respond(409, ['error' => 'stale_rows']);
    }
    $next = [];
    foreach ($order as $id) {
      if (!isset($byId[$id])) respond(409, ['error' => 'stale_rows']);
      $next[] = $byId[$id];
    }
    $doc['rows'] = $next;
    return $doc;
  });
  respond(200, ['ok' => true, 'rows' => $doc['rows']]);
}

// {customColumns:[{key?, label}], hiddenColumns:[keys]} — full replace. A
// custom column without a key is new; one left out is deleted together with
// its values, title and width.
function kostume_save_columns($folder, $body) {
  $customIn = $body['customColumns'] ?? null;
  $hiddenIn = $body['hiddenColumns'] ?? null;
  if (!is_array($customIn) || !is_array($hiddenIn) || count($customIn) > 30) respond(400, ['error' => 'invalid_shape']);
  $custom = [];
  foreach ($customIn as $col) {
    $key = is_array($col) ? ($col['key'] ?? null) : null;
    $label = is_array($col) && is_string($col['label'] ?? null) ? trim($col['label']) : '';
    if (($key !== null && !kostume_custom_key_valid($key)) || $label === '' || mb_strlen($label) > 100) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $custom[] = ['key' => $key ?? ('c' . kostume_id() . bin2hex(random_bytes(2))), 'label' => $label];
  }
  $hidden = [];
  foreach ($hiddenIn as $key) {
    if (!in_array($key, kostume_hideable_columns(), true)) respond(400, ['error' => 'invalid_shape']);
    if (!in_array($key, $hidden, true)) $hidden[] = $key;
  }
  $doc = kostume_mutate($folder, function ($doc) use ($custom, $hidden) {
    $removed = array_diff(kostume_custom_keys($doc), array_column($custom, 'key'));
    if ($removed) {
      foreach ($doc['rows'] as &$row) {
        foreach ($removed as $key) unset($row[$key]);
      }
      unset($row);
      foreach (['columnLabels', 'columnWidths'] as $mapKey) {
        $map = (array) ($doc[$mapKey] ?? []);
        foreach ($removed as $key) unset($map[$key]);
        $doc[$mapKey] = (object) $map;
      }
    }
    $doc['customColumns'] = $custom;
    $doc['hiddenColumns'] = $hidden;
    return $doc;
  });
  respond(200, ['ok' => true, 'customColumns' => kostume_custom_columns($doc), 'hiddenColumns' => kostume_hidden_columns($doc)]);
}

// {columnLabels:{key: title}} — full replace; only renamed columns are stored.
function kostume_save_column_labels($folder, $body) {
  $labels = $body['columnLabels'] ?? null;
  if (!is_array($labels)) respond(400, ['error' => 'invalid_shape']);
  $allowed = kostume_value_keys(kostume_load($folder));
  $clean = [];
  foreach ($labels as $key => $label) {
    if (!in_array($key, $allowed, true)) respond(400, ['error' => 'invalid_shape']);
    if (!is_string($label) || mb_strlen($label) > 100) respond(400, ['error' => 'invalid_shape']);
    if (trim($label) !== '') $clean[$key] = $label;
  }
  $doc = kostume_mutate($folder, function ($doc) use ($clean) {
    $doc['columnLabels'] = (object) $clean;
    return $doc;
  });
  respond(200, ['ok' => true, 'columnLabels' => (object) $doc['columnLabels']]);
}

// {columnWidths:{key: px}} — full replace; only resized columns are stored.
function kostume_save_column_widths($folder, $body) {
  $widths = $body['columnWidths'] ?? null;
  if (!is_array($widths)) respond(400, ['error' => 'invalid_shape']);
  $keys = kostume_value_keys(kostume_load($folder));
  $clean = [];
  foreach ($widths as $key => $px) {
    if (!in_array($key, $keys, true) || !is_int($px) || $px < 40 || $px > 1000) respond(400, ['error' => 'invalid_shape']);
    $clean[$key] = $px;
  }
  $doc = kostume_mutate($folder, function ($doc) use ($clean) {
    $doc['columnWidths'] = (object) $clean;
    return $doc;
  });
  respond(200, ['ok' => true, 'columnWidths' => (object) $doc['columnWidths']]);
}

function handle_kostume($action, $folder, $body) {
  switch ($action) {
    case 'kostume_read':               return kostume_read($folder, $body);
    case 'kostume_upsert_row':         return kostume_upsert_row($folder, $body);
    case 'kostume_delete_row':         return kostume_delete_row($folder, $body);
    case 'kostume_reorder':            return kostume_reorder($folder, $body);
    case 'kostume_save_columns':       return kostume_save_columns($folder, $body);
    case 'kostume_save_column_labels': return kostume_save_column_labels($folder, $body);
    case 'kostume_save_column_widths': return kostume_save_column_widths($folder, $body);
  }
  respond(400, ['error' => 'unknown_action']);
}

// ── Rekvisitten datastore (private, local files under REKVISIT_DATA_DIR) ──
//   REKVISIT_DATA_DIR/<folder>/rekvisitten.json
//     {sheets: {rekvisitter, hvem, indkob, braend, bosser}, updatedAt}
// A row sheet is {rows, columnLabels, columnWidths, customColumns,
// hiddenColumns}; hvem adds {extraDays:[{id,date,title}], hiddenDays:[date]}
// and its rows carry days:{YYYY-MM-DD: text}. A sheets.regnskab from when
// there was a Regnskab tab stays in the file, unused (each write replaces
// only its own sheet).
// braend (the Brændimprægnering tab) has no rows of its own — it shows
// Rekvisitter's rows, whose braendNote/braend/braendProgress fields it
// edits — so it only stores titles/widths. bosser (boss-only) likewise
// lists hvem's rows and edits their bossEnDag/bossToDage/bossNote, which
// rekvisit_read leaves out below boss. Rekvisitter rows carry rowColor
// ('' | green | orange | red).
// The folder comes from the body (any revy can be read); the dispatch
// block limits writes below boss to the current production. A copy of the
// kostume_* handlers generalised to several sheets. Dispatched early, so
// hoisted functions only.

function rekvisit_dir() {
  if (!defined('REKVISIT_DATA_DIR') || !is_string(REKVISIT_DATA_DIR) || REKVISIT_DATA_DIR === '') {
    respond(500, ['error' => 'rekvisit_not_configured']);
  }
  return rtrim(REKVISIT_DATA_DIR, '/');
}

// Same charset as Arkiv's slugifyFolderName() output (band_valid_folder()).
function rekvisit_folder_from_body($body) {
  $folder = $body['folder'] ?? '';
  if (!is_string($folder) || preg_match('/^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/', $folder) !== 1) {
    respond(400, ['error' => 'bad_folder']);
  }
  return $folder;
}

// Built-in columns per sheet: fields = [key => 'text'|'status'|'progress'
// (an int 0-100)|'count' (an int 0-999)] stored on
// each row; locked = can't be hidden; custom = text columns can be added;
// extraKeys = rename/resize-only keys (derived or borrowed columns).
// Mirrors REKVISIT_SHEETS in rekvisit.js.
function rekvisit_sheet_defs() {
  return [
    'rekvisitter' => [
      'rows' => true, 'locked' => 'rekvisit', 'custom' => true, 'extraKeys' => [],
      'fields' => [
        'rekvisit' => 'text', 'scene' => 'text', 'instruktoer' => 'text', 'kommentar' => 'text',
        'type' => 'text', 'ansvarlig' => 'text', 'ekstra' => 'text',
        'progress' => 'progress', 'braend' => 'status', 'braendNote' => 'text',
        'braendProgress' => 'progress', 'rowColor' => 'status',
        // Status as an amount instead of a percentage (progressCount of
        // progressTotal); progress then follows, see rekvisit_derive_progress().
        'progressMode' => 'status', 'progressTotal' => 'count', 'progressCount' => 'count',
      ],
      // braend/braendNote/braendProgress only show on the
      // Brændimprægnering tab; progress is never hideable; rowColor is the
      // row's background on the Rekvisitter tab.
      'hideable' => ['scene', 'instruktoer', 'kommentar', 'type', 'ansvarlig', 'ekstra'],
    ],
    'hvem' => [
      'rows' => true, 'locked' => 'navn', 'custom' => false, 'extraKeys' => [],
      // boss* are edited on the Bosser tab (boss-only, see rekvisit_boss_keys()).
      'fields' => ['navn' => 'text', 'bossEnDag' => 'status', 'bossToDage' => 'status', 'bossNote' => 'text'],
      'hideable' => [],
    ],
    'indkob' => [
      'rows' => true, 'locked' => 'hvad', 'custom' => true, 'extraKeys' => [],
      'fields' => ['hvad' => 'text', 'hvor' => 'text', 'forventetPris' => 'text', 'faktiskPris' => 'text', 'kobt' => 'status'],
      'hideable' => ['hvor', 'forventetPris', 'faktiskPris', 'kobt'],
    ],
    'braend' => [
      'rows' => false, 'locked' => null, 'custom' => false,
      // kommentar/progress were shown here before; kept so stored titles
      // still validate.
      'extraKeys' => ['rekvisit', 'kommentar', 'progress', 'braendNote', 'braend', 'braendProgress'],
      'fields' => [], 'hideable' => [],
    ],
    // Boss-only tab listing Hvem, hvornår?'s rows (their boss* fields), so
    // like braend it only stores titles/widths.
    'bosser' => [
      'rows' => false, 'locked' => null, 'custom' => false,
      'extraKeys' => ['navn', 'bossEnDag', 'bossToDage', 'bossNote'],
      'fields' => [], 'hideable' => [],
    ],
  ];
}

// The hvem row fields only boss/admin may read or write (the Bosser tab).
function rekvisit_boss_keys() {
  return ['bossEnDag', 'bossToDage', 'bossNote'];
}

// A row as sent back to the client: below boss without the boss keys.
function rekvisit_row_out($row, $isBoss) {
  if (!$isBoss) {
    foreach (rekvisit_boss_keys() as $key) unset($row[$key]);
  }
  return $row;
}

// Pill values per status column; '' is each one's default.
function rekvisit_status_values($sheet, $key) {
  $map = [
    'rekvisitter/braend' => ['', 'enside', 'begge', 'skalikke'],
    'indkob/kobt' => ['', 'ja'],
    'hvem/bossEnDag' => ['', 'tjek'],
    'hvem/bossToDage' => ['', 'tjek'],
    'rekvisitter/rowColor' => ['', 'green', 'orange', 'red'],
    'rekvisitter/progressMode' => ['', 'antal'],
  ];
  return $map[$sheet . '/' . $key] ?? [''];
}

function rekvisit_sheet_def($sheet, $needRows) {
  $defs = rekvisit_sheet_defs();
  if (!is_string($sheet) || !isset($defs[$sheet]) || ($needRows && !$defs[$sheet]['rows'])) {
    respond(400, ['error' => 'bad_sheet']);
  }
  return $defs[$sheet];
}

function rekvisit_default_row_count() {
  return 10;
}

function rekvisit_doc_path($folder) {
  return rekvisit_dir() . '/' . $folder . '/rekvisitten.json';
}

// Stable across reads (like kostume_default_id()), so a default row can be
// edited or moved before anything is written.
function rekvisit_default_id($folder, $salt) {
  return substr(sha1('rekvisit/' . $folder . '/' . $salt), 0, 16);
}

function rekvisit_valid_id($id) {
  return is_string($id) && preg_match('/^[0-9a-f]{8,40}$/', $id) === 1;
}

function rekvisit_id() {
  return dechex(time()) . bin2hex(random_bytes(4));
}

function rekvisit_valid_date($date) {
  return is_string($date) && preg_match('/^\d{4}-\d{2}-\d{2}$/', $date) === 1;
}

function rekvisit_custom_key_valid($key) {
  return is_string($key) && preg_match('/^c[0-9a-f]{8,40}$/', $key) === 1;
}

function rekvisit_blank_row($sheet) {
  $row = [];
  foreach (rekvisit_sheet_defs()[$sheet]['fields'] as $key => $type) $row[$key] = ($type === 'progress' || $type === 'count') ? 0 : '';
  if ($sheet === 'hvem') $row['days'] = (object) [];
  return $row;
}

// The sheet as stored, with every field back-filled (a sheet that was
// never written reads as its default: blank rows with stable ids).
function rekvisit_sheet($doc, $folder, $sheet) {
  $def = rekvisit_sheet_defs()[$sheet];
  $stored = is_array($doc['sheets'][$sheet] ?? null) ? $doc['sheets'][$sheet] : null;
  $out = $stored ?? [];
  if ($def['rows'] && !is_array($out['rows'] ?? null)) {
    $out['rows'] = [];
    for ($i = 0; $i < rekvisit_default_row_count(); $i++) {
      $out['rows'][] = array_merge(['id' => rekvisit_default_id($folder, $sheet . '/row' . $i)], rekvisit_blank_row($sheet));
    }
  }
  $out['columnLabels'] = (object) ($out['columnLabels'] ?? []);
  $out['columnWidths'] = (object) ($out['columnWidths'] ?? []);
  if ($def['custom']) {
    $custom = [];
    foreach (is_array($out['customColumns'] ?? null) ? $out['customColumns'] : [] as $col) {
      if (is_array($col) && rekvisit_custom_key_valid($col['key'] ?? null)) $custom[] = $col;
    }
    $out['customColumns'] = $custom;
  }
  if ($def['hideable']) {
    $hidden = is_array($out['hiddenColumns'] ?? null) ? $out['hiddenColumns'] : [];
    $out['hiddenColumns'] = array_values(array_intersect($hidden, $def['hideable']));
  }
  if ($sheet === 'hvem') {
    $out['extraDays'] = array_values(array_filter(is_array($out['extraDays'] ?? null) ? $out['extraDays'] : [], function ($d) {
      return is_array($d) && rekvisit_valid_id($d['id'] ?? null) && rekvisit_valid_date($d['date'] ?? null);
    }));
    $out['hiddenDays'] = array_values(array_filter(is_array($out['hiddenDays'] ?? null) ? $out['hiddenDays'] : [], 'rekvisit_valid_date'));
    foreach ($out['rows'] as &$row) {
      $row['days'] = (object) (is_array($row['days'] ?? null) ? $row['days'] : []);
    }
    unset($row);
  }
  if ($sheet === 'rekvisitter') {
    // Rekvisitter starts with 50 rows. A sheet with fewer (written before
    // that, or never written) is padded once with blank rows whose ids
    // depend only on their slot; the flag is stored with the first write,
    // so rows deleted after that stay deleted.
    if (empty($out['minRowsApplied'])) {
      for ($i = count($out['rows']); $i < 50; $i++) {
        $out['rows'][] = array_merge(['id' => rekvisit_default_id($folder, 'rekvisitter/pad' . $i)], rekvisit_blank_row($sheet));
      }
      $out['minRowsApplied'] = true;
    }
    // progress replaced the old status pill (Færdig = 100%, I gang = 50%).
    foreach ($out['rows'] as &$row) {
      if (!is_int($row['progress'] ?? null)) {
        $legacy = ['faerdig' => 100, 'igang' => 50];
        $row['progress'] = $legacy[$row['status'] ?? ''] ?? 0;
      }
      // The Brændimprægnering tab's own progress, separate from progress.
      if (!is_int($row['braendProgress'] ?? null)) $row['braendProgress'] = 0;
      // Brændimprægneret's old "Ja" became "Begge sider!".
      if (($row['braend'] ?? '') === 'ja') $row['braend'] = 'begge';
    }
    unset($row);
    $out['groupLabels'] = (object) ($out['groupLabels'] ?? []);
  }
  return $out;
}

function rekvisit_custom_keys($sheetDoc) {
  return array_column(is_array($sheetDoc['customColumns'] ?? null) ? $sheetDoc['customColumns'] : [], 'key');
}

// Every key a row of this sheet may carry (status ones included).
function rekvisit_value_keys($sheet, $sheetDoc) {
  return array_merge(array_keys(rekvisit_sheet_defs()[$sheet]['fields']), rekvisit_custom_keys($sheetDoc));
}

// Keys whose title/width can be stored.
function rekvisit_label_keys($sheet, $sheetDoc) {
  return array_merge(rekvisit_value_keys($sheet, $sheetDoc), rekvisit_sheet_defs()[$sheet]['extraKeys']);
}

function rekvisit_load($folder) {
  return json_store_load(rekvisit_doc_path($folder), ['sheets' => [], 'updatedAt' => null]);
}

// Locked read-modify-write of one sheet.
// $mutate gets the back-filled sheet and returns it.
function rekvisit_mutate($folder, $sheet, $mutate) {
  $dir = rekvisit_dir() . '/' . $folder;
  if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
    respond(500, ['error' => 'rekvisit_storage_unavailable']);
  }
  return json_store_mutate(rekvisit_doc_path($folder), ['sheets' => []], function ($doc) use ($folder, $sheet, $mutate) {
    if (!is_array($doc['sheets'] ?? null)) $doc['sheets'] = [];
    $doc['sheets'][$sheet] = $mutate(rekvisit_sheet($doc, $folder, $sheet));
    return $doc;
  }, 'rekvisit_storage_unavailable', true)['sheets'][$sheet];
}

// Below boss the Bosser tab and the boss* fields on hvem's rows are left out.
function rekvisit_read($folder, $isBoss) {
  $doc = rekvisit_load($folder);
  $sheets = [];
  foreach (array_keys(rekvisit_sheet_defs()) as $sheet) $sheets[$sheet] = rekvisit_sheet($doc, $folder, $sheet);
  if (!$isBoss) {
    unset($sheets['bosser']);
    $sheets['hvem']['rows'] = array_map(function ($row) {
      return rekvisit_row_out($row, false);
    }, $sheets['hvem']['rows']);
  }
  respond(200, ['ok' => true, 'folder' => $folder, 'sheets' => $sheets, 'updatedAt' => $doc['updatedAt'] ?? null]);
}

// {sheet, row:{id?, …fields, days?}, afterId?} — create appends at the end
// (or right after afterId); update merges only the sent fields. Hvem's
// `days` merges per date ('' clears one).
function rekvisit_upsert_row($folder, $body, $isBoss) {
  $sheet = $body['sheet'] ?? '';
  $def = rekvisit_sheet_def($sheet, true);
  $rowIn = $body['row'] ?? null;
  if (!is_array($rowIn)) respond(400, ['error' => 'invalid_shape']);
  $rowId = $rowIn['id'] ?? null;
  if ($rowId !== null && !rekvisit_valid_id($rowId)) respond(400, ['error' => 'invalid_shape']);
  $sheetDoc = rekvisit_sheet(rekvisit_load($folder), $folder, $sheet);
  $fields = [];
  foreach (rekvisit_value_keys($sheet, $sheetDoc) as $key) {
    if (!array_key_exists($key, $rowIn)) continue;
    $value = $rowIn[$key];
    $type = $def['fields'][$key] ?? 'text';
    if ($type === 'status') {
      if (!in_array($value, rekvisit_status_values($sheet, $key), true)) respond(400, ['error' => 'invalid_shape']);
    } elseif ($type === 'progress') {
      if (!is_int($value) || $value < 0 || $value > 100) respond(400, ['error' => 'invalid_shape']);
    } elseif ($type === 'count') {
      if (!is_int($value) || $value < 0 || $value > 999) respond(400, ['error' => 'invalid_shape']);
    } elseif (!is_string($value) || mb_strlen($value) > 1000) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $fields[$key] = $value;
  }
  $days = null;
  if ($sheet === 'hvem' && array_key_exists('days', $rowIn)) {
    if (!is_array($rowIn['days']) || count($rowIn['days']) > 400) respond(400, ['error' => 'invalid_shape']);
    $days = [];
    foreach ($rowIn['days'] as $date => $text) {
      if (!rekvisit_valid_date((string) $date) || !is_string($text) || mb_strlen($text) > 200) {
        respond(400, ['error' => 'invalid_shape']);
      }
      $days[(string) $date] = $text;
    }
  }
  $afterId = $body['afterId'] ?? null;
  if ($afterId !== null && !rekvisit_valid_id($afterId)) respond(400, ['error' => 'invalid_shape']);

  $savedRow = null;
  $applyDays = function ($row) use ($days) {
    if ($days === null) return $row;
    $current = (array) ($row['days'] ?? []);
    foreach ($days as $date => $text) {
      if ($text === '') unset($current[$date]);
      else $current[$date] = $text;
    }
    $row['days'] = (object) $current;
    return $row;
  };
  rekvisit_mutate($folder, $sheet, function ($s) use ($sheet, $rowId, $fields, $afterId, $applyDays, &$savedRow) {
    if ($rowId !== null) {
      foreach ($s['rows'] as &$row) {
        if ($row['id'] === $rowId) {
          $row = rekvisit_derive_progress($applyDays(array_merge($row, $fields)));
          $savedRow = $row;
          break;
        }
      }
      unset($row);
      if ($savedRow === null) respond(404, ['error' => 'not_found']);
      return $s;
    }
    $savedRow = rekvisit_derive_progress($applyDays(array_merge(['id' => rekvisit_id()], rekvisit_blank_row($sheet), $fields)));
    $insertAt = count($s['rows']);
    if ($afterId !== null) {
      foreach ($s['rows'] as $i => $row) {
        if ($row['id'] === $afterId) { $insertAt = $i + 1; break; }
      }
    }
    array_splice($s['rows'], $insertAt, 0, [$savedRow]);
    return $s;
  });
  respond(200, ['ok' => true, 'row' => rekvisit_row_out($savedRow, $isBoss)]);
}

// A Rekvisitter row counting an amount (progressMode 'antal' with a
// progressTotal) keeps progress as its percentage, so "Samlet status" and
// the Procent view still read one number.
function rekvisit_derive_progress($row) {
  if (($row['progressMode'] ?? '') !== 'antal') return $row;
  $total = $row['progressTotal'] ?? 0;
  if (!is_int($total) || $total < 1) return $row;
  $count = min($total, max(0, is_int($row['progressCount'] ?? null) ? $row['progressCount'] : 0));
  $row['progressCount'] = $count;
  $row['progress'] = (int) round($count * 100 / $total);
  return $row;
}

function rekvisit_delete_row($folder, $body) {
  $sheet = $body['sheet'] ?? '';
  rekvisit_sheet_def($sheet, true);
  $rowId = $body['rowId'] ?? '';
  if (!rekvisit_valid_id($rowId)) respond(400, ['error' => 'invalid_shape']);
  rekvisit_mutate($folder, $sheet, function ($s) use ($rowId) {
    $s['rows'] = array_values(array_filter($s['rows'], function ($r) use ($rowId) {
      return $r['id'] !== $rowId;
    }));
    return $s;
  });
  respond(200, ['ok' => true]);
}

// {sheet, order:[ids]} — must name exactly the current rows (409 stale_rows).
function rekvisit_reorder($folder, $body, $isBoss) {
  $sheet = $body['sheet'] ?? '';
  rekvisit_sheet_def($sheet, true);
  $order = $body['order'] ?? null;
  if (!is_array($order)) respond(400, ['error' => 'invalid_shape']);
  foreach ($order as $id) {
    if (!rekvisit_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  }
  $s = rekvisit_mutate($folder, $sheet, function ($s) use ($order) {
    $byId = [];
    foreach ($s['rows'] as $row) $byId[$row['id']] = $row;
    if (count($order) !== count($byId) || count(array_unique($order)) !== count($order)) {
      respond(409, ['error' => 'stale_rows']);
    }
    $next = [];
    foreach ($order as $id) {
      if (!isset($byId[$id])) respond(409, ['error' => 'stale_rows']);
      $next[] = $byId[$id];
    }
    $s['rows'] = $next;
    return $s;
  });
  respond(200, ['ok' => true, 'rows' => array_map(function ($row) use ($isBoss) {
    return rekvisit_row_out($row, $isBoss);
  }, $s['rows'])]);
}

// {sheet, customColumns:[{key?, label}], hiddenColumns:[keys]} — full
// replace. A custom column without a key is new; one left out is deleted
// together with its values, title and width.
function rekvisit_save_columns($folder, $body) {
  $sheet = $body['sheet'] ?? '';
  $def = rekvisit_sheet_def($sheet, true);
  $customIn = $body['customColumns'] ?? null;
  $hiddenIn = $body['hiddenColumns'] ?? null;
  if (!is_array($customIn) || !is_array($hiddenIn) || count($customIn) > 30) respond(400, ['error' => 'invalid_shape']);
  if (!$def['custom'] && $customIn) respond(400, ['error' => 'invalid_shape']);
  $custom = [];
  foreach ($customIn as $col) {
    $key = is_array($col) ? ($col['key'] ?? null) : null;
    $label = is_array($col) && is_string($col['label'] ?? null) ? trim($col['label']) : '';
    if (($key !== null && !rekvisit_custom_key_valid($key)) || $label === '' || mb_strlen($label) > 100) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $custom[] = ['key' => $key ?? ('c' . rekvisit_id() . bin2hex(random_bytes(2))), 'label' => $label];
  }
  $hidden = [];
  foreach ($hiddenIn as $key) {
    if (!in_array($key, $def['hideable'], true)) respond(400, ['error' => 'invalid_shape']);
    if (!in_array($key, $hidden, true)) $hidden[] = $key;
  }
  $s = rekvisit_mutate($folder, $sheet, function ($s) use ($custom, $hidden) {
    $removed = array_diff(rekvisit_custom_keys($s), array_column($custom, 'key'));
    if ($removed) {
      foreach ($s['rows'] as &$row) {
        foreach ($removed as $key) unset($row[$key]);
      }
      unset($row);
      foreach (['columnLabels', 'columnWidths'] as $mapKey) {
        $map = (array) ($s[$mapKey] ?? []);
        foreach ($removed as $key) unset($map[$key]);
        $s[$mapKey] = (object) $map;
      }
    }
    $s['customColumns'] = $custom;
    $s['hiddenColumns'] = $hidden;
    return $s;
  });
  respond(200, ['ok' => true, 'customColumns' => $s['customColumns'], 'hiddenColumns' => $s['hiddenColumns']]);
}

// {sheet, columnLabels:{key: title}} — full replace; only renamed columns
// are stored.
function rekvisit_save_column_labels($folder, $body) {
  $sheet = $body['sheet'] ?? '';
  rekvisit_sheet_def($sheet, false);
  $labels = $body['columnLabels'] ?? null;
  if (!is_array($labels)) respond(400, ['error' => 'invalid_shape']);
  $allowed = rekvisit_label_keys($sheet, rekvisit_sheet(rekvisit_load($folder), $folder, $sheet));
  $clean = [];
  foreach ($labels as $key => $label) {
    if (!in_array($key, $allowed, true)) respond(400, ['error' => 'invalid_shape']);
    if (!is_string($label) || mb_strlen($label) > 100) respond(400, ['error' => 'invalid_shape']);
    if (trim($label) !== '') $clean[$key] = $label;
  }
  $s = rekvisit_mutate($folder, $sheet, function ($s) use ($clean) {
    $s['columnLabels'] = (object) $clean;
    return $s;
  });
  respond(200, ['ok' => true, 'columnLabels' => $s['columnLabels']]);
}

// {sheet, columnWidths:{key: px}} — full replace; only resized columns are
// stored.
function rekvisit_save_column_widths($folder, $body) {
  $sheet = $body['sheet'] ?? '';
  rekvisit_sheet_def($sheet, false);
  $widths = $body['columnWidths'] ?? null;
  if (!is_array($widths)) respond(400, ['error' => 'invalid_shape']);
  $keys = rekvisit_label_keys($sheet, rekvisit_sheet(rekvisit_load($folder), $folder, $sheet));
  $clean = [];
  foreach ($widths as $key => $px) {
    if (!in_array($key, $keys, true) || !is_int($px) || $px < 40 || $px > 1000) respond(400, ['error' => 'invalid_shape']);
    $clean[$key] = $px;
  }
  $s = rekvisit_mutate($folder, $sheet, function ($s) use ($clean) {
    $s['columnWidths'] = (object) $clean;
    return $s;
  });
  respond(200, ['ok' => true, 'columnWidths' => $s['columnWidths']]);
}

// {sheet, note} — the text line above a sheet. Stored as typed ('' = no
// line); a sheet that never had one set shows the client's default.
function rekvisit_set_note($folder, $body) {
  $sheet = $body['sheet'] ?? '';
  rekvisit_sheet_def($sheet, false);
  $note = $body['note'] ?? null;
  if (!is_string($note) || mb_strlen($note) > 300) respond(400, ['error' => 'invalid_shape']);
  $s = rekvisit_mutate($folder, $sheet, function ($s) use ($note) {
    $s['note'] = trim($note);
    return $s;
  });
  respond(200, ['ok' => true, 'note' => $s['note']]);
}

// {key, label} — a Rekvisitter band title ('instr' or 'rekv'); '' = the
// client's default.
function rekvisit_set_group_label($folder, $body) {
  $key = $body['key'] ?? '';
  $label = $body['label'] ?? null;
  if (!in_array($key, ['instr', 'rekv'], true) || !is_string($label) || mb_strlen($label) > 60) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $label = trim(preg_replace('/\s+/u', ' ', $label));
  $s = rekvisit_mutate($folder, 'rekvisitter', function ($s) use ($key, $label) {
    $labels = (array) $s['groupLabels'];
    if ($label === '') unset($labels[$key]);
    else $labels[$key] = $label;
    $s['groupLabels'] = (object) $labels;
    return $s;
  });
  respond(200, ['ok' => true, 'groupLabels' => $s['groupLabels']]);
}

// {date, title?} — a Hvem, hvornår?-only day column (never touches Kalender).
function rekvisit_add_day($folder, $body) {
  $date = $body['date'] ?? '';
  $title = $body['title'] ?? '';
  if (!rekvisit_valid_date($date) || !is_string($title) || mb_strlen($title) > 80) respond(400, ['error' => 'invalid_shape']);
  $day = ['id' => rekvisit_id(), 'date' => $date, 'title' => trim($title)];
  $s = rekvisit_mutate($folder, 'hvem', function ($s) use ($day) {
    $s['extraDays'][] = $day;
    // Adding a date that was hidden brings it back.
    $s['hiddenDays'] = array_values(array_diff($s['hiddenDays'], [$day['date']]));
    return $s;
  });
  respond(200, ['ok' => true, 'extraDays' => $s['extraDays'], 'hiddenDays' => $s['hiddenDays']]);
}

// {dayId} — idempotent. Cells on that date stay on the rows (harmless).
function rekvisit_delete_day($folder, $body) {
  $dayId = $body['dayId'] ?? '';
  if (!rekvisit_valid_id($dayId)) respond(400, ['error' => 'invalid_shape']);
  $s = rekvisit_mutate($folder, 'hvem', function ($s) use ($dayId) {
    $s['extraDays'] = array_values(array_filter($s['extraDays'], function ($d) use ($dayId) {
      return $d['id'] !== $dayId;
    }));
    return $s;
  });
  respond(200, ['ok' => true, 'extraDays' => $s['extraDays']]);
}

// {date} — hides a Kalender date on this sheet only.
function rekvisit_hide_day($folder, $body) {
  $date = $body['date'] ?? '';
  if (!rekvisit_valid_date($date)) respond(400, ['error' => 'invalid_shape']);
  $s = rekvisit_mutate($folder, 'hvem', function ($s) use ($date) {
    if (!in_array($date, $s['hiddenDays'], true)) $s['hiddenDays'][] = $date;
    return $s;
  });
  respond(200, ['ok' => true, 'hiddenDays' => $s['hiddenDays']]);
}

function handle_rekvisit($action, $folder, $body, $isBoss) {
  switch ($action) {
    case 'rekvisit_read':               return rekvisit_read($folder, $isBoss);
    case 'rekvisit_upsert_row':         return rekvisit_upsert_row($folder, $body, $isBoss);
    case 'rekvisit_delete_row':         return rekvisit_delete_row($folder, $body);
    case 'rekvisit_reorder':            return rekvisit_reorder($folder, $body, $isBoss);
    case 'rekvisit_save_columns':       return rekvisit_save_columns($folder, $body);
    case 'rekvisit_save_column_labels': return rekvisit_save_column_labels($folder, $body);
    case 'rekvisit_save_column_widths': return rekvisit_save_column_widths($folder, $body);
    case 'rekvisit_set_note':           return rekvisit_set_note($folder, $body);
    case 'rekvisit_set_group_label':    return rekvisit_set_group_label($folder, $body);
    case 'rekvisit_add_day':            return rekvisit_add_day($folder, $body);
    case 'rekvisit_delete_day':         return rekvisit_delete_day($folder, $body);
    case 'rekvisit_hide_day':           return rekvisit_hide_day($folder, $body);
  }
  respond(400, ['error' => 'unknown_action']);
}

// ── Ninjas, Mics & Cues datastore (private, local files under NINJAS_DATA_DIR) ──
//   NINJAS_DATA_DIR/<folder>/ninjas.json
//     {mics:[{id, name, label, color}], micCells:{<rowKey>:{<micId>: text}},
//      cues:{<rowKey>:{instruktoer, startCue, giverCue, slutCue, note, taeppe}},
//      extraRows:[{id, act, afterKey, title}],
//      plan:{<rowKey>:{ind:[row], ud:[row], stage:[object]}},
//        row = {id, name, people:[name], note}, object = see ninjas_stage_object()
//      vagter:[{id, act, type:'taeppe'|'brand', name, fromKey, toKey}],
//      updatedAt}
// Rows themselves come from scenes.json on the client; a rowKey is a
// scene's permanent uid ('s…' for a scene made in Manus, 'sub:<id>' for one
// chosen from the upload pool, or 'id:<act-number>' for a legacy scene
// without one) or 'x<id>' for an extra row. Cells of scenes that no longer
// exist are kept, just not shown. One document per revy; the folder comes
// from the body (validated at dispatch, which also limits writes below
// boss). Dispatched early, so hoisted functions only.

function ninjas_dir() {
  if (!defined('NINJAS_DATA_DIR') || !is_string(NINJAS_DATA_DIR) || NINJAS_DATA_DIR === '') {
    respond(500, ['error' => 'ninjas_not_configured']);
  }
  return rtrim(NINJAS_DATA_DIR, '/');
}

function ninjas_doc_path($folder) {
  return ninjas_dir() . '/' . $folder . '/ninjas.json';
}

// Mirrors NINJAS_COLORS in js/ninjas.js.
function ninjas_colors() {
  return ['yellow', 'red', 'green', 'blue', 'cream', 'rose', 'mint', 'sky', 'orange', 'brown', 'purple', 'grey'];
}

function ninjas_cue_fields() {
  // taeppe is the Ninjaplan's "Tæppe"; the others are the Cues sheet's (the
  // Ninjaplan's "Cue" is giverCue).
  return ['instruktoer', 'startCue', 'giverCue', 'slutCue', 'note', 'taeppe'];
}

function ninjas_valid_id($id) {
  return is_string($id) && preg_match('/^[0-9a-f]{8,40}$/', $id) === 1;
}

function ninjas_id() {
  return dechex(time()) . bin2hex(random_bytes(4));
}

function ninjas_valid_row_key($key) {
  return is_string($key)
    && preg_match('/^(s[0-9a-f]{6,40}|sub:[0-9a-f]{8,40}|id:[0-9A-Za-z-]{1,20}|x[0-9a-f]{8,40})$/', $key) === 1;
}

function ninjas_valid_act($act) {
  return is_string($act) && preg_match('/^[A-Za-z0-9]{1,8}$/', $act) === 1;
}

// The old Mic-plan sheet's columns. Ids are stable across reads (like
// kostume_default_id()), so a cell can be written before anything is saved.
function ninjas_default_mics() {
  $spec = [
    ['Mikrofon 1', '', 'yellow'], ['Mikrofon 2', '', 'red'], ['Mikrofon 3', '', 'green'], ['Mikrofon 4', '', 'blue'],
    ['Mikrofon 5', 'Gul/Hvid', 'cream'], ['Mikrofon 6', 'Rød/Hvid', 'rose'],
    ['Mikrofon 7', 'Grøn/Hvid', 'mint'], ['Mikrofon 8', 'Blå/Hvid', 'sky'],
    ['Headset 1', '', 'yellow'], ['Headset 2', '', 'red'], ['Headset 3', '', 'green'], ['Headset 4', '', 'blue'],
    ['Band mic 1', '', 'orange'], ['Band mic 2', '', 'brown'],
  ];
  $mics = [];
  foreach ($spec as $i => [$name, $label, $color]) {
    $mics[] = ['id' => substr(sha1('ninjas/mic/' . $i), 0, 12), 'name' => $name, 'label' => $label, 'color' => $color];
  }
  return $mics;
}

function ninjas_default_doc() {
  return ['mics' => ninjas_default_mics(), 'micCells' => [], 'cues' => [], 'extraRows' => [], 'plan' => [], 'vagter' => [], 'updatedAt' => null];
}

function ninjas_normalize_doc($doc) {
  if (!is_array($doc)) return ninjas_default_doc();
  if (!is_array($doc['mics'] ?? null)) $doc['mics'] = ninjas_default_mics();
  foreach (['micCells', 'cues', 'extraRows', 'plan', 'vagter'] as $key) {
    if (!is_array($doc[$key] ?? null)) $doc[$key] = [];
  }
  unset($doc['planPdf']); // the uploaded PDF that came before the plan
  return $doc;
}

function ninjas_load($folder) {
  return ninjas_normalize_doc(json_store_load(ninjas_doc_path($folder), null));
}

function ninjas_mutate($folder, $mutate) {
  $dir = ninjas_dir() . '/' . $folder;
  if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
    respond(500, ['error' => 'ninjas_storage_unavailable']);
  }
  return json_store_mutate(ninjas_doc_path($folder), null, function ($doc) use ($mutate) {
    return $mutate(ninjas_normalize_doc($doc));
  }, 'ninjas_storage_unavailable', true);
}

function ninjas_respond_doc($folder, $doc) {
  respond(200, [
    'ok' => true,
    'folder' => $folder,
    'mics' => array_values($doc['mics']),
    // An empty PHP array would encode as [] — always send JSON objects.
    'micCells' => (object) $doc['micCells'],
    'cues' => (object) $doc['cues'],
    'extraRows' => array_values($doc['extraRows']),
    'plan' => (object) $doc['plan'],
    'vagter' => array_values($doc['vagter']),
    'updatedAt' => $doc['updatedAt'] ?? null,
  ]);
}

function ninjas_read($folder, $body) {
  ninjas_respond_doc($folder, ninjas_load($folder));
}

// Sets (or, with '', removes) one entry of a {rowKey: {key: text}} map.
function ninjas_set_cell(&$map, $rowKey, $key, $value) {
  $row = (isset($map[$rowKey]) && is_array($map[$rowKey])) ? $map[$rowKey] : [];
  if (trim($value) === '') unset($row[$key]);
  else $row[$key] = $value;
  if ($row) $map[$rowKey] = $row;
  else unset($map[$rowKey]);
}

function ninjas_set_mic_cell($folder, $body) {
  $rowKey = $body['rowKey'] ?? null;
  $micId = $body['micId'] ?? null;
  $value = $body['value'] ?? null;
  if (!ninjas_valid_row_key($rowKey) || !ninjas_valid_id($micId)
      || !is_string($value) || mb_strlen($value) > 200) {
    respond(400, ['error' => 'invalid_shape']);
  }
  ninjas_mutate($folder, function ($doc) use ($rowKey, $micId, $value) {
    // Someone removed the mic meanwhile — the page reloads.
    if (!in_array($micId, array_column($doc['mics'], 'id'), true)) respond(409, ['error' => 'stale_mics']);
    ninjas_set_cell($doc['micCells'], $rowKey, $micId, $value);
    return $doc;
  });
  respond(200, ['ok' => true]);
}

function ninjas_set_cue($folder, $body) {
  $rowKey = $body['rowKey'] ?? null;
  $field = $body['field'] ?? null;
  $value = $body['value'] ?? null;
  if (!ninjas_valid_row_key($rowKey) || !in_array($field, ninjas_cue_fields(), true)
      || !is_string($value) || mb_strlen($value) > 1000) {
    respond(400, ['error' => 'invalid_shape']);
  }
  ninjas_mutate($folder, function ($doc) use ($rowKey, $field, $value) {
    ninjas_set_cell($doc['cues'], $rowKey, $field, $value);
    return $doc;
  });
  respond(200, ['ok' => true]);
}

// {mics:[{id?, name, label, color}]} — full replace; a mic without id is
// new. A removed mic's cells go with it.
function ninjas_save_mics($folder, $body) {
  $micsIn = $body['mics'] ?? null;
  if (!is_array($micsIn) || count($micsIn) > 40) respond(400, ['error' => 'invalid_shape']);
  $mics = [];
  $seen = [];
  foreach ($micsIn as $mic) {
    if (!is_array($mic)) respond(400, ['error' => 'invalid_shape']);
    $id = $mic['id'] ?? null;
    $name = $mic['name'] ?? null;
    $label = $mic['label'] ?? '';
    $color = $mic['color'] ?? null;
    if ($id === null) $id = ninjas_id();
    if (!ninjas_valid_id($id) || isset($seen[$id])
        || !is_string($name) || trim($name) === '' || mb_strlen($name) > 60
        || !is_string($label) || mb_strlen($label) > 60
        || !in_array($color, ninjas_colors(), true)) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $seen[$id] = true;
    $mics[] = ['id' => $id, 'name' => trim($name), 'label' => trim($label), 'color' => $color];
  }
  $doc = ninjas_mutate($folder, function ($doc) use ($mics, $seen) {
    $doc['mics'] = $mics;
    foreach ($doc['micCells'] as $rowKey => $cells) {
      $kept = array_intersect_key(is_array($cells) ? $cells : [], $seen);
      if ($kept) $doc['micCells'][$rowKey] = $kept;
      else unset($doc['micCells'][$rowKey]);
    }
    return $doc;
  });
  ninjas_respond_doc($folder, $doc);
}

// {row:{id?, act, afterKey, title}} — create (no id) or replace one extra
// row. afterKey null = first in the act.
function ninjas_upsert_extra_row($folder, $body) {
  $rowIn = $body['row'] ?? null;
  if (!is_array($rowIn)) respond(400, ['error' => 'invalid_shape']);
  $id = $rowIn['id'] ?? null;
  $act = $rowIn['act'] ?? null;
  $afterKey = $rowIn['afterKey'] ?? null;
  $title = $rowIn['title'] ?? null;
  if (($id !== null && !ninjas_valid_id($id)) || !ninjas_valid_act($act)
      || ($afterKey !== null && !ninjas_valid_row_key($afterKey))
      || !is_string($title) || trim($title) === '' || mb_strlen($title) > 120) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $saved = ['id' => $id ?? ninjas_id(), 'act' => $act, 'afterKey' => $afterKey, 'title' => trim($title)];
  $doc = ninjas_mutate($folder, function ($doc) use ($id, $saved) {
    if ($id === null) {
      $doc['extraRows'][] = $saved;
      return $doc;
    }
    foreach ($doc['extraRows'] as &$row) {
      if (($row['id'] ?? null) === $id) {
        $row = $saved;
        return $doc;
      }
    }
    unset($row);
    respond(404, ['error' => 'not_found']);
  });
  ninjas_respond_doc($folder, $doc);
}

function ninjas_delete_extra_row($folder, $body) {
  $id = $body['id'] ?? null;
  if (!ninjas_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  $doc = ninjas_mutate($folder, function ($doc) use ($id) {
    $rowKey = 'x' . $id;
    $deletedAfter = null;
    foreach ($doc['extraRows'] as $r) {
      if (($r['id'] ?? null) === $id) $deletedAfter = $r['afterKey'] ?? null;
    }
    $doc['extraRows'] = array_values(array_filter($doc['extraRows'], function ($r) use ($id) {
      return ($r['id'] ?? null) !== $id;
    }));
    // Rows placed after it take over its spot.
    foreach ($doc['extraRows'] as &$r) {
      if (($r['afterKey'] ?? null) === $rowKey) $r['afterKey'] = $deletedAfter;
    }
    unset($r);
    foreach ($doc['vagter'] as &$v) {
      if (($v['fromKey'] ?? null) === $rowKey) $v['fromKey'] = $deletedAfter;
      if (($v['toKey'] ?? null) === $rowKey) $v['toKey'] = $deletedAfter;
    }
    unset($v);
    unset($doc['micCells'][$rowKey], $doc['cues'][$rowKey], $doc['plan'][$rowKey]);
    return $doc;
  });
  ninjas_respond_doc($folder, $doc);
}

// ── Ninjaplan ────────────────────────────────────────────────
// Per scene (or extra row) two lists, Rekvisit ind and Rekvisit ud, and a
// stage drawing. A row's id is made by the page, so a new row can be edited
// before the server has answered. Every action answers with that scene's
// plan as it is now.

function ninjas_plan_scene($doc, $rowKey) {
  $scene = $doc['plan'][$rowKey] ?? null;
  $out = [];
  foreach (['ind', 'ud', 'stage'] as $key) {
    $out[$key] = (is_array($scene) && is_array($scene[$key] ?? null)) ? array_values($scene[$key]) : [];
  }
  return $out;
}

// An empty scene takes no space in the file.
function ninjas_plan_put_scene(&$doc, $rowKey, $scene) {
  if ($scene['ind'] || $scene['ud'] || $scene['stage']) $doc['plan'][$rowKey] = $scene;
  else unset($doc['plan'][$rowKey]);
}

function ninjas_plan_row_key($body) {
  $rowKey = $body['rowKey'] ?? null;
  if (!ninjas_valid_row_key($rowKey)) respond(400, ['error' => 'invalid_shape']);
  return $rowKey;
}

function ninjas_plan_list($body) {
  $list = $body['list'] ?? null;
  if ($list !== 'ind' && $list !== 'ud') respond(400, ['error' => 'invalid_shape']);
  return $list;
}

// Locked change of one scene's plan; $change gets it and returns the new one.
function ninjas_plan_mutate_scene($folder, $rowKey, $change) {
  $doc = ninjas_mutate($folder, function ($doc) use ($rowKey, $change) {
    ninjas_plan_put_scene($doc, $rowKey, $change(ninjas_plan_scene($doc, $rowKey)));
    return $doc;
  });
  respond(200, ['ok' => true, 'rowKey' => $rowKey, 'scene' => ninjas_plan_scene($doc, $rowKey)]);
}

// The fields that were sent, checked: name, people, note.
function ninjas_plan_row_fields($rowIn) {
  $fields = [];
  foreach (['name' => 300, 'note' => 500] as $key => $max) {
    if (!array_key_exists($key, $rowIn)) continue;
    if (!is_string($rowIn[$key]) || mb_strlen($rowIn[$key]) > $max) respond(400, ['error' => 'invalid_shape']);
    $fields[$key] = trim($rowIn[$key]);
  }
  if (array_key_exists('people', $rowIn)) {
    if (!is_array($rowIn['people']) || count($rowIn['people']) > 60) respond(400, ['error' => 'invalid_shape']);
    $fields['people'] = [];
    foreach ($rowIn['people'] as $name) {
      if (!is_string($name) || trim($name) === '' || mb_strlen($name) > 60) respond(400, ['error' => 'invalid_shape']);
      if (!in_array(trim($name), $fields['people'], true)) $fields['people'][] = trim($name);
    }
  }
  return $fields;
}

// {rowKey, list, row:{id, …fields}, create?, afterId?} — merges the sent
// fields into the row, or makes it (create) after afterId (none = last). An
// edit of a row someone else has deleted is a 404, so it doesn't come back
// half empty.
function ninjas_plan_upsert_row($folder, $body) {
  $rowKey = ninjas_plan_row_key($body);
  $list = ninjas_plan_list($body);
  $rowIn = $body['row'] ?? null;
  $id = is_array($rowIn) ? ($rowIn['id'] ?? null) : null;
  $afterId = $body['afterId'] ?? null;
  if (!ninjas_valid_id($id) || ($afterId !== null && !ninjas_valid_id($afterId))) respond(400, ['error' => 'invalid_shape']);
  $fields = ninjas_plan_row_fields($rowIn);
  $create = ($body['create'] ?? false) === true;

  ninjas_plan_mutate_scene($folder, $rowKey, function ($scene) use ($list, $id, $fields, $create, $afterId) {
    foreach ($scene[$list] as $i => $row) {
      if (($row['id'] ?? null) !== $id) continue;
      $scene[$list][$i] = array_merge($row, $fields);
      return $scene;
    }
    if (!$create) respond(404, ['error' => 'not_found']);
    if (count($scene[$list]) >= 100) respond(400, ['error' => 'too_many']);
    $insertAt = count($scene[$list]);
    foreach ($scene[$list] as $i => $row) {
      if ($afterId !== null && ($row['id'] ?? null) === $afterId) $insertAt = $i + 1;
    }
    $new = array_merge(['id' => $id, 'name' => '', 'people' => [], 'note' => ''], $fields);
    array_splice($scene[$list], $insertAt, 0, [$new]);
    return $scene;
  });
}

function ninjas_plan_delete_row($folder, $body) {
  $rowKey = ninjas_plan_row_key($body);
  $list = ninjas_plan_list($body);
  $id = $body['id'] ?? null;
  if (!ninjas_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  ninjas_plan_mutate_scene($folder, $rowKey, function ($scene) use ($list, $id) {
    $scene[$list] = array_values(array_filter($scene[$list], function ($row) use ($id) {
      return ($row['id'] ?? null) !== $id;
    }));
    // The drawing's boxes point at Rekvisit ind's rows. One that only stood
    // for this row goes with it.
    $stage = [];
    foreach ($scene['stage'] as $object) {
      $ids = $object['itemIds'] ?? [];
      if (in_array($id, $ids, true)) {
        $object['itemIds'] = array_values(array_diff($ids, [$id]));
        if (!$object['itemIds'] && ($object['text'] ?? '') === '') continue;
      }
      $stage[] = $object;
    }
    $scene['stage'] = $stage;
    return $scene;
  });
}

function ninjas_plan_reorder($folder, $body) {
  $rowKey = ninjas_plan_row_key($body);
  $list = ninjas_plan_list($body);
  $order = $body['order'] ?? null;
  if (!is_array($order)) respond(400, ['error' => 'invalid_shape']);
  foreach ($order as $id) {
    if (!ninjas_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  }
  ninjas_plan_mutate_scene($folder, $rowKey, function ($scene) use ($list, $order) {
    $byId = array_column($scene[$list], null, 'id');
    if (count($order) !== count($byId) || count(array_unique($order)) !== count($order)
        || array_diff($order, array_map('strval', array_keys($byId)))) {
      respond(409, ['error' => 'stale_rows']);
    }
    $scene[$list] = array_map(function ($id) use ($byId) { return $byId[$id]; }, $order);
    return $scene;
  });
}

// Most props are carried out again by somebody, so an empty Rekvisit ud can
// start as a copy of Rekvisit ind.
function ninjas_plan_copy_list($folder, $body) {
  $rowKey = ninjas_plan_row_key($body);
  ninjas_plan_mutate_scene($folder, $rowKey, function ($scene) {
    if ($scene['ud']) respond(409, ['error' => 'stale_rows']);
    foreach ($scene['ind'] as $row) {
      // The note is about carrying it in.
      $scene['ud'][] = ['id' => ninjas_id(), 'name' => $row['name'] ?? '', 'people' => $row['people'] ?? [], 'note' => ''];
    }
    return $scene;
  });
}

// Mirrors NINJA_STAGE_COLORS in js/ninja-stage.js.
function ninjas_stage_colors() {
  return ['black', 'grey', 'blue', 'green', 'yellow', 'red', 'brown'];
}

// One object on a stage drawing, rebuilt from known fields only; null if it
// isn't one. Coordinates are the drawing's own (about 490 x 200), kept a
// little outside it at most:
//   box|circle|text: x, y (centre), w, h, rot (degrees); a text's size is h
//   arrow:           points [x1, y1, x2, y2]
//   pen:             points [x, y, x, y, …]
// text is the label, itemIds the Rekvisit ind rows whose numbers it shows.
function ninjas_stage_object($in) {
  if (!is_array($in) || !ninjas_valid_id($in['id'] ?? null)) return null;
  $type = $in['type'] ?? null;
  $color = $in['color'] ?? null;
  if (!in_array($type, ['box', 'circle', 'text', 'arrow', 'pen'], true)
      || !in_array($color, ninjas_stage_colors(), true)) return null;
  $number = function ($value, $min, $max) {
    if (!is_int($value) && !is_float($value)) return null;
    return round(max($min, min($max, (float) $value)), 1);
  };
  $out = ['id' => $in['id'], 'type' => $type, 'color' => $color];
  if ($type === 'arrow' || $type === 'pen') {
    $points = $in['points'] ?? null;
    if (!is_array($points) || count($points) < 4 || count($points) > 1200 || count($points) % 2
        || ($type === 'arrow' && count($points) !== 4)) return null;
    $out['points'] = [];
    foreach (array_values($points) as $value) {
      $value = $number($value, -100, 600);
      if ($value === null) return null;
      $out['points'][] = $value;
    }
    return $out;
  }
  foreach (['x' => [-100, 600], 'y' => [-100, 400], 'w' => [4, 600], 'h' => [4, 400], 'rot' => [-360, 360]] as $key => [$min, $max]) {
    $value = $number($in[$key] ?? null, $min, $max);
    if ($value === null) return null;
    $out[$key] = $value;
  }
  $text = $in['text'] ?? '';
  $itemIds = $in['itemIds'] ?? [];
  if (!is_string($text) || mb_strlen($text) > 120 || !is_array($itemIds) || count($itemIds) > 30) return null;
  foreach ($itemIds as $itemId) {
    if (!ninjas_valid_id($itemId)) return null;
  }
  $out['text'] = trim($text);
  $out['itemIds'] = array_values(array_unique($itemIds));
  return $out;
}

// {rowKey, set:[object], remove:[id]} — only what changed, so two people
// drawing on the same scene don't erase each other's work.
function ninjas_plan_save_stage($folder, $body) {
  $rowKey = ninjas_plan_row_key($body);
  $setIn = $body['set'] ?? [];
  $remove = $body['remove'] ?? [];
  if (!is_array($setIn) || !is_array($remove) || count($setIn) > 300 || count($remove) > 300) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $set = [];
  foreach ($setIn as $object) {
    $object = ninjas_stage_object($object);
    if ($object === null) respond(400, ['error' => 'invalid_shape']);
    $set[$object['id']] = $object;
  }
  foreach ($remove as $id) {
    if (!ninjas_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  }
  ninjas_plan_mutate_scene($folder, $rowKey, function ($scene) use ($set, $remove) {
    $stage = [];
    foreach ($scene['stage'] as $object) {
      $id = $object['id'] ?? '';
      if (in_array($id, $remove, true)) continue;
      if (isset($set[$id])) { $object = $set[$id]; unset($set[$id]); }
      $stage[] = $object;
    }
    $scene['stage'] = array_merge($stage, array_values($set));
    if (count($scene['stage']) > 300) respond(400, ['error' => 'too_many']);
    return $scene;
  });
}

// {vagt:{id?, act, type, name, fromKey, toKey}} — create (no id) or replace.
// fromKey/toKey null = from the act's first scene / to its last.
function ninjas_plan_save_vagt($folder, $body) {
  $in = $body['vagt'] ?? null;
  if (!is_array($in)) respond(400, ['error' => 'invalid_shape']);
  $id = $in['id'] ?? null;
  $name = $in['name'] ?? null;
  $fromKey = $in['fromKey'] ?? null;
  $toKey = $in['toKey'] ?? null;
  if (($id !== null && !ninjas_valid_id($id)) || !ninjas_valid_act($in['act'] ?? null)
      || !in_array($in['type'] ?? null, ['taeppe', 'brand'], true)
      || !is_string($name) || trim($name) === '' || mb_strlen($name) > 60
      || ($fromKey !== null && !ninjas_valid_row_key($fromKey))
      || ($toKey !== null && !ninjas_valid_row_key($toKey))) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $saved = ['id' => $id ?? ninjas_id(), 'act' => $in['act'], 'type' => $in['type'], 'name' => trim($name),
    'fromKey' => $fromKey, 'toKey' => $toKey];
  $doc = ninjas_mutate($folder, function ($doc) use ($id, $saved) {
    if ($id === null) {
      if (count($doc['vagter']) >= 100) respond(400, ['error' => 'too_many']);
      $doc['vagter'][] = $saved;
      return $doc;
    }
    foreach ($doc['vagter'] as $i => $vagt) {
      if (($vagt['id'] ?? null) !== $id) continue;
      $doc['vagter'][$i] = $saved;
      return $doc;
    }
    respond(404, ['error' => 'not_found']);
  });
  respond(200, ['ok' => true, 'vagter' => array_values($doc['vagter'])]);
}

function ninjas_plan_delete_vagt($folder, $body) {
  $id = $body['id'] ?? null;
  if (!ninjas_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  $doc = ninjas_mutate($folder, function ($doc) use ($id) {
    $doc['vagter'] = array_values(array_filter($doc['vagter'], function ($vagt) use ($id) {
      return ($vagt['id'] ?? null) !== $id;
    }));
    return $doc;
  });
  respond(200, ['ok' => true, 'vagter' => array_values($doc['vagter'])]);
}

function handle_ninjas($action, $folder, $body) {
  switch ($action) {
    case 'ninjas_read':             return ninjas_read($folder, $body);
    case 'ninjas_set_mic_cell':     return ninjas_set_mic_cell($folder, $body);
    case 'ninjas_set_cue':          return ninjas_set_cue($folder, $body);
    case 'ninjas_save_mics':        return ninjas_save_mics($folder, $body);
    case 'ninjas_upsert_extra_row': return ninjas_upsert_extra_row($folder, $body);
    case 'ninjas_delete_extra_row': return ninjas_delete_extra_row($folder, $body);
    case 'ninjas_plan_upsert_row':  return ninjas_plan_upsert_row($folder, $body);
    case 'ninjas_plan_delete_row':  return ninjas_plan_delete_row($folder, $body);
    case 'ninjas_plan_reorder':     return ninjas_plan_reorder($folder, $body);
    case 'ninjas_plan_copy_list':   return ninjas_plan_copy_list($folder, $body);
    case 'ninjas_plan_save_stage':  return ninjas_plan_save_stage($folder, $body);
    case 'ninjas_plan_save_vagt':   return ninjas_plan_save_vagt($folder, $body);
    case 'ninjas_plan_delete_vagt': return ninjas_plan_delete_vagt($folder, $body);
  }
  respond(400, ['error' => 'unknown_action']);
}

// ── Lokaler datastore (private, local files under LOKALER_DATA_DIR) ──
//   LOKALER_DATA_DIR/files.json        {files:[{id, name, size, uploadedAt}], updatedAt}
//   LOKALER_DATA_DIR/files/<id>.pdf
// Files are stored under server-generated ids; the original filename is
// metadata only. Dispatched early (above), so hoisted functions only.

function lokaler_dir() {
  if (!defined('LOKALER_DATA_DIR') || !is_string(LOKALER_DATA_DIR) || LOKALER_DATA_DIR === '') {
    respond(500, ['error' => 'lokaler_not_configured']);
  }
  return rtrim(LOKALER_DATA_DIR, '/');
}

function lokaler_max_upload_bytes() {
  return 15 * 1024 * 1024;
}

function lokaler_ensure_dir($dir) {
  if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
    respond(500, ['error' => 'lokaler_storage_unavailable']);
  }
}

function lokaler_file_path($fileId) {
  return lokaler_dir() . '/files/' . $fileId . '.pdf';
}

function lokaler_load() {
  $doc = json_store_load(lokaler_dir() . '/files.json', []);
  return is_array($doc['files'] ?? null) ? $doc : ['files' => []];
}

function lokaler_mutate($mutate) {
  lokaler_ensure_dir(lokaler_dir());
  return json_store_mutate(lokaler_dir() . '/files.json', [], function ($doc) use ($mutate) {
    return $mutate(is_array($doc['files'] ?? null) ? $doc : ['files' => []]);
  }, 'lokaler_storage_unavailable', true);
}

function lokaler_files_read($body) {
  respond(200, ['ok' => true, 'files' => lokaler_load()['files']]);
}

// {name, contentBase64}. The file is written first (outside the lock),
// then recorded.
function lokaler_upload_file($body) {
  $name = is_string($body['name'] ?? null) ? trim(str_replace(['/', '\\', "\0"], '-', $body['name'])) : '';
  if ($name === '' || mb_strlen($name) > 200) respond(400, ['error' => 'invalid_shape']);
  if (strtolower(pathinfo($name, PATHINFO_EXTENSION)) !== 'pdf') respond(400, ['error' => 'bad_extension']);
  $raw = base64_decode((string) ($body['contentBase64'] ?? ''), true);
  if ($raw === false || $raw === '') respond(400, ['error' => 'invalid_content']);
  if (strlen($raw) > lokaler_max_upload_bytes()) respond(413, ['error' => 'too_large']);
  if (substr($raw, 0, 5) !== '%PDF-') respond(400, ['error' => 'not_a_pdf']);

  $fileId = band_id();
  lokaler_ensure_dir(lokaler_dir() . '/files');
  $path = lokaler_file_path($fileId);
  $tmp = $path . '.tmp';
  if (@file_put_contents($tmp, $raw) === false || !@rename($tmp, $path)) {
    @unlink($tmp);
    respond(500, ['error' => 'lokaler_storage_unavailable']);
  }
  $meta = ['id' => $fileId, 'name' => $name, 'size' => strlen($raw), 'uploadedAt' => date('c')];
  try {
    $doc = lokaler_mutate(function ($doc) use ($meta) {
      $doc['files'][] = $meta;
      return $doc;
    });
  } catch (StoreError $e) {
    @unlink($path); // nothing points at it
    throw $e;
  }
  respond(200, ['ok' => true, 'file' => $meta, 'files' => $doc['files']]);
}

// {fileId, name} — `name` without extension; ".pdf" is kept.
function lokaler_rename_file($body) {
  $fileId = $body['fileId'] ?? '';
  $name = is_string($body['name'] ?? null) ? trim(str_replace(['/', '\\', "\0"], '-', $body['name'])) : '';
  if (!band_valid_id($fileId) || $name === '' || mb_strlen($name) > 190) respond(400, ['error' => 'invalid_shape']);
  $found = false;
  $doc = lokaler_mutate(function ($doc) use ($fileId, $name, &$found) {
    foreach ($doc['files'] as $i => $file) {
      if (($file['id'] ?? '') !== $fileId) continue;
      $doc['files'][$i]['name'] = $name . '.pdf';
      $found = true;
    }
    return $doc;
  });
  if (!$found) respond(404, ['error' => 'not_found']);
  respond(200, ['ok' => true, 'files' => $doc['files']]);
}

function lokaler_delete_file($body) {
  $fileId = $body['fileId'] ?? '';
  if (!band_valid_id($fileId)) respond(400, ['error' => 'invalid_shape']);
  $doc = lokaler_mutate(function ($doc) use ($fileId) {
    $doc['files'] = array_values(array_filter($doc['files'], function ($f) use ($fileId) {
      return ($f['id'] ?? '') !== $fileId;
    }));
    return $doc;
  });
  @unlink(lokaler_file_path($fileId));
  respond(200, ['ok' => true, 'files' => $doc['files']]);
}

// Streams one file (fetched with the password — never at a public URL).
function lokaler_file($body) {
  $fileId = $body['fileId'] ?? '';
  if (!band_valid_id($fileId)) respond(400, ['error' => 'invalid_shape']);
  $meta = null;
  foreach (lokaler_load()['files'] as $file) {
    if (($file['id'] ?? '') === $fileId) { $meta = $file; break; }
  }
  $path = lokaler_file_path($fileId);
  if ($meta === null || !is_file($path)) respond(404, ['error' => 'not_found']);
  $asciiName = preg_replace('/[^A-Za-z0-9._ -]/', '_', $meta['name']);
  header('Content-Type: application/pdf');
  header('Content-Length: ' . filesize($path));
  header('Content-Disposition: attachment; filename="' . $asciiName . '"; filename*=UTF-8\'\'' . rawurlencode($meta['name']));
  readfile($path);
  exit;
}

// Koordinator's Afslut revyen. Files the booking sheet (data/lokaler.json's
// top level) under `years.<folder>` and starts the next revy's sheet with
// the same rooms but no bookings, no Øvrige bookinger and no range, all in
// one write. Then deletes every signed form: they're only needed while the
// revy runs. `range` is the window the page showed (its fallback when the
// sheet never saved one), so the filed year keeps its own day columns
// instead of following today's half-year. Re-runnable: a year already
// filed is never overwritten, so a second run only empties the (already
// empty) current sheet again.
function lokaler_archive($body) {
  $folder = $body['folder'] ?? null;
  if (!is_string($folder) || !preg_match('/^[A-Za-z0-9_-]{1,100}$/', $folder)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $fallbackRange = lokaler_clean_range($body['range'] ?? null);

  $data = null;
  [$getStatus] = github_api('GET', 'contents/data/lokaler.json');
  if ($getStatus === 200) {
    update_file('data/lokaler.json', function ($json) use ($folder, $fallbackRange, &$data) {
      $years = (isset($json['years']) && is_array($json['years'])) ? $json['years'] : [];
      if (!isset($years[$folder])) {
        $sheet = [
          'rooms' => is_array($json['rooms'] ?? null) ? $json['rooms'] : [],
          'bookings' => (object) (is_array($json['bookings'] ?? null) ? $json['bookings'] : []),
          'other' => is_array($json['other'] ?? null) ? $json['other'] : [],
        ];
        $range = lokaler_clean_range($json['range'] ?? null) ?? $fallbackRange;
        if ($range) $sheet['range'] = $range;
        $years[$folder] = $sheet;
      }
      $json['years'] = (object) $years;
      $json['bookings'] = (object) [];
      $json['other'] = [];
      unset($json['range']);
      $data = $json;
      return $json;
    }, 'Arkivér lokalebooking via Koordinator');
  } elseif ($getStatus !== 404) {
    respond(502, ['error' => 'github_read_failed', 'file' => 'data/lokaler.json']);
  }

  lokaler_mutate(function ($doc) {
    $doc['files'] = [];
    return $doc;
  });
  foreach (glob(lokaler_dir() . '/files/*') ?: [] as $path) {
    if (is_file($path)) @unlink($path);
  }
  respond(200, ['ok' => true, 'data' => $data]);
}

// A {start, end} window of ISO dates, or null when it isn't one.
function lokaler_clean_range($range) {
  if (!is_array($range) || !isset($range['start'], $range['end'])
      || !is_string($range['start']) || !preg_match('#^\d{4}-\d{2}-\d{2}$#', $range['start'])
      || !is_string($range['end']) || !preg_match('#^\d{4}-\d{2}-\d{2}$#', $range['end'])
      || $range['start'] > $range['end']) {
    return null;
  }
  return ['start' => $range['start'], 'end' => $range['end']];
}

// ── Koordinator logins (KOORD_DATA_DIR/logins.json) ──
// {title, accounts: [{id, title, email, password, phone}], updatedAt}:
// the card's own heading plus the accounts in the page's order. Nothing
// saved yet reads as "Google, YouTube & Spotify" with those three accounts
// and deterministic ids (koord_logins_default()).

function koord_dir() {
  if (!defined('KOORD_DATA_DIR') || !is_string(KOORD_DATA_DIR) || KOORD_DATA_DIR === '') {
    respond(500, ['error' => 'koord_not_configured']);
  }
  return rtrim(KOORD_DATA_DIR, '/');
}

function koord_login_fields() {
  return ['title', 'email', 'password', 'phone'];
}

function koord_logins_default_title() {
  return 'Google, YouTube & Spotify';
}

function koord_logins_default() {
  $out = [];
  foreach (['google' => 'Google', 'youtube' => 'YouTube', 'spotify' => 'Spotify'] as $id => $title) {
    $out[] = ['id' => $id, 'title' => $title, 'email' => '', 'password' => '', 'phone' => ''];
  }
  return $out;
}

function koord_logins_read() {
  $doc = json_store_load(koord_dir() . '/logins.json', null);
  $accounts = (is_array($doc) && is_array($doc['accounts'] ?? null) && array_is_list($doc['accounts']))
    ? $doc['accounts']
    : koord_logins_default();
  $title = (is_array($doc) && is_string($doc['title'] ?? null) && $doc['title'] !== '')
    ? $doc['title']
    : koord_logins_default_title();
  respond(200, [
    'ok' => true,
    'title' => $title,
    'accounts' => $accounts,
    'updatedAt' => is_array($doc) ? ($doc['updatedAt'] ?? null) : null,
  ]);
}

// Full replace: the heading (empty = the default) and at most 30 accounts,
// unique ids, every field a one-line string of at most 200 characters.
function koord_logins_save($body) {
  $title = $body['title'] ?? '';
  if (!is_string($title) || mb_strlen($title) > 100 || preg_match('/[\x00-\x1f\x7f]/', $title)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $title = trim($title) === '' ? koord_logins_default_title() : trim($title);
  $accounts = $body['accounts'] ?? null;
  if (!is_array($accounts) || !array_is_list($accounts) || count($accounts) > 30) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $clean = [];
  $seen = [];
  foreach ($accounts as $account) {
    $id = is_array($account) ? ($account['id'] ?? null) : null;
    if (!is_string($id) || !preg_match('/^[a-z0-9]{1,40}$/', $id) || isset($seen[$id])) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $seen[$id] = true;
    $entry = ['id' => $id];
    foreach (koord_login_fields() as $field) {
      $value = $account[$field] ?? '';
      if (!is_string($value) || mb_strlen($value) > 200 || preg_match('/[\x00-\x1f\x7f]/', $value)) {
        respond(400, ['error' => 'invalid_shape']);
      }
      $entry[$field] = $value;
    }
    $clean[] = $entry;
  }
  $dir = koord_dir();
  if (!is_dir($dir) && !@mkdir($dir, 0770, true) && !is_dir($dir)) {
    respond(500, ['error' => 'koord_storage_unavailable']);
  }
  $doc = ['title' => $title, 'accounts' => $clean, 'updatedAt' => date('c')];
  $path = $dir . '/logins.json';
  $tmp = $path . '.tmp';
  $json = json_encode($doc, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
  if (@file_put_contents($tmp, $json, LOCK_EX) === false || !@rename($tmp, $path)) {
    respond(500, ['error' => 'koord_storage_unavailable']);
  }
  @chmod($path, 0660);
  respond(200, ['ok' => true, 'title' => $title, 'accounts' => $clean, 'updatedAt' => $doc['updatedAt']]);
}

// ── Koordinator passwords (KOORD_DATA_DIR/passwords.json) ──
// {satyr?, revyst?, boss?, updatedAt: {<level>: iso}}: what an admin typed
// on Arkivering's "Adgangskoder" card; a missing or '' value = the Coolify
// env var (site_password(), top of the file). Stored readable on purpose:
// the admins hand them out, and they are shared passwords anyway.

// What the card shows: effective values plus where each comes from.
function koord_passwords_reply($doc) {
  // fallback: whether Coolify has a value to fall back to (never the value).
  $out = ['ok' => true, 'source' => [], 'fallback' => [], 'updatedAt' => []];
  $updated = is_array($doc['updatedAt'] ?? null) ? $doc['updatedAt'] : [];
  foreach (site_password_levels() as $level) {
    $stored = $doc[$level] ?? null;
    if (is_string($stored) && $stored !== '') {
      $out[$level] = $stored;
      $out['source'][$level] = 'site';
    } else {
      $out[$level] = site_password_constant($level);
      $out['source'][$level] = $out[$level] === '' ? 'off' : 'coolify';
    }
    $out['fallback'][$level] = site_password_constant($level) !== '';
    $out['updatedAt'][$level] = is_string($updated[$level] ?? null) ? $updated[$level] : null;
  }
  return $out;
}

function koord_passwords_read() {
  respond(200, koord_passwords_reply(site_passwords_doc(true)));
}

function koord_passwords_save($body) {
  $adminPw = $body['adminPassword'] ?? '';
  $admin = site_password('admin');
  if (!is_string($adminPw) || $admin === '' || !hash_equals($admin, $adminPw)) {
    respond(403, ['error' => 'wrong_admin_password']);
  }
  $new = [];
  foreach (site_password_levels() as $level) {
    $value = $body[$level] ?? null;
    if (!is_string($value)) respond(400, ['error' => 'invalid_shape']);
    // The login modal trims what's typed, so outer spaces could never match.
    $value = trim($value);
    if ($value !== '' && (mb_strlen($value) < 6 || mb_strlen($value) > 100 || preg_match('/[\x00-\x1f\x7f]/', $value))) {
      respond(400, ['error' => 'invalid_password_format', 'level' => $level]);
    }
    $new[$level] = $value;
  }

  $path = site_passwords_path();
  if ($path === null) respond(500, ['error' => 'koord_not_configured']);
  $dir = dirname($path);
  if (!is_dir($dir) && !@mkdir($dir, 0770, true) && !is_dir($dir)) {
    respond(500, ['error' => 'koord_storage_unavailable']);
  }
  $lock = @fopen($dir . '/.passwords.lock', 'c');
  if ($lock === false || !flock($lock, LOCK_EX)) respond(500, ['error' => 'koord_storage_unavailable']);

  $old = site_passwords_doc(true);
  // Every effective password (admin, boss, revyst, satyr if on) must be
  // unique: password_level() checks admin → satyr in order, so a shared value
  // would log the lower level in as the higher one (and boss = admin would
  // hand the admin password to every boss).
  $effective = ['admin' => $admin];
  foreach (site_password_levels() as $level) {
    $effective[$level] = $new[$level] !== '' ? $new[$level] : site_password_constant($level);
  }
  $levels = array_keys($effective);
  foreach ($levels as $i => $a) {
    foreach (array_slice($levels, $i + 1) as $b) {
      if ($effective[$a] !== '' && $effective[$b] !== '' && hash_equals($effective[$a], $effective[$b])) {
        flock($lock, LOCK_UN);
        // Never name admin: the caller only learns "collides with something".
        respond(409, ['error' => 'password_collision', 'level' => $a === 'admin' ? $b : $a]);
      }
    }
  }

  $updated = is_array($old['updatedAt'] ?? null) ? $old['updatedAt'] : [];
  $doc = [];
  foreach (site_password_levels() as $level) {
    $before = is_string($old[$level] ?? null) ? $old[$level] : '';
    if ($new[$level] !== '') $doc[$level] = $new[$level];
    if ($new[$level] !== $before) $updated[$level] = date('c');
  }
  $doc['updatedAt'] = array_intersect_key($updated, array_flip(site_password_levels()));
  $tmp = $path . '.tmp';
  $json = json_encode($doc, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
  if (@file_put_contents($tmp, $json) === false || !@chmod($tmp, 0660) || !@rename($tmp, $path)) {
    flock($lock, LOCK_UN);
    respond(500, ['error' => 'koord_storage_unavailable']);
  }
  flock($lock, LOCK_UN);
  respond(200, koord_passwords_reply($doc));
}

// ── Koordinator checklist (KOORD_DATA_DIR/checklist.json) ──
// {rev, intro, items: [{id, title, text}], updatedAt}: Arkivering's
// "Tjekliste efter Ny Revy", the text above the list and its lines in order.
// Nothing saved yet reads as items null, and the page shows its own default
// (KOORD_CHECKLIST_DEFAULT in koordinator.js). `rev` counts the saves, so one
// built on an older version is refused and the page merges.

function koord_checklist_reply($doc) {
  return [
    'ok' => true,
    'rev' => (int) ($doc['rev'] ?? 0),
    'intro' => $doc['intro'] ?? '',
    'items' => $doc['items'] ?? null,
  ];
}

function koord_checklist_read() {
  respond(200, koord_checklist_reply(json_store_load(koord_dir() . '/checklist.json', [])));
}

function koord_checklist_save($body) {
  $rev = $body['rev'] ?? null;
  $intro = $body['intro'] ?? null;
  $items = $body['items'] ?? null;
  if (!is_int($rev) || !koord_note_line($intro, 1000)
      || !is_array($items) || !array_is_list($items) || count($items) > 100) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $clean = [];
  $seen = [];
  foreach ($items as $item) {
    $id = is_array($item) ? ($item['id'] ?? null) : null;
    if (!is_string($id) || !preg_match('/^[a-z0-9]{1,40}$/', $id) || isset($seen[$id])
        || !koord_note_line($item['title'] ?? null, 200) || !koord_note_line($item['text'] ?? null, 1000)) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $seen[$id] = true;
    $clean[] = ['id' => $id, 'title' => $item['title'], 'text' => $item['text']];
  }
  $dir = koord_dir();
  if (!is_dir($dir) && !@mkdir($dir, 0770, true) && !is_dir($dir)) {
    respond(500, ['error' => 'koord_storage_unavailable']);
  }
  $doc = json_store_mutate($dir . '/checklist.json', [], function ($doc) use ($rev, $intro, $clean) {
    $live = (int) ($doc['rev'] ?? 0);
    if ($live !== $rev) respond(409, ['error' => 'stale']);
    return ['rev' => $live + 1, 'intro' => $intro, 'items' => $clean];
  }, 'koord_storage_unavailable', true, 0660);
  respond(200, koord_checklist_reply($doc));
}

// ── Koordinator's Revyster tab (KOORD_DATA_DIR/revyster/<folder>.json) ──
// {rev, sections: [{id, title, source, options, boss, people}], connection,
// bosser?, updatedAt}, one document per revy. A section is an area of the
// revy (Bandet, Makeup, …). Its names mostly come from somewhere else on the
// site and are never copied in here: `source` says where, `options` which
// answers in the sign-up form belong to it, and `boss` which of Forside's
// Bosser are its bosses. `people` only holds what is added on the tab: a name
// typed in by hand (`manual`), or a hidden mark, a hand-made link to a sign-up
// or a correction (`text`, for Manuskript's writers, who are lines of text) on
// a name from the source. js/revyster.js puts it together.
// `rev` counts the saves, like the checklist's.

function koord_revyster_sources() {
  return ['manuel', 'form', 'forside', 'cast', 'instruktoer', 'koreograf', 'sangboss', 'forfattere', 'band', 'rekvisit'];
}

function koord_revyster_folder($body) {
  $folder = $body['folder'] ?? '';
  if (!band_valid_folder($folder)) respond(400, ['error' => 'bad_folder']);
  return $folder;
}

function koord_revyster_path($folder) {
  return koord_dir() . '/revyster/' . $folder . '.json';
}

// Forside's Bosser as they are now ([{names, role}]).
function koord_revyster_live_bosses() {
  [$status, $current] = github_api('GET', 'contents/data/bosses.json');
  $json = $status === 200 ? json_decode(base64_decode($current['content']), true) : null;
  $roles = [];
  foreach (is_array($json['roles'] ?? null) ? $json['roles'] : [] as $r) {
    if (is_string($r['names'] ?? null) && is_string($r['role'] ?? null)) {
      $roles[] = ['names' => $r['names'], 'role' => $r['role']];
    }
  }
  return $roles;
}

// A revy without a document starts with the newest other one's areas, without
// their people. null = there is none, and the page uses its own list
// (KOORD_REV_DEFAULT_SECTIONS).
function koord_revyster_inherited_sections($folder) {
  $newest = null;
  foreach (glob(koord_dir() . '/revyster/*.json') ?: [] as $path) {
    if (basename($path, '.json') === $folder) continue;
    $doc = json_store_load_lenient($path, null);
    if (!is_array($doc) || !is_array($doc['sections'] ?? null)) continue;
    if ($newest === null || strcmp($doc['updatedAt'] ?? '', $newest['updatedAt'] ?? '') > 0) $newest = $doc;
  }
  if ($newest === null) return null;
  return array_map(function ($section) {
    $section['people'] = [];
    return $section;
  }, $newest['sections']);
}

// A form's questions in one list, also from its sections.
function koord_revyster_form_fields($def) {
  $fields = is_array($def['fields'] ?? null) ? $def['fields'] : [];
  foreach (is_array($def['sections'] ?? null) ? $def['sections'] : [] as $section) {
    foreach (is_array($section['fields'] ?? null) ? $section['fields'] : [] as $field) $fields[] = $field;
  }
  return $fields;
}

// The options somebody picked in a question.
function koord_revyster_picked($response, $fieldId) {
  $answer = $response['answers'][$fieldId] ?? [];
  return array_values(array_filter(is_array($answer) ? $answer : [$answer], function ($option) {
    return is_string($option) && $option !== '';
  }));
}

// Who has answered the connected form, and which areas they ticked. Only that:
// phone numbers, food, KU-ID and the rest stay in Formularer. Read every time
// and never stored here, so a new answer shows at once, and one deleted in
// Formularer is gone from the tab too. null = no form is connected, or it was
// deleted.
function koord_revyster_form($connection) {
  $id = is_array($connection) ? ($connection['formId'] ?? null) : null;
  if (!forms_valid_id($id)) return null;
  $def = forms_load(forms_form_dir($id) . '/definition.json', null);
  if (!is_array($def)) return null;
  $responses = forms_load(forms_form_dir($id) . '/responses.json', ['responses' => []])['responses'] ?? [];
  return [
    'title' => $def['title'] ?? '',
    'responses' => array_map(function ($r) use ($connection) {
      $name = $r['answers'][$connection['nameField']] ?? '';
      return [
        'id' => $r['id'] ?? '',
        'name' => is_string($name) ? $name : '',
        'areas' => koord_revyster_picked($r, $connection['areaField']),
      ];
    }, $responses),
  ];
}

// For the window that connects a form: its questions, and for the ones with
// fixed answers the options, including any that were picked before they were
// taken off the form. Nothing about who answered what (forms_admin_read has it all).
function koord_revyster_fields($body) {
  $id = $body['formId'] ?? '';
  if (!forms_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  $def = forms_load(forms_form_dir($id) . '/definition.json', null);
  if (!is_array($def)) respond(404, ['error' => 'not_found']);
  $responses = forms_load(forms_form_dir($id) . '/responses.json', ['responses' => []])['responses'] ?? [];
  $fields = [];
  foreach (koord_revyster_form_fields($def) as $f) {
    $field = ['id' => $f['id'] ?? '', 'type' => $f['type'] ?? '', 'label' => $f['label'] ?? '', 'options' => []];
    if (in_array($field['type'], ['checkboxes', 'select'], true)) {
      $options = array_column($f['options'] ?? [], 'value');
      foreach ($responses as $r) $options = array_merge($options, koord_revyster_picked($r, $field['id']));
      $field['options'] = array_values(array_unique($options));
    }
    $fields[] = $field;
  }
  respond(200, ['ok' => true, 'title' => $def['title'] ?? '', 'fields' => $fields]);
}

// Only what the band and the prop crew have saved for this revy. band_read
// would answer with last year's members for a revy the band hasn't started on.
function koord_revyster_band($folder) {
  $out = [];
  foreach (json_store_read(band_doc_path($folder))['instruments'] ?? [] as $row) {
    if (trim($row['navn'] ?? '') !== '') $out[] = ['name' => $row['navn']];
  }
  return $out;
}

function koord_revyster_rekvisit($folder) {
  $out = [];
  foreach (rekvisit_load($folder)['sheets']['hvem']['rows'] ?? [] as $row) {
    if (trim($row['navn'] ?? '') !== '') $out[] = ['name' => $row['navn']];
  }
  return $out;
}

function koord_revyster_read($body) {
  $folder = koord_revyster_folder($body);
  $doc = json_store_load(koord_revyster_path($folder), []);
  $connection = is_array($doc['connection'] ?? null) ? $doc['connection'] : null;
  respond(200, [
    'ok' => true,
    'folder' => $folder,
    'rev' => (int) ($doc['rev'] ?? 0),
    'sections' => $doc['sections'] ?? koord_revyster_inherited_sections($folder),
    'connection' => $connection,
    'form' => koord_revyster_form($connection),
    // Bosser only ever holds the running revy's; a closed one has its own
    // copy (null for a revy closed before this tab existed).
    'bosser' => $folder === manus_current_production_folder()
      ? koord_revyster_live_bosses() : ($doc['bosser'] ?? null),
    'band' => koord_revyster_band($folder),
    'rekvisit' => koord_revyster_rekvisit($folder),
  ]);
}

// One of a section's `people`, or null when it's malformed. Marks that are
// off are left out.
function koord_revyster_clean_person($p) {
  if (!is_array($p) || !is_string($p['id'] ?? null) || !preg_match('/^[a-z0-9]{1,40}$/', $p['id'])
      || !koord_note_line($p['name'] ?? null, 200) || trim($p['name']) === ''
      || !koord_note_line($p['text'] ?? '', 200) || !is_bool($p['hidden'] ?? false) || !is_bool($p['manual'] ?? false)
      || (isset($p['link']) && !koord_note_line($p['link'], 1000))) {
    return null;
  }
  $clean = ['id' => $p['id'], 'name' => $p['name']];
  if (($p['text'] ?? '') !== '') $clean['text'] = $p['text'];
  if (!empty($p['hidden'])) $clean['hidden'] = true;
  if (!empty($p['manual'])) $clean['manual'] = true;
  // '' is a mark too: this name belongs to nobody who has signed up.
  if (isset($p['link'])) $clean['link'] = $p['link'];
  return $clean;
}

function koord_revyster_clean_section($s) {
  $options = is_array($s) ? ($s['options'] ?? null) : null;
  $people = is_array($s) ? ($s['people'] ?? null) : null;
  if (!is_string($s['id'] ?? null) || !preg_match('/^[a-z0-9]{1,40}$/', $s['id'])
      || !koord_note_line($s['title'] ?? null, 100) || trim($s['title']) === ''
      || !in_array($s['source'] ?? null, koord_revyster_sources(), true)
      || !koord_note_line($s['boss'] ?? null, 200)
      || !is_array($options) || !array_is_list($options) || count($options) > 50
      || !is_array($people) || !array_is_list($people) || count($people) > 500) {
    return null;
  }
  foreach ($options as $option) if (!koord_note_line($option, 500)) return null;
  $clean = ['id' => $s['id'], 'title' => $s['title'], 'source' => $s['source'],
    'options' => $options, 'boss' => $s['boss'], 'people' => []];
  $seen = [];
  foreach ($people as $p) {
    $person = koord_revyster_clean_person($p);
    if ($person === null || isset($seen[$person['id']])) return null;
    $seen[$person['id']] = true;
    $clean['people'][] = $person;
  }
  return $clean;
}

// Which form, and which of its questions hold the name and the areas. Not
// checked against the form itself: it may have been deleted since, and the
// rest must still be possible to save.
function koord_revyster_clean_connection($c) {
  if (!is_array($c) || !forms_valid_id($c['formId'] ?? null) || strlen($c['formId']) > 40
      || !koord_note_line($c['formTitle'] ?? null, 300)
      || !koord_note_line($c['nameField'] ?? null, 60) || $c['nameField'] === ''
      || !koord_note_line($c['areaField'] ?? null, 60)) {
    return null;
  }
  return ['formId' => $c['formId'], 'formTitle' => $c['formTitle'],
    'nameField' => $c['nameField'], 'areaField' => $c['areaField']];
}

function koord_revyster_mutate($folder, $mutate) {
  $path = koord_revyster_path($folder);
  $dir = dirname($path);
  if (!is_dir($dir) && !@mkdir($dir, 0770, true) && !is_dir($dir)) {
    respond(500, ['error' => 'koord_storage_unavailable']);
  }
  return json_store_mutate($path, [], $mutate, 'koord_storage_unavailable', true, 0660);
}

function koord_revyster_save($body) {
  $folder = koord_revyster_folder($body);
  $rev = $body['rev'] ?? null;
  $sections = $body['sections'] ?? null;
  $connection = $body['connection'] ?? null;
  if (!is_int($rev) || !is_array($sections) || !array_is_list($sections) || count($sections) > 60) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $clean = [];
  foreach ($sections as $s) {
    $section = koord_revyster_clean_section($s);
    if ($section === null || isset($clean[$section['id']])) respond(400, ['error' => 'invalid_shape']);
    $clean[$section['id']] = $section;
  }
  if ($connection !== null) {
    $connection = koord_revyster_clean_connection($connection);
    if ($connection === null) respond(400, ['error' => 'invalid_shape']);
  }
  $doc = koord_revyster_mutate($folder, function ($doc) use ($rev, $clean, $connection) {
    $live = (int) ($doc['rev'] ?? 0);
    if ($live !== $rev) respond(409, ['error' => 'stale']);
    $doc['rev'] = $live + 1;
    $doc['sections'] = array_values($clean);
    $doc['connection'] = $connection;
    return $doc;
  });
  respond(200, ['ok' => true, 'rev' => $doc['rev']]);
}

// Bosser is corrected for the next revy once this one is closed, so its own
// are kept here. Everything else the tab reads stays with the revy already.
// A re-run of Afslut keeps the first copy.
function koord_revyster_archive($body) {
  koord_revyster_mutate(koord_revyster_folder($body), function ($doc) {
    if (!is_array($doc['bosser'] ?? null)) $doc['bosser'] = koord_revyster_live_bosses();
    return $doc;
  });
  respond(200, ['ok' => true]);
}

// ── Koordinator notes (KOORD_DATA_DIR/notes.json) ──
// Tjeklister & Fællesbeskeder's Keep-style notes: {notes: [{id, column,
// kind, title, text, items: [{id, text, done, indent: 0-3}], color,
// archive?: {folder, name, at}, updatedAt}], updatedAt}. A note with
// `archive` belongs to a closed revy (koord_notes_archive, run by Afslut
// revyen) and shows in that year's collapsed section; it stays editable. Array order is the display order within each column. Every
// write touches one note under the file's lock, so two admins editing different
// notes never overwrite each other (same note: last save wins).

function koord_note_columns() {
  return ['beskeder', 'tjekliste'];
}

function koord_note_colors() {
  return ['', 'yellow', 'orange', 'red', 'green', 'blue', 'purple', 'grey'];
}

function koord_note_valid_id($id) {
  return is_string($id) && preg_match('/^[0-9a-f]{8,40}$/', $id) === 1;
}

function koord_notes_path() {
  return koord_dir() . '/notes.json';
}

// $mutate gets the document by reference; [the document, its return value].
function koord_notes_mutate($mutate) {
  $dir = koord_dir();
  if (!is_dir($dir) && !@mkdir($dir, 0770, true) && !is_dir($dir)) {
    respond(500, ['error' => 'koord_storage_unavailable']);
  }
  $result = null;
  $doc = json_store_mutate(koord_notes_path(), [], function ($doc) use ($mutate, &$result) {
    if (!is_array($doc['notes'] ?? null) || !array_is_list($doc['notes'])) $doc = ['notes' => []];
    $result = $mutate($doc);
    return $doc;
  }, 'koord_storage_unavailable', true, 0660);
  return [$doc, $result];
}

function koord_notes_read() {
  $doc = json_store_load(koord_notes_path(), null);
  $notes = (is_array($doc) && is_array($doc['notes'] ?? null) && array_is_list($doc['notes'])) ? $doc['notes'] : [];
  respond(200, ['ok' => true, 'notes' => $notes]);
}

// A one-line string (no control characters) of at most $max characters.
function koord_note_line($value, $max) {
  return is_string($value) && mb_strlen($value) <= $max && !preg_match('/[\x00-\x1f\x7f]/', $value);
}

// Validates a client note (everything but id/updatedAt) or answers 400.
function koord_note_clean($note) {
  if (!is_array($note)) respond(400, ['error' => 'invalid_shape']);
  $column = $note['column'] ?? null;
  $kind = $note['kind'] ?? null;
  $color = $note['color'] ?? '';
  $title = $note['title'] ?? '';
  $text = $note['text'] ?? '';
  $items = $note['items'] ?? [];
  if (!in_array($column, koord_note_columns(), true)
      || !in_array($kind, ['text', 'list'], true)
      || !in_array($color, koord_note_colors(), true)
      || !koord_note_line($title, 200)
      || !is_string($text) || mb_strlen($text) > 10000
      || preg_match('/[\x00-\x08\x0b-\x1f\x7f]/', str_replace("\r", '', $text))
      || !is_array($items) || !array_is_list($items) || count($items) > 200) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $cleanItems = [];
  $seen = [];
  foreach ($items as $item) {
    $id = is_array($item) ? ($item['id'] ?? null) : null;
    if (!is_string($id) || !preg_match('/^[a-z0-9]{1,40}$/', $id) || isset($seen[$id])
        || !koord_note_line($item['text'] ?? null, 500) || !is_bool($item['done'] ?? null)
        || !in_array($item['indent'] ?? 0, [0, 1, 2, 3], true)) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $seen[$id] = true;
    $cleanItems[] = ['id' => $id, 'text' => $item['text'], 'done' => $item['done'], 'indent' => $item['indent'] ?? 0];
  }
  return [
    'column' => $column,
    'kind' => $kind,
    'title' => $title,
    'text' => str_replace("\r", '', $text),
    'items' => $kind === 'list' ? $cleanItems : [],
    'color' => $color,
  ];
}

// Puts $note into $notes before the note with id $beforeId; an unknown or
// null $beforeId puts it last (array order only matters within a column).
function koord_notes_insert($notes, $note, $beforeId) {
  if (is_string($beforeId)) {
    foreach ($notes as $i => $other) {
      if (($other['id'] ?? null) === $beforeId) {
        array_splice($notes, $i, 0, [$note]);
        return $notes;
      }
    }
  }
  $notes[] = $note;
  return $notes;
}

// Three-way merge of a checklist's items, so items added by different
// people are all kept (theirs appended at the end). $base = the items the
// client last saw saved, $mine = what it sends, $theirs = the live note's.
// Per item and field, my value wins unless I left it as it was in $base.
// An item I had saved but removed is dropped; one they removed is dropped
// unless I changed it. Mirrored by koordMergeNoteItems() in koordinator.js.
function koord_note_merge_items($base, $mine, $theirs) {
  $baseById = [];
  foreach ($base as $item) $baseById[$item['id']] = $item;
  $theirsById = [];
  foreach ($theirs as $item) $theirsById[$item['id']] = $item;
  $out = [];
  $mineIds = [];
  foreach ($mine as $item) {
    $id = $item['id'];
    $mineIds[$id] = true;
    $b = $baseById[$id] ?? null;
    if (isset($theirsById[$id])) {
      $t = $theirsById[$id];
      $merged = ['id' => $id];
      foreach (['text' => '', 'done' => false, 'indent' => 0] as $field => $default) {
        $merged[$field] = ($b !== null && $item[$field] === ($b[$field] ?? $default)) ? ($t[$field] ?? $default) : $item[$field];
      }
      $out[] = $merged;
    } elseif ($b === null || $item['text'] !== $b['text'] || $item['done'] !== $b['done'] || $item['indent'] !== ($b['indent'] ?? 0)) {
      $out[] = $item;
    }
  }
  foreach ($theirs as $item) {
    if (!isset($mineIds[$item['id']]) && !isset($baseById[$item['id']])) $out[] = $item;
  }
  return array_slice($out, 0, 200);
}

function koord_notes_upsert($body) {
  $clean = koord_note_clean($body['note'] ?? null);
  // The items this client last saw saved (only used to merge a checklist).
  $baseItems = [];
  if (isset($body['baseItems'])) {
    if (!is_array($body['baseItems']) || !array_is_list($body['baseItems']) || count($body['baseItems']) > 200) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $baseItems = koord_note_clean(['column' => 'beskeder', 'kind' => 'list', 'items' => $body['baseItems']])['items'];
  }
  $id = is_array($body['note'] ?? null) ? ($body['note']['id'] ?? null) : null;
  if ($id !== null && !koord_note_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  $beforeId = $body['beforeId'] ?? null;
  if ($beforeId !== null && !koord_note_valid_id($beforeId)) respond(400, ['error' => 'invalid_shape']);
  [, $saved] = koord_notes_mutate(function (&$doc) use ($clean, $id, $beforeId, $baseItems) {
    $note = ($id === null ? ['id' => dechex(time()) . bin2hex(random_bytes(4))] : ['id' => $id]) + $clean;
    $note['updatedAt'] = date('c');
    if ($id === null) {
      if (count($doc['notes']) >= 500) respond(400, ['error' => 'too_many_notes']);
      $doc['notes'] = koord_notes_insert($doc['notes'], $note, $beforeId);
      return $note;
    }
    foreach ($doc['notes'] as $i => $other) {
      if (($other['id'] ?? null) === $id) {
        // Title, text, colour and kind: last save wins. A checklist's items
        // are merged, so nobody's additions get lost.
        if ($note['kind'] === 'list' && ($other['kind'] ?? null) === 'list' && is_array($other['items'] ?? null)) {
          $note['items'] = koord_note_merge_items($baseItems, $note['items'], $other['items']);
        }
        if (isset($other['archive'])) $note['archive'] = $other['archive'];
        $doc['notes'][$i] = $note;
        return $note;
      }
    }
    return null;
  });
  if ($saved === null) respond(404, ['error' => 'not_found']);
  respond(200, ['ok' => true, 'note' => $saved]);
}

function koord_notes_delete($body) {
  $id = $body['id'] ?? null;
  if (!koord_note_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  koord_notes_mutate(function (&$doc) use ($id) {
    $doc['notes'] = array_values(array_filter($doc['notes'], fn($n) => ($n['id'] ?? null) !== $id));
    return null;
  });
  respond(200, ['ok' => true]);
}

// Files every note that isn't archived yet under the revy being closed.
// Idempotent: a re-run of Afslut finds nothing left to file.
function koord_notes_archive($body) {
  $folder = $body['folder'] ?? null;
  $name = $body['name'] ?? '';
  if (!is_string($folder) || !preg_match('/^[A-Za-z0-9_-]{1,100}$/', $folder) || !koord_note_line($name, 100)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $name = trim($name) === '' ? str_replace('_', ' ', $folder) : trim($name);
  [, $count] = koord_notes_mutate(function (&$doc) use ($folder, $name) {
    $count = 0;
    foreach ($doc['notes'] as $i => $note) {
      if (isset($note['archive'])) continue;
      $doc['notes'][$i]['archive'] = ['folder' => $folder, 'name' => $name, 'at' => date('c')];
      $count++;
    }
    return $count;
  });
  respond(200, ['ok' => true, 'archived' => $count]);
}

function koord_notes_move($body) {
  $id = $body['id'] ?? null;
  $column = $body['column'] ?? null;
  $beforeId = $body['beforeId'] ?? null;
  if (!koord_note_valid_id($id) || !in_array($column, koord_note_columns(), true)
      || ($beforeId !== null && !koord_note_valid_id($beforeId)) || $beforeId === $id) {
    respond(400, ['error' => 'invalid_shape']);
  }
  [, $found] = koord_notes_mutate(function (&$doc) use ($id, $column, $beforeId) {
    foreach ($doc['notes'] as $i => $note) {
      if (($note['id'] ?? null) !== $id) continue;
      array_splice($doc['notes'], $i, 1);
      $note['column'] = $column;
      $doc['notes'] = koord_notes_insert($doc['notes'], $note, $beforeId);
      return true;
    }
    return false;
  });
  if (!$found) respond(404, ['error' => 'not_found']);
  respond(200, ['ok' => true]);
}

// ── Program kladde (PROGRAMKLADDE_DATA_DIR/programkladde.json) ──
// {medvirkende, ordliste, updatedAt}: two free-text fields, stored verbatim
// (not trimmed, so the client's draft and base never drift). `sha` = sha1
// of the file bytes (null while there is no file). Every save must name the
// sha it built on; a mismatch is 409 `stale`, and the page re-reads, merges
// per line (progMerge3() in js/program.js) and saves again. Created on the
// first save.

function programkladde_dir() {
  if (!defined('PROGRAMKLADDE_DATA_DIR') || !is_string(PROGRAMKLADDE_DATA_DIR) || PROGRAMKLADDE_DATA_DIR === '') {
    respond(500, ['error' => 'programkladde_not_configured']);
  }
  return rtrim(PROGRAMKLADDE_DATA_DIR, '/');
}

function programkladde_path() {
  return programkladde_dir() . '/programkladde.json';
}

function programkladde_max_chars() {
  return 50000;
}

function programkladde_fields($doc) {
  $out = [];
  foreach (['medvirkende', 'ordliste'] as $key) $out[$key] = is_string($doc[$key] ?? null) ? $doc[$key] : '';
  return $out;
}

// [sha of the file (null = no file yet), its two fields]
function programkladde_load() {
  $path = programkladde_path();
  if (!is_file($path)) return [null, programkladde_fields([])];
  $raw = @file_get_contents($path);
  return [sha1((string) $raw), programkladde_fields(json_store_decode($path, $raw))];
}

function programkladde_read() {
  [$sha, $fields] = programkladde_load();
  respond(200, ['ok' => true, 'sha' => $sha] + $fields);
}

function programkladde_save($body) {
  $fields = [];
  foreach (['medvirkende', 'ordliste'] as $key) {
    $value = $body[$key] ?? null;
    if (!is_string($value) || mb_strlen($value) > programkladde_max_chars()) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $fields[$key] = $value;
  }
  // Required: a save that doesn't say what it built on could erase
  // everyone else's additions.
  if (!array_key_exists('baseSha', $body) || ($body['baseSha'] !== null && !is_string($body['baseSha']))) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $baseSha = $body['baseSha'];

  $dir = programkladde_dir();
  if (!is_dir($dir) && !@mkdir($dir, 0770, true) && !is_dir($dir)) {
    respond(500, ['error' => 'programkladde_storage_unavailable']);
  }
  $path = programkladde_path();
  $lock = json_store_lock($path, 'programkladde_storage_unavailable'); // held until the request ends
  if ($baseSha !== programkladde_load()[0]) respond(409, ['error' => 'stale']);
  $json = json_store_encode($fields + ['updatedAt' => date('c')]);
  if ($json === false) respond(400, ['error' => 'invalid_shape']);
  $json .= "\n";
  if (!json_store_put($path, $json, 0660)) respond(500, ['error' => 'programkladde_storage_unavailable']);
  respond(200, ['ok' => true, 'sha' => sha1($json)]);
}

// ── Idéer (IDEER_DATA_DIR/ideer.json) ──
// {ideas: [{id, text, afsender, rev, createdAt, updatedAt}], updatedAt},
// newest first. `rev` goes up by one with every edit: a save names the one
// it was built on, and another one is 409 `stale` with the live idea, so
// nobody's edit is replaced without being seen. Created on the first save.

function ideer_path() {
  if (!defined('IDEER_DATA_DIR') || !is_string(IDEER_DATA_DIR) || IDEER_DATA_DIR === '') {
    respond(500, ['error' => 'ideer_not_configured']);
  }
  return rtrim(IDEER_DATA_DIR, '/') . '/ideer.json';
}

function ideer_max_chars() {
  return 5000; // ↔ IDEER_MAX_CHARS in js/ideer.js
}

function ideer_list($doc) {
  return (is_array($doc['ideas'] ?? null) && array_is_list($doc['ideas'])) ? $doc['ideas'] : [];
}

// $mutate gets the list of ideas and returns the new one.
function ideer_mutate($mutate) {
  $path = ideer_path();
  $dir = dirname($path);
  if (!is_dir($dir) && !@mkdir($dir, 0770, true) && !is_dir($dir)) {
    respond(500, ['error' => 'ideer_storage_unavailable']);
  }
  json_store_mutate($path, [], function ($doc) use ($mutate) {
    return ['ideas' => $mutate(ideer_list($doc))];
  }, 'ideer_storage_unavailable', true, 0660);
}

function ideer_read() {
  respond(200, ['ok' => true, 'ideas' => ideer_list(json_store_load(ideer_path(), []))]);
}

function ideer_save($body) {
  $text = $body['text'] ?? null;
  $afsender = $body['afsender'] ?? '';
  if (!is_string($text) || !koord_note_line($afsender, 100)) respond(400, ['error' => 'invalid_shape']);
  $text = trim(str_replace("\r", '', $text));
  if ($text === '' || mb_strlen($text) > ideer_max_chars() || preg_match('/[\x00-\x08\x0b-\x1f\x7f]/', $text)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $fields = ['text' => $text, 'afsender' => trim($afsender)];
  $id = $body['id'] ?? null;
  $rev = $body['rev'] ?? null;
  if ($id !== null && (!koord_note_valid_id($id) || !is_int($rev))) respond(400, ['error' => 'invalid_shape']);

  $saved = null;
  ideer_mutate(function ($ideas) use ($id, $rev, $fields, &$saved) {
    $now = date('c');
    if ($id === null) {
      if (count($ideas) >= 1000) respond(400, ['error' => 'too_many_ideas']);
      $saved = ['id' => dechex(time()) . bin2hex(random_bytes(4))] + $fields
        + ['rev' => 1, 'createdAt' => $now, 'updatedAt' => $now];
      array_unshift($ideas, $saved);
      return $ideas;
    }
    foreach ($ideas as $i => $idea) {
      if (($idea['id'] ?? null) !== $id) continue;
      if (($idea['rev'] ?? null) !== $rev) respond(409, ['error' => 'stale', 'idea' => $idea]);
      $saved = array_merge($idea, $fields, ['rev' => $rev + 1, 'updatedAt' => $now]);
      $ideas[$i] = $saved;
      return $ideas;
    }
    respond(404, ['error' => 'not_found']);
  });
  respond(200, ['ok' => true, 'idea' => $saved]);
}

function ideer_delete($body) {
  $id = $body['id'] ?? null;
  if (!koord_note_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  ideer_mutate(fn($ideas) => array_values(array_filter($ideas, fn($idea) => ($idea['id'] ?? null) !== $id)));
  respond(200, ['ok' => true]);
}

function handle_lokaler($action, $body) {
  switch ($action) {
    case 'lokaler_files_read':  return lokaler_files_read($body);
    case 'lokaler_upload_file': return lokaler_upload_file($body);
    case 'lokaler_rename_file': return lokaler_rename_file($body);
    case 'lokaler_delete_file': return lokaler_delete_file($body);
    case 'lokaler_file':        return lokaler_file($body);
    case 'lokaler_archive':     return lokaler_archive($body);
  }
  respond(400, ['error' => 'unknown_action']);
}

// ── Teknikken datastore (private, local files under TEKNIK_DATA_DIR) ──
//   TEKNIK_DATA_DIR/teknikken.json   {folders:[{id, name, parentId, createdAt}],
//                                     files:[{id, folderId, name, ext, size, uploadedAt}], updatedAt}
//   TEKNIK_DATA_DIR/files/<fileId>   the bytes (name is metadata only)
//   TEKNIK_DATA_DIR/uploads/<uploadId>.{part,json}   uploads in progress
// A Drive-like folder tree for the tech crew's videos/slides/images. One
// store for the whole site (not per revy) and never archived — files are
// temporary. The whole store is capped at 5 GB (teknik_quota_bytes()), not
// per file, so one file can be far past php.ini's 25 MB request limit:
// uploads arrive in ≤8 MB base64 chunks, and downloads (one file, or a
// folder as a streamed .zip) go through a signed GET URL
// (teknik_serve_download(), dispatched near the top) that the browser
// downloads natively. Dispatched early, so hoisted functions only.

// The same code also backs Sangere's store (the singers' practice audio)
// and Albums (the revy songs, one folder per album):
// `$GLOBALS['TEKNIK_STORE']` names the store an action works on, set at
// dispatch ($SANGERE_ACTIONS, $ALBUMS_ACTIONS) or from a signed link's `s`
// claim. `needsRevy`: uploads only while a revy is active.
function teknik_stores() {
  return [
    'teknikken' => ['dir' => 'TEKNIK_DATA_DIR', 'doc' => 'teknikken.json', 'quota' => 5 * 1024 * 1024 * 1024,
      'title' => 'Teknikken', 'needsUploader' => true, 'pausable' => true, 'needsRevy' => true],
    'sangere' => ['dir' => 'SANGERE_DATA_DIR', 'doc' => 'sangere.json', 'quota' => 500 * 1024 * 1024,
      'title' => 'Lydfiler', 'needsUploader' => false, 'pausable' => false, 'needsRevy' => true],
    'albums' => ['dir' => 'ALBUMS_DATA_DIR', 'doc' => 'albums.json', 'quota' => 12 * 1024 * 1024 * 1024,
      'title' => 'Albums', 'needsUploader' => false, 'pausable' => false, 'needsRevy' => false],
    // On its own volume: the quota is the volume's size ('disk'), and the
    // marker file proves the volume is mounted (requiresMarker).
    'videoer' => ['dir' => 'VIDEOER_DATA_DIR', 'doc' => 'videoer.json', 'quota' => 'disk',
      'title' => 'Videoer', 'needsUploader' => false, 'pausable' => false, 'needsRevy' => false,
      'requiresMarker' => true],
  ];
}

// Stores whose files are ordered within their folder and carry a length
// (Albums' tracks, Videoer's videos).
function teknik_store_ordered() {
  return in_array(teknik_store_key(), ['albums', 'videoer'], true);
}

function teknik_store_key() {
  $key = $GLOBALS['TEKNIK_STORE'] ?? 'teknikken';
  return isset(teknik_stores()[$key]) ? $key : 'teknikken';
}

function teknik_store() {
  return teknik_stores()[teknik_store_key()];
}

function teknik_dir() {
  $const = teknik_store()['dir'];
  if (!defined($const) || !is_string(constant($const)) || constant($const) === '') {
    respond(500, ['error' => 'teknik_not_configured']);
  }
  $dir = rtrim(constant($const), '/');
  // A volume that failed to mount leaves an empty folder on the root disk
  // (Docker binds it anyway): refuse everything rather than fill that disk.
  if (!empty(teknik_store()['requiresMarker']) && !is_file($dir . '/.matrevy-volume')) {
    respond(503, ['error' => teknik_store_key() . '_volume_missing']);
  }
  return $dir;
}

// The whole store's cap — every file plus every upload in progress.
// 'disk' = the volume's size minus the reserve, so growing the volume
// needs no deploy.
function teknik_quota_bytes() {
  $quota = teknik_store()['quota'];
  if ($quota !== 'disk') return $quota;
  $total = @disk_total_space(teknik_dir());
  return $total === false ? 0 : max(0, (int) $total - teknik_disk_reserve_bytes());
}

function teknik_max_chunk_bytes() {
  return 8 * 1024 * 1024;
}

// Free space an upload must leave behind on the shared disk.
function teknik_disk_reserve_bytes() {
  return 2 * 1024 * 1024 * 1024;
}

function teknik_valid_id($id) {
  return is_string($id) && preg_match('/^[0-9a-f]{8,40}$/', $id) === 1;
}

function teknik_id() {
  return dechex(time()) . bin2hex(random_bytes(4));
}

function teknik_ensure_dir($dir) {
  if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
    respond(500, ['error' => 'teknik_storage_unavailable']);
  }
}

function teknik_doc_path() {
  return teknik_dir() . '/' . teknik_store()['doc'];
}

function teknik_file_path($fileId) {
  return teknik_dir() . '/files/' . $fileId;
}

function teknik_upload_path($uploadId, $suffix) {
  return teknik_dir() . '/uploads/' . $uploadId . '.' . $suffix;
}

function teknik_default_doc() {
  return ['folders' => [], 'files' => [], 'updatedAt' => null];
}

// Folder/file names: one line, no path separators, ≤200 chars.
function teknik_clean_name($name) {
  if (!is_string($name)) return '';
  $name = trim(preg_replace('/[\x00-\x1f\x7f]/u', '', str_replace(['/', '\\'], '-', $name)) ?? '');
  return mb_strlen($name) > 200 ? '' : $name;
}

function teknik_load() {
  return json_store_load(teknik_doc_path(), teknik_default_doc());
}

function teknik_mutate($mutate) {
  teknik_ensure_dir(teknik_dir());
  return json_store_mutate(teknik_doc_path(), teknik_default_doc(), $mutate, 'teknik_storage_unavailable', true);
}

function teknik_folder_exists($doc, $folderId) {
  if ($folderId === null) return true;
  foreach ($doc['folders'] ?? [] as $folder) {
    if ($folder['id'] === $folderId) return true;
  }
  return false;
}

// null (the root) or a valid id; anything else is a 400.
function teknik_folder_id_from($value) {
  if ($value === null || $value === '') return null;
  if (!teknik_valid_id($value)) respond(400, ['error' => 'invalid_shape']);
  return $value;
}

function teknik_find_file($doc, $fileId) {
  foreach ($doc['files'] ?? [] as $file) {
    if ($file['id'] === $fileId) return $file;
  }
  return null;
}

// Lydfiler's cards are flat. A store from the nested-tree days gets its
// sub-folders folded into their top-level folder once: files move up, the
// sub-folders go. A no-op (no lock) when nothing is nested.
function sangere_flatten() {
  $nested = false;
  foreach (teknik_load()['folders'] ?? [] as $folder) {
    if (($folder['parentId'] ?? null) !== null) { $nested = true; break; }
  }
  if (!$nested) return;
  teknik_mutate(function ($doc) {
    $parent = [];
    foreach ($doc['folders'] ?? [] as $folder) $parent[$folder['id']] = $folder['parentId'] ?? null;
    $top = function ($id) use ($parent) {
      $seen = [];
      // array_key_exists, not isset: a top-level folder's parent is null.
      while ($id !== null && array_key_exists($id, $parent) && $parent[$id] !== null && !isset($seen[$id])) {
        $seen[$id] = true;
        $id = $parent[$id];
      }
      return $id !== null && array_key_exists($id, $parent) ? $id : null;
    };
    foreach ($doc['files'] as &$file) {
      if (($file['folderId'] ?? null) !== null) $file['folderId'] = $top($file['folderId']);
    }
    unset($file);
    $doc['folders'] = array_values(array_filter($doc['folders'], function ($f) {
      return ($f['parentId'] ?? null) === null;
    }));
    return $doc;
  });
}

// Boss/admin: full replace of Sangere's guide card. Plain text (rendered
// with textContent; URLs linked client-side). Kept by sangere_clear_all, so
// it carries over to the next revy.
function sangere_set_guide($body) {
  $guide = $body['guide'] ?? null;
  $str = function ($v, $max) { return is_string($v) && mb_strlen($v) <= $max; };
  if (!is_array($guide) || !$str($guide['title'] ?? null, 200) || trim($guide['title']) === ''
      || !$str($guide['intro'] ?? null, 10000) || !is_array($guide['steps'] ?? null)
      || count($guide['steps']) > 50 || !array_is_list($guide['steps'])) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $steps = [];
  foreach ($guide['steps'] as $step) {
    if (!is_array($step) || !$str($step['title'] ?? null, 200) || !$str($step['text'] ?? null, 10000)) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $steps[] = ['title' => $step['title'], 'text' => $step['text']];
  }
  $saved = ['title' => $guide['title'], 'intro' => $guide['intro'], 'steps' => $steps];
  teknik_mutate(function ($doc) use ($saved) {
    $doc['guide'] = $saved;
    return $doc;
  });
  respond(200, ['ok' => true, 'guide' => $saved]);
}

function teknik_read($body) {
  $sangere = teknik_store_key() === 'sangere';
  if ($sangere) sangere_flatten();
  $doc = teknik_load();
  respond(200, [
    'ok' => true,
    'folders' => $doc['folders'] ?? [],
    'files' => $doc['files'] ?? [],
    'quotaBytes' => teknik_quota_bytes(),
    'uploadsOpen' => teknik_uploads_open(),
    'uploadsPaused' => teknik_uploads_paused(),
    'revyActive' => manus_current_production_folder() !== null,
    // Sangere's "Guide til øvetracks med Moises.ai" (null = never saved).
    'guide' => $sangere ? ($doc['guide'] ?? null) : null,
    'updatedAt' => $doc['updatedAt'] ?? null,
  ]);
}

function teknik_create_folder($body) {
  $parentId = teknik_folder_id_from($body['parentId'] ?? null);
  $name = teknik_clean_name($body['name'] ?? '');
  // Lydfiler (the sangere store) is flat: every folder is top-level.
  if (teknik_store_key() === 'sangere' && $parentId !== null) respond(400, ['error' => 'invalid_shape']);
  if ($name === '') respond(400, ['error' => 'invalid_shape']);
  $folder = ['id' => teknik_id(), 'name' => $name, 'parentId' => $parentId, 'createdAt' => date('c')];
  teknik_mutate(function ($doc) use ($folder) {
    if (!teknik_folder_exists($doc, $folder['parentId'])) respond(404, ['error' => 'not_found']);
    $doc['folders'][] = $folder;
    return $doc;
  });
  respond(200, ['ok' => true, 'folder' => $folder]);
}

function teknik_rename_folder($body) {
  $folderId = $body['folderId'] ?? '';
  $name = teknik_clean_name($body['name'] ?? '');
  if (!teknik_valid_id($folderId) || $name === '') respond(400, ['error' => 'invalid_shape']);
  $saved = null;
  teknik_mutate(function ($doc) use ($folderId, $name, &$saved) {
    foreach ($doc['folders'] as &$folder) {
      if ($folder['id'] !== $folderId) continue;
      $folder['name'] = $name;
      $saved = $folder;
    }
    unset($folder);
    if ($saved === null) respond(404, ['error' => 'not_found']);
    return $doc;
  });
  respond(200, ['ok' => true, 'folder' => $saved]);
}

// Removes the folder, every folder below it and all their files' bytes.
// Idempotent: an unknown id is ok.
function teknik_delete_folder($body) {
  $folderId = $body['folderId'] ?? '';
  if (!teknik_valid_id($folderId)) respond(400, ['error' => 'invalid_shape']);
  $removedFiles = [];
  teknik_mutate(function ($doc) use ($folderId, &$removedFiles) {
    $doomed = [$folderId => true];
    // Parents can be listed after their children, so sweep until stable.
    do {
      $grew = false;
      foreach ($doc['folders'] as $folder) {
        if (!isset($doomed[$folder['id']]) && isset($doomed[$folder['parentId'] ?? ''])) {
          $doomed[$folder['id']] = true;
          $grew = true;
        }
      }
    } while ($grew);
    $doc['folders'] = array_values(array_filter($doc['folders'], function ($f) use ($doomed) {
      return !isset($doomed[$f['id']]);
    }));
    $kept = [];
    foreach ($doc['files'] as $file) {
      if (isset($doomed[$file['folderId'] ?? ''])) $removedFiles[] = $file['id'];
      else $kept[] = $file;
    }
    $doc['files'] = $kept;
    return $doc;
  });
  foreach ($removedFiles as $fileId) {
    if (teknik_valid_id($fileId)) @unlink(teknik_file_path($fileId));
  }
  respond(200, ['ok' => true]);
}

// Empties the whole store (Koordinator's "Afslut revyen"). Idempotent.
// Uploads in progress are left alone: a finish into a deleted folder 404s.
function teknik_clear_all($body) {
  $removedFiles = [];
  teknik_mutate(function ($doc) use (&$removedFiles) {
    foreach ($doc['files'] ?? [] as $file) $removedFiles[] = $file['id'] ?? '';
    $doc['folders'] = [];
    $doc['files'] = [];
    return $doc;
  });
  foreach ($removedFiles as $fileId) {
    if (teknik_valid_id($fileId)) @unlink(teknik_file_path($fileId));
  }
  respond(200, ['ok' => true, 'removed' => count($removedFiles)]);
}

// {fileId, name} — `name` without extension; the stored extension is kept.
function teknik_rename_file($body) {
  $fileId = $body['fileId'] ?? '';
  $name = teknik_clean_name($body['name'] ?? '');
  if (!teknik_valid_id($fileId) || $name === '' || mb_strlen($name) > 190) respond(400, ['error' => 'invalid_shape']);
  $saved = null;
  teknik_mutate(function ($doc) use ($fileId, $name, &$saved) {
    foreach ($doc['files'] as &$file) {
      if ($file['id'] !== $fileId) continue;
      $file['name'] = $file['ext'] !== '' ? $name . '.' . $file['ext'] : $name;
      $saved = $file;
    }
    unset($file);
    if ($saved === null) respond(404, ['error' => 'not_found']);
    return $doc;
  });
  respond(200, ['ok' => true, 'file' => $saved]);
}

function teknik_delete_file($body) {
  $fileId = $body['fileId'] ?? '';
  if (!teknik_valid_id($fileId)) respond(400, ['error' => 'invalid_shape']);
  teknik_mutate(function ($doc) use ($fileId) {
    $doc['files'] = array_values(array_filter($doc['files'], function ($f) use ($fileId) {
      return $f['id'] !== $fileId;
    }));
    return $doc;
  });
  @unlink(teknik_file_path($fileId));
  respond(200, ['ok' => true]);
}

// {fileId, folderId} — folderId null = the top level.
function teknik_move_file($body) {
  $fileId = $body['fileId'] ?? '';
  $folderId = teknik_folder_id_from($body['folderId'] ?? null);
  if (!teknik_valid_id($fileId)) respond(400, ['error' => 'invalid_shape']);
  $saved = null;
  teknik_mutate(function ($doc) use ($fileId, $folderId, &$saved) {
    if (!teknik_folder_exists($doc, $folderId)) respond(404, ['error' => 'not_found']);
    foreach ($doc['files'] as &$file) {
      if ($file['id'] !== $fileId) continue;
      $file['folderId'] = $folderId;
      $saved = $file;
    }
    unset($file);
    if ($saved === null) respond(404, ['error' => 'not_found']);
    return $doc;
  });
  respond(200, ['ok' => true, 'file' => $saved]);
}

// {folderId, parentId} — parentId null = the top level. Refuses a move into
// the folder itself or one of its sub-folders (409 folder_cycle). Folders are
// metadata only, so nothing on disk changes. Lydfiler (sangere) is flat.
function teknik_move_folder($body) {
  $folderId = $body['folderId'] ?? '';
  $parentId = teknik_folder_id_from($body['parentId'] ?? null);
  if (!teknik_valid_id($folderId) || teknik_store_key() === 'sangere') respond(400, ['error' => 'invalid_shape']);
  $saved = null;
  teknik_mutate(function ($doc) use ($folderId, $parentId, &$saved) {
    if (!teknik_folder_exists($doc, $folderId) || !teknik_folder_exists($doc, $parentId)) {
      respond(404, ['error' => 'not_found']);
    }
    $subtree = [$folderId => true];
    // Parents can be listed after their children, so sweep until stable.
    do {
      $grew = false;
      foreach ($doc['folders'] as $folder) {
        if (!isset($subtree[$folder['id']]) && isset($subtree[$folder['parentId'] ?? ''])) {
          $subtree[$folder['id']] = true;
          $grew = true;
        }
      }
    } while ($grew);
    if ($parentId !== null && isset($subtree[$parentId])) respond(409, ['error' => 'folder_cycle']);
    foreach ($doc['folders'] as &$folder) {
      if ($folder['id'] !== $folderId) continue;
      $folder['parentId'] = $parentId;
      $saved = $folder;
    }
    unset($folder);
    return $doc;
  });
  respond(200, ['ok' => true, 'folder' => $saved]);
}

// ── Albums (teknik_stores()['albums']) ──
// An album is a top-level teknik folder plus `archiveFolder` (the Arkiv
// year it belongs to, at most one album each); its name is copied from
// archive.json so the zip is named after the revy. A track is a teknik
// file plus `order`, `durationSec`, `plays` (counted here) and
// `playsImported` (from Spotify/SoundCloud, set by boss).

// {archiveFolder}. The folder must be a `folder` in data/archive.json —
// that lookup is the guard, the regex only rejects junk early.
function albums_create($body) {
  $archiveFolder = $body['archiveFolder'] ?? '';
  if (!is_string($archiveFolder) || !preg_match('/^[A-Za-z0-9_-]{1,100}$/', $archiveFolder)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  [$status, $file] = github_api('GET', 'contents/data/archive.json');
  if ($status !== 200) respond(500, ['error' => 'github_read_failed']);
  $years = json_decode(base64_decode($file['content']), true)['years'] ?? [];
  $entry = null;
  foreach (is_array($years) ? $years : [] as $year) {
    if (is_array($year) && ($year['folder'] ?? null) === $archiveFolder) { $entry = $year; break; }
  }
  if ($entry === null) respond(404, ['error' => 'not_found']);
  $name = teknik_clean_name(is_string($entry['name'] ?? null) ? $entry['name'] : '');
  $album = [
    'id' => teknik_id(),
    'name' => $name !== '' ? $name : str_replace('_', ' ', $archiveFolder),
    'parentId' => null,
    'archiveFolder' => $archiveFolder,
    'createdAt' => date('c'),
  ];
  teknik_mutate(function ($doc) use ($album) {
    foreach ($doc['folders'] ?? [] as $folder) {
      if (($folder['archiveFolder'] ?? null) === $album['archiveFolder']) respond(409, ['error' => 'album_exists']);
    }
    $doc['folders'][] = $album;
    return $doc;
  });
  respond(200, ['ok' => true, 'folder' => $album]);
}

// {folderId, fileIds}: the album's tracks in their new order. The list must
// be exactly the album's tracks (409 stale otherwise: reload and retry).
function albums_reorder($body) {
  $folderId = $body['folderId'] ?? '';
  $fileIds = $body['fileIds'] ?? null;
  if (!teknik_valid_id($folderId) || !is_array($fileIds) || !array_is_list($fileIds) || count($fileIds) > 500) {
    respond(400, ['error' => 'invalid_shape']);
  }
  foreach ($fileIds as $id) {
    if (!teknik_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  }
  $position = array_flip($fileIds);
  if (count($position) !== count($fileIds)) respond(400, ['error' => 'invalid_shape']);
  $doc = teknik_mutate(function ($doc) use ($folderId, $position) {
    if (!teknik_folder_exists($doc, $folderId)) respond(404, ['error' => 'not_found']);
    $have = 0;
    // Videoer's subtitle files sit in the folder too, but aren't ordered.
    foreach ($doc['files'] as $file) {
      if (($file['folderId'] ?? null) !== $folderId || isset($file['subtitleFor'])) continue;
      if (!isset($position[$file['id']])) respond(409, ['error' => 'stale']);
      $have++;
    }
    if ($have !== count($position)) respond(409, ['error' => 'stale']);
    foreach ($doc['files'] as &$file) {
      if (($file['folderId'] ?? null) === $folderId && !isset($file['subtitleFor'])) $file['order'] = $position[$file['id']];
    }
    unset($file);
    return $doc;
  });
  $files = array_values(array_filter($doc['files'], function ($f) use ($folderId) {
    return ($f['folderId'] ?? null) === $folderId && !isset($f['subtitleFor']);
  }));
  respond(200, ['ok' => true, 'files' => $files]);
}

// {fileId}: one more play of the track (the page decides what counts as a
// play, like Spotify: 30 s listened, or half of a shorter song). Shared
// passwords, so this is a popularity counter, not an audit.
function albums_count_play($body) {
  $fileId = $body['fileId'] ?? '';
  if (!teknik_valid_id($fileId)) respond(400, ['error' => 'invalid_shape']);
  $plays = null;
  teknik_mutate(function ($doc) use ($fileId, &$plays) {
    foreach ($doc['files'] as &$file) {
      if ($file['id'] !== $fileId) continue;
      $file['plays'] = (int) ($file['plays'] ?? 0) + 1;
      $plays = $file['plays'];
    }
    unset($file);
    if ($plays === null) respond(404, ['error' => 'not_found']);
    return $doc;
  });
  respond(200, ['ok' => true, 'plays' => $plays]);
}

// {fileId, plays}: boss sets the plays a track had on Spotify/SoundCloud
// (`playsImported`, 0 clears it). Kept apart from `plays` (counted here),
// so a corrected import never wipes the real count; the page shows the sum.
function albums_set_imported_plays($body) {
  $fileId = $body['fileId'] ?? '';
  $plays = $body['plays'] ?? null;
  if (!teknik_valid_id($fileId) || !is_int($plays) || $plays < 0 || $plays > 999999999) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $found = false;
  teknik_mutate(function ($doc) use ($fileId, $plays, &$found) {
    foreach ($doc['files'] as &$file) {
      if ($file['id'] !== $fileId) continue;
      if ($plays > 0) $file['playsImported'] = $plays;
      else unset($file['playsImported']);
      $found = true;
    }
    unset($file);
    if (!$found) respond(404, ['error' => 'not_found']);
    return $doc;
  });
  respond(200, ['ok' => true, 'playsImported' => $plays]);
}

// Signed inline URLs for every track (folderId null = every album), so the
// page has them before a tap: iOS only starts audio when play() runs inside
// the tap itself, with no request first, and the next song can start with
// the phone locked. The expiry is the first 04:00 at least 12 h away: valid
// 12-36 h and the same all day, so the URLs (and the browser's cache of
// them) stay stable. Returns [urls (fileId → query), expires].
function albums_stream_url_map($doc, $folderId) {
  $base = time() + 12 * 3600;
  $expires = strtotime('today 04:00', $base);
  if ($expires <= $base) $expires = strtotime('tomorrow 04:00', $base);
  $urls = new stdClass();
  foreach ($doc['files'] ?? [] as $file) {
    if ($folderId !== null && ($file['folderId'] ?? null) !== $folderId) continue;
    if (!teknik_valid_id($file['id'] ?? null)) continue;
    $inline = isset(teknik_inline_types()[$file['ext'] ?? '']) ? 1 : 0;
    $urls->{$file['id']} = 'teknik_dl=' . teknik_sign_claims(['f' => $file['id'], 'e' => $expires, 'i' => $inline, 's' => teknik_store_key()]);
  }
  return [$urls, $expires];
}

// A FLAC's length from its STREAMINFO header (always the first metadata
// block): total samples / sample rate. Null if the file isn't a FLAC or
// the encoder left the sample count at 0 (unknown).
function albums_flac_duration($path) {
  $fh = @fopen($path, 'rb');
  if (!$fh) return null;
  $head = fread($fh, 42);
  fclose($fh);
  if (!is_string($head) || strlen($head) < 42 || substr($head, 0, 4) !== 'fLaC') return null;
  if ((ord($head[4]) & 0x7f) !== 0) return null;
  // 20 bits sample rate, 3 channels, 5 bits per sample, 36 total samples.
  $bits = unpack('J', substr($head, 18, 8))[1];
  $rate = ($bits >> 44) & 0xfffff;
  $samples = $bits & 0xfffffffff;
  if ($rate <= 0 || $samples <= 0) return null;
  $sec = round($samples / $rate, 1);
  return ($sec > 0 && $sec <= 86400) ? $sec : null;
}

// Tracks stored without a length (the browser couldn't measure it before
// upload, e.g. in a background tab) get it from the file, once.
function albums_fill_missing_durations($doc) {
  $found = [];
  foreach ($doc['files'] ?? [] as $file) {
    if (($file['durationSec'] ?? null) > 0 || ($file['ext'] ?? '') !== 'flac') continue;
    $sec = albums_flac_duration(teknik_file_path($file['id']));
    if ($sec !== null) $found[$file['id']] = $sec;
  }
  if (!$found) return $doc;
  try {
    return teknik_mutate(function ($live) use ($found) {
      foreach ($live['files'] as &$file) {
        if (isset($found[$file['id']]) && !(($file['durationSec'] ?? null) > 0)) $file['durationSec'] = $found[$file['id']];
      }
      unset($file);
      return $live;
    });
  } catch (StoreError $e) {
    return $doc; // the next visit tries again
  }
}

function albums_read($body) {
  $doc = albums_fill_missing_durations(teknik_load());
  [$urls, $expires] = albums_stream_url_map($doc, null);
  respond(200, [
    'ok' => true,
    'folders' => $doc['folders'] ?? [],
    'files' => $doc['files'] ?? [],
    'quotaBytes' => teknik_quota_bytes(),
    'streamUrls' => $urls,
    'streamExpiresAt' => date('c', $expires),
    'updatedAt' => $doc['updatedAt'] ?? null,
  ]);
}

// {folderId?}: fresh stream URLs (null/absent = every album), for a page
// left open past the expiry or a link that failed.
function albums_stream_urls($body) {
  $folderId = $body['folderId'] ?? null;
  if ($folderId !== null && !teknik_valid_id($folderId)) respond(400, ['error' => 'invalid_shape']);
  $doc = teknik_load();
  if (!teknik_folder_exists($doc, $folderId)) respond(404, ['error' => 'not_found']);
  [$urls, $expires] = albums_stream_url_map($doc, $folderId);
  respond(200, ['ok' => true, 'urls' => $urls, 'expiresAt' => date('c', $expires)]);
}

// ── Videoer (teknik_stores()['videoer']) ──
// A year is a top-level teknik folder plus `archiveFolder` (albums_create
// makes it: one per Arkiv year). A video is a teknik file (mp4/m4v) plus
// `order`, `durationSec`, `faststart`, `codecs` (read from the file by
// videoer_mp4_probe), `chapters` ([{t, uid, label}]: seconds or null for
// a scene not marked yet, the scene's uid from the year's snapshot or null
// for a free chapter, the shown label), `chaptersVersion` (the 409 check)
// and `subtitleFileId`. A subtitle is a .vtt file in the same folder with
// `subtitleFor` = its video; it never shows as a video.

function videoer_video_exts() {
  return ['mp4', 'm4v'];
}

function videoer_new_video_fields() {
  return ['chapters' => [], 'chaptersVersion' => 0, 'subtitleFileId' => null];
}

// The next `order` in a folder (subtitles aren't ordered).
function teknik_next_order($doc, $folderId) {
  $last = -1;
  foreach ($doc['files'] ?? [] as $other) {
    if (($other['folderId'] ?? null) !== $folderId || isset($other['subtitleFor'])) continue;
    $last = max($last, (int) ($other['order'] ?? 0));
  }
  return $last + 1;
}

// Before videoer_upload_start: only browser-playable video files, and an
// optional `replaces` (the video this one takes over from) checked up front,
// so a 2 GB upload isn't sent for nothing.
function videoer_check_upload_name($body) {
  $name = is_string($body['name'] ?? null) ? $body['name'] : '';
  if (!in_array(strtolower(pathinfo($name, PATHINFO_EXTENSION)), videoer_video_exts(), true)) {
    respond(400, ['error' => 'unsupported_type']);
  }
  videoer_check_replaces($body);
}

// {replaces?, folderId}: null when absent, else the id of a video (not a
// subtitle file) in that year, or a 400/404.
function videoer_check_replaces($body) {
  if (!isset($body['replaces'])) return null;
  $id = $body['replaces'];
  if (!teknik_valid_id($id)) respond(400, ['error' => 'invalid_shape']);
  foreach (teknik_load()['files'] ?? [] as $f) {
    if ($f['id'] === $id && !isset($f['subtitleFor']) && ($f['folderId'] ?? null) === ($body['folderId'] ?? null)) return $id;
  }
  respond(404, ['error' => 'not_found']);
}

// Inside teknik_mutate: the new video $file takes over from $replacesId,
// keeping its place, scenes and subtitles. It has its own id (not new bytes
// under the old one), since stream links are cached for hours and the old
// bytes would keep playing. Returns [$doc, the replaced id or null]; if the
// old video is gone meanwhile, $file is just added as the year's last video.
// The caller unlinks the old file after the lock.
function videoer_swap_in($doc, $file, $replacesId) {
  $at = null;
  foreach ($doc['files'] ?? [] as $i => $f) {
    if ($replacesId !== null && $f['id'] === $replacesId && !isset($f['subtitleFor'])
        && ($f['folderId'] ?? null) === $file['folderId']) { $at = $i; break; }
  }
  if ($at === null) {
    $file['order'] = teknik_next_order($doc, $file['folderId']);
    $doc['files'][] = $file;
    return [$doc, null];
  }
  $old = $doc['files'][$at];
  foreach (['order', 'chapters', 'chaptersVersion', 'subtitleFileId'] as $key) {
    if (array_key_exists($key, $old)) $file[$key] = $old[$key];
  }
  foreach ($doc['files'] as $i => $f) {
    if (($f['subtitleFor'] ?? null) === $replacesId) $doc['files'][$i]['subtitleFor'] = $file['id'];
  }
  $doc['files'][$at] = $file;
  return [$doc, $replacesId];
}

// What the page needs to know about an MP4 without decoding it: the length
// (moov/mvhd), whether `moov` comes before `mdat` (faststart: playback can
// start before the whole index has arrived), and the sample formats of the
// tracks (stsd: avc1 = H.264, hvc1/hev1 = HEVC, mp4a = AAC). Walks the
// top-level boxes by their sizes, so a 2 GB file costs a few reads.
function videoer_mp4_probe($path) {
  $out = ['durationSec' => null, 'faststart' => null, 'codecs' => []];
  $fh = @fopen($path, 'rb');
  if (!$fh) return $out;
  $size = filesize($path);
  $pos = 0;
  $moov = null;
  $mdatAt = null;
  for ($i = 0; $i < 1000 && $pos + 8 <= $size; $i++) {
    fseek($fh, $pos);
    $head = fread($fh, 16);
    if (!is_string($head) || strlen($head) < 8) break;
    $boxSize = unpack('N', substr($head, 0, 4))[1];
    $type = substr($head, 4, 4);
    $headLen = 8;
    if ($boxSize === 1) {
      if (strlen($head) < 16) break;
      $boxSize = unpack('J', substr($head, 8, 8))[1];
      $headLen = 16;
    } elseif ($boxSize === 0) {
      $boxSize = $size - $pos;
    }
    if ($boxSize < $headLen) break;
    if ($type === 'mdat' && $mdatAt === null) $mdatAt = $pos;
    if ($type === 'moov' && $moov === null) {
      // The index: a few MB even for a long video; capped to be safe.
      $len = $boxSize - $headLen;
      if ($len > 0 && $len <= 64 * 1024 * 1024) {
        fseek($fh, $pos + $headLen);
        $moov = fread($fh, $len);
        if ($out['faststart'] === null) $out['faststart'] = $mdatAt === null;
      }
    }
    $pos += $boxSize;
  }
  fclose($fh);
  if (!is_string($moov) || $moov === '') return $out;
  $at = strpos($moov, 'mvhd');
  if ($at !== false && $at + 4 + 28 <= strlen($moov)) {
    $body = substr($moov, $at + 4, 32);
    if (ord($body[0]) === 1) {
      $scale = unpack('N', substr($body, 20, 4))[1];
      $dur = unpack('J', substr($body, 24, 8))[1];
    } else {
      $scale = unpack('N', substr($body, 12, 4))[1];
      $dur = unpack('N', substr($body, 16, 4))[1];
    }
    if ($scale > 0 && $dur > 0) {
      $sec = round($dur / $scale, 1);
      if ($sec > 0 && $sec <= 86400) $out['durationSec'] = $sec;
    }
  }
  // stsd: version/flags (4), entry count (4), then the first entry's size
  // (4) and format (4).
  $offset = 0;
  while (($at = strpos($moov, 'stsd', $offset)) !== false && count($out['codecs']) < 10) {
    $format = substr($moov, $at + 16, 4);
    if (preg_match('/^[A-Za-z0-9 .]{4}$/', $format) && !in_array($format, $out['codecs'], true)) {
      $out['codecs'][] = $format;
    }
    $offset = $at + 4;
  }
  return $out;
}

function videoer_read($body) {
  $doc = teknik_load();
  [$urls, $expires] = albums_stream_url_map($doc, null);
  $free = @disk_free_space(teknik_dir());
  respond(200, [
    'ok' => true,
    'folders' => $doc['folders'] ?? [],
    'files' => $doc['files'] ?? [],
    'quotaBytes' => teknik_quota_bytes(),
    'usedBytes' => teknik_used_bytes($doc),
    'freeBytes' => $free === false ? null : max(0, (int) $free - teknik_disk_reserve_bytes()),
    'streamUrls' => $urls,
    'streamExpiresAt' => date('c', $expires),
    'updatedAt' => $doc['updatedAt'] ?? null,
  ]);
}

// {fileId}: a video and its subtitles. Idempotent (an unknown id is ok).
function videoer_delete_file($body) {
  $fileId = $body['fileId'] ?? '';
  if (!teknik_valid_id($fileId)) respond(400, ['error' => 'invalid_shape']);
  $removed = [];
  teknik_mutate(function ($doc) use ($fileId, &$removed) {
    $doc['files'] = array_values(array_filter($doc['files'] ?? [], function ($f) use ($fileId, &$removed) {
      $gone = $f['id'] === $fileId || ($f['subtitleFor'] ?? null) === $fileId;
      if ($gone) $removed[] = $f['id'];
      return !$gone;
    }));
    return $doc;
  });
  foreach ($removed as $id) {
    if (teknik_valid_id($id)) @unlink(teknik_file_path($id));
  }
  respond(200, ['ok' => true]);
}

// The video record's index in $doc['files'] (subtitles don't count), or
// a 404.
function videoer_video_index($doc, $fileId) {
  foreach ($doc['files'] ?? [] as $i => $file) {
    if ($file['id'] === $fileId && !isset($file['subtitleFor'])) return $i;
  }
  respond(404, ['error' => 'not_found']);
}

// {fileId, chapters, baseVersion}: the video's whole chapter list, as the
// editor has it (the page sorts it). 409 stale when someone else saved
// since baseVersion; the reply carries the live list.
function videoer_set_chapters($body) {
  $fileId = $body['fileId'] ?? '';
  $chapters = $body['chapters'] ?? null;
  $baseVersion = $body['baseVersion'] ?? null;
  if (!teknik_valid_id($fileId) || !is_array($chapters) || !array_is_list($chapters)
      || count($chapters) > 500 || !is_int($baseVersion)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $clean = [];
  foreach ($chapters as $ch) {
    if (!is_array($ch)) respond(400, ['error' => 'invalid_shape']);
    $t = $ch['t'] ?? null;
    if ($t !== null && ((!is_int($t) && !is_float($t)) || $t < 0 || $t > 86400)) respond(400, ['error' => 'invalid_shape']);
    $uid = $ch['uid'] ?? null;
    if ($uid !== null && (!is_string($uid) || !preg_match('/^[A-Za-z0-9:_.-]{1,100}$/', $uid))) respond(400, ['error' => 'invalid_shape']);
    $label = $ch['label'] ?? '';
    if (!is_string($label) || mb_strlen($label) > 200) respond(400, ['error' => 'invalid_shape']);
    $label = trim(preg_replace('/[\x00-\x1f\x7f]/u', ' ', $label) ?? '');
    $clean[] = ['t' => $t === null ? null : round((float) $t, 1), 'uid' => $uid, 'label' => $label];
  }
  $saved = null;
  teknik_mutate(function ($doc) use ($fileId, $clean, $baseVersion, &$saved) {
    $i = videoer_video_index($doc, $fileId);
    $file = $doc['files'][$i];
    $version = (int) ($file['chaptersVersion'] ?? 0);
    if ($version !== $baseVersion) {
      respond(409, ['error' => 'stale', 'chapters' => $file['chapters'] ?? [], 'chaptersVersion' => $version]);
    }
    $doc['files'][$i]['chapters'] = $clean;
    $doc['files'][$i]['chaptersVersion'] = $version + 1;
    $saved = $doc['files'][$i];
    return $doc;
  });
  respond(200, ['ok' => true, 'chapters' => $saved['chapters'], 'chaptersVersion' => $saved['chaptersVersion']]);
}

// {fileId, vtt}: the video's subtitles as WebVTT text (the page converts
// SRT). Written as a new file and swapped in under the lock; the old one
// goes. '' removes them. The reply has the video and fresh stream URLs.
function videoer_set_subtitles($body) {
  $fileId = $body['fileId'] ?? '';
  $vtt = $body['vtt'] ?? null;
  if (!teknik_valid_id($fileId) || !is_string($vtt) || strlen($vtt) > 2 * 1024 * 1024) {
    respond(400, ['error' => 'invalid_shape']);
  }
  if (str_starts_with($vtt, "\xEF\xBB\xBF")) $vtt = substr($vtt, 3);
  if ($vtt !== '' && (!mb_check_encoding($vtt, 'UTF-8') || !preg_match('/^WEBVTT(?:[ \t\r\n]|$)/', $vtt))) {
    respond(400, ['error' => 'invalid_subtitles']);
  }
  $newId = null;
  $newPath = null;
  if ($vtt !== '') {
    teknik_ensure_dir(teknik_dir() . '/files');
    $newId = teknik_id();
    $newPath = teknik_file_path($newId);
    $tmp = $newPath . '.tmp';
    if (@file_put_contents($tmp, $vtt) !== strlen($vtt) || !@rename($tmp, $newPath)) {
      @unlink($tmp);
      respond(500, ['error' => 'teknik_storage_unavailable']);
    }
  }
  $oldId = null;
  $saved = null;
  try {
    $doc = teknik_mutate(function ($doc) use ($fileId, $newId, $newPath, $vtt, &$oldId, &$saved) {
      $found = false;
      foreach ($doc['files'] ?? [] as $f) {
        if ($f['id'] === $fileId && !isset($f['subtitleFor'])) { $found = true; break; }
      }
      if (!$found) {
        if ($newPath) @unlink($newPath);
        respond(404, ['error' => 'not_found']);
      }
      $video = $doc['files'][videoer_video_index($doc, $fileId)];
      $oldId = $video['subtitleFileId'] ?? null;
      $doc['files'] = array_values(array_filter($doc['files'], function ($f) use ($fileId) {
        return ($f['subtitleFor'] ?? null) !== $fileId;
      }));
      $i = videoer_video_index($doc, $fileId);
      $doc['files'][$i]['subtitleFileId'] = $newId;
      if ($newId !== null) {
        // Named after the revy ("MatRevy 2025.vtt": what a boss downloads to
        // correct them), else after the video.
        $base = $video['ext'] !== '' ? preg_replace('/\.' . preg_quote($video['ext'], '/') . '$/i', '', $video['name']) : $video['name'];
        foreach ($doc['folders'] ?? [] as $folder) {
          if ($folder['id'] === $video['folderId'] && is_string($folder['name'] ?? null) && $folder['name'] !== '') $base = $folder['name'];
        }
        $doc['files'][] = [
          'id' => $newId,
          'folderId' => $video['folderId'],
          'name' => $base . '.vtt',
          'ext' => 'vtt',
          'size' => strlen($vtt),
          'uploadedAt' => date('c'),
          'uploadedBy' => '',
          'subtitleFor' => $fileId,
        ];
      }
      $saved = $doc['files'][$i];
      return $doc;
    });
  } catch (StoreError $e) {
    if ($newPath) @unlink($newPath); // nothing points at it
    throw $e;
  }
  if (is_string($oldId) && teknik_valid_id($oldId) && $oldId !== $newId) @unlink(teknik_file_path($oldId));
  [$urls, $expires] = albums_stream_url_map($doc, $saved['folderId'] ?? null);
  $subtitle = $newId !== null ? teknik_find_file($doc, $newId) : null;
  respond(200, ['ok' => true, 'file' => $saved, 'subtitle' => $subtitle, 'urls' => $urls, 'expiresAt' => date('c', $expires)]);
}

// {fileId, durationSec}: a length the file's header didn't give, measured
// by the page on first play.
function videoer_set_duration($body) {
  $fileId = $body['fileId'] ?? '';
  $d = $body['durationSec'] ?? null;
  if (!teknik_valid_id($fileId) || (!is_int($d) && !is_float($d)) || $d <= 0 || $d > 86400) {
    respond(400, ['error' => 'invalid_shape']);
  }
  teknik_mutate(function ($doc) use ($fileId, $d) {
    $i = videoer_video_index($doc, $fileId);
    $doc['files'][$i]['durationSec'] = round((float) $d, 1);
    return $doc;
  });
  respond(200, ['ok' => true, 'durationSec' => round((float) $d, 1)]);
}

// ── Videoer import (admin): files rsynced to the volume's incoming/ ──
// The path guard: a plain file name (no separators, no leading dot) with a
// video extension, whose realpath is a direct child of incoming/. Never
// relax it: incoming/ is on the same volume as the store, and a looser
// name could move any file the web user can read into it.
function videoer_incoming_dir() {
  return teknik_dir() . '/incoming';
}

function videoer_incoming_name_ok($name) {
  return is_string($name) && preg_match('/^[A-Za-z0-9_ ()-][A-Za-z0-9._ ()-]{0,199}\.(mp4|m4v)$/i', $name) === 1
    && strpos($name, '..') === false;
}

function videoer_incoming_path($name) {
  if (!videoer_incoming_name_ok($name)) return null;
  $dir = realpath(videoer_incoming_dir());
  $path = videoer_incoming_dir() . '/' . $name;
  if ($dir === false || is_link($path)) return null;
  $real = realpath($path);
  if ($real === false || dirname($real) !== $dir || !is_file($real)) return null;
  return $real;
}

function videoer_list_incoming($body) {
  teknik_ensure_dir(videoer_incoming_dir());
  $files = [];
  foreach (scandir(videoer_incoming_dir()) ?: [] as $name) {
    $path = videoer_incoming_path($name);
    if ($path === null) continue;
    $files[] = ['name' => $name, 'size' => filesize($path), 'modifiedAt' => date('c', filemtime($path))];
  }
  respond(200, ['ok' => true, 'files' => $files]);
}

// {name, folderId, title, replaces?}: moves incoming/<name> into the store
// (a rename on the same volume, so instant) as the year's last video, or in
// place of `replaces` (videoer_swap_in).
function videoer_import($body) {
  $name = $body['name'] ?? '';
  $folderId = $body['folderId'] ?? '';
  $title = teknik_clean_name($body['title'] ?? '');
  if (!teknik_valid_id($folderId) || $title === '' || mb_strlen($title) > 190) respond(400, ['error' => 'invalid_shape']);
  $path = videoer_incoming_path($name);
  if ($path === null) respond(404, ['error' => 'not_found']);
  $replaces = videoer_check_replaces($body);
  $doc = teknik_load();
  if (!teknik_folder_exists($doc, $folderId)) respond(404, ['error' => 'not_found']);
  teknik_ensure_dir(teknik_dir() . '/files');
  $ext = strtolower(pathinfo($name, PATHINFO_EXTENSION));
  $fileId = teknik_id();
  $dest = teknik_file_path($fileId);
  $size = filesize($path);
  if (!@rename($path, $dest)) respond(500, ['error' => 'teknik_storage_unavailable']);
  $probe = videoer_mp4_probe($dest);
  $file = [
    'id' => $fileId,
    'folderId' => $folderId,
    'name' => $title . '.' . $ext,
    'ext' => $ext,
    'size' => $size,
    'crc32' => null,
    'uploadedAt' => date('c'),
    'uploadedBy' => '',
    'durationSec' => $probe['durationSec'],
    'faststart' => $probe['faststart'],
    'codecs' => $probe['codecs'],
  ] + videoer_new_video_fields();
  $replaced = null;
  try {
    teknik_mutate(function ($doc) use (&$file, &$replaced, $dest, $path, $replaces) {
      // The year may have been deleted meanwhile: put the file back.
      if (!teknik_folder_exists($doc, $file['folderId'])) {
        @rename($dest, $path);
        respond(404, ['error' => 'not_found']);
      }
      // No `replaces`: videoer_swap_in just adds it as the year's last video.
      [$doc, $replaced] = videoer_swap_in($doc, $file, $replaces);
      $file = teknik_find_file($doc, $file['id']);
      return $doc;
    });
  } catch (StoreError $e) {
    @rename($dest, $path); // back in incoming/, ready for another try
    throw $e;
  }
  if ($replaced !== null && teknik_valid_id($replaced)) @unlink(teknik_file_path($replaced));
  respond(200, ['ok' => true, 'file' => $file, 'replaced' => $replaced]);
}

// ── Chunked upload ──
// start → chunk × N (strictly in order, by byte offset) → finish. A chunk
// whose bytes are already on disk (a retry after a lost reply) is ok.

function teknik_upload_meta($uploadId) {
  if (!teknik_valid_id($uploadId)) respond(400, ['error' => 'invalid_shape']);
  $meta = json_decode((string) @file_get_contents(teknik_upload_path($uploadId, 'json')), true);
  if (!is_array($meta) || !is_file(teknik_upload_path($uploadId, 'part'))) respond(404, ['error' => 'upload_not_found']);
  return $meta;
}

function teknik_remove_upload($uploadId) {
  @unlink(teknik_upload_path($uploadId, 'part'));
  @unlink(teknik_upload_path($uploadId, 'json'));
}

// Uploads are closed while no revy is active: Koordinator's "Afslut revyen"
// empties the store and clears currentProductionFolder, and "Ny Revy"
// opens it again by setting a new one. A boss can also pause them from the
// page's Boss Box (config.json's teknikUploadsClosed), for everyone.
function teknik_uploads_open() {
  if (!teknik_store()['needsRevy']) return true; // Albums: boss uploads any year, any time
  return manus_current_production_folder() !== null && !teknik_uploads_paused();
}

function teknik_uploads_paused() {
  if (!teknik_store()['pausable']) return false;
  [$cfgStatus, $cfg] = github_api('GET', 'contents/data/config.json');
  if ($cfgStatus !== 200) return false;
  return (json_decode(base64_decode($cfg['content']), true)['teknikUploadsClosed'] ?? false) === true;
}

// The 409 detail for a refused upload: no revy, or paused by a boss.
function teknik_uploads_closed_error() {
  return manus_current_production_folder() === null ? 'uploads_closed' : 'uploads_paused';
}

function teknik_used_bytes($doc) {
  $total = 0;
  foreach ($doc['files'] ?? [] as $file) $total += (int) ($file['size'] ?? 0);
  return $total;
}

// Declared sizes of every upload in progress — space they will need.
function teknik_reserved_bytes() {
  $total = 0;
  foreach (glob(teknik_dir() . '/uploads/*.json') ?: [] as $path) {
    $meta = json_decode((string) @file_get_contents($path), true);
    if (is_array($meta)) $total += (int) ($meta['size'] ?? 0);
  }
  return $total;
}

// Abandoned uploads (closed tab, lost connection) older than a day.
function teknik_sweep_uploads() {
  $cutoff = time() - 24 * 3600;
  foreach (glob(teknik_dir() . '/uploads/*') ?: [] as $path) {
    if (is_file($path) && basename($path) !== '.lock' && @filemtime($path) < $cutoff) @unlink($path);
  }
}

// {folderId, name, size}
function teknik_upload_start($body) {
  if (!teknik_uploads_open()) respond(409, ['error' => teknik_uploads_closed_error()]);
  $folderId = teknik_folder_id_from($body['folderId'] ?? null);
  $name = teknik_clean_name($body['name'] ?? '');
  // Who uploaded it: a free-text name (shared passwords, no real identity).
  $uploadedBy = teknik_clean_name($body['uploadedBy'] ?? '');
  $size = $body['size'] ?? null;
  if ($name === '' || ($uploadedBy === '' && teknik_store()['needsUploader']) || mb_strlen($uploadedBy) > 80 || !is_int($size) || $size < 1) {
    respond(400, ['error' => 'invalid_shape']);
  }
  if ($size > teknik_quota_bytes()) respond(413, ['error' => 'quota_exceeded']);
  // Albums/Videoer: every track or video belongs to a folder (an album, a
  // year), and the page measures its length before uploading (seconds,
  // optional).
  $albums = teknik_store_ordered();
  if ($albums && $folderId === null) respond(400, ['error' => 'invalid_shape']);
  $durationSec = null;
  if ($albums && isset($body['durationSec'])) {
    $d = $body['durationSec'];
    if ((!is_int($d) && !is_float($d)) || $d <= 0 || $d > 86400) respond(400, ['error' => 'invalid_shape']);
    $durationSec = round((float) $d, 1);
  }
  $doc = teknik_load();
  if (!teknik_folder_exists($doc, $folderId)) respond(404, ['error' => 'not_found']);
  teknik_ensure_dir(teknik_dir() . '/uploads');
  teknik_ensure_dir(teknik_dir() . '/files');
  $free = @disk_free_space(teknik_dir());
  if ($free !== false && $free < $size + teknik_disk_reserve_bytes()) respond(507, ['error' => 'disk_full']);

  // The quota check and the reservation happen under one lock, so two
  // uploads starting at once can't both squeeze into the last free space.
  $lock = @fopen(teknik_dir() . '/uploads/.lock', 'c');
  if (!$lock || !flock($lock, LOCK_EX)) respond(500, ['error' => 'teknik_storage_unavailable']);
  teknik_sweep_uploads();
  $used = teknik_used_bytes($doc) + teknik_reserved_bytes();
  if ($used + $size > teknik_quota_bytes()) {
    flock($lock, LOCK_UN);
    fclose($lock);
    respond(413, ['error' => 'quota_exceeded', 'usedBytes' => $used, 'quotaBytes' => teknik_quota_bytes()]);
  }
  $uploadId = teknik_id() . bin2hex(random_bytes(4));
  $meta = ['folderId' => $folderId, 'name' => $name, 'uploadedBy' => $uploadedBy, 'size' => $size, 'startedAt' => date('c')];
  if ($albums) $meta['durationSec'] = $durationSec;
  // Videoer: the video this upload replaces (checked by
  // videoer_check_upload_name before this ran).
  if (teknik_store_key() === 'videoer' && isset($body['replaces']) && teknik_valid_id($body['replaces'])) {
    $meta['replaces'] = $body['replaces'];
  }
  $created = @file_put_contents(teknik_upload_path($uploadId, 'part'), '') !== false
    && @file_put_contents(teknik_upload_path($uploadId, 'json'), json_encode($meta)) !== false;
  flock($lock, LOCK_UN);
  fclose($lock);
  if (!$created) {
    teknik_remove_upload($uploadId);
    respond(500, ['error' => 'teknik_storage_unavailable']);
  }
  respond(200, ['ok' => true, 'uploadId' => $uploadId, 'chunkBytes' => teknik_max_chunk_bytes()]);
}

// {uploadId, offset, contentBase64}
function teknik_upload_chunk($body) {
  $uploadId = $body['uploadId'] ?? '';
  $meta = teknik_upload_meta($uploadId);
  $offset = $body['offset'] ?? null;
  if (!is_int($offset) || $offset < 0) respond(400, ['error' => 'invalid_shape']);
  $raw = base64_decode((string) ($body['contentBase64'] ?? ''), true);
  if ($raw === false || $raw === '' || strlen($raw) > teknik_max_chunk_bytes()) respond(400, ['error' => 'invalid_content']);
  if ($offset + strlen($raw) > $meta['size']) respond(400, ['error' => 'invalid_content']);

  $path = teknik_upload_path($uploadId, 'part');
  $fh = @fopen($path, 'r+');
  if (!$fh || !flock($fh, LOCK_EX)) {
    if ($fh) fclose($fh);
    respond(500, ['error' => 'teknik_storage_unavailable']);
  }
  $have = fstat($fh)['size'];
  if ($offset + strlen($raw) <= $have) {
    // Already written (a retried chunk) — nothing to do.
  } elseif ($offset !== $have) {
    flock($fh, LOCK_UN);
    fclose($fh);
    respond(409, ['error' => 'bad_offset', 'received' => $have]);
  } else {
    fseek($fh, $offset);
    $written = fwrite($fh, $raw);
    fflush($fh);
    if ($written !== strlen($raw)) {
      ftruncate($fh, $have);
      flock($fh, LOCK_UN);
      fclose($fh);
      respond(500, ['error' => 'teknik_storage_unavailable']);
    }
    $have = $offset + $written;
  }
  flock($fh, LOCK_UN);
  fclose($fh);
  respond(200, ['ok' => true, 'received' => $have]);
}

// {uploadId}
function teknik_upload_finish($body) {
  $uploadId = $body['uploadId'] ?? '';
  $meta = teknik_upload_meta($uploadId);
  // Started before the revy was closed: don't let it land in the emptied store.
  if (!teknik_uploads_open()) {
    teknik_remove_upload($uploadId);
    respond(409, ['error' => teknik_uploads_closed_error()]);
  }
  $part = teknik_upload_path($uploadId, 'part');
  clearstatcache(true, $part);
  if (filesize($part) !== $meta['size']) respond(400, ['error' => 'incomplete_upload']);
  $fileId = teknik_id();
  $dest = teknik_file_path($fileId);
  if (!@rename($part, $dest)) respond(500, ['error' => 'teknik_storage_unavailable']);
  // Stored for folder downloads: a zip entry needs its CRC up front.
  // Videoer has no folder downloads (and its files are 1-2 GB).
  set_time_limit(300);
  $crc = teknik_store_key() === 'videoer' ? null : hash_file('crc32b', $dest);
  @unlink(teknik_upload_path($uploadId, 'json'));
  $ext = strtolower(pathinfo($meta['name'], PATHINFO_EXTENSION));
  if (!preg_match('/^[a-z0-9]{1,10}$/', $ext)) $ext = '';
  $file = [
    'id' => $fileId,
    'folderId' => $meta['folderId'],
    'name' => $meta['name'],
    'ext' => $ext,
    'size' => $meta['size'],
    'crc32' => $crc,
    'uploadedAt' => date('c'),
    'uploadedBy' => is_string($meta['uploadedBy'] ?? null) ? $meta['uploadedBy'] : '',
  ];
  $albums = teknik_store_ordered();
  if ($albums) {
    // The file's own header wins; the browser's measurement is the fallback.
    $d = $ext === 'flac' ? albums_flac_duration($dest) : null;
    if ($d === null) $d = $meta['durationSec'] ?? null;
    $file['durationSec'] = (is_int($d) || is_float($d)) ? $d : null;
  }
  if (teknik_store_key() === 'videoer') {
    // The file's own header wins here too.
    $probe = videoer_mp4_probe($dest);
    if ($probe['durationSec'] !== null) $file['durationSec'] = $probe['durationSec'];
    $file['faststart'] = $probe['faststart'];
    $file['codecs'] = $probe['codecs'];
    $file += videoer_new_video_fields();
  }
  $replaces = (teknik_store_key() === 'videoer' && is_string($meta['replaces'] ?? null)) ? $meta['replaces'] : null;
  $replaced = null;
  try {
    teknik_mutate(function ($doc) use (&$file, &$replaced, $dest, $albums, $replaces) {
      // The folder may have been deleted while the upload ran.
      if (!teknik_folder_exists($doc, $file['folderId'])) {
        @unlink($dest);
        respond(404, ['error' => 'not_found']);
      }
      // Videoer: a replacement takes the old video's place, scenes and subtitles.
      if ($replaces !== null) {
        [$doc, $replaced] = videoer_swap_in($doc, $file, $replaces);
        $file = teknik_find_file($doc, $file['id']);
        return $doc;
      }
      // Albums/Videoer: a new track or video goes last in its folder.
      if ($albums) $file['order'] = teknik_next_order($doc, $file['folderId']);
      $doc['files'][] = $file;
      return $doc;
    });
  } catch (StoreError $e) {
    @unlink($dest); // nothing points at it, and it can be gigabytes
    throw $e;
  }
  if ($replaced !== null && teknik_valid_id($replaced)) @unlink(teknik_file_path($replaced));
  respond(200, ['ok' => true, 'file' => $file, 'replaced' => $replaced]);
}

function teknik_upload_abort($body) {
  $uploadId = $body['uploadId'] ?? '';
  if (!teknik_valid_id($uploadId)) respond(400, ['error' => 'invalid_shape']);
  teknik_remove_upload($uploadId);
  respond(200, ['ok' => true]);
}

// ── Download via signed URL ──
// The page asks for a short-lived URL and navigates to it, so the browser
// downloads natively (progress, no memory limit, works on phones) instead
// of holding a multi-GB blob. The token is an HMAC over {f, e, i}, keyed on
// the effective revyst/boss/admin passwords (site_password()), so a new
// season's passwords void old links.

function teknik_download_secret() {
  $parts = [];
  foreach (['revyst', 'boss', 'admin'] as $level) {
    $parts[] = site_password($level);
  }
  return hash('sha256', 'teknik-download|' . implode('|', $parts));
}

function teknik_b64url_encode($bytes) {
  return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
}

function teknik_b64url_decode($text) {
  return base64_decode(strtr($text, '-_', '+/'), true);
}

// Types the browser may show inline; everything else is a plain download.
function teknik_inline_types() {
  return [
    'pdf' => 'application/pdf',
    'png' => 'image/png', 'jpg' => 'image/jpeg', 'jpeg' => 'image/jpeg', 'gif' => 'image/gif', 'webp' => 'image/webp',
    'mp4' => 'video/mp4', 'm4v' => 'video/x-m4v', 'mov' => 'video/quicktime',
    'mp3' => 'audio/mpeg', 'm4a' => 'audio/mp4', 'wav' => 'audio/wav',
    'aac' => 'audio/aac', 'ogg' => 'audio/ogg', 'flac' => 'audio/flac',
    'vtt' => 'text/vtt; charset=utf-8',
  ];
}

// {fileId, inline}
function teknik_download_url($body) {
  $fileId = $body['fileId'] ?? '';
  if (!teknik_valid_id($fileId)) respond(400, ['error' => 'invalid_shape']);
  $file = teknik_find_file(teknik_load(), $fileId);
  if ($file === null || !is_file(teknik_file_path($fileId))) respond(404, ['error' => 'not_found']);
  $inline = !empty($body['inline']) && isset(teknik_inline_types()[$file['ext']]);
  $token = teknik_sign_claims(['f' => $fileId, 'e' => time() + 600, 'i' => $inline ? 1 : 0, 's' => teknik_store_key()]);
  respond(200, ['ok' => true, 'query' => 'teknik_dl=' . $token, 'inline' => $inline]);
}

function teknik_sign_claims($claims) {
  $payload = teknik_b64url_encode(json_encode($claims));
  return $payload . '.' . teknik_b64url_encode(hash_hmac('sha256', $payload, teknik_download_secret(), true));
}

// {folderId} — the folder and everything below it as one .zip; null = the
// whole store.
function teknik_folder_download_url($body) {
  $folderId = teknik_folder_id_from($body['folderId'] ?? null);
  if (!teknik_folder_exists(teknik_load(), $folderId)) respond(404, ['error' => 'not_found']);
  respond(200, ['ok' => true, 'query' => 'teknik_dl=' . teknik_sign_claims(['d' => $folderId ?? '', 'e' => time() + 600, 's' => teknik_store_key()])]);
}

// GET ?teknik_dl=<token>. Plain-text errors: this is a browser navigation,
// not a fetch().
function teknik_serve_download($token) {
  header_remove('Content-Type');
  header_remove('Access-Control-Allow-Origin');
  header('X-Content-Type-Options: nosniff');
  $fail = function ($code, $text) {
    http_response_code($code);
    header('Content-Type: text/plain; charset=utf-8');
    echo $text;
    exit;
  };
  $parts = is_string($token) ? explode('.', $token) : [];
  if (count($parts) !== 2) $fail(400, 'Ugyldigt link.');
  $mac = teknik_b64url_encode(hash_hmac('sha256', $parts[0], teknik_download_secret(), true));
  if (!hash_equals($mac, $parts[1])) $fail(403, 'Ugyldigt link.');
  $claims = json_decode((string) teknik_b64url_decode($parts[0]), true);
  if (!is_array($claims) || !is_int($claims['e'] ?? null)) $fail(400, 'Ugyldigt link.');
  // Which store the link is for (signed, so it can't be swapped); none = Teknikken.
  $store = $claims['s'] ?? 'teknikken';
  if (!is_string($store) || !isset(teknik_stores()[$store])) $fail(400, 'Ugyldigt link.');
  $GLOBALS['TEKNIK_STORE'] = $store;
  if ($claims['e'] < time()) $fail(403, 'Linket er udløbet. Gå tilbage til ' . teknik_store()['title'] . ' og prøv igen.');
  if (isset($claims['d'])) {
    $folderId = $claims['d'] === '' ? null : $claims['d'];
    if ($folderId !== null && !teknik_valid_id($folderId)) $fail(400, 'Ugyldigt link.');
    $doc = teknik_load();
    if (!teknik_folder_exists($doc, $folderId)) $fail(404, 'Mappen findes ikke længere.');
    teknik_serve_zip($doc, $folderId);
  }
  if (!teknik_valid_id($claims['f'] ?? null)) $fail(400, 'Ugyldigt link.');
  $file = teknik_find_file(teknik_load(), $claims['f']);
  $path = teknik_file_path($claims['f']);
  if ($file === null || !is_file($path)) $fail(404, 'Filen findes ikke længere.');

  $types = teknik_inline_types();
  $inline = !empty($claims['i']) && isset($types[$file['ext']]);
  $size = filesize($path);
  $start = 0;
  $end = $size - 1;
  $range = $_SERVER['HTTP_RANGE'] ?? '';
  if ($range !== '' && preg_match('/^bytes=(\d*)-(\d*)$/', trim($range), $m) && ($m[1] !== '' || $m[2] !== '')) {
    if ($m[1] === '') {
      $start = max(0, $size - (int) $m[2]);
    } else {
      $start = (int) $m[1];
      if ($m[2] !== '') $end = min($end, (int) $m[2]);
    }
    if ($start > $end || $start >= $size) {
      http_response_code(416);
      header("Content-Range: bytes */$size");
      exit;
    }
    http_response_code(206);
    header("Content-Range: bytes $start-$end/$size");
  }
  $asciiName = preg_replace('/[^A-Za-z0-9._ -]/', '_', $file['name']);
  header('Content-Type: ' . ($inline ? $types[$file['ext']] : 'application/octet-stream'));
  header('Content-Length: ' . ($end - $start + 1));
  header('Accept-Ranges: bytes');
  // An album's stream URLs stay the same for a day (albums_stream_urls), so
  // the browser may keep what it has fetched; everything else is no-store.
  header('Cache-Control: ' . ($inline && in_array($store, ['albums', 'videoer'], true) ? 'private, max-age=43200' : 'private, no-store'));
  header('Content-Disposition: ' . ($inline ? 'inline' : 'attachment') . '; filename="' . $asciiName . '"; filename*=UTF-8\'\'' . rawurlencode($file['name']));
  set_time_limit(0);
  while (ob_get_level() > 0) ob_end_clean();
  $fh = fopen($path, 'rb');
  fseek($fh, $start);
  $left = $end - $start + 1;
  while ($left > 0 && !feof($fh) && !connection_aborted()) {
    $buf = fread($fh, min(1024 * 1024, $left));
    if ($buf === false || $buf === '') break;
    echo $buf;
    flush();
    $left -= strlen($buf);
  }
  fclose($fh);
  exit;
}

// ── Folder download: a .zip streamed straight from the stored files ──
// Stored (uncompressed — video and slides don't shrink) with every CRC and
// size known before the first byte, so nothing is buffered or written to
// disk and the exact Content-Length is sent (the browser shows progress).
// ZIP64 records only appear when an entry or offset passes 4 GiB, so a
// normal folder is a plain zip any unzipper opens.

// One path component: no separators, never empty or only dots.
function teknik_zip_component($name) {
  $name = str_replace(['/', '\\'], '-', (string) $name);
  return trim($name, '. ') === '' ? '_' : $name;
}

// `name` unless already used in this directory, else "name (2).ext" …
function teknik_zip_unique($name, &$taken) {
  $candidate = $name;
  $ext = pathinfo($name, PATHINFO_EXTENSION);
  $stem = $ext !== '' ? substr($name, 0, -strlen($ext) - 1) : $name;
  for ($n = 2; isset($taken[mb_strtolower($candidate)]); $n++) {
    $candidate = $stem . " ($n)" . ($ext !== '' ? '.' . $ext : '');
  }
  $taken[mb_strtolower($candidate)] = true;
  return $candidate;
}

// [{path, file|null}] for the folder (null = everything) and all below it,
// under one top directory named after it.
function teknik_zip_entries($doc, $rootId) {
  $byParent = [];
  foreach ($doc['folders'] ?? [] as $folder) $byParent[$folder['parentId'] ?? ''][] = $folder;
  $filesIn = [];
  foreach ($doc['files'] ?? [] as $file) $filesIn[$file['folderId'] ?? ''][] = $file;
  $byName = function ($a, $b) { return strcasecmp($a['name'], $b['name']); };
  // Albums: tracklist order, numbered ("01 Title.flac") so players sort it right.
  $albums = teknik_store_key() === 'albums';
  $byOrder = function ($a, $b) { return ((int) ($a['order'] ?? 0)) <=> ((int) ($b['order'] ?? 0)); };
  $entries = [];
  $walk = function ($folderId, $prefix) use (&$walk, &$entries, $byParent, $filesIn, $byName, $albums, $byOrder) {
    $entries[] = ['path' => $prefix, 'file' => null];
    $taken = [];
    $files = $filesIn[$folderId ?? ''] ?? [];
    usort($files, $albums ? $byOrder : $byName);
    $track = 0;
    foreach ($files as $file) {
      if (!teknik_valid_id($file['id'] ?? null) || !is_file(teknik_file_path($file['id']))) continue;
      $name = $albums ? sprintf('%02d ', ++$track) . $file['name'] : $file['name'];
      $entries[] = ['path' => $prefix . teknik_zip_unique(teknik_zip_component($name), $taken), 'file' => $file];
    }
    $subs = $byParent[$folderId ?? ''] ?? [];
    usort($subs, $byName);
    foreach ($subs as $sub) {
      $walk($sub['id'], $prefix . teknik_zip_unique(teknik_zip_component($sub['name']), $taken) . '/');
    }
  };
  $root = $rootId === null ? null : teknik_find_folder($doc, $rootId);
  $title = $root ? $root['name'] : teknik_store()['title'];
  $walk($rootId, teknik_zip_component($title) . '/');
  return [$entries, $title];
}

function teknik_find_folder($doc, $folderId) {
  foreach ($doc['folders'] ?? [] as $folder) {
    if ($folder['id'] === $folderId) return $folder;
  }
  return null;
}

function teknik_dos_time($iso) {
  $t = is_string($iso) ? strtotime($iso) : false;
  if ($t === false || (int) date('Y', $t) < 1980) $t = time();
  $time = ((int) date('G', $t) << 11) | ((int) date('i', $t) << 5) | ((int) date('s', $t) >> 1);
  $date = (((int) date('Y', $t) - 1980) << 9) | ((int) date('n', $t) << 5) | (int) date('j', $t);
  return [$time, $date];
}

function teknik_serve_zip($doc, $rootId) {
  [$entries, $title] = teknik_zip_entries($doc, $rootId);
  $max32 = 0xFFFFFFFF;
  $locals = [];
  $central = '';
  $offset = 0;
  foreach ($entries as $i => $entry) {
    $file = $entry['file'];
    $isDir = $file === null;
    $size = $isDir ? 0 : filesize(teknik_file_path($file['id']));
    $crc = 0;
    if (!$isDir) {
      $hex = (is_string($file['crc32'] ?? null) && strlen($file['crc32']) === 8 && $size === (int) $file['size'])
        ? $file['crc32'] : hash_file('crc32b', teknik_file_path($file['id']));
      $crc = hexdec($hex);
    }
    [$dosTime, $dosDate] = teknik_dos_time($isDir ? null : ($file['uploadedAt'] ?? null));
    $name = $entry['path'];
    $big = $size >= $max32;
    $farOffset = $offset >= $max32;
    $needed = ($big || $farOffset) ? 45 : 20;
    $flags = 0x0800; // names are UTF-8

    $localExtra = $big ? pack('vvPP', 0x0001, 16, $size, $size) : '';
    $local = pack('VvvvvvVVVvv', 0x04034b50, $needed, $flags, 0, $dosTime, $dosDate, $crc,
      $big ? $max32 : $size, $big ? $max32 : $size, strlen($name), strlen($localExtra)) . $name . $localExtra;
    $locals[$i] = $local;

    $cdExtraBody = ($big ? pack('PP', $size, $size) : '') . ($farOffset ? pack('P', $offset) : '');
    $cdExtra = $cdExtraBody !== '' ? pack('vv', 0x0001, strlen($cdExtraBody)) . $cdExtraBody : '';
    $central .= pack('VvvvvvvVVVvvvvvVV', 0x02014b50, $needed, $needed, $flags, 0, $dosTime, $dosDate, $crc,
      $big ? $max32 : $size, $big ? $max32 : $size, strlen($name), strlen($cdExtra), 0, 0, 0,
      $isDir ? 0x10 : 0, $farOffset ? $max32 : $offset) . $name . $cdExtra;
    $entries[$i]['size'] = $size;
    $offset += strlen($local) + $size;
  }
  $count = count($entries);
  $cdOffset = $offset;
  $cdSize = strlen($central);
  $tail = '';
  if ($count >= 0xFFFF || $cdOffset >= $max32 || $cdSize >= $max32) {
    $tail .= pack('VPvvVVPPPP', 0x06064b50, 44, 45, 45, 0, 0, $count, $count, $cdSize, $cdOffset);
    $tail .= pack('VVPV', 0x07064b50, 0, $cdOffset + $cdSize, 1);
  }
  $tail .= pack('VvvvvVVv', 0x06054b50, 0, 0, min($count, 0xFFFF), min($count, 0xFFFF),
    min($cdSize, $max32), min($cdOffset, $max32), 0);

  $zipName = $title . '.zip';
  $asciiName = preg_replace('/[^A-Za-z0-9._ -]/', '_', $zipName);
  header('Content-Type: application/zip');
  header('Content-Length: ' . ($cdOffset + $cdSize + strlen($tail)));
  header('Cache-Control: private, no-store');
  header('Content-Disposition: attachment; filename="' . $asciiName . '"; filename*=UTF-8\'\'' . rawurlencode($zipName));
  set_time_limit(0);
  while (ob_get_level() > 0) ob_end_clean();
  foreach ($entries as $i => $entry) {
    echo $locals[$i];
    if ($entry['file'] === null) continue;
    $fh = fopen(teknik_file_path($entry['file']['id']), 'rb');
    $left = $entry['size'];
    while ($left > 0 && !connection_aborted()) {
      $buf = fread($fh, min(1024 * 1024, $left));
      if ($buf === false || $buf === '') break;
      echo $buf;
      flush();
      $left -= strlen($buf);
    }
    fclose($fh);
    if (connection_aborted()) exit;
  }
  echo $central . $tail;
  exit;
}

function handle_teknik($action, $body) {
  switch ($action) {
    case 'teknik_read':          return teknik_read($body);
    case 'teknik_create_folder': return teknik_create_folder($body);
    case 'teknik_rename_folder': return teknik_rename_folder($body);
    case 'teknik_delete_folder': return teknik_delete_folder($body);
    case 'teknik_rename_file':   return teknik_rename_file($body);
    case 'teknik_delete_file':   return teknik_delete_file($body);
    case 'teknik_move_file':     return teknik_move_file($body);
    case 'teknik_move_folder':   return teknik_move_folder($body);
    case 'teknik_upload_start':  return teknik_upload_start($body);
    case 'teknik_upload_chunk':  return teknik_upload_chunk($body);
    case 'teknik_upload_finish': return teknik_upload_finish($body);
    case 'teknik_upload_abort':  return teknik_upload_abort($body);
    case 'teknik_download_url':  return teknik_download_url($body);
    case 'teknik_folder_download_url': return teknik_folder_download_url($body);
    case 'teknik_clear_all':     return teknik_clear_all($body);
  }
  respond(400, ['error' => 'unknown_action']);
}

// ── Resource savers ──────────────────────────────────────────
// Each resource: minimum level + a validate-and-commit function.
// Later phases (calendar, archive, ...) register here.

function save_manus($payload) {
  $scenesActs = $payload['scenes'] ?? null;
  $castList = $payload['cast'] ?? null;
  if (!is_array($scenesActs) || !is_array($castList)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  foreach ($scenesActs as $act) {
    if (!is_array($act) || !isset($act['act'], $act['label'], $act['scenes']) || !is_array($act['scenes'])) {
      respond(400, ['error' => 'invalid_scenes_shape']);
    }
  }
  foreach ($castList as $c) {
    if (!is_array($c) || !isset($c['name'], $c['index'])
        || (array_key_exists('placeholder', $c) && !is_bool($c['placeholder']))
        || (array_key_exists('sangboss', $c) && !is_bool($c['sangboss']))) {
      respond(400, ['error' => 'invalid_cast_shape']);
    }
  }

  $today = date('Y-m-d');
  // A same-day resave with unchanged acts/cast previously produced a
  // byte-identical JSON body once `version` had already been stamped to
  // today's date earlier that day — GitHub's Contents API still accepts
  // that PUT, but the resulting commit has a genuinely empty diff, which
  // silently fails to trigger the path-filtered embed-scenes.yml/
  // generate-pdfs.yml workflows (confirmed live 2026-08-21: four real
  // "Generér PDF'er" clicks in a row all produced 0-addition/0-deletion
  // commits). `version` itself stays date-only since it's real displayed
  // content (printed on every scene manuscript's running header via
  // revy.sty's \version{}) — this second, purely-mechanical field is what
  // actually guarantees a real diff on every single save, same-day repeats
  // included.
  $now = date('c');

  // Only an explicit "Generér PDF'er" click asks the PDF pipeline
  // (generate-pdfs.yml) to actually run — a plain Gem just persists the
  // draft. manusRegeneratePdfs() sends regeneratePdfs:true in the payload;
  // that becomes a `[regen-pdfs]` marker in both commits' messages, which
  // generate-pdfs.yml's own job-level `if:` checks for (see that workflow).
  // embed-scenes.yml is untouched by this and still runs on every save
  // regardless, so scenes-data.js/CAST_DATA stay live immediately either
  // way — only the compiled PDFs are decoupled from a bare Gem.
  $regeneratePdfs = ($payload['regeneratePdfs'] ?? false) === true;
  $pdfMarker = $regeneratePdfs ? ' [regen-pdfs]' : '';

  // The shas of the scenes.json/cast.json the client merged against (from
  // manus_read). Optional so a tab loaded before this existed still saves
  // the old last-save-wins way; when given, both are checked before either
  // file is written, so a stale save never lands half-way.
  $scenesSha = $payload['baseScenesSha'] ?? null;
  $castSha = $payload['baseCastSha'] ?? null;
  if (($scenesSha !== null && !is_string($scenesSha)) || ($castSha !== null && !is_string($castSha))) {
    respond(400, ['error' => 'invalid_shape']);
  }
  foreach (['data/scenes.json' => $scenesSha, 'data/cast.json' => $castSha] as $file => $sha) {
    if ($sha === null) continue;
    [$status, $current] = github_api('GET', 'contents/' . $file);
    if ($status === 200 && $current['sha'] !== $sha) {
      respond(409, ['error' => 'stale', 'file' => $file]);
    }
  }

  update_file('data/scenes.json', function ($json) use ($scenesActs, $today, $now) {
    $json['acts'] = $scenesActs;
    $json['version'] = $today;
    $json['generatedAt'] = $now;
    return $json;
  }, 'Opdater scenes.json via manus-værktøj' . $pdfMarker, $scenesSha);

  update_file('data/cast.json', function ($json) use ($castList, $now) {
    $json['cast'] = $castList;
    $json['generatedAt'] = $now;
    return $json;
  }, 'Opdater cast.json via manus-værktøj' . $pdfMarker, $castSha);
}

// "Generér PDF'er" with nothing to save: just ask the worker for a PDF build
// from the data already on disk. Rewriting scenes.json from the page's copy
// (the old way) put a stale tab's data back over newer saves.
// requestedAt (ms, server clock — the worker shares it) lets the page tell
// the run it asked for from an older one in manus_pdf_status: the worker
// only starts a run after it sees the flag, so a run with
// startedAt >= requestedAt is ours (or later).
function manus_regenerate_pdfs() {
  $requestedAt = (int) floor(microtime(true) * 1000);
  if (!touch(rtrim(SITE_DATA_DIR, '/') . '/.regen-pdfs-requested')) {
    respond(500, ['error' => 'flag_failed']);
  }
  respond(200, ['ok' => true, 'requestedAt' => $requestedAt]);
}

// ── Custom Aktoversigt (Manus: Aktfordeling → Custom) ─────────
// The page sends the picked scenes' uids; the worker (server/worker.sh →
// scripts/custom-aktoversigt.js) compiles them with the standard
// Aktoversigt template. Jobs live in generated/custom-akt/ (not
// web-served) as <jobId>.request.json → <jobId>.pdf + <jobId>.json.
// Hoisted functions, not consts (dispatch runs near the top of the file).
function manus_custom_akt_dir() {
  return rtrim(SITE_DATA_DIR, '/') . '/generated/custom-akt';
}

// The jobId is built into file names, so this regex is the path guard.
function manus_custom_akt_job_id_ok($jobId) {
  return is_string($jobId) && preg_match('/^[a-f0-9]{16}$/', $jobId) === 1;
}

function manus_custom_aktoversigt($body) {
  $keys = $body['keys'] ?? null;
  if (!is_array($keys) || count($keys) === 0 || count($keys) > 500) {
    respond(400, ['error' => 'invalid_keys']);
  }
  $clean = [];
  foreach ($keys as $k) {
    if (!is_string($k) || !preg_match('/^[A-Za-z0-9:_.-]{1,80}$/', $k)) {
      respond(400, ['error' => 'invalid_keys']);
    }
    $clean[$k] = true;
  }
  $dir = manus_custom_akt_dir();
  if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
    respond(500, ['error' => 'custom_akt_dir_failed']);
  }
  $jobId = bin2hex(random_bytes(8));
  $request = json_encode([
    'jobId' => $jobId,
    'keys' => array_keys($clean),
    'requestedAt' => (int) floor(microtime(true) * 1000),
  ]);
  // The worker only picks up *.request.json, so the temp name never matches.
  $tmp = $dir . '/.' . $jobId . '.tmp-' . getmypid();
  if (@file_put_contents($tmp, $request) === false || !@rename($tmp, $dir . '/' . $jobId . '.request.json')) {
    @unlink($tmp);
    respond(500, ['error' => 'custom_akt_write_failed']);
  }
  respond(200, ['ok' => true, 'jobId' => $jobId]);
}

// pending (queued or compiling), done (the PDF, base64; the job's files are
// deleted), failed (a Danish message) or missing (unknown/expired job).
function manus_custom_aktoversigt_status($body) {
  $jobId = $body['jobId'] ?? null;
  if (!manus_custom_akt_job_id_ok($jobId)) respond(400, ['error' => 'invalid_job']);
  $dir = manus_custom_akt_dir();
  $statusFile = $dir . '/' . $jobId . '.json';
  $pdfFile = $dir . '/' . $jobId . '.pdf';
  if (is_file($statusFile)) {
    $status = json_decode((string) @file_get_contents($statusFile), true);
    $state = is_array($status) ? ($status['state'] ?? '') : '';
    if ($state === 'done' && is_file($pdfFile)) {
      $pdf = @file_get_contents($pdfFile);
      if ($pdf === false) respond(500, ['error' => 'custom_akt_read_failed']);
      @unlink($pdfFile);
      @unlink($statusFile);
      respond(200, ['ok' => true, 'state' => 'done', 'pdf' => base64_encode($pdf)]);
    }
    $message = is_array($status) && is_string($status['message'] ?? null) ? $status['message'] : '';
    @unlink($pdfFile);
    @unlink($statusFile);
    respond(200, ['ok' => true, 'state' => 'failed', 'message' => mb_substr($message, 0, 500)]);
  }
  if (is_file($dir . '/' . $jobId . '.request.json')) {
    respond(200, ['ok' => true, 'state' => 'pending']);
  }
  respond(200, ['ok' => true, 'state' => 'missing']);
}

// The latest PDF run's status, written by scripts/generate-pdfs.js to
// generated/pdf-status.json (not web-served — it can carry LaTeX log
// excerpts): {state: running|done|failed, startedAt, finishedAt?, errors?}.
// `status: null` when no run has written one yet.
function manus_pdf_status() {
  $file = rtrim(SITE_DATA_DIR, '/') . '/generated/pdf-status.json';
  if (!is_file($file)) {
    respond(200, ['ok' => true, 'status' => null, 'now' => (int) floor(microtime(true) * 1000)]);
  }
  $status = json_decode((string) @file_get_contents($file), true);
  respond(200, [
    'ok' => true,
    'status' => is_array($status) ? $status : null,
    'now' => (int) floor(microtime(true) * 1000),
  ]);
}

// The live scenes.json/cast.json plus their shas — what Manus's save merges
// against (the embedded SCENES_DATA can lag a save by a few seconds, and
// carries no sha).
function manus_read() {
  $out = ['ok' => true];
  foreach (['scenes' => 'data/scenes.json', 'cast' => 'data/cast.json'] as $key => $file) {
    [$status, $current] = github_api('GET', 'contents/' . $file);
    if ($status !== 200) {
      respond(502, ['error' => 'github_read_failed', 'file' => $file]);
    }
    $decoded = json_decode(base64_decode($current['content']), true);
    if (!is_array($decoded)) {
      respond(500, ['error' => 'existing_file_unparseable', 'file' => $file]);
    }
    $out[$key] = $decoded;
    $out[$key . 'Sha'] = $current['sha'];
  }
  respond(200, $out);
}

function save_calendar($payload) {
  $events = $payload['events'] ?? null;
  if (!is_array($events)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  foreach ($events as $ev) {
    if (!is_array($ev)) {
      respond(400, ['error' => 'invalid_events_shape']);
    }
    $start = $ev['start'] ?? '';
    $end = $ev['end'] ?? '';
    $endDate = $ev['endDate'] ?? '';
    if (!isset($ev['id'], $ev['date'], $ev['endDate'], $ev['title'], $ev['category'], $ev['note'])
        || !is_string($ev['id']) || $ev['id'] === ''
        || !is_string($ev['date']) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $ev['date'])
        || !is_string($endDate) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $endDate) || $endDate < $ev['date']
        || !is_string($ev['title']) || $ev['title'] === ''
        || !in_array($ev['category'], ['manus', 'ove', 'forestilling', 'andrerevyer', 'deadline', 'andet'], true)
        || !is_string($start) || ($start !== '' && !preg_match('/^\d{2}:\d{2}$/', $start))
        || !is_string($end) || ($end !== '' && !preg_match('/^\d{2}:\d{2}$/', $end))
        || !is_string($ev['note'])) {
      respond(400, ['error' => 'invalid_events_shape']);
    }
  }

  $sha = update_file('data/calendar.json', function ($json) use ($events) {
    $json['events'] = $events;
    return $json;
  }, 'Opdater calendar.json via kalenderen', payload_base_sha($payload));
  respond(200, ['ok' => true, 'sha' => $sha]);
}

// ── Posts (public, git-backed forum on Forside) ──────────────
// posts_create appends exactly ONE server-built post, unlike save_posts
// below (a full-array replace, boss/admin only) — see the dispatch note
// near $POST_ACTIONS for why revyst can't use the full-array path.
function posts_create($body) {
  $author = $body['author'] ?? '';
  $title  = $body['title'] ?? '';
  $text   = $body['text'] ?? '';
  if (!is_string($author) || trim($author) === ''
      || !is_string($title)
      || !is_string($text) || trim($text) === '') {
    respond(400, ['error' => 'invalid_shape']);
  }

  $id = dechex(time()) . bin2hex(random_bytes(4));

  // Optional picture, uploaded inline here (revyst-level) rather than via the
  // admin-gated generic 'upload' action — POST_IMAGE_PATH_RE is the only
  // guard on this write, checked unconditionally even though the path is
  // server-built from $id, mirroring ARCHIVE_PATH_RE's "always check" posture.
  $image = '';
  $imageBase64 = $body['imageBase64'] ?? '';
  if (is_string($imageBase64) && $imageBase64 !== '') {
    $raw = base64_decode($imageBase64, true);
    if ($raw === false) {
      respond(400, ['error' => 'bad_base64']);
    }
    if (strlen($raw) > MAX_UPLOAD_BYTES) {
      respond(413, ['error' => 'too_large']);
    }
    $path = 'posts/' . $id . '/image.jpg';
    if (!preg_match(POST_IMAGE_PATH_RE, $path)) {
      respond(400, ['error' => 'bad_path']);
    }
    put_file($path, $imageBase64, 'Nyt opslagsbillede via forsiden');
    $image = $path;
  }

  $post = [
    'id'       => $id,
    'pinned'   => false,
    'date'     => date('Y-m-d\TH:i:s'),
    'author'   => trim($author),
    'title'    => trim($title),
    'text'     => trim($text),
    'image'    => $image,
    'comments' => [],
  ];
  update_file('data/posts.json', function ($json) use ($post) {
    if (!isset($json['posts']) || !is_array($json['posts'])) $json['posts'] = [];
    $json['posts'][] = $post;
    return $json;
  }, 'Nyt opslag via forsiden');
  respond(200, ['ok' => true, 'id' => $post['id'], 'image' => $post['image']]);
}

// Any revyst+ caller can comment on any post — there's no per-post
// visibility restriction to gate against.
function comments_create($body) {
  $postId = $body['postId'] ?? '';
  $author = $body['author'] ?? '';
  $text   = $body['text'] ?? '';
  if (!is_string($postId) || $postId === ''
      || !is_string($author) || trim($author) === ''
      || !is_string($text) || trim($text) === '') {
    respond(400, ['error' => 'invalid_shape']);
  }

  $comment = [
    'id'     => dechex(time()) . bin2hex(random_bytes(4)),
    'author' => trim($author),
    'text'   => trim($text),
    'date'   => date('Y-m-d\TH:i:s'),
  ];

  $found = false;
  update_file('data/posts.json', function ($json) use ($postId, $comment, &$found) {
    $posts = $json['posts'] ?? [];
    foreach ($posts as &$p) {
      if (($p['id'] ?? null) === $postId) {
        $found = true;
        if (!isset($p['comments']) || !is_array($p['comments'])) $p['comments'] = [];
        $p['comments'][] = $comment;
        break;
      }
    }
    unset($p);
    $json['posts'] = $posts;
    return $json;
  }, 'Ny kommentar via forsiden');

  if (!$found) respond(400, ['error' => 'post_not_found']);
  respond(200, ['ok' => true, 'comment' => $comment]);
}

// ── Manuscripts (public, git-backed upload pool for the Manus page) ──
// Revyster append one submission (pdf + tex, renamed to <title>.pdf/.tex)
// via manuscripts_create; boss/admin remove one via the full-array-replace
// save_manuscripts resource below (client filters the array, files are left
// as harmless orphans in the repo — same accepted trade-off as posts_create's
// image never being cleaned up on post delete).

// Spaces -> underscore, per the user's spec; strips anything else unsafe in a
// filename/URL since the result becomes a repo path segment AND an <a href>
// (a literal "?" here previously broke the link — browsers read it as the
// start of a query string). Danish letters are left as-is — GitHub Contents
// API paths and href unicode handle UTF-8 fine.
function manus_slugify($title) {
  $slug = preg_replace('/\s+/', '_', trim($title));
  // Strip anything unsafe in a filename/URL (path separators, "?", "&", quotes, …) —
  // keep only letters (incl. æøå), digits, underscores and hyphens.
  $slug = preg_replace('/[^\p{L}\p{N}_\-]/u', '', $slug);
  return $slug === '' ? 'uden_titel' : $slug;
}

// The filenames (without extension, lower-cased) already taken, by any
// type: sketches and songs share the flat submitted/ folder, so "Intro" and
// the song "Intro!" would otherwise get the same file. Only the basename
// counts, since the folder (submitted/sketches/songs) changes as a
// submission is selected.
function manus_existing_slugs($submissions) {
  $slugs = [];
  foreach ($submissions as $s) {
    $pdf = $s['pdfPath'] ?? '';
    if (is_string($pdf) && preg_match('#([^/]+)\.pdf$#', $pdf, $m)) {
      $slugs[mb_strtolower($m[1])] = true;
    }
  }
  return $slugs;
}

// Appends _2, _3, ... on a collision, so two submissions whose titles only
// differ in stripped characters or case never overwrite each other's files.
function manus_unique_slug($title, $submissions) {
  $base = manus_slugify($title);
  $taken = manus_existing_slugs($submissions);
  $key = mb_strtolower($base);
  if (!isset($taken[$key])) return $base;
  $n = 2;
  while (isset($taken[$key . '_' . $n])) $n++;
  return $base . '_' . $n;
}

// Shared by manuscripts_create and manuscripts_sync_selection — both need
// data/config.json's currentProductionFolder as the base of every manus
// archive path they build. Returns null on any failure (missing file,
// missing/invalid field) so callers can respond with a single clear error.
function manus_current_production_folder() {
  [$cfgStatus, $cfg] = github_api('GET', 'contents/data/config.json');
  $folder = ($cfgStatus === 200)
    ? (json_decode(base64_decode($cfg['content']), true)['currentProductionFolder'] ?? '')
    : '';
  if (!is_string($folder) || $folder === '' || !preg_match('#^[A-Za-z0-9_-]+$#', $folder)) {
    return null;
  }
  return $folder;
}

// Shared by manuscripts_create and manuscripts_update — mirrors
// manus_current_production_folder()'s own fresh-read pattern (this file has
// no in-process cache of config.json). Fails open (false = uploads allowed)
// on a missing/malformed config.json, same posture as the folder lookup's
// own "missing file" branch defaulting $folder to ''. Per-type: sketches and
// songs close independently (sketchUploadsClosedForRevyst/
// songUploadsClosedForRevyst), each falling back to the legacy single
// uploadsClosedForRevyst flag when its own key is absent — save_config drops
// that legacy key the first time either per-type key is written.
function manus_uploads_closed_for_revyst($type) {
  [$cfgStatus, $cfg] = github_api('GET', 'contents/data/config.json');
  if ($cfgStatus !== 200) return false;
  $decoded = json_decode(base64_decode($cfg['content']), true);
  if (!is_array($decoded)) return false;
  $key = $type === 'sang' ? 'songUploadsClosedForRevyst' : 'sketchUploadsClosedForRevyst';
  $flag = array_key_exists($key, $decoded) ? $decoded[$key] : ($decoded['uploadsClosedForRevyst'] ?? false);
  return $flag === true;
}

// Optional submission `duration` (minutes, parsed from \eta{}): null or a
// plain non-negative number. Hoisted function, not a const — see the
// const-ordering landmine note in CLAUDE.md.
function manus_valid_submission_duration($d) {
  return $d === null || ((is_int($d) || is_float($d)) && $d >= 0 && $d <= 600);
}

function manuscripts_create($body) {
  global $level;
  $type      = $body['type'] ?? '';
  $title     = $body['title'] ?? '';
  $sender    = $body['sender'] ?? '';
  $pdfBase64 = $body['pdfBase64'] ?? '';
  $texBase64 = $body['texBase64'] ?? '';
  $fisk      = $body['fisk'] ?? false;
  $duration  = $body['duration'] ?? null;
  if (!manus_valid_submission_duration($duration)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  if (!in_array($type, ['sketch', 'sang'], true)
      || !is_bool($fisk) || ($fisk && $type !== 'sang')
      || !is_string($title) || trim($title) === ''
      || !is_string($sender) || trim($sender) === ''
      || !is_string($pdfBase64) || $pdfBase64 === ''
      || !is_string($texBase64) || $texBase64 === '') {
    respond(400, ['error' => 'invalid_shape']);
  }
  if ($level === 'revyst' && manus_uploads_closed_for_revyst($type)) {
    respond(403, ['error' => 'uploads_closed']);
  }
  $pdfRaw = base64_decode($pdfBase64, true);
  $texRaw = base64_decode($texBase64, true);
  if ($pdfRaw === false || $texRaw === false) {
    respond(400, ['error' => 'bad_base64']);
  }
  if (strlen($pdfRaw) > MAX_UPLOAD_BYTES || strlen($texRaw) > MAX_UPLOAD_BYTES) {
    respond(413, ['error' => 'too_large']);
  }

  $folder = manus_current_production_folder();
  if ($folder === null) {
    respond(400, ['error' => 'no_production_folder']);
  }

  [$getStatus, $current] = github_api('GET', 'contents/data/manuscripts.json');
  $existing = [];
  if ($getStatus === 200) {
    $decoded = json_decode(base64_decode($current['content']), true);
    $existing = (is_array($decoded) && isset($decoded['submissions']) && is_array($decoded['submissions']))
      ? $decoded['submissions'] : [];
  }
  // Titles must be unique across all types, not just within one — both
  // sketch and song uploads stage into the same flat submitted/ folder, so
  // a same-titled sketch and song would otherwise slugify to the same
  // filename and the second upload would silently overwrite the first.
  $normalizedTitle = mb_strtolower(trim($title));
  foreach ($existing as $s) {
    if (mb_strtolower(trim($s['title'] ?? '')) === $normalizedTitle) {
      respond(409, ['error' => 'duplicate_title']);
    }
  }
  $slug = manus_unique_slug(trim($title), $existing);

  $pdfPath = 'archive/' . $folder . '/submitted/' . $slug . '.pdf';
  $texPath = 'archive/' . $folder . '/submitted/' . $slug . '.tex';
  if (!preg_match(ARCHIVE_MANUS_SUBMITTED_RE, $pdfPath) || !preg_match(ARCHIVE_MANUS_SUBMITTED_RE, $texPath)) {
    respond(400, ['error' => 'bad_path']);
  }
  put_file($pdfPath, $pdfBase64, 'Nyt manus-upload: ' . trim($title));
  put_file($texPath, $texBase64, 'Nyt manus-upload: ' . trim($title));

  $submission = [
    'id'        => dechex(time()) . bin2hex(random_bytes(4)),
    'type'      => $type,
    'title'     => trim($title),
    'sender'    => trim($sender),
    'pdfPath'   => $pdfPath,
    'texPath'   => $texPath,
    'createdAt' => date('Y-m-d\TH:i:s'),
  ];
  // A "Sang (fisk)" upload: still type 'sang' everywhere, the flag only
  // affects ordering/labelling in the Manus page's selection-stage lists.
  if ($fisk) $submission['fisk'] = true;
  // Running time (minutes) parsed client-side from the .tex's \eta{} — only
  // the default for the boss/admin duration field, editable afterwards.
  if ($duration !== null) $submission['duration'] = $duration;
  update_file('data/manuscripts.json', function ($json) use ($submission) {
    if (!isset($json['submissions']) || !is_array($json['submissions'])) $json['submissions'] = [];
    $json['submissions'][] = $submission;
    return $json;
  }, 'Nyt manus-upload: ' . $submission['title']);
  respond(200, ['ok' => true, 'id' => $submission['id'], 'pdfPath' => $pdfPath, 'texPath' => $texPath]);
}

// Revyst-level: overwrite an existing pending submission's pdf/tex content
// and metadata in place — the "Opdater" counterpart to manuscripts_create's
// "Upload". Reuses the same slug/path machinery, so a title change renames
// the files (old ones deleted) while an unchanged title reliably reproduces
// its own current path and simply overwrites in place via put_file().
function manuscripts_update($body) {
  global $level;
  $id        = $body['id'] ?? '';
  $type      = $body['type'] ?? '';
  $title     = $body['title'] ?? '';
  $sender    = $body['sender'] ?? '';
  $pdfBase64 = $body['pdfBase64'] ?? '';
  $texBase64 = $body['texBase64'] ?? '';
  $fisk      = $body['fisk'] ?? false;
  $duration  = $body['duration'] ?? null;
  if (!manus_valid_submission_duration($duration)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  if (!is_string($id) || $id === ''
      || !in_array($type, ['sketch', 'sang'], true)
      || !is_bool($fisk) || ($fisk && $type !== 'sang')
      || !is_string($title) || trim($title) === ''
      || !is_string($sender) || trim($sender) === ''
      || !is_string($pdfBase64) || $pdfBase64 === ''
      || !is_string($texBase64) || $texBase64 === '') {
    respond(400, ['error' => 'invalid_shape']);
  }
  $pdfRaw = base64_decode($pdfBase64, true);
  $texRaw = base64_decode($texBase64, true);
  if ($pdfRaw === false || $texRaw === false) {
    respond(400, ['error' => 'bad_base64']);
  }
  if (strlen($pdfRaw) > MAX_UPLOAD_BYTES || strlen($texRaw) > MAX_UPLOAD_BYTES) {
    respond(413, ['error' => 'too_large']);
  }

  $folder = manus_current_production_folder();
  if ($folder === null) {
    respond(400, ['error' => 'no_production_folder']);
  }

  [$getStatus, $current] = github_api('GET', 'contents/data/manuscripts.json');
  if ($getStatus !== 200) {
    respond(502, ['error' => 'github_read_failed', 'file' => 'data/manuscripts.json']);
  }
  $decoded = json_decode(base64_decode($current['content']), true);
  $submissions = (is_array($decoded) && isset($decoded['submissions']) && is_array($decoded['submissions']))
    ? $decoded['submissions'] : [];

  $existing = null;
  foreach ($submissions as $s) {
    if (($s['id'] ?? null) === $id) { $existing = $s; break; }
  }
  if ($existing === null) {
    respond(404, ['error' => 'not_found']);
  }
  // Checked against both the submission's current type and the requested
  // one, so re-typing a closed-category submission can't sneak an update
  // through (nor can an open-category one be re-typed into a closed one).
  if ($level === 'revyst'
      && (manus_uploads_closed_for_revyst($type) || manus_uploads_closed_for_revyst($existing['type'] ?? ''))) {
    respond(403, ['error' => 'uploads_closed']);
  }
  // Eligibility re-check, defense in depth (mirrors manuscripts_sync_selection's
  // own "graduated" skip) — boss may have selected this submission into the
  // show in the time between the client loading the pool and this request.
  if (!is_string($existing['pdfPath'] ?? null) || strpos($existing['pdfPath'], '/submitted/') === false) {
    respond(409, ['error' => 'already_selected']);
  }

  $existingOthers = array_values(array_filter($submissions, function ($s) use ($id) {
    return ($s['id'] ?? null) !== $id;
  }));

  $normalizedTitle = mb_strtolower(trim($title));
  foreach ($existingOthers as $s) {
    if (mb_strtolower(trim($s['title'] ?? '')) === $normalizedTitle) {
      respond(409, ['error' => 'duplicate_title']);
    }
  }

  // Uniqueness computed as if this submission didn't already exist: an
  // unchanged title/type can't collide with anything (nothing else can be
  // occupying its own current slug), while a changed title collides
  // correctly against every other submission.
  $newSlug = manus_unique_slug(trim($title), $existingOthers);
  $ownBasename = null;
  if (preg_match('#([^/]+)\.pdf$#', $existing['pdfPath'], $m)) {
    $ownBasename = $m[1];
  }

  if ($ownBasename !== null && $newSlug === $ownBasename) {
    // Title (and slug) unchanged — same path, plain in-place overwrite.
    $pdfPath = $existing['pdfPath'];
    $texPath = $existing['texPath'] ?? ('archive/' . $folder . '/submitted/' . $newSlug . '.tex');
  } else {
    // Renamed — write the new content at a fresh path, delete the old one.
    $pdfPath = 'archive/' . $folder . '/submitted/' . $newSlug . '.pdf';
    $texPath = 'archive/' . $folder . '/submitted/' . $newSlug . '.tex';
  }
  if (!preg_match(ARCHIVE_MANUS_SUBMITTED_RE, $pdfPath) || !preg_match(ARCHIVE_MANUS_SUBMITTED_RE, $texPath)) {
    respond(400, ['error' => 'bad_path']);
  }

  put_file($pdfPath, $pdfBase64, 'Opdater manus: ' . trim($title));
  put_file($texPath, $texBase64, 'Opdater manus: ' . trim($title));

  $oldPdfPath = $existing['pdfPath'] ?? '';
  $oldTexPath = $existing['texPath'] ?? '';
  if ($oldPdfPath !== '' && $oldPdfPath !== $pdfPath) {
    delete_file($oldPdfPath, 'Opdater manus (omdøbt): ' . trim($title));
  }
  if ($oldTexPath !== '' && $oldTexPath !== $texPath) {
    delete_file($oldTexPath, 'Opdater manus (omdøbt): ' . trim($title));
  }

  update_file('data/manuscripts.json', function ($json) use ($id, $type, $fisk, $duration, $title, $sender, $pdfPath, $texPath) {
    $list = (is_array($json['submissions'] ?? null)) ? $json['submissions'] : [];
    foreach ($list as $i => $s) {
      if (($s['id'] ?? null) === $id) {
        $list[$i]['type']    = $type;
        if ($fisk) $list[$i]['fisk'] = true;
        else unset($list[$i]['fisk']);
        if ($duration !== null) $list[$i]['duration'] = $duration;
        else unset($list[$i]['duration']);
        $list[$i]['title']   = trim($title);
        $list[$i]['sender']  = trim($sender);
        $list[$i]['pdfPath'] = $pdfPath;
        $list[$i]['texPath'] = $texPath;
        break;
      }
    }
    $json['submissions'] = $list;
    return $json;
  }, 'Opdater manus: ' . trim($title));

  respond(200, ['ok' => true, 'id' => $id, 'pdfPath' => $pdfPath, 'texPath' => $texPath]);
}

// Boss-level (matches the `manuscripts` resource's own level — unlike
// manuscripts_create this can't be revyst-append-only-safe, since it moves
// files). Not in $RESOURCES either — never accepts a full-array replace,
// only {id, selected} pairs. Nothing is ever permanently "discarded" via Gem
// anymore — a submission just cycles between
// archive/<folder>/{submitted,sketches,songs}/. Only the boss/admin ✕
// button's full-array-replace (save_manuscripts) can still truly remove a
// submission's *record*, and even that never deletes its files (see
// save_manuscripts' own comment).
//
// Runs as a full reconciliation every time it's called (i.e. on every Gem
// click on the Main Manus View, not just once): for each {id, selected} pair
// sent, looks up that submission's current pdfPath/texPath/type in
// data/manuscripts.json, works out which of the three folders it *should* be
// in (submitted if selected=false; sketches/songs by type if selected=true),
// and moves it there if it isn't already — so re-running with the same
// selections is a no-op, and a submission that was selected then later
// deselected moves itself straight back to submitted/ on the very next Gem
// click, with no separate "un-discard" step.
//
// Submissions already "graduated" into a real scene (data/scenes.json has a
// scene whose sourcePdf equals this submission's current pdfPath) are always
// skipped, regardless of what the client sent for their id — manusInitDraft()
// on the client already permanently excludes a graduated submission from
// Vælg scener's pool, so the client should never send one, but this is
// checked server-side too as defense-in-depth.
//
// Multi-request, non-atomic, same posture as the old manuscripts_discard:
// files are moved (GET+put_file()+delete_file() per file) BEFORE
// data/manuscripts.json is rewritten once at the end with every reconciled
// submission's current pdfPath/texPath.
function manuscripts_sync_selection($body) {
  $selections = $body['selections'] ?? null;
  if (!is_array($selections)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $selectedById = [];
  foreach ($selections as $sel) {
    if (!is_array($sel) || !isset($sel['id'], $sel['selected'])
        || !is_string($sel['id']) || $sel['id'] === '' || !is_bool($sel['selected'])) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $selectedById[$sel['id']] = $sel['selected'];
  }
  if (!$selectedById) {
    respond(200, ['ok' => true, 'results' => []]);
  }

  $folder = manus_current_production_folder();
  if ($folder === null) {
    respond(400, ['error' => 'no_production_folder']);
  }

  // Graduated submissions (already placed+saved as a real scene) are never
  // touched — same "sourcePdf" linkage manusInitDraft() uses client-side.
  [$scenesStatus, $scenesFile] = github_api('GET', 'contents/data/scenes.json');
  $graduatedPaths = [];
  if ($scenesStatus === 200) {
    $scenesDecoded = json_decode(base64_decode($scenesFile['content']), true);
    $acts = (is_array($scenesDecoded) && isset($scenesDecoded['acts']) && is_array($scenesDecoded['acts']))
      ? $scenesDecoded['acts'] : [];
    foreach ($acts as $act) {
      foreach (($act['scenes'] ?? []) as $scene) {
        if (!empty($scene['sourcePdf'])) $graduatedPaths[$scene['sourcePdf']] = true;
      }
    }
  }

  [$getStatus, $current] = github_api('GET', 'contents/data/manuscripts.json');
  if ($getStatus !== 200) {
    respond(502, ['error' => 'github_read_failed', 'file' => 'data/manuscripts.json']);
  }
  $decoded = json_decode(base64_decode($current['content']), true);
  $submissions = (is_array($decoded) && isset($decoded['submissions']) && is_array($decoded['submissions']))
    ? $decoded['submissions'] : [];

  $destFolderByType = ['sketch' => 'sketches', 'sang' => 'songs'];
  $destRegexByFolder = [
    'submitted' => ARCHIVE_MANUS_SUBMITTED_RE,
    'sketches'  => ARCHIVE_MANUS_SKETCHES_RE,
    'songs'     => ARCHIVE_MANUS_SONGS_RE,
  ];

  $results = [];
  foreach ($submissions as $s) {
    $id = $s['id'] ?? '';
    if (!isset($selectedById[$id]) || isset($graduatedPaths[$s['pdfPath'] ?? ''])) {
      continue; // not in this request, or graduated — untouched
    }
    $type = $s['type'] ?? '';
    $destFolder = $selectedById[$id] ? ($destFolderByType[$type] ?? null) : 'submitted';
    if ($destFolder === null) {
      continue; // unrecognized type — leave untouched, defensive
    }
    foreach (['pdfPath', 'texPath'] as $field) {
      $src = $s[$field] ?? '';
      if (!is_string($src) || $src === '') continue; // texPath optional/legacy-missing
      $dest = 'archive/' . $folder . '/' . $destFolder . '/' . basename($src);
      if (!preg_match($destRegexByFolder[$destFolder], $dest)) {
        respond(400, ['error' => 'bad_path']);
      }
      if ($dest !== $src) {
        [$srcStatus, $srcFile] = github_api('GET', 'contents/' . $src);
        if ($srcStatus === 200) {
          // Re-encode rather than forwarding GitHub's own content field
          // verbatim (chunked with embedded newlines) — put_file()'s other
          // callers always pass clean, freshly-encoded base64.
          $cleanBase64 = base64_encode(base64_decode($srcFile['content']));
          put_file($dest, $cleanBase64, 'Flyt manus: ' . ($s['title'] ?? $id));
          delete_file($src, 'Flyt manus: ' . ($s['title'] ?? $id));
        } // else: already moved/gone — treat as done, still record the new path
        $s[$field] = $dest;
      }
    }
    $results[] = ['id' => $id, 'pdfPath' => $s['pdfPath'], 'texPath' => $s['texPath'] ?? ''];
  }

  // Patch only the moved records into the file as it is at write time — a
  // submission uploaded while the files were being moved must survive.
  $movedById = [];
  foreach ($results as $r) $movedById[$r['id']] = $r;
  update_file('data/manuscripts.json', function ($json) use ($movedById) {
    $submissions = (is_array($json['submissions'] ?? null)) ? $json['submissions'] : [];
    foreach ($submissions as &$s) {
      $moved = $movedById[$s['id'] ?? ''] ?? null;
      if ($moved === null) continue;
      $s['pdfPath'] = $moved['pdfPath'];
      if (isset($s['texPath']) || $moved['texPath'] !== '') $s['texPath'] = $moved['texPath'];
    }
    unset($s);
    $json['submissions'] = $submissions;
    return $json;
  }, 'Synkroniser manus-udvælgelse');

  respond(200, ['ok' => true, 'results' => $results]);
}

// Admin-only permanent delete: removes the pdf+tex files from the repo and,
// if a matching submission record still exists, drops it from
// data/manuscripts.json too. Matches by pdfPath/texPath (not just id) so an
// already-placed row — which the client only knows via its scene's
// sourcePdf/sourceTex, never the original submission id — is still cleaned
// up correctly; if no submission matches, the filter below is a no-op and
// only the files are removed.
function manuscripts_delete($body) {
  $pdfPath = $body['pdfPath'] ?? '';
  $texPath = $body['texPath'] ?? '';
  $id = $body['id'] ?? null;
  if (!is_string($pdfPath) || !preg_match(ARCHIVE_MANUS_ANY_RE, $pdfPath)
      || !is_string($texPath) || !preg_match(ARCHIVE_MANUS_ANY_RE, $texPath)) {
    respond(400, ['error' => 'bad_path']);
  }

  delete_file($pdfPath, 'Slet manus permanent: ' . $pdfPath);
  delete_file($texPath, 'Slet manus permanent: ' . $texPath);

  update_file('data/manuscripts.json', function ($json) use ($pdfPath, $texPath, $id) {
    $submissions = (is_array($json['submissions'] ?? null)) ? $json['submissions'] : [];
    $json['submissions'] = array_values(array_filter($submissions, function ($s) use ($pdfPath, $texPath, $id) {
      if ($id !== null && ($s['id'] ?? null) === $id) return false;
      if (($s['pdfPath'] ?? null) === $pdfPath || ($s['texPath'] ?? null) === $texPath) return false;
      return true;
    }));
    return $json;
  }, 'Slet manus permanent fra manuscripts.json');

  respond(200, ['ok' => true]);
}

// Boss: drop one submission record by id (Manus pool's "Fjern"); the
// pdf/tex files stay. Idempotent. Replaces sending the whole reduced list,
// which dropped any submission uploaded after the page loaded.
function manuscripts_remove($body) {
  $id = $body['id'] ?? '';
  if (!is_string($id) || $id === '') {
    respond(400, ['error' => 'invalid_shape']);
  }
  update_file('data/manuscripts.json', function ($json) use ($id) {
    $submissions = (is_array($json['submissions'] ?? null)) ? $json['submissions'] : [];
    $json['submissions'] = array_values(array_filter($submissions, function ($s) use ($id) {
      return ($s['id'] ?? null) !== $id;
    }));
    return $json;
  }, 'Fjern manus fra puljen via manussiden');
  respond(200, ['ok' => true]);
}

// Boss: set `duration` on pool submissions by id (Manus's Gem, for rows not
// in scenes.json yet). Only {id, duration} pairs, so a stale tab can't touch
// anything else; unknown ids are skipped; null clears the field.
function manuscripts_set_durations($body) {
  $durations = $body['durations'] ?? null;
  if (!is_array($durations) || !$durations) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $byId = [];
  foreach ($durations as $d) {
    if (!is_array($d) || !isset($d['id']) || !is_string($d['id']) || $d['id'] === ''
        || !array_key_exists('duration', $d) || !manus_valid_submission_duration($d['duration'])) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $byId[$d['id']] = $d['duration'];
  }
  update_file('data/manuscripts.json', function ($json) use ($byId) {
    $submissions = (is_array($json['submissions'] ?? null)) ? $json['submissions'] : [];
    foreach ($submissions as $i => $s) {
      $id = $s['id'] ?? null;
      if (!is_string($id) || !array_key_exists($id, $byId)) continue;
      if ($byId[$id] === null) unset($submissions[$i]['duration']);
      else $submissions[$i]['duration'] = $byId[$id];
    }
    $json['submissions'] = $submissions;
    return $json;
  }, 'Opdater varighed i puljen via manussiden');
  respond(200, ['ok' => true]);
}

// Admin: full-array replace — today only Koordinator's "Afslut revyen"
// (reset to empty). Manus's "Fjern" uses manuscripts_remove above.
function save_manuscripts($payload) {
  $list = $payload['submissions'] ?? null;
  if (!is_array($list)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  foreach ($list as $s) {
    if (!is_array($s)
        || !isset($s['id'], $s['type'], $s['title'], $s['sender'], $s['pdfPath'], $s['texPath'], $s['createdAt'])
        || !is_string($s['id']) || $s['id'] === ''
        || !in_array($s['type'], ['sketch', 'sang'], true)
        || (isset($s['fisk']) && !is_bool($s['fisk']))
        || !manus_valid_submission_duration($s['duration'] ?? null)
        || !is_string($s['title']) || trim($s['title']) === ''
        || !is_string($s['sender'])
        || !is_string($s['pdfPath']) || !preg_match(ARCHIVE_MANUS_ANY_RE, $s['pdfPath'])
        || !is_string($s['texPath']) || !preg_match(ARCHIVE_MANUS_ANY_RE, $s['texPath'])
        || !is_string($s['createdAt'])) {
      respond(400, ['error' => 'invalid_manuscripts_shape']);
    }
  }

  update_file('data/manuscripts.json', function ($json) use ($list) {
    $json['submissions'] = $list;
    return $json;
  }, 'Opdater manuscripts.json via manussiden');
}

// Boss/admin: full-array replace, used for editing/deleting a post
// (including toggling pinned) and for deleting an individual comment
// (client filters it out of the relevant post's comments array before
// calling this) — safe here since only boss/admin can reach this resource.
function save_posts($payload) {
  $list = $payload['posts'] ?? null;
  if (!is_array($list)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  foreach ($list as $p) {
    if (!is_array($p)
        || !isset($p['id'], $p['pinned'], $p['date'], $p['author'], $p['text'])
        || !is_string($p['id']) || $p['id'] === ''
        || !is_bool($p['pinned'])
        || !is_string($p['date']) || !preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/', $p['date'])
        || !is_string($p['author'])
        || !is_string($p['text']) || $p['text'] === '') {
      respond(400, ['error' => 'invalid_posts_shape']);
    }
    // title is optional (posts_create allows an empty one, and a handful
    // of live posts predate the title field entirely).
    $title = $p['title'] ?? '';
    if (!is_string($title)) {
      respond(400, ['error' => 'invalid_posts_shape']);
    }
    $image = $p['image'] ?? '';
    if (!is_string($image) || ($image !== '' && !preg_match(POST_IMAGE_PATH_RE, $image))) {
      respond(400, ['error' => 'invalid_posts_shape']);
    }
    $comments = $p['comments'] ?? [];
    if (!is_array($comments)) {
      respond(400, ['error' => 'invalid_posts_shape']);
    }
    foreach ($comments as $c) {
      if (!is_array($c)
          || !isset($c['id'], $c['author'], $c['text'], $c['date'])
          || !is_string($c['id']) || $c['id'] === ''
          || !is_string($c['author'])
          || !is_string($c['text']) || $c['text'] === ''
          || !is_string($c['date']) || !preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/', $c['date'])) {
        respond(400, ['error' => 'invalid_posts_shape']);
      }
    }
  }

  $sha = update_file('data/posts.json', function ($json) use ($list) {
    $json['posts'] = $list;
    return $json;
  }, 'Opdater posts.json via forsiden', payload_base_sha($payload));
  respond(200, ['ok' => true, 'sha' => $sha]);
}

// Admin-only: the static "Bosser for ..." info card on Forside. Just a
// title plus a small list of {names, role} rows — no per-item unique key
// needed since it's a full-array replace like save_calendar/save_archive,
// not append-only like posts_create.
function save_bosses($payload) {
  $title = $payload['title'] ?? '';
  $roles = $payload['roles'] ?? null;
  if (!is_string($title) || $title === '' || !is_array($roles)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  foreach ($roles as $r) {
    if (!is_array($r)
        || !isset($r['names'], $r['role'])
        || !is_string($r['names'])
        || !is_string($r['role'])) {
      respond(400, ['error' => 'invalid_bosses_shape']);
    }
  }

  update_file('data/bosses.json', function ($json) use ($title, $roles) {
    $json['title'] = $title;
    $json['roles'] = $roles;
    return $json;
  }, 'Opdater bosses.json via forsiden');
}

function save_archive($payload) {
  $years = $payload['years'] ?? null;
  if (!is_array($years)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  // `folder` is the sole unique key; `year` is not unique (e.g. a jubilee revy
  // held the same year as a regular one), only used for display sorting.
  $seenFolder = [];
  foreach ($years as $y) {
    if (!is_array($y)) {
      respond(400, ['error' => 'invalid_years_shape']);
    }
    // spotifyUrl / driveUrl are optional external links — validated only when present.
    $spotify = $y['spotifyUrl'] ?? '';
    $drive = $y['driveUrl'] ?? '';
    if (!isset($y['year'], $y['name'], $y['folder'], $y['coverImage'], $y['youtubeUrl'], $y['manusPdf'])
        || !is_int($y['year']) || $y['year'] < 1900 || $y['year'] > 2100
        || !is_string($y['name']) || $y['name'] === ''
        || !is_string($y['folder']) || !preg_match('#^[A-Za-z0-9_-]+$#', $y['folder'])
        || isset($seenFolder[$y['folder']])
        || !is_string($y['coverImage']) || ($y['coverImage'] !== '' && !preg_match(ARCHIVE_PATH_RE, $y['coverImage']))
        || !is_string($y['youtubeUrl']) || ($y['youtubeUrl'] !== '' && !preg_match('#^https://(www\.)?(youtube\.com|youtu\.be)/#', $y['youtubeUrl']))
        || !is_string($y['manusPdf']) || ($y['manusPdf'] !== '' && !preg_match(ARCHIVE_PATH_RE, $y['manusPdf']))
        || !is_string($spotify) || ($spotify !== '' && !preg_match('#^https://open\.spotify\.com/#', $spotify))
        || !is_string($drive) || ($drive !== '' && !preg_match('#^https://(drive|docs)\.google\.com/#', $drive))) {
      respond(400, ['error' => 'invalid_years_shape']);
    }
    $seenFolder[$y['folder']] = true;
  }

  update_file('data/archive.json', function ($json) use ($years) {
    $json['years'] = $years;
    return $json;
  }, 'Opdater archive.json via arkivet');
}

// Boss/admin: full-array replace of the wiki's flat chapter list. Each
// chapter is one continuous rich-text record ({id, title, body}) — `body`
// is a sanitized HTML string produced client-side (see wiki.js's
// sanitizeHtmlString), stored as-is; there is no server-side HTML
// sanitization since this is already a boss-level-only, trusted-caller write.
// `published` (optional bool, defaults to not-published if omitted) gates
// whether a revyst-level visitor can open the chapter — see wiki.js.
// `attachments` (optional, defaults to none) is a list of pdf/tex files
// uploaded separately via the generic 'upload' action (see
// WIKI_ATTACHMENT_PATH_RE) before this save — each entry just references
// an already-uploaded path, re-checked here the same "always check" way
// every other stored path is (e.g. save_archive's coverImage/manusPdf).
function save_wiki($payload) {
  $chapters = $payload['chapters'] ?? null;
  if (!is_array($chapters)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $seenId = [];
  foreach ($chapters as $c) {
    if (!is_array($c)
        || !isset($c['id'], $c['title'], $c['body'])
        || !is_string($c['id']) || $c['id'] === ''
        || isset($seenId[$c['id']])
        || !is_string($c['title']) || trim($c['title']) === ''
        || !is_string($c['body'])) {
      respond(400, ['error' => 'invalid_wiki_shape']);
    }
    if (isset($c['published']) && !is_bool($c['published'])) {
      respond(400, ['error' => 'invalid_wiki_shape']);
    }
    if (isset($c['attachments'])) {
      if (!is_array($c['attachments'])) {
        respond(400, ['error' => 'invalid_wiki_shape']);
      }
      $seenAttachmentId = [];
      foreach ($c['attachments'] as $a) {
        if (!is_array($a)
            || !isset($a['id'], $a['name'], $a['path'])
            || !is_string($a['id']) || $a['id'] === ''
            || isset($seenAttachmentId[$a['id']])
            || !is_string($a['name']) || $a['name'] === ''
            || !is_string($a['path']) || !preg_match(WIKI_ATTACHMENT_PATH_RE, $a['path'])) {
          respond(400, ['error' => 'invalid_wiki_shape']);
        }
        $seenAttachmentId[$a['id']] = true;
      }
    }
    $seenId[$c['id']] = true;
  }

  $sha = update_file('data/wiki.json', function ($json) use ($chapters) {
    $json['chapters'] = $chapters;
    return $json;
  }, 'Opdater wiki.json via wikien', payload_base_sha($payload));
  respond(200, ['ok' => true, 'sha' => $sha]);
}

// Site-wide settings, each sent independently and only applied when its key
// is present in the payload. The resource is boss-level (Manus's
// Boss-indstillinger toggles), but currentProductionFolder stays admin-only
// (checked below) — a Koordinator toggle save must
// not silently wipe currentProductionFolder (and vice versa), since
// update_file() only merges what this callback actually touches.
//
// currentProductionFolder: which archive/MatRevy_<year> folder is the
// active production, used server-side (never a client-supplied value) as the
// base of every path manuscripts_create/manuscripts_sync_selection build.
// There's no real "current season" concept — this is a small, deliberately
// minimal stand-in, set once per production cycle by Koordinator's
// "Afslut revyen" / "Start ny revy".
//
// pdfLinksVisibleToRevyst: whether manus.js's PDF quick-links box
// (renderManusPdfLinksSection) is shown to plain revyst-level visitors —
// boss/admin always see it regardless. Off by default each production cycle
// (koordCloseYear resets it) so a coordinator can proof freshly generated
// PDFs before revealing them; flipped from Koordinator's own toggle.
//
// sketchUploadsClosedForRevyst/songUploadsClosedForRevyst: block a plain
// revyst-level visitor's Upload/Opdater actions on the Manus page for that
// type (manuscripts_create/manuscripts_update, enforced above — not just a
// client-side hide) once boss/admin has closed submissions for it, e.g. once
// every sketch is already in. Off (uploads open) by default; flipped from
// Manus's own Boss-indstillinger toggles (js/manus.js's renderAdminSettings).
// uploadsClosedForRevyst is the legacy single flag both used to share — still
// accepted and read as a fallback, removed once either per-type key is saved.
//
// teknikUploadsClosed: Teknikken's Boss Box toggle, pausing uploads there for
// everyone (teknik_uploads_open()). Off by default; Koordinator resets it.
function save_config($payload) {
  $hasFolder = array_key_exists('currentProductionFolder', $payload);
  if ($hasFolder && $GLOBALS['level'] !== 'admin') {
    respond(403, ['error' => 'insufficient_level']);
  }
  $folder = $payload['currentProductionFolder'] ?? '';
  if ($hasFolder && (!is_string($folder) || ($folder !== '' && !preg_match('#^[A-Za-z0-9_-]+$#', $folder)))) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $hasPdfFlag = array_key_exists('pdfLinksVisibleToRevyst', $payload);
  $pdfFlag = $payload['pdfLinksVisibleToRevyst'] ?? false;
  if ($hasPdfFlag && !is_bool($pdfFlag)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  // rolesVisibleToRevyst: Manus's "Revyster kan se roller". Only counts while
  // pdfLinksVisibleToRevyst is on too; until then revyster get redacted roles
  // (\role{A}[navn]) and no cast (Øveplan, Ninjas, Rollefordeling, the GitHub
  // mirror's anonym/ view in server/mirror.sh).
  $hasRolesFlag = array_key_exists('rolesVisibleToRevyst', $payload);
  $rolesFlag = $payload['rolesVisibleToRevyst'] ?? false;
  if ($hasRolesFlag && !is_bool($rolesFlag)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $hasUploadsClosedFlag = array_key_exists('uploadsClosedForRevyst', $payload);
  $uploadsClosedFlag = $payload['uploadsClosedForRevyst'] ?? false;
  if ($hasUploadsClosedFlag && !is_bool($uploadsClosedFlag)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $typeFlags = [];
  foreach (['sketchUploadsClosedForRevyst', 'songUploadsClosedForRevyst'] as $key) {
    if (!array_key_exists($key, $payload)) continue;
    if (!is_bool($payload[$key])) respond(400, ['error' => 'invalid_shape']);
    $typeFlags[$key] = $payload[$key];
  }
  // Koordinator's Arkivering guide: Teknikken/Manus marked ready to archive.
  // Admin-only like the production folder.
  $readyFlags = [];
  foreach (['archiveReadyTeknik', 'archiveReadyManus'] as $key) {
    if (!array_key_exists($key, $payload)) continue;
    if ($GLOBALS['level'] !== 'admin') respond(403, ['error' => 'insufficient_level']);
    if (!is_bool($payload[$key])) respond(400, ['error' => 'invalid_shape']);
    $readyFlags[$key] = $payload[$key];
  }
  $hasTeknikFlag = array_key_exists('teknikUploadsClosed', $payload);
  $teknikFlag = $payload['teknikUploadsClosed'] ?? false;
  if ($hasTeknikFlag && !is_bool($teknikFlag)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  if (!$hasFolder && !$hasPdfFlag && !$hasRolesFlag && !$hasUploadsClosedFlag && !$typeFlags && !$readyFlags && !$hasTeknikFlag) {
    respond(400, ['error' => 'invalid_shape']);
  }
  // While no revy is active (after "Afslut revyen", before "Start ny revy")
  // every Boss Box toggle stays off: manus hidden, uploads closed.
  $activeAfter = $hasFolder ? $folder !== '' : manus_current_production_folder() !== null;
  if (!$activeAfter) {
    $turnsOn = ($hasPdfFlag && $pdfFlag)
      || ($hasRolesFlag && $rolesFlag)
      || ($hasUploadsClosedFlag && !$uploadsClosedFlag)
      || in_array(false, $typeFlags, true)
      || ($hasTeknikFlag && !$teknikFlag);
    if ($turnsOn) respond(409, ['error' => 'no_production']);
  }
  update_file('data/config.json', function ($json) use ($hasFolder, $folder, $hasPdfFlag, $pdfFlag, $hasRolesFlag, $rolesFlag, $hasUploadsClosedFlag, $uploadsClosedFlag, $typeFlags, $readyFlags, $hasTeknikFlag, $teknikFlag) {
    if ($hasFolder) $json['currentProductionFolder'] = $folder;
    if ($hasPdfFlag) $json['pdfLinksVisibleToRevyst'] = $pdfFlag;
    if ($hasRolesFlag) $json['rolesVisibleToRevyst'] = $rolesFlag;
    if ($hasUploadsClosedFlag) $json['uploadsClosedForRevyst'] = $uploadsClosedFlag;
    foreach ($typeFlags as $key => $flag) $json[$key] = $flag;
    foreach ($readyFlags as $key => $flag) $json[$key] = $flag;
    if ($hasTeknikFlag) $json['teknikUploadsClosed'] = $teknikFlag;
    // The per-type keys supersede the legacy single flag — drop it once
    // either is written so it can't linger as a stale fallback.
    if ($typeFlags) unset($json['uploadsClosedForRevyst']);
    return $json;
  }, 'Opdater config.json');
}

// Boss/admin: full-array replace of the Program tab's content (Manus page)
// — Medvirkende and Ordliste (each a single raw-LaTeX string, edited as a
// plain textarea exactly like scenes.json's scriptBody — see
// js/manus.js's renderProgramMedvirkendeSection/renderProgramOrdlisteSection)
// plus QR-codes ({label, url}), feeding archive/<folder>/Program.pdf
// (scripts/generate-pdfs.js's buildProgramTex). Unlike scenes.json's own
// scriptBody/name/melody though, medvirkende/ordliste here are boss-typed
// through this tab rather than pre-authored in a .tex upload, but the
// escaping convention is the same: both are inserted into the .tex verbatim,
// un-texEscape()'d (see buildProgramTex's own comment). Only a length cap is
// checked here, same posture as save_wiki's body. `qrCodes[].label`/`.url`
// stay plain admin-typed text (always texEscape()'d) since those aren't
// LaTeX — `url` is loosely checked to look like an http(s) link (not a hard
// requirement of the PDF pipeline, just a sanity check against an obviously
// wrong value — the actual QR image is generated from whatever string is
// here regardless).
function save_program($payload) {
  $medvirkende = $payload['medvirkende'] ?? null;
  $ordliste    = $payload['ordliste'] ?? null;
  $qrCodes     = $payload['qrCodes'] ?? null;
  if (!is_string($medvirkende) || mb_strlen($medvirkende) > 50000
      || !is_string($ordliste) || mb_strlen($ordliste) > 50000
      || !is_array($qrCodes)) {
    respond(400, ['error' => 'invalid_shape']);
  }

  $seenQrId = [];
  foreach ($qrCodes as $q) {
    if (!is_array($q)
        || !isset($q['id'], $q['label'], $q['url'])
        || !is_string($q['id']) || $q['id'] === '' || isset($seenQrId[$q['id']])
        || !is_string($q['label']) || trim($q['label']) === '' || mb_strlen($q['label']) > 200
        || !is_string($q['url']) || mb_strlen($q['url']) > 500
        || ($q['url'] !== '' && !preg_match('#^https?://#i', $q['url']))) {
      respond(400, ['error' => 'invalid_program_shape']);
    }
    $seenQrId[$q['id']] = true;
  }

  // "Scener i programmet": {<scene uid>: bool}, only the scenes that differ
  // from the default (every act but Ekstranumre; generate-pdfs.js's
  // programIncludesScene). Optional: when absent the live value is kept.
  // An empty map arrives as [] from json_decode and is stored as {}.
  $sceneOverrides = null;
  if (array_key_exists('sceneOverrides', $payload)) {
    $raw = $payload['sceneOverrides'];
    if (!is_array($raw) || count($raw) > 2000) respond(400, ['error' => 'invalid_program_shape']);
    $sceneOverrides = [];
    foreach ($raw as $k => $v) {
      if (!is_string($k) || !preg_match('/^[A-Za-z0-9:_.-]{1,80}$/', $k) || !is_bool($v)) {
        respond(400, ['error' => 'invalid_program_shape']);
      }
      $sceneOverrides[$k] = $v;
    }
  }

  // The sha the client's auto-save built on (from program_read or its last
  // save) — a mismatch is 409 `stale`, and the client merges and retries.
  $baseSha = $payload['baseSha'] ?? null;
  if ($baseSha !== null && !is_string($baseSha)) {
    respond(400, ['error' => 'invalid_shape']);
  }

  $sha = update_file('data/program.json', function ($json) use ($medvirkende, $ordliste, $qrCodes, $sceneOverrides) {
    $json['medvirkende'] = $medvirkende;
    $json['ordliste'] = $ordliste;
    $json['qrCodes'] = $qrCodes;
    if ($sceneOverrides !== null) $json['sceneOverrides'] = (object) $sceneOverrides;
    return $json;
  }, 'Opdater program.json via Manus', $baseSha);
  respond(200, ['ok' => true, 'sha' => $sha]);
}

// The live file + sha behind a full-array resource, for a client that
// applies its change to the live data and saves with that sha as baseSha:
// siteSaveListResource() (Kalender, Posts, Wiki) and Koordinator's
// Masterplan/Lokalebooking merge. A fixed map, never a client-chosen path.
// This is also the only way to read posts, masterplan and fravaer at all:
// Apache refuses their files (apache-site.conf) and they aren't embedded, so
// the level here is what protects them. A missing file (lokaler.json before
// its first save) answers data: null, sha: null.
function resource_read($body, $level, $levelRank) {
  $files = [
    'calendar' => 'data/calendar.json', 'posts' => 'data/posts.json', 'wiki' => 'data/wiki.json',
    'masterplan' => 'data/masterplan.json', 'lokaler' => 'data/lokaler.json',
    'fravaer' => 'data/fravaer.json',
  ];
  $resource = $body['resource'] ?? '';
  if (!is_string($resource) || !isset($files[$resource])) respond(400, ['error' => 'unknown_resource']);
  // Every revyst sees the posts on Forside; the rest is for boss and up.
  if ($levelRank[$level] < $levelRank[$resource === 'posts' ? 'revyst' : 'boss']) {
    respond(403, ['error' => 'insufficient_level']);
  }
  [$status, $current] = github_api('GET', 'contents/' . $files[$resource]);
  if ($status === 404) respond(200, ['ok' => true, 'data' => null, 'sha' => null]);
  if ($status !== 200) {
    respond(502, ['error' => 'github_read_failed', 'file' => $files[$resource]]);
  }
  $decoded = json_decode(base64_decode($current['content']), true);
  if (!is_array($decoded)) {
    respond(500, ['error' => 'existing_file_unparseable', 'file' => $files[$resource]]);
  }
  respond(200, ['ok' => true, 'data' => $decoded, 'sha' => $current['sha']]);
}

// Optional `baseSha` on a full-array save: the sha the client built its
// list from (resource_read). A mismatch → 409 `stale` in update_file().
function payload_base_sha($payload) {
  $baseSha = $payload['baseSha'] ?? null;
  if ($baseSha !== null && !is_string($baseSha)) respond(400, ['error' => 'invalid_shape']);
  return $baseSha;
}

// The live program.json + its sha, for the Program tab's merge on a 409.
function program_read() {
  [$status, $current] = github_api('GET', 'contents/data/program.json');
  if ($status !== 200) {
    respond(502, ['error' => 'github_read_failed', 'file' => 'data/program.json']);
  }
  $decoded = json_decode(base64_decode($current['content']), true);
  if (!is_array($decoded)) {
    respond(500, ['error' => 'existing_file_unparseable', 'file' => 'data/program.json']);
  }
  respond(200, ['ok' => true, 'program' => $decoded, 'sha' => $current['sha']]);
}

// Stjerneark's auto-save: sets only the Stjerneark fields on the scenes
// named by uid (a scene saved before uids existed matches its derived
// `id:<id>` and gets that uid stored): the four 0-3 priorities, the three
// checkboxes, the comment and which pickers were added by hand, plus the two fields Øveplan reads, `priority`
// = max(Skuespil, Sang) with an unselected one as 0 (Band is Stjerneark-only) and `dansRepeat` =
// Dobbeltsegment. Mirrors manusApplyStarFields() in manus.js. Last save
// wins per scene; nothing else in scenes.json is touched, so it can't undo
// anyone's other edits. Unknown uids (a scene not saved yet) are skipped
// and returned in `missing` — those stars go with the next Gem.
function manus_set_stars($body) {
  $updates = $body['updates'] ?? null;
  if (!is_array($updates) || !$updates || count($updates) > 500) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $prioKeys = ['prioSkuespil', 'prioSang', 'dansPriority', 'prioBand'];
  $boolKeys = ['repeat', 'oevetBand', 'oevetScene'];
  $byUid = [];
  foreach ($updates as $u) {
    if (!is_array($u) || !is_string($u['uid'] ?? null) || $u['uid'] === '' || strlen($u['uid']) > 200) {
      respond(400, ['error' => 'invalid_shape']);
    }
    // A priority is 0-3, null (picker shown, nothing selected) or left
    // out (no picker on that scene).
    foreach ($prioKeys as $k) {
      if (!array_key_exists($k, $u) || $u[$k] === null) continue;
      $v = $u[$k];
      if (!is_int($v) || $v < 0 || $v > 3) respond(400, ['error' => 'invalid_shape']);
    }
    foreach ($boolKeys as $k) {
      if (!is_bool($u[$k] ?? null)) respond(400, ['error' => 'invalid_shape']);
    }
    $note = $u['stjerneNote'] ?? null;
    if (!is_string($note) || mb_strlen($note) > 2000) respond(400, ['error' => 'invalid_shape']);
    // Pickers added by hand with "+" (column keys, no repeats).
    $extra = $u['stjerneExtra'] ?? null;
    if (!is_array($extra) || count($extra) > 4 || count(array_unique($extra)) !== count($extra)) {
      respond(400, ['error' => 'invalid_shape']);
    }
    foreach ($extra as $k) {
      if (!in_array($k, $prioKeys, true)) respond(400, ['error' => 'invalid_shape']);
    }
    $byUid[$u['uid']] = $u;
  }

  $found = [];
  update_file('data/scenes.json', function ($json) use ($byUid, $prioKeys, &$found) {
    foreach (($json['acts'] ?? []) as $ai => $act) {
      foreach (($act['scenes'] ?? []) as $si => $scene) {
        $uid = (isset($scene['uid']) && is_string($scene['uid'])) ? $scene['uid'] : 'id:' . ($scene['id'] ?? '');
        if (!isset($byUid[$uid])) continue;
        $u = $byUid[$uid];
        $scene['uid'] = $uid;
        foreach ($prioKeys as $k) {
          if (array_key_exists($k, $u)) $scene[$k] = $u[$k];
          else unset($scene[$k]);
        }
        $scene['priority'] = max((int) ($u['prioSkuespil'] ?? 0), (int) ($u['prioSang'] ?? 0));
        $scene['repeat'] = $u['repeat'];
        if ($u['repeat']) $scene['dansRepeat'] = true;
        else unset($scene['dansRepeat']);
        foreach (['oevetBand', 'oevetScene'] as $k) {
          if ($u[$k]) $scene[$k] = true;
          else unset($scene[$k]);
        }
        if ($u['stjerneNote'] !== '') $scene['stjerneNote'] = $u['stjerneNote'];
        else unset($scene['stjerneNote']);
        if ($u['stjerneExtra']) $scene['stjerneExtra'] = array_values($u['stjerneExtra']);
        else unset($scene['stjerneExtra']);
        $json['acts'][$ai]['scenes'][$si] = $scene;
        $found[$uid] = true;
      }
    }
    return $json;
  }, 'Opdater stjerneark via Manus');
  respond(200, ['ok' => true, 'missing' => array_values(array_diff(array_keys($byUid), array_keys($found)))]);
}

// Manus's Cast list (Rollefordeling): sets one data/cast.json entry's
// `placeholder` flag by exact name ("Revyst" unticked = true — a stand-in
// like "Skuespiller" that gets no personal manuscript and is ignored by
// Øveplan). Renames ride with Manus's Gem, and names no scene uses drop out
// on every Gem, so nothing else is edited here. Returns the new roster so
// the page can refresh its shadow.
function manus_set_cast($body) {
  $name = $body['name'] ?? null;
  $placeholder = $body['placeholder'] ?? null;
  if (!is_string($name) || $name === '' || strlen($name) > 200 || !is_bool($placeholder)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $cast = [];
  update_file('data/cast.json', function ($json) use ($name, $placeholder, &$cast) {
    $list = is_array($json['cast'] ?? null) ? $json['cast'] : [];
    $found = false;
    foreach ($list as $i => $c) {
      if (is_array($c) && ($c['name'] ?? null) === $name) {
        $list[$i]['placeholder'] = $placeholder;
        $found = true;
      }
    }
    if (!$found) {
      respond(404, ['error' => 'not_found']);
    }
    $json['cast'] = $list;
    $cast = $list;
    return $json;
  }, 'Opdater revyst-markering i cast.json via Manus');
  respond(200, ['ok' => true, 'cast' => $cast]);
}

// Manus's Cast list: who the Sangboss is (`name`, '' = nobody). The
// Sangboss is usually in no scene, so the name gets its own data/cast.json
// entry flagged `sangboss: true`, which Manus's Gem keeps (manusMergeCastRoster)
// and which puts them in Fravær and Øveplan like anyone else. At most one
// entry carries the flag; the previous one is dropped when no scene uses it.
function manus_set_sangboss($body) {
  $name = $body['name'] ?? null;
  if (!is_string($name)) respond(400, ['error' => 'invalid_shape']);
  $name = trim(preg_replace('/\s+/u', ' ', $name));
  if (mb_strlen($name) > 100 || preg_match('/[\[\]]/', $name)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $used = [];
  [$status, $current] = github_api('GET', 'contents/data/scenes.json');
  if ($status === 200) {
    $scenes = json_decode(base64_decode($current['content']), true);
    foreach ((is_array($scenes['acts'] ?? null) ? $scenes['acts'] : []) as $act) {
      foreach ((is_array($act['scenes'] ?? null) ? $act['scenes'] : []) as $scene) {
        foreach ((is_array($scene['cast'] ?? null) ? $scene['cast'] : []) as $c) {
          if (is_array($c) && is_string($c['name'] ?? null)) $used[$c['name']] = true;
        }
      }
    }
  } else {
    respond(502, ['error' => 'github_read_failed', 'file' => 'data/scenes.json', 'status' => $status]);
  }
  $cast = [];
  update_file('data/cast.json', function ($json) use ($name, $used, &$cast) {
    $list = [];
    $found = false;
    foreach ((is_array($json['cast'] ?? null) ? $json['cast'] : []) as $c) {
      if (!is_array($c)) continue;
      $entryName = $c['name'] ?? null;
      if ($name !== '' && $entryName === $name) {
        $c['sangboss'] = true;
        $found = true;
      } else if (!empty($c['sangboss'])) {
        if (!isset($used[$entryName])) continue;
        unset($c['sangboss']);
      }
      $list[] = $c;
    }
    if ($name !== '' && !$found) $list[] = ['name' => $name, 'sangboss' => true];
    foreach ($list as $i => $c) $list[$i]['index'] = $i;
    $json['cast'] = $list;
    $cast = $list;
    return $json;
  }, 'Opdater sangboss i cast.json via Manus');
  respond(200, ['ok' => true, 'cast' => $cast]);
}

// Admin-only (Koordinator page is admin-gated, same rank as archive/config):
// full-array replace of every Masterplan checklist "plan" (one per
// production year, e.g. "MatRevy 2026" — js/koordinator.js's own
// masterplanViewId/plan picker lets the admin switch which one is being
// viewed/edited, mirroring Arkiv's year picker in spirit). Each plan has a
// fixed set of 5 tabs (Blok 4 / August / Blok 1 / Revyen / Efter revyen,
// keyed by js/koordinator.js's own KOORD_MP_TABS list), each an ordered
// flat list of rows mixing two kinds: a "group" divider (just a title, may
// be empty — mirrors the source spreadsheet's blank/labelled blue section
// rows) and a "task" (Emne/To do/Beskrivelse/two freeform Ansvar fields/a
// Status enum). The two Ansvar columns ("Ansvarlig sidste revy"/
// "Ansvarlig") are fixed UI labels, not per-plan data — js/koordinator.js's
// "+ Tilføj" copies a new plan forward from the previous one, shifting each
// task's ansvarB into ansvarA and clearing ansvarB/status for the new cycle.
define('MASTERPLAN_TAB_KEYS', ['blok4', 'august', 'blok1', 'revyen', 'efterrevyen']);
define('MASTERPLAN_STATUSES', ['', 'mangler', 'igang', 'faerdig']);

function save_masterplan($payload) {
  $plans = $payload['plans'] ?? null;
  if (!is_array($plans)) {
    respond(400, ['error' => 'invalid_masterplan_shape']);
  }

  $seenPlanId = [];
  foreach ($plans as $plan) {
    if (!is_array($plan)
        || !isset($plan['id'], $plan['year'], $plan['label'], $plan['tabs'])
        || !is_string($plan['id']) || !preg_match('#^[A-Za-z0-9_-]+$#', $plan['id'])
        || isset($seenPlanId[$plan['id']])
        || !is_int($plan['year']) || $plan['year'] < 1900 || $plan['year'] > 2100
        || !is_string($plan['label']) || trim($plan['label']) === '' || mb_strlen($plan['label']) > 100) {
      respond(400, ['error' => 'invalid_masterplan_shape']);
    }
    $seenPlanId[$plan['id']] = true;

    $tabs = $plan['tabs'];
    if (!is_array($tabs) || array_keys($tabs) !== MASTERPLAN_TAB_KEYS) {
      respond(400, ['error' => 'invalid_masterplan_shape']);
    }

    // Row ids only need to be unique within their own plan — the client
    // never needs to address a row across plans.
    $seenRowId = [];
    foreach ($tabs as $rows) {
      if (!is_array($rows)) {
        respond(400, ['error' => 'invalid_masterplan_shape']);
      }
      foreach ($rows as $r) {
        if (!is_array($r)
            || !isset($r['id'], $r['type'])
            || !is_string($r['id']) || $r['id'] === ''
            || isset($seenRowId[$r['id']])
            || !is_string($r['type']) || !in_array($r['type'], ['group', 'task'], true)) {
          respond(400, ['error' => 'invalid_masterplan_shape']);
        }
        $seenRowId[$r['id']] = true;

        if ($r['type'] === 'group') {
          if (!isset($r['title']) || !is_string($r['title']) || mb_strlen($r['title']) > 200) {
            respond(400, ['error' => 'invalid_masterplan_shape']);
          }
          continue;
        }

        // 'task'
        if (!isset($r['emne'], $r['todo'], $r['beskrivelse'], $r['ansvarA'], $r['ansvarB'], $r['status'])
            || !is_string($r['emne']) || mb_strlen($r['emne']) > 200
            || !is_string($r['todo']) || mb_strlen($r['todo']) > 200
            || !is_string($r['beskrivelse']) || mb_strlen($r['beskrivelse']) > 2000
            || !is_string($r['ansvarA']) || mb_strlen($r['ansvarA']) > 100
            || !is_string($r['ansvarB']) || mb_strlen($r['ansvarB']) > 100
            || !is_string($r['status']) || !in_array($r['status'], MASTERPLAN_STATUSES, true)) {
          respond(400, ['error' => 'invalid_masterplan_shape']);
        }
      }
    }
  }

  $sha = update_file('data/masterplan.json', function ($json) use ($plans) {
    $json['plans'] = $plans;
    return $json;
  }, 'Opdater masterplan.json via Koordinator', payload_base_sha($payload));
  respond(200, ['ok' => true, 'sha' => $sha]);
}

// Koordinator's Lokaler & Fravær tab: the room-booking grid. Rooms are
// rows; bookings are free text keyed by room id and ISO date (not by
// calendar event, so moving a Kalender event never orphans a cell, and
// rooms carry over from year to year). `other` is the free-form list of
// one-off bookings under the grid. Signed PDFs live in the private
// LOKALER_DATA_DIR instead (lokaler_* actions above).
// `folder` (optional): a revy filed by Afslut revyen (lokaler_archive), whose
// sheet lives under `years.<folder>`; without it the current sheet at the
// top level is saved. Only a year that was filed can be saved, so a bad
// folder never creates one.
function save_lokaler($payload) {
  $folder = $payload['folder'] ?? '';
  if (!is_string($folder) || ($folder !== '' && !preg_match('/^[A-Za-z0-9_-]{1,100}$/', $folder))) {
    respond(400, ['error' => 'invalid_lokaler_shape']);
  }
  $rooms = $payload['rooms'] ?? null;
  $bookings = $payload['bookings'] ?? [];
  $other = $payload['other'] ?? null;
  if (!is_array($rooms) || count($rooms) > 100 || !is_array($bookings)
      || !is_array($other) || count($other) > 100) {
    respond(400, ['error' => 'invalid_lokaler_shape']);
  }

  $roomIds = [];
  $cleanRooms = [];
  foreach ($rooms as $r) {
    if (!is_array($r) || !isset($r['id'], $r['name'])
        || !is_string($r['id']) || !preg_match('#^[A-Za-z0-9_-]{1,60}$#', $r['id'])
        || isset($roomIds[$r['id']])
        || !is_string($r['name']) || mb_strlen($r['name']) > 100) {
      respond(400, ['error' => 'invalid_lokaler_shape']);
    }
    $roomIds[$r['id']] = true;
    $cleanRooms[] = ['id' => $r['id'], 'name' => $r['name']];
  }

  $cleanBookings = [];
  foreach ($bookings as $roomId => $byDate) {
    if (!is_string($roomId) || !isset($roomIds[$roomId]) || !is_array($byDate) || count($byDate) > 400) {
      respond(400, ['error' => 'invalid_lokaler_shape']);
    }
    $cells = [];
    foreach ($byDate as $date => $value) {
      if (!is_string($date) || !preg_match('#^\d{4}-\d{2}-\d{2}$#', $date)
          || !is_string($value) || mb_strlen($value) > 200) {
        respond(400, ['error' => 'invalid_lokaler_shape']);
      }
      if (trim($value) !== '') $cells[$date] = $value;
    }
    if ($cells) $cleanBookings[$roomId] = (object) $cells;
  }

  // Optional admin-chosen window for importing days from Kalender
  // (absent/null = the client's current half-year).
  $range = $payload['range'] ?? null;
  $cleanRange = null;
  if ($range !== null) {
    if (!is_array($range) || !isset($range['start'], $range['end'])
        || !is_string($range['start']) || !preg_match('#^\d{4}-\d{2}-\d{2}$#', $range['start'])
        || !is_string($range['end']) || !preg_match('#^\d{4}-\d{2}-\d{2}$#', $range['end'])
        || $range['start'] > $range['end']) {
      respond(400, ['error' => 'invalid_lokaler_shape']);
    }
    $cleanRange = ['start' => $range['start'], 'end' => $range['end']];
  }

  $otherIds = [];
  $cleanOther = [];
  foreach ($other as $o) {
    if (!is_array($o) || !isset($o['id'], $o['event'], $o['booking'])
        || !is_string($o['id']) || !preg_match('#^[A-Za-z0-9_-]{1,60}$#', $o['id'])
        || isset($otherIds[$o['id']])
        || !is_string($o['event']) || mb_strlen($o['event']) > 200
        || !is_string($o['booking']) || mb_strlen($o['booking']) > 200) {
      respond(400, ['error' => 'invalid_lokaler_shape']);
    }
    $otherIds[$o['id']] = true;
    $cleanOther[] = ['id' => $o['id'], 'event' => $o['event'], 'booking' => $o['booking']];
  }

  // lokaler.json is newer than most servers' data folders, and update_file()
  // never creates a file — so the first save creates an empty one (a PUT
  // without sha creates; a concurrent creator just makes it exist already).
  [$getStatus] = github_api('GET', 'contents/data/lokaler.json');
  if ($getStatus === 404) {
    github_api('PUT', 'contents/data/lokaler.json', [
      'message' => 'Opret lokaler.json via Koordinator',
      'content' => base64_encode(json_encode(['rooms' => [], 'bookings' => (object) [], 'other' => []], JSON_PRETTY_PRINT) . "\n"),
    ]);
  }

  $sha = update_file('data/lokaler.json', function ($json) use ($folder, $cleanRooms, $cleanBookings, $cleanOther, $cleanRange) {
    $sheet = ['rooms' => $cleanRooms, 'bookings' => (object) $cleanBookings, 'other' => $cleanOther];
    if ($cleanRange) $sheet['range'] = $cleanRange;
    if ($folder !== '') {
      if (!is_array($json['years'] ?? null) || !isset($json['years'][$folder])) {
        respond(404, ['error' => 'unknown_year']);
      }
      $json['years'][$folder] = $sheet;
      return $json;
    }
    $json['rooms'] = $sheet['rooms'];
    $json['bookings'] = $sheet['bookings'];
    $json['other'] = $sheet['other'];
    if ($cleanRange) $json['range'] = $cleanRange;
    else unset($json['range']);
    return $json;
  }, 'Opdater lokaler.json via Koordinator', payload_base_sha($payload));
  respond(200, ['ok' => true, 'sha' => $sha]);
}

// ── Fravær (Koordinator's absence sheet, data/fravaer.json) ──
//   {rows: [{id, name, days: {YYYY-MM-DD: text},
//            sources?: [{formId, responseId, name}],
//            parts?: [row, row]}],   // a combined row's two originals
//    connection: null | {formId, formTitle, navnFieldId,
//                         dayFields: {fieldId: YYYY-MM-DD}, importedIds: [responseId]}}
// Rows are people, cells free text ("14:00 - 16:00") keyed by date, like
// Lokalebooking's bookings; the day columns come from Kalender client-side.
// Never public: read with resource_read at boss level (Koordinator, and
// Øveplan's Fravær button, which matches `name` to the cast).
// A connected form's answers are imported once each (importedIds): the
// typed name (kept as sources[].name) is matched to the cast roster, and a
// person's later answers merge into their existing row, never touching it
// otherwise, so the koordinatorer's edits and deletions stick. Older rows
// carry a single `source` {formId, responseId} instead (read as one
// source). `connection` is server-owned: save_fravaer keeps the live one
// whatever the client sends.

function fravaer_default_doc() {
  return ['rows' => [], 'connection' => null];
}

function fravaer_row_id() {
  return 'f' . bin2hex(random_bytes(6));
}

// Read-modify-write of fravaer.json that never respond()s, so it is safe
// inside forms_submit (a failed import must not fail the submit). Creates
// the file if missing. $mutate returns the new doc, or null for no change.
// Returns ['ok' => bool, 'doc' => …, 'sha' => …].
function fravaer_write($mutate, $message) {
  for ($attempt = 0; $attempt < 3; $attempt++) {
    [$status, $current] = github_api('GET', 'contents/data/fravaer.json');
    if ($status === 404) {
      $doc = fravaer_default_doc();
      $sha = null;
    } elseif ($status === 200) {
      $doc = json_decode(base64_decode($current['content']), true);
      if (!is_array($doc)) return ['ok' => false];
      $sha = $current['sha'];
    } else {
      return ['ok' => false];
    }
    $next = $mutate($doc);
    if ($next === null) return ['ok' => true, 'doc' => $doc, 'sha' => $sha];
    $put = [
      'message' => $message,
      'content' => base64_encode(json_encode($next, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n"),
    ];
    if ($sha !== null) $put['sha'] = $sha;
    [$putStatus, $putResult] = github_api('PUT', 'contents/data/fravaer.json', $put);
    if ($putStatus === 409) continue; // written in between — re-read and redo
    if ($putStatus < 200 || $putStatus >= 300) return ['ok' => false];
    return ['ok' => true, 'doc' => $next, 'sha' => $putResult['content']['sha'] ?? null];
  }
  return ['ok' => false];
}

// The cast roster's real people (data/cast.json minus stand-ins like
// "Skuespiller 2"), the names Øveplan matches Fravær rows against.
function fravaer_cast_names() {
  [$status, $current] = github_api('GET', 'contents/data/cast.json');
  if ($status !== 200) return [];
  $json = json_decode(base64_decode($current['content']), true);
  $names = [];
  foreach ((is_array($json['cast'] ?? null) ? $json['cast'] : []) as $c) {
    if (!is_array($c) || !is_string($c['name'] ?? null) || trim($c['name']) === '') continue;
    // Port of castIsPlaceholder() (js/koordinator.js, js/manus.js, …).
    $placeholder = is_bool($c['placeholder'] ?? null) ? $c['placeholder']
      : (bool) preg_match('/^(skuespiller|danser|sanger|rapper|revyst|statist|statister|ninja|kor|korsanger|tba|nn|\?+)(\s*\d+)?$/iu', trim($c['name']));
    if (!$placeholder) $names[] = $c['name'];
  }
  return $names;
}

// "Carl Jarner" → ['carl', 'jarner']: lowercase, common accents dropped
// (æ/ø/å kept), dots/commas as spaces. Port of koordFraNameTokens().
function fravaer_name_tokens($name) {
  $s = mb_strtolower(trim((string) $name));
  $s = strtr($s, [
    'é' => 'e', 'è' => 'e', 'ê' => 'e', 'ë' => 'e', 'á' => 'a', 'à' => 'a', 'â' => 'a', 'ä' => 'a',
    'í' => 'i', 'ì' => 'i', 'î' => 'i', 'ï' => 'i', 'ó' => 'o', 'ò' => 'o', 'ô' => 'o', 'ö' => 'o',
    'ú' => 'u', 'ù' => 'u', 'û' => 'u', 'ü' => 'u', 'ñ' => 'n', 'ç' => 'c',
  ]);
  $s = preg_replace('/[.,]/u', ' ', $s);
  return preg_split('/\s+/u', trim($s), -1, PREG_SPLIT_NO_EMPTY);
}

// The cast name a typed form name surely belongs to, or null. The roster
// holds first names, sometimes with a last-name initial ("Carl J"): an
// exact match of first and last name wins, else every cast name with the same first name whose
// later parts fit the typed later parts ("J" = a later word starting with
// J) is a candidate, and only a single candidate counts. Any doubt → null.
// Port of koordFraMatchCast().
function fravaer_match_cast($typed, $castNames) {
  $t = fravaer_name_tokens($typed);
  if (!$t) return null;
  // An exact match only settles it with more than a first name typed
  // ("Anna" could still be "Anna B").
  $key = implode(' ', $t);
  if (count($t) > 1) {
    foreach ($castNames as $name) {
      if (implode(' ', fravaer_name_tokens($name)) === $key) return $name;
    }
  }
  $rest = array_slice($t, 1);
  $candidates = [];
  foreach ($castNames as $name) {
    $c = fravaer_name_tokens($name);
    if (!$c || $c[0] !== $t[0]) continue;
    $fits = true;
    foreach (array_slice($c, 1) as $part) {
      if (!$rest) continue; // only a first name typed: anything fits
      $ok = false;
      foreach ($rest as $word) {
        if (mb_strlen($part) === 1 ? mb_substr($word, 0, 1) === $part : $word === $part) { $ok = true; break; }
      }
      if (!$ok) { $fits = false; break; }
    }
    if ($fits) $candidates[] = $name;
  }
  return count($candidates) === 1 ? $candidates[0] : null;
}

// A form answer's time as the sheet writes it: a range ("10-18", "kl.
// 9.30 til 1600") → "10:00 - 18:00", "fra/efter/til/indtil 15" → "fra
// 15:00". Anything else (plain text, a range ending before it starts) is
// returned unchanged. Øveplan's schedParseAbsenceText() reads both forms.
function fravaer_format_time($text) {
  $t = trim((string) $text);
  $clock = '(?:kl\.?\s*)?(\d{1,2})(?:[:.]?(\d{2}))?';
  $fmt = function ($h, $m) {
    $h = (int) $h;
    $m = (int) ($m === null || $m === '' ? 0 : $m);
    if ($h > 24 || $m > 59 || ($h === 24 && $m > 0)) return null;
    return [sprintf('%02d:%02d', $h, $m), $h * 60 + $m];
  };
  if (preg_match('/^(?:fra\s+)?' . $clock . '\s*(?:-|–|—|til)\s*' . $clock . '$/iu', $t, $m)) {
    $from = $fmt($m[1], $m[2] ?? null);
    $to = $fmt($m[3], $m[4] ?? null);
    if ($from && $to && $from[1] < $to[1]) return $from[0] . ' - ' . $to[0];
    return $text;
  }
  if (preg_match('/^(fra|efter|til|indtil)\s+' . $clock . '$/iu', $t, $m)) {
    $at = $fmt($m[2], $m[3] ?? null);
    if ($at) return mb_strtolower($m[1]) . ' ' . $at[0];
  }
  return $text;
}

// A row's form answers: `sources`, or a legacy single `source` (whose
// typed name was the row's name).
function fravaer_row_sources($row) {
  if (is_array($row['sources'] ?? null)) return array_values($row['sources']);
  if (is_array($row['source'] ?? null)) {
    return [array_merge($row['source'], ['name' => (string) ($row['name'] ?? '')])];
  }
  return [];
}

// Imports every connected-form answer not imported before. One row per
// person: the typed name is matched to the cast roster (fravaer_match_cast)
// and an answer for someone who already has a row is merged into it (a
// filled-in day overwrites — the latest answer wins — an empty one keeps
// the old value). Returns the new doc, or null when there is nothing new.
function fravaer_import_responses($doc) {
  $conn = $doc['connection'] ?? null;
  if (!is_array($conn) || !forms_valid_id($conn['formId'] ?? '')) return null;
  $formId = $conn['formId'];
  $responsesDoc = forms_load(forms_form_dir($formId) . '/responses.json', ['responses' => []]);
  $responses = is_array($responsesDoc['responses'] ?? null) ? $responsesDoc['responses'] : [];
  $importedIds = is_array($conn['importedIds'] ?? null) ? array_values($conn['importedIds']) : [];
  $seen = [];
  foreach ($importedIds as $rid) $seen['r' . $rid] = true;
  // An object when set by fravaer_save_connection in this request, an
  // array once read back from disk.
  $dayFields = $conn['dayFields'] ?? [];
  if (is_object($dayFields)) $dayFields = (array) $dayFields;
  if (!is_array($dayFields)) $dayFields = [];
  $navnFieldId = (string) ($conn['navnFieldId'] ?? '');
  if (!is_array($doc['rows'] ?? null)) $doc['rows'] = [];
  $castNames = null; // read on the first new answer

  $changed = false;
  foreach ($responses as $resp) {
    $rid = $resp['id'] ?? null;
    if (!is_string($rid) || $rid === '' || isset($seen['r' . $rid])) continue;
    $seen['r' . $rid] = true;
    $importedIds[] = $rid;
    $changed = true;
    $answers = is_array($resp['answers'] ?? null) ? $resp['answers'] : [];
    $name = mb_substr(trim(faelles_forms_answer_to_text($answers[$navnFieldId] ?? null)), 0, 100);
    if ($name === '') continue; // nothing to show, but don't look at it again
    $days = [];
    foreach ($dayFields as $fieldId => $date) {
      if (!is_string($date) || !preg_match('#^\d{4}-\d{2}-\d{2}$#', $date)) continue;
      $text = mb_substr(fravaer_format_time(faelles_forms_answer_to_text($answers[(string) $fieldId] ?? null)), 0, 200);
      if ($text === '') continue;
      // Two fields mapped to the same day: keep both answers.
      $days[$date] = isset($days[$date]) ? mb_substr($days[$date] . ', ' . $text, 0, 200) : $text;
    }
    if ($castNames === null) $castNames = fravaer_cast_names();
    $match = fravaer_match_cast($name, $castNames);
    $target = mb_strtolower($match ?? $name);
    $typedKey = mb_strtolower($name);
    $source = ['formId' => $formId, 'responseId' => $rid, 'name' => $name];
    $found = null;
    foreach ($doc['rows'] as $i => $row) {
      if (!is_array($row)) continue;
      if (mb_strtolower(trim((string) ($row['name'] ?? ''))) === $target) { $found = $i; break; }
      if ($match === null) {
        foreach (fravaer_row_sources($row) as $s) {
          if (mb_strtolower(trim((string) ($s['name'] ?? ''))) === $typedKey) { $found = $i; break 2; }
        }
      }
    }
    if ($found === null) {
      $doc['rows'][] = [
        'id' => fravaer_row_id(),
        'name' => $match ?? $name,
        'days' => (object) $days,
        'sources' => [$source],
      ];
      continue;
    }
    $row = $doc['rows'][$found];
    $oldDays = $row['days'] ?? [];
    $merged = is_array($oldDays) ? $oldDays : (array) $oldDays;
    foreach ($days as $date => $text) $merged[$date] = $text;
    $sources = fravaer_row_sources($row);
    $already = false; // a reimport of an answer already in the row
    foreach ($sources as $s) if (($s['responseId'] ?? null) === $rid) $already = true;
    unset($row['source']);
    if (!$already) {
      // Keep both as they were, so Koordinator can take the answer out
      // again (koordFraExtract), like the page's own combining.
      $before = $row;
      $before['days'] = (object) (is_array($oldDays) ? $oldDays : (array) $oldDays);
      if ($sources) $before['sources'] = $sources;
      $row['parts'] = [$before, [
        'id' => fravaer_row_id(),
        'name' => $name,
        'days' => (object) $days,
        'sources' => [$source],
      ]];
      $sources[] = $source;
    }
    $row['days'] = (object) $merged;
    $row['sources'] = array_slice($sources, -50);
    $doc['rows'][$found] = $row;
  }
  if (!$changed) return null;
  $conn['dayFields'] = (object) $dayFields;
  $conn['importedIds'] = $importedIds;
  $doc['connection'] = $conn;
  return $doc;
}

// Called by forms_submit after storing an answer: imports it when $formId
// is the form the Fravær sheet is connected to. Cheap read otherwise.
function fravaer_maybe_import($formId) {
  [$status, $current] = github_api('GET', 'contents/data/fravaer.json');
  if ($status !== 200) return;
  $doc = json_decode(base64_decode($current['content']), true);
  if (!is_array($doc) || !is_array($doc['connection'] ?? null) || ($doc['connection']['formId'] ?? null) !== $formId) return;
  fravaer_write('fravaer_import_responses', 'Importér fravær fra formular');
}

// Admin: connect a form (and import its answers right away) or, with
// formId: null, disconnect (imported rows stay). Reconnecting to the same
// form keeps the list of imported answers, so nothing comes in twice —
// unless `reimport: true`, which imports every answer again.
function fravaer_save_connection($body) {
  $formId = array_key_exists('formId', $body) ? $body['formId'] : null;
  // Fravær belongs to one revy: Afslut empties it, and it can only be
  // connected again once Start ny revy has set a new production folder.
  if ($formId !== null && manus_current_production_folder() === null) {
    respond(409, ['error' => 'no_production']);
  }
  if ($formId === null) {
    $result = fravaer_write(function ($doc) {
      $doc['connection'] = null;
      return $doc;
    }, 'Afbryd fravær-formular via Koordinator');
  } else {
    $navnFieldId = $body['navnFieldId'] ?? '';
    $dayFieldsIn = $body['dayFields'] ?? [];
    $formTitle = $body['formTitle'] ?? '';
    $reimport = ($body['reimport'] ?? false) === true;
    if (!forms_valid_id($formId) || !is_string($navnFieldId) || $navnFieldId === '' || mb_strlen($navnFieldId) > 80
        || !is_array($dayFieldsIn) || count($dayFieldsIn) > 200 || !is_string($formTitle)) {
      respond(400, ['error' => 'invalid_shape']);
    }
    $dayFields = [];
    foreach ($dayFieldsIn as $fieldId => $date) {
      $fieldId = (string) $fieldId;
      if ($fieldId === '' || mb_strlen($fieldId) > 80 || $fieldId === $navnFieldId
          || !is_string($date) || !preg_match('#^\d{4}-\d{2}-\d{2}$#', $date)) {
        respond(400, ['error' => 'invalid_shape']);
      }
      $dayFields[$fieldId] = $date;
    }
    if (!is_file(forms_form_dir($formId) . '/definition.json')) respond(404, ['error' => 'not_found']);
    $result = fravaer_write(function ($doc) use ($formId, $navnFieldId, $dayFields, $formTitle, $reimport) {
      $old = $doc['connection'] ?? null;
      $keep = !$reimport && is_array($old) && ($old['formId'] ?? null) === $formId && is_array($old['importedIds'] ?? null);
      $doc['connection'] = [
        'formId' => $formId,
        'formTitle' => mb_substr(trim($formTitle), 0, 200),
        'navnFieldId' => $navnFieldId,
        'dayFields' => (object) $dayFields,
        'importedIds' => $keep ? array_values($old['importedIds']) : [],
      ];
      return fravaer_import_responses($doc) ?? $doc;
    }, 'Forbind fravær-formular via Koordinator');
  }
  if (!$result['ok']) respond(502, ['error' => 'github_write_failed', 'file' => 'data/fravaer.json']);
  respond(200, ['ok' => true, 'data' => $result['doc'], 'sha' => $result['sha']]);
}

// Koordinator's Afslut revyen: the sheet starts over empty and
// disconnected (nothing of it is kept). Idempotent.
function fravaer_reset() {
  $result = fravaer_write(function ($doc) {
    return fravaer_default_doc();
  }, 'Nulstil fravær via Koordinator (Afslut revyen)');
  if (!$result['ok']) respond(502, ['error' => 'github_write_failed', 'file' => 'data/fravaer.json']);
  respond(200, ['ok' => true, 'data' => $result['doc'], 'sha' => $result['sha']]);
}

// One saved row, cleaned, or null when it's malformed. `parts` (the two
// rows a combined row was made of, kept so they can be taken apart) are rows themselves,
// checked the same way; $budget caps how many rows that may add up to.
function fravaer_clean_row($r, $depth, &$budget) {
  if (--$budget < 0 || $depth > 60) return null;
  if (!is_array($r) || !isset($r['id'], $r['name'])
      || !is_string($r['id']) || !preg_match('#^[A-Za-z0-9_-]{1,60}$#', $r['id'])
      || !is_string($r['name']) || mb_strlen($r['name']) > 100) {
    return null;
  }
  $days = $r['days'] ?? [];
  if (!is_array($days) || count($days) > 400) return null;
  $cells = [];
  foreach ($days as $date => $value) {
    if (!is_string($date) || !preg_match('#^\d{4}-\d{2}-\d{2}$#', $date)
        || !is_string($value) || mb_strlen($value) > 200) {
      return null;
    }
    if (trim($value) !== '') $cells[$date] = $value;
  }
  $row = ['id' => $r['id'], 'name' => $r['name'], 'days' => (object) $cells];
  if (($r['sources'] ?? null) !== null && !is_array($r['sources'])) return null;
  if (($r['source'] ?? null) !== null && !is_array($r['source'])) return null;
  $sources = fravaer_row_sources($r);
  if (count($sources) > 50) return null;
  $cleanSources = [];
  foreach ($sources as $source) {
    if (!is_array($source) || !forms_valid_id($source['formId'] ?? '')
        || !is_string($source['responseId'] ?? null) || !preg_match('#^[A-Za-z0-9_-]{1,80}$#', $source['responseId'])
        || !is_string($source['name'] ?? '') || mb_strlen($source['name'] ?? '') > 100) {
      return null;
    }
    $cleanSources[] = ['formId' => $source['formId'], 'responseId' => $source['responseId'], 'name' => (string) ($source['name'] ?? '')];
  }
  if ($cleanSources) $row['sources'] = $cleanSources;
  $parts = $r['parts'] ?? null;
  if ($parts !== null) {
    if (!is_array($parts) || count($parts) !== 2 || !array_is_list($parts)) return null;
    $cleanParts = [];
    foreach ($parts as $part) {
      $clean = fravaer_clean_row($part, $depth + 1, $budget);
      if ($clean === null) return null;
      $cleanParts[] = $clean;
    }
    $row['parts'] = $cleanParts;
  }
  return $row;
}

// Admin full save of the sheet's rows (Koordinator's auto-saved draft,
// merged client-side; optional baseSha → 409 stale). `connection` is kept.
function save_fravaer($payload) {
  $rows = $payload['rows'] ?? null;
  if (!is_array($rows) || count($rows) > 500) respond(400, ['error' => 'invalid_fravaer_shape']);
  // Closed between Afslut revyen and Start ny revy, so a tab left open
  // can't write last year's rows back into the emptied sheet.
  if (manus_current_production_folder() === null) respond(409, ['error' => 'no_production']);
  $ids = [];
  $cleanRows = [];
  $budget = 20000; // rows incl. every nested part
  foreach ($rows as $r) {
    $row = fravaer_clean_row($r, 0, $budget);
    if ($row === null || isset($ids[$row['id']])) respond(400, ['error' => 'invalid_fravaer_shape']);
    $ids[$row['id']] = true;
    $cleanRows[] = $row;
  }

  // update_file() never creates a file — the first save creates it.
  [$getStatus] = github_api('GET', 'contents/data/fravaer.json');
  if ($getStatus === 404) {
    github_api('PUT', 'contents/data/fravaer.json', [
      'message' => 'Opret fravaer.json via Koordinator',
      'content' => base64_encode(json_encode(fravaer_default_doc(), JSON_PRETTY_PRINT) . "\n"),
    ]);
  }

  $sha = update_file('data/fravaer.json', function ($json) use ($cleanRows) {
    $json['rows'] = $cleanRows;
    if (!array_key_exists('connection', $json)) $json['connection'] = null;
    return $json;
  }, 'Opdater fravaer.json via Koordinator', payload_base_sha($payload));
  respond(200, ['ok' => true, 'sha' => $sha]);
}

// Admin-only Gantt chart of the revy period, shown below Kalender's own
// calendar (js/calendar.js's renderGantt). One chart total — `year` picks
// which September–November window is drawn; each row is an admin-named
// section holding any number of date-range bars. Bars keep full ISO dates
// (a bar outside the window simply isn't drawn), so the window check is
// deliberately not enforced here.
function save_gantt($payload) {
  $year = $payload['year'] ?? null;
  $rows = $payload['rows'] ?? null;
  if (!is_int($year) || $year < 1900 || $year > 2100 || !is_array($rows)) {
    respond(400, ['error' => 'invalid_gantt_shape']);
  }

  $seenRowId = [];
  $seenBarId = [];
  foreach ($rows as $row) {
    if (!is_array($row)
        || !isset($row['id'], $row['title'], $row['bars'])
        || !is_string($row['id']) || !preg_match('#^[A-Za-z0-9_-]+$#', $row['id'])
        || isset($seenRowId[$row['id']])
        || !is_string($row['title']) || trim($row['title']) === '' || mb_strlen($row['title']) > 200
        || !is_array($row['bars'])) {
      respond(400, ['error' => 'invalid_gantt_shape']);
    }
    $seenRowId[$row['id']] = true;

    foreach ($row['bars'] as $bar) {
      if (!is_array($bar)
          || !isset($bar['id'], $bar['start'], $bar['end'], $bar['label'])
          || !is_string($bar['id']) || !preg_match('#^[A-Za-z0-9_-]+$#', $bar['id'])
          || isset($seenBarId[$bar['id']])
          || !is_string($bar['start']) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $bar['start'])
          || !is_string($bar['end']) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $bar['end'])
          || $bar['end'] < $bar['start']
          || !is_string($bar['label']) || mb_strlen($bar['label']) > 200
          // Optional — a bar saved without one falls back to its row's colour.
          || (isset($bar['color']) && !in_array($bar['color'], ['green', 'blue', 'yellow', 'purple', 'red', 'teal'], true))) {
        respond(400, ['error' => 'invalid_gantt_shape']);
      }
      $seenBarId[$bar['id']] = true;
    }
  }

  update_file('data/gantt.json', function ($json) use ($year, $rows) {
    $json['year'] = $year;
    $json['rows'] = $rows;
    return $json;
  }, 'Opdater gantt.json via kalenderen');
}

// Admin-only "Revyugen" week schedule, shown below the Gantt chart on
// Kalender (js/calendar.js's renderRevyugen). The days `startDate`–`endDate`
// (at most 31, REVYUGEN_MAX_DAYS client-side), drawn between `startHour`
// and `endHour`; each block is one
// timed entry on one day. "24:00" is allowed as an end time (midnight at the
// end of that day). Like save_gantt, a block's date isn't required to fall
// inside the window — it simply isn't drawn if it doesn't.
function save_revyugen($payload) {
  $startDate = $payload['startDate'] ?? null;
  $endDate = $payload['endDate'] ?? null;
  $startHour = $payload['startHour'] ?? null;
  $endHour = $payload['endHour'] ?? null;
  $blocks = $payload['blocks'] ?? null;
  if (!is_string($startDate) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $startDate)
      || !is_string($endDate) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $endDate)
      || $endDate < $startDate
      || (strtotime($endDate) - strtotime($startDate)) / 86400 > 30
      || !is_int($startHour) || !is_int($endHour)
      || $startHour < 0 || $endHour > 24 || $startHour >= $endHour
      || !is_array($blocks)) {
    respond(400, ['error' => 'invalid_revyugen_shape']);
  }

  $timeRe = '/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/';
  $seenId = [];
  foreach ($blocks as $block) {
    if (!is_array($block)
        || !isset($block['id'], $block['date'], $block['start'], $block['end'], $block['title'], $block['text'], $block['category'])
        || !is_string($block['id']) || !preg_match('#^[A-Za-z0-9_-]+$#', $block['id'])
        || isset($seenId[$block['id']])
        || !is_string($block['date']) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $block['date'])
        || !is_string($block['start']) || !preg_match($timeRe, $block['start']) || $block['start'] === '24:00'
        || !is_string($block['end']) || !preg_match($timeRe, $block['end'])
        || $block['end'] <= $block['start']
        || !is_string($block['title']) || trim($block['title']) === '' || mb_strlen($block['title']) > 200
        || !is_string($block['text']) || mb_strlen($block['text']) > 1000
        // REVYUGEN_CATEGORIES in js/calendar.js.
        || !in_array($block['category'], ['ove', 'frivillig', 'scenefolk', 'obligatorisk', 'andet'], true)) {
      respond(400, ['error' => 'invalid_revyugen_shape']);
    }
    $seenId[$block['id']] = true;
  }

  update_file('data/revyugen.json', function ($json) use ($startDate, $endDate, $startHour, $endHour, $blocks) {
    $json['startDate'] = $startDate;
    $json['endDate'] = $endDate;
    $json['startHour'] = $startHour;
    $json['endHour'] = $endHour;
    $json['blocks'] = $blocks;
    return $json;
  }, 'Opdater revyugen.json via kalenderen');
}

// data/scenes.json's own top-level `production` field (e.g. "Matematikrevyen
// 2026") — distinct from config.json's currentProductionFolder (an archive
// *folder slug* like "MatRevy_2026"). scripts/generate-pdfs.js reads this
// string as the \revyname{}/\revyyear{} printed on every generated PDF's
// title page (splitting the year back out of it via a regex — see that
// script's own comment), so it needs to change whenever a new production
// starts or every PDF keeps printing the old year. A dedicated resource
// rather than folding this into the `manus` resource above: `manus` is a
// full-array-replace of `acts`/`cast` (mirrors save_manus's own scenes/cast
// validation), and round-tripping the *current* acts/cast just to touch
// this one unrelated field would risk clobbering concurrent scene edits
// with a stale copy — same one-key-at-a-time posture as save_config above.
function save_production($payload) {
  $name = $payload['name'] ?? '';
  $year = $payload['year'] ?? '';
  // `name` is the whole display string as typed (e.g. "MatRevy 2027",
  // guessed with the year already baked in — matching archive.json's own
  // `name` convention) — stored verbatim, not rebuilt from `year`. `year`
  // is still required and validated on its own (a real 4-digit year), but
  // only as a sanity check that one was actually given; not cross-checked
  // against `name` itself, same permissive "two independent fields" stance
  // as openKoordYearEditor's own Navn/Årstal pair for archive.json.
  if (!is_string($name) || trim($name) === '' || mb_strlen($name) > 100
      || !is_string($year) || !preg_match('/^\d{4}$/', $year)) {
    respond(400, ['error' => 'invalid_shape']);
  }
  $production = trim($name);

  update_file('data/scenes.json', function ($json) use ($production) {
    $json['production'] = $production;
    return $json;
  }, 'Opdater produktionsnavn via Koordinator');
}

$RESOURCES = [
  'manus'         => ['level' => 'boss',  'save' => 'save_manus'],
  'calendar'      => ['level' => 'boss',  'save' => 'save_calendar'],
  'archive'       => ['level' => 'admin', 'save' => 'save_archive'],
  'posts'         => ['level' => 'boss',  'save' => 'save_posts'],
  'bosses'        => ['level' => 'admin', 'save' => 'save_bosses'],
  'wiki'          => ['level' => 'boss',  'save' => 'save_wiki'],
  'manuscripts'   => ['level' => 'admin', 'save' => 'save_manuscripts'],
  'config'        => ['level' => 'boss',  'save' => 'save_config'],
  'program'       => ['level' => 'boss',  'save' => 'save_program'],
  'masterplan'    => ['level' => 'admin', 'save' => 'save_masterplan'],
  'lokaler'       => ['level' => 'admin', 'save' => 'save_lokaler'],
  'fravaer'       => ['level' => 'admin', 'save' => 'save_fravaer'],
  'gantt'         => ['level' => 'admin', 'save' => 'save_gantt'],
  'revyugen'      => ['level' => 'admin', 'save' => 'save_revyugen'],
  'production'    => ['level' => 'admin', 'save' => 'save_production'],
];

$resource = $body['resource'] ?? '';
if (!isset($RESOURCES[$resource])) {
  respond(400, ['error' => 'unknown_resource']);
}
if ($LEVEL_RANK[$level] < $LEVEL_RANK[$RESOURCES[$resource]['level']]) {
  respond(403, ['error' => 'insufficient_level']);
}

$payload = $body['payload'] ?? null;
if (!is_array($payload)) {
  respond(400, ['error' => 'invalid_payload']);
}

($RESOURCES[$resource]['save'])($payload);

respond(200, ['ok' => true]);

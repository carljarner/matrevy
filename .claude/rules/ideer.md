---
paths:
  - "js/ideer.js"
  - "css/ideer.css"
---

# Idéer (`ideer.js`/`ideer.css`, on `manus.html`) — Manus's idea board

A "Manus" | "Idéer" toggle (`#ideer-toggle`, `.site-segmented`, static in `manus.html`) above the Manus Guide. "Idéer" shows `#ideer-board` instead of `#manus-columns`; the guide and Upload/Opdater stay. The choice is per browser (`localStorage` `matrevy-manus-view`, default Manus). An idea is a text and an optional Afsender, nothing else (by request: no colours, pictures or categories).

- **Revyst view only**: boss/admin don't see `.manus-layout` at all, so they reach the board by viewing the site as a revyst. `ideer.js` does nothing at any other level.
- **One board, not per revy** (decided by Carl, December 2026): no revy picker, and Afslut revyen doesn't touch it, so unused ideas are there for the next revy and it works between two revyer. Used ideas are deleted by hand (a line in Koordinator's "Tjekliste efter Ny Revy").
- **Everyone can edit and delete every idea** (shared passwords, so nobody owns one). Deleting asks first; there is no undo beyond the nightly backup.
- **Store**: private `IDEER_DATA_DIR` (`/data/ideer/ideer.json` = `{ideas: [{id, text, afsender, rev, createdAt, updatedAt}], updatedAt}`, newest first, created on the first save). Revyst `$IDEER_ACTIONS` (hoisted functions): `ideer_read`, `ideer_save {text, afsender, id?, rev?}` → `{idea}` (no `id` = create), `ideer_delete {id}` (idempotent). Text 1-5000 characters (`ideer_max_chars()` ↔ `IDEER_MAX_CHARS`), Afsender one line ≤ 100, at most 1000 ideas.
- **Same idea edited by two**: a save names the `rev` it was built on. Another one → `409 stale` with the live idea: the editor stays open, shows their version and builds the next Gem on it, so it replaces theirs. Deleted meanwhile → `404 not_found`, and the next Gem creates it again. `manusApi()`'s failures carry `status` and `data` for this.
- **Reading**: every time the board is chosen and on `visibilitychange`. `ideerChangeGen` drops a read that raced one of this tab's own writes.
- **Layout** (`ideerRender`): N flex columns (`ideerColumnCount`, at least `IDEER_MIN_COL` wide), each card in the shortest so far; all cards are measured in the first column in one pass. Redrawn by a `ResizeObserver` only when the number of columns changes. The toggle comes first in `.manus-layout`, so it's on top on a phone; from 720px `ideer.css` places it above the guide with grid rows `auto 1fr`.

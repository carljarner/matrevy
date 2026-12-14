#!/usr/bin/env node
// Embeds the JSON files in data/ as global-constant *-data.js files so
// the site works over file:// (where fetch() fails). Run after any hand
// edit to a data/*.json file:
//   node scripts/embed-scenes.js
// On web-1 the worker runs this automatically after every save under
// data/ (server/worker.sh).
//
// To embed a new data file (calendar, archive, ...): add an entry
// to EMBEDS below, create the JSON on the server disk once, and load
// it via <script src="..."> where needed.

const fs = require('fs');
const path = require('path');

const root = p => path.join(__dirname, '..', p);
const readJson = p => JSON.parse(fs.readFileSync(root(p), 'utf8'));

// Each entry: one generated output file, built from one or more globals.
const EMBEDS = [
  {
    out: 'js/scenes-data.js',
    sources: 'data/scenes.json and data/cast.json',
    globals: () => {
      const scenes = readJson('data/scenes.json');
      const allScenes = [];
      for (const act of scenes.acts) {
        for (const scene of act.scenes) {
          allScenes.push({ ...scene, actLabel: act.label });
        }
      }
      const cast = readJson('data/cast.json');
      console.log(`  ${allScenes.length} scenes, ${cast.cast.length} cast members`);
      return { SCENES_DATA: allScenes, CAST_DATA: cast.cast };
    },
  },
  {
    out: 'js/calendar-data.js',
    sources: 'data/calendar.json',
    globals: () => {
      const events = readJson('data/calendar.json').events;
      console.log(`  ${events.length} calendar events`);
      return { CALENDAR_DATA: events };
    },
  },
  {
    out: 'js/archive-data.js',
    sources: 'data/archive.json',
    globals: () => {
      const years = readJson('data/archive.json').years;
      console.log(`  ${years.length} archive years`);
      return { ARCHIVE_DATA: years };
    },
  },
  {
    out: 'js/posts-data.js',
    sources: 'data/posts.json',
    globals: () => {
      const posts = readJson('data/posts.json').posts;
      console.log(`  ${posts.length} posts`);
      return { POSTS_DATA: posts };
    },
  },
  {
    out: 'js/bosses-data.js',
    sources: 'data/bosses.json',
    globals: () => {
      const bosses = readJson('data/bosses.json');
      console.log(`  bosses title "${bosses.title}", ${bosses.roles.length} roles`);
      return { BOSSES_DATA: bosses };
    },
  },
  {
    out: 'js/wiki-data.js',
    sources: 'data/wiki.json',
    globals: () => {
      const chapters = readJson('data/wiki.json').chapters;
      console.log(`  ${chapters.length} wiki chapters`);
      return { WIKI_DATA: chapters };
    },
  },
  {
    out: 'js/manuscripts-data.js',
    sources: 'data/manuscripts.json',
    globals: () => {
      const submissions = readJson('data/manuscripts.json').submissions;
      console.log(`  ${submissions.length} manuscript submissions`);
      return { MANUSCRIPTS_DATA: submissions };
    },
  },
  {
    out: 'js/config-data.js',
    sources: 'data/config.json',
    globals: () => {
      const config = readJson('data/config.json');
      console.log(`  config: currentProductionFolder="${config.currentProductionFolder}"`);
      return { CONFIG_DATA: config };
    },
  },
  {
    out: 'js/program-data.js',
    sources: 'data/program.json',
    globals: () => {
      const program = readJson('data/program.json');
      console.log(`  program: ${program.medvirkende.length} tegn medvirkende, ${program.ordliste.length} tegn ordliste, ${program.qrCodes.length} qr-koder`);
      return { PROGRAM_DATA: program };
    },
  },
  {
    out: 'js/masterplan-data.js',
    sources: 'data/masterplan.json',
    globals: () => {
      const masterplan = readJson('data/masterplan.json');
      const rowCount = masterplan.plans.reduce(
        (n, plan) => n + Object.values(plan.tabs).reduce((m, rows) => m + rows.length, 0), 0);
      console.log(`  masterplan: ${masterplan.plans.length} plans, ${rowCount} rows total`);
      return { MASTERPLAN_DATA: masterplan };
    },
  },
  {
    out: 'js/lokaler-data.js',
    sources: 'data/lokaler.json',
    globals: () => {
      // Tolerates a missing file (the resource is newer than the server's
      // data folder) — a save still needs the file to exist on disk.
      const lokaler = fs.existsSync(root('data/lokaler.json'))
        ? readJson('data/lokaler.json')
        : { rooms: [], bookings: {}, other: [] };
      console.log(`  lokaler: ${lokaler.rooms.length} rooms, ${lokaler.other.length} other bookings`);
      return { LOKALER_DATA: lokaler };
    },
  },
  {
    out: 'js/fravaer-data.js',
    sources: 'data/fravaer.json',
    globals: () => {
      // Tolerates a missing file — created by the first Koordinator save
      // or form connection.
      const fravaer = fs.existsSync(root('data/fravaer.json'))
        ? readJson('data/fravaer.json')
        : { rows: [], connection: null };
      console.log(`  fravaer: ${fravaer.rows.length} rows`);
      return { FRAVAER_DATA: fravaer };
    },
  },
  {
    out: 'js/gantt-data.js',
    sources: 'data/gantt.json',
    globals: () => {
      const gantt = readJson('data/gantt.json');
      const barCount = gantt.rows.reduce((n, row) => n + row.bars.length, 0);
      console.log(`  gantt: ${gantt.year}, ${gantt.rows.length} sektioner, ${barCount} perioder`);
      return { GANTT_DATA: gantt };
    },
  },
  {
    out: 'js/revyugen-data.js',
    sources: 'data/revyugen.json',
    globals: () => {
      const revyugen = readJson('data/revyugen.json');
      console.log(`  revyugen: fra ${revyugen.startDate}, ${revyugen.blocks.length} blokke`);
      return { REVYUGEN_DATA: revyugen };
    },
  },
  {
    // Static .ics feed, served directly by GitHub Pages at
    // matematikrevy.dk/calendar.ics — no server/PHP round-trip needed since
    // the calendar data is already fully public (see CLAUDE.md's access-level
    // trade-off). `raw: true` below writes this verbatim instead of the
    // `const NAME = ...` JS wrapping every other entry gets.
    out: 'calendar.ics',
    sources: 'data/calendar.json',
    raw: true,
    build: () => {
      const events = readJson('data/calendar.json').events;
      console.log(`  ${events.length} calendar events -> calendar.ics`);
      return buildIcs(events);
    },
  },
];

// Mirrors calendar.js's CAL_CATEGORIES labels (duplicated here the same way
// category colors are already duplicated between calendar.js and
// calendar.css — no shared-module setup in this zero-dependency codebase).
const ICS_CATEGORY_LABELS = {
  manus: 'Manus',
  ove: 'Øvning',
  forestilling: 'Forestilling',
  andrerevyer: "Andre Revy'er",
  deadline: 'Deadline',
  andet: 'Andet',
};

function icsEscape(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

function icsDate(iso) {
  return iso.replace(/-/g, '');
}

// Standard EU CET/CEST transition rule (last Sunday of March/October,
// unchanged for decades), evaluated directly against local wall-clock
// date/time so timed events can be converted to genuine UTC. An earlier
// approach carried an explicit TZID=Europe/Copenhagen + embedded VTIMEZONE
// block instead, but Google Calendar's URL-subscription importer is
// unreliable about honoring a non-Google-authored VTIMEZONE for externally
// hosted feeds and kept misreading the floating local time as UTC anyway —
// showing events 2h late during CEST. Emitting real UTC (Z-suffixed)
// timestamps sidesteps the importer's timezone handling entirely — see
// CLAUDE.md.
function lastSundayOfMonth(year, month1based) {
  const d = new Date(year, month1based, 0); // last day of month1based
  d.setDate(d.getDate() - d.getDay());
  return d.getDate();
}

function copenhagenOffsetMinutes(dateIso, timeHHMM) {
  const [y, m, d] = dateIso.split('-').map(Number);
  const [h, mi] = timeHHMM.split(':').map(Number);
  if (m < 3 || m > 10) return 60; // Nov-Feb: CET
  if (m > 3 && m < 10) return 120; // Apr-Sep: CEST
  if (m === 3) {
    const lastSun = lastSundayOfMonth(y, 3);
    if (d < lastSun) return 60;
    if (d > lastSun) return 120;
    return h * 60 + mi < 120 ? 60 : 120; // spring forward at local 02:00
  }
  const lastSun = lastSundayOfMonth(y, 10);
  if (d < lastSun) return 120;
  if (d > lastSun) return 60;
  return h * 60 + mi < 180 ? 120 : 60; // fall back at local 03:00
}

function icsUtcDateTime(dateIso, timeHHMM) {
  const [y, m, d] = dateIso.split('-').map(Number);
  const [h, mi] = timeHHMM.split(':').map(Number);
  const offsetMin = copenhagenOffsetMinutes(dateIso, timeHHMM);
  const dt = new Date(Date.UTC(y, m - 1, d, h, mi) - offsetMin * 60000);
  const pad = n => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}${pad(dt.getUTCMonth() + 1)}${pad(dt.getUTCDate())}T${pad(dt.getUTCHours())}${pad(dt.getUTCMinutes())}${pad(dt.getUTCSeconds())}Z`;
}

// endDate defaults to date for a single-day event (mirrors calendar.js's
// calEventEndDate, since this script has no access to the browser globals).
function icsEventEndDate(ev) {
  return ev.endDate && ev.endDate >= ev.date ? ev.endDate : ev.date;
}

function icsAddDays(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y, m - 1, d + days);
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function buildIcs(events) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Matematikrevyen//Kalender//DA', 'CALSCALE:GREGORIAN', 'X-WR-TIMEZONE:Europe/Copenhagen'];
  for (const ev of events) {
    const endDate = icsEventEndDate(ev);
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${icsEscape(ev.id)}@matematikrevy.dk`);
    lines.push(`SUMMARY:${icsEscape(ev.title)}`);
    if (ev.start) {
      const endTime = ev.end || ev.start;
      lines.push(`DTSTART:${icsUtcDateTime(ev.date, ev.start)}`);
      lines.push(`DTEND:${icsUtcDateTime(endDate, endTime)}`);
    } else {
      // All-day (possibly multi-day): DTEND is exclusive per RFC 5545.
      lines.push(`DTSTART;VALUE=DATE:${icsDate(ev.date)}`);
      lines.push(`DTEND;VALUE=DATE:${icsDate(icsAddDays(endDate, 1))}`);
    }
    if (ev.location) lines.push(`LOCATION:${icsEscape(ev.location)}`);
    if (ev.note) lines.push(`DESCRIPTION:${icsEscape(ev.note)}`);
    lines.push(`CATEGORIES:${icsEscape(ICS_CATEGORY_LABELS[ev.category] || 'Andet')}`);
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

// Only rewrites a file whose content changed, so its Last-Modified keeps
// meaning "this data changed" — site.js's stale-page banner compares it.
function writeIfChanged(out, content) {
  let existing = null;
  try { existing = fs.readFileSync(root(out), 'utf8'); } catch (e) { /* not there yet */ }
  if (existing === content) {
    console.log(`= Unchanged ${out}`);
    return;
  }
  fs.writeFileSync(root(out), content);
  console.log(`✓ Wrote ${out}`);
}

for (const embed of EMBEDS) {
  if (embed.raw) {
    writeIfChanged(embed.out, embed.build());
    continue;
  }
  const globals = embed.globals();
  let out =
    `// Auto-generated from ${embed.sources}\n` +
    '// Run scripts/embed-scenes.js to regenerate after editing the source file(s)\n';
  for (const [name, value] of Object.entries(globals)) {
    out += `const ${name} = ` + JSON.stringify(value, null, 2) + ';\n';
  }
  writeIfChanged(embed.out, out);
}

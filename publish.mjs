// World Map prices publisher. Single file, no dependencies beyond Node itself.
// Writes the fares file the app refreshes from:  node publish.mjs --out fares.json

import { writeFileSync, mkdirSync, realpathSync, existsSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

// ---- JSON-stat reading ----
// Reads a Eurostat JSON-stat response into a flat map of geo code -> value.
//
// JSON-stat stores values in a flat array whose index is computed from the dimension sizes, with
// the LAST dimension varying fastest. Getting that arithmetic wrong silently returns another
// country's number, which is the worst kind of wrong, so this file exists on its own and is
// exercised by every run.

function dimIndex(json, category, name) {
  const index = json.dimension[name].category.index;
  if (index === undefined) throw new Error('missing dimension: ' + name);
  if (category === undefined) return null;
  const i = index[category];
  return i === undefined ? null : i;
}

// Values for one fixed combination, keyed by the values of `byDimension`.
function readBy(json, fixed, byDimension) {
  const ids = json.id;
  const sizes = json.size;
  const out = {};
  const byPos = ids.indexOf(byDimension);
  if (byPos < 0) throw new Error('not a dimension: ' + byDimension);
  const byIndex = json.dimension[byDimension].category.index;
  const byCodes = Object.keys(byIndex);

  let base = 0;
  for (let d = 0; d < ids.length; d++) {
    if (d === byPos) continue;
    const want = fixed[ids[d]];
    if (want === undefined) throw new Error('dimension not fixed: ' + ids[d]);
    const i = json.dimension[ids[d]].category.index[want];
    if (i === undefined) throw new Error('unknown code ' + want + ' for ' + ids[d]);
    base += i * sizes.slice(d + 1).reduce((a, b) => a * b, 1);
  }
  const stride = sizes.slice(byPos + 1).reduce((a, b) => a * b, 1);
  for (const code of byCodes) {
    const v = json.value[base + byIndex[code] * stride];
    if (v !== undefined && v !== null) out[code] = v;
  }
  return out;
}

// The newest time period present in the response.
function newestPeriod(json) {
  const t = json.dimension.time.category.index;
  const codes = Object.keys(t).sort();
  return codes.length ? codes[codes.length - 1] : null;
}

// ---- validation ----
// Checks the file before it is written. Everything here is a rule the app already relies on when
// it reads a refreshed row: a checked date it can compare, a unit, a source link, and a value that
// is a real number. A row that fails any of these is dropped and reported, never repaired.

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function validateFile(file, { today } = {}) {
  const problems = [];
  const dropped = [];

  if (!file || file.v !== 1) problems.push('v must be 1');
  if (!file || !file.rows || typeof file.rows !== 'object') problems.push('rows missing');

  const rows = (file && file.rows) || {};
  let kept = 0;
  for (const cc of Object.keys(rows)) {
    if (!/^[A-Z]{2}$/.test(cc)) { problems.push('bad country id: ' + cc); delete rows[cc]; continue; }
    for (const mode of Object.keys(rows[cc])) {
      const r = rows[cc][mode];
      const bad = [];
      if (!r || typeof r !== 'object') bad.push('not an object');
      else {
        if (typeof r.v !== 'number' && typeof r.v !== 'string') bad.push('v is not a number or string');
        if (typeof r.v === 'number' && (!isFinite(r.v) || r.v <= 0)) bad.push('v is not a positive number');
        if (typeof r.v === 'string' && !/^[0-9][0-9.,–-]*$/.test(r.v)) bad.push('v string is not a price');
        if (typeof r.unit !== 'string' || !r.unit) bad.push('unit missing');
        if (!DATE.test(r.chk || '')) bad.push('chk is not a date');
        else if (today && r.chk > today) bad.push('chk is in the future');
        if (!Number.isFinite(r.every) || r.every <= 0) bad.push('every is not a positive number of days');
        if (!Array.isArray(r.src) || r.src.length !== 2 || typeof r.src[0] !== 'string'
          || !/^https:\/\//.test(r.src[1] || '')) bad.push('src is not [name, https link]');
      }
      if (bad.length) { dropped.push(cc + '.' + mode + ': ' + bad.join('; ')); delete rows[cc][mode]; }
      else kept++;
    }
    if (!Object.keys(rows[cc]).length) delete rows[cc];
  }
  return { problems, dropped, kept };
}

// ---- source: Eurostat household electricity ----
// Household electricity prices for the EU-27, from Eurostat's nrg_pc_204.
//
// Band: 2,500-4,999 kWh a year (DC), all taxes included, in euro per kWh. That is the same band
// and the same source the app already carries, so a refresh can be compared against the bundled
// value before it is trusted.
//
// Eurostat writes Greece as EL and the app writes it as GR, and it also returns aggregates
// (EA, EU27_2020) and non-EU countries in the same response. Only the twenty-seven ids below are
// emitted, and EL is renamed. A number attached to the wrong country is worse than no number.


const EU27 = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT',
  'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'];

const EUROSTAT_CODE = { GR: 'EL' };          // app id -> Eurostat code, only where they differ

const API = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_pc_204'
  + '?format=JSON&lang=EN&siec=E7000&nrg_cons=KWH2500-4999&unit=KWH&tax=I_TAX&currency=EUR'
  + '&sinceTimePeriod=2025-S1';

const SRC = ['Eurostat', 'https://ec.europa.eu/eurostat/databrowser/view/nrg_pc_204/default/table?lang=en'];
const LABEL = { en: '2,500–4,999 kWh a year', ar: '٢٬٥٠٠–٤٬٩٩٩ كيلووات سنوياً' };
const EVERY_DAYS = 180;                       // the series is published twice a year

const id = 'eurostat-electricity';
const modes = ['power'];

async function fetchRows({ today, log }) {
  const res = await fetch(API, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('Eurostat answered ' + res.status);
  const json = await res.json();
  if (json.error) throw new Error('Eurostat error: ' + JSON.stringify(json.error[0] || json.error));

  const period = newestPeriod(json);
  if (!period) throw new Error('Eurostat returned no time periods');

  const values = readBy(json, {
    freq: 'S', siec: 'E7000', nrg_cons: 'KWH2500-4999', unit: 'KWH', tax: 'I_TAX', currency: 'EUR',
    time: period,
  }, 'geo');

  const rows = {};
  const missing = [];
  for (const cc of EU27) {
    const code = EUROSTAT_CODE[cc] || cc;
    const v = values[code];
    if (typeof v !== 'number' || !isFinite(v) || v <= 0) { missing.push(cc); continue; }
    rows[cc] = {
      power: {
        v: Math.round(v * 10000) / 10000,     // euro per kWh, four places, as the app stores it
        unit: 'EUR',
        label: LABEL,
        eff: period,
        chk: today,
        every: EVERY_DAYS,
        src: SRC,
      },
    };
  }
  if (log) log(`eurostat-electricity: ${Object.keys(rows).length}/${EU27.length} countries, period ${period}`
    + (missing.length ? `, no value for ${missing.join(',')}` : ''));
  return rows;
}

// ---- main ----
const SOURCES = [{ id: id, fetchRows: fetchRows }];

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };

const dry = flag('--dry');
const outPath = resolve(dry ? './out/fares.json' : (value('--out') || './fares.json'));
const today = new Date().toISOString().slice(0, 10);
const log = (m) => console.log(m);

/* Refuse to write into a tree that looks like the app. A publisher that can overwrite the app's
   bundled data is one careless flag away from shipping test rows to a phone. */
function guard(path) {
  let dir = dirname(path);
  for (let i = 0; i < 6; i++) {
    if (existsSync(resolve(dir, 'assets', 'www', 'data.js'))) {
      throw new Error('refusing to write inside an app tree: ' + dir);
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
}
guard(outPath);

const rows = {};
const failures = [];
for (const source of SOURCES) {
  try {
    const part = await source.fetchRows({ today, log });
    for (const cc of Object.keys(part)) {
      rows[cc] = rows[cc] || {};
      for (const mode of Object.keys(part[cc])) rows[cc][mode] = part[cc][mode];
    }
  } catch (err) {
    failures.push(source.id + ': ' + err.message);
    log('source failed: ' + source.id + ' — ' + err.message);
  }
}

const file = { v: 1, generated: new Date().toISOString(), rows };
const check = validateFile(file, { today });
for (const d of check.dropped) log('dropped: ' + d);
for (const p of check.problems) log('problem: ' + p);

if (failures.length) log('failed sources: ' + failures.length);
if (!check.kept) {
  /* Nothing valid this run. Leave whatever the repository already holds alone: an empty file would
     wipe every row on the next refresh. */
  log('no valid rows; not writing');
  process.exit(failures.length ? 1 : 0);
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(file, null, 1) + '\n');
log(`wrote ${outPath}: ${check.kept} rows across ${Object.keys(file.rows).length} countries`
  + (dry ? ' (dry run)' : ''));

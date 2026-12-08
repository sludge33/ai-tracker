// ---------------------------------------------------------------------------
// Records every price found for ONE resort, across all weeks, in one validated
// write. Used once per resort so a run that dies keeps what it already has.
//
//   node scripts/record-batch.mjs batch.json [--dry-run]
//
// Input shape:
//   { "resort": "Barcelo Bavaro Beach",
//     "rate": "non-refundable",          // what was read off the page
//     "source": "resort-direct",         // optional
//     "exTax": true,                     // optional, default false
//     "weeks": [
//       { "checkIn": "2027-04-17", "url": "https://...",
//         "rooms": [ { "name": "Superior Room", "price": 2440, "sale": 1288,
//                      "notes": "", "rate": "refundable" } ] },  // rate: per-room override
//       { "checkIn": "2027-05-15", "url": "https://...", "rooms": [] } ] }
//
// Room names must already exist (import-rooms.mjs adds new ones). Unknown names
// are reported and skipped; anything malformed rejects the whole batch.
//
// To log a resort that could not be priced, so it stops holding the front of
// the queue:
//   node scripts/record-batch.mjs --attempt "Serenade" --outcome "page never loaded"
// ---------------------------------------------------------------------------
import fs from 'node:fs';
import path from 'node:path';

const DB = path.join(process.cwd(), 'data', 'db.json');
const ATTEMPTS = path.join(process.cwd(), 'data', 'refresh-attempts.json');
const LOCK = DB + '.lock';
const RATES = ['non-refundable', 'refundable'];
const SOURCES = ['resort-direct', 'cheapcaribbean', 'allinclusiveoutlet', 'costco', 'expedia', 'other'];

const fail = (m) => { console.error('error: ' + m); process.exit(1); };
const args = {};
const positional = [];
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) { positional.push(a); continue; }
  const next = process.argv[i + 1];
  if (next === undefined || next.startsWith('--')) args[a.slice(2)] = true;
  else { args[a.slice(2)] = next; i++; }
}

// One writer at a time: two resorts recorded at once must not lose rows.
let locked = false;
for (let n = 0; n < 100 && !locked; n++) {
  try { fs.closeSync(fs.openSync(LOCK, 'wx')); locked = true; }
  catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); }
}
if (!locked) fail(`another write holds ${LOCK}; delete it if no run is active`);
process.on('exit', () => { try { fs.unlinkSync(LOCK); } catch {} });

const db = JSON.parse(fs.readFileSync(DB, 'utf8'));
const attempts = fs.existsSync(ATTEMPTS) ? JSON.parse(fs.readFileSync(ATTEMPTS, 'utf8')) : {};
const now = new Date().toISOString();
const save = (file, data) => {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
};
const findResort = (q) => {
  const s = String(q).toLowerCase();
  const exact = db.resorts.filter((r) => r.id === q || r.name.toLowerCase() === s);
  const m = exact.length ? exact : db.resorts.filter((r) => r.name.toLowerCase().includes(s));
  if (m.length !== 1) fail(`"${q}" matches ${m.length} resorts`);
  return m[0];
};

if (args.attempt) {
  const r = findResort(args.attempt);
  attempts[r.id] = { resort: r.name, at: now, outcome: String(args.outcome ?? 'no prices') };
  if (!args['dry-run']) save(ATTEMPTS, attempts);
  console.log(`attempt logged: ${r.name}: ${attempts[r.id].outcome}`);
  process.exit(0);
}

if (!positional[0]) fail('usage: record-batch.mjs batch.json [--dry-run]');
const batch = JSON.parse(fs.readFileSync(positional[0], 'utf8'));
const resort = findResort(batch.resort);
if (!RATES.includes(batch.rate)) fail(`"rate" must be one of ${RATES.join(', ')}`);
const source = batch.source ?? 'resort-direct';
if (!SOURCES.includes(source)) fail(`"source" must be one of ${SOURCES.join(', ')}`);
const rooms = db.rooms.filter((r) => r.resortId === resort.id);
const trips = db.trips.filter((t) => !t.archived);
const eff = (p) => (p.salePrice != null && p.salePrice > 0 ? p.salePrice : p.price);

const fresh = [];
const unknown = new Set();
const report = [];
for (const w of batch.weeks) {
  const trip = trips.find((t) => t.checkIn === w.checkIn);
  if (!trip) fail(`no active week checks in on ${w.checkIn}`);
  if (!/^https:\/\/\S+$/.test(w.url ?? '')) fail(`${w.checkIn}: url missing`);
  for (const r of w.rooms) {
    const room = rooms.find((x) => x.name.toLowerCase() === String(r.name).toLowerCase());
    if (!room) { unknown.add(r.name); continue; }
    const where = `${w.checkIn} ${r.name}`;
    const rate = r.rate ?? batch.rate;
    if (!RATES.includes(rate)) fail(`${where}: bad rate`);
    if (typeof r.price !== 'number' || !(r.price > 300 && r.price < 100000)) fail(`${where}: implausible stay total ${r.price}`);
    if (r.sale != null && !(typeof r.sale === 'number' && r.sale > 300 && r.sale <= r.price)) fail(`${where}: bad sale ${r.sale}`);
    if (fresh.some((p) => p.roomId === room.id && p.tripId === trip.id)) fail(`${where}: listed twice`);
    const snap = {
      id: `price_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      roomId: room.id, tripId: trip.id, source,
      price: r.price, salePrice: r.sale ?? null, currency: 'USD',
      taxesIncluded: batch.exTax !== true, rateType: rate,
      url: w.url, notes: r.notes ?? '', capturedAt: now,
    };
    // Compare only with the last observation quoted on the same basis. Older
    // rows carry no rateType; they are used, but the report says so.
    const prev = db.prices
      .filter((p) => p.roomId === room.id && p.tripId === trip.id
        && (p.rateType == null || p.rateType === rate)
        && (p.taxesIncluded !== false) === snap.taxesIncluded)
      .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt))
      .pop();
    fresh.push(snap);
    report.push({
      week: trip.label, room: room.name, tier: room.tier, now: eff(snap),
      was: prev ? eff(prev) : null,
      wasDay: prev ? prev.capturedAt.slice(0, 10) : null,
      basis: prev ? (prev.rateType == null ? 'old rate type unknown' : 'same rate') : null,
    });
  }
}

const drops = report.filter((x) => x.was != null && x.now < x.was - 1)
  .sort((a, b) => (a.now - a.was) - (b.now - b.was));
const rises = report.filter((x) => x.was != null && x.now > x.was + 1);
console.log(`${args['dry-run'] ? 'DRY RUN ' : ''}${resort.name}: ${fresh.length} prices (${batch.rate}${batch.exTax ? ', ex-tax' : ''}), `
  + `${drops.length} drops, ${rises.length} rises, ${report.filter((x) => x.was == null).length} first observations`);
for (const d of drops) console.log(`  DROP ${d.week} | ${d.room} [${d.tier}] | $${d.was} -> $${d.now} (since ${d.wasDay}, ${d.basis})`);
for (const d of rises.slice(0, 12)) console.log(`  rise ${d.week} | ${d.room} [${d.tier}] | $${d.was} -> $${d.now} (since ${d.wasDay}, ${d.basis})`);
if (rises.length > 12) console.log(`  ...and ${rises.length - 12} more rises`);
if (unknown.size) console.log(`  NOT RECORDED, unknown rooms: ${[...unknown].join('; ')}`);

if (!args['dry-run']) {
  db.prices.push(...fresh);
  save(DB, db);
  attempts[resort.id] = { resort: resort.name, at: now, outcome: `${fresh.length} prices` };
  save(ATTEMPTS, attempts);
}

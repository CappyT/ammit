// Compile sources/ lists into extension/data/blocklist.json.
// Sources:
//  - souloverai.json  (xoundbyte/soul-over-ai — name, YouTube UC id, Spotify id, disclosure)
//  - surasshu.json    (Blocktube backup — YouTube UC ids, name in preceding comment)
//  - cevval.txt       (uBlock filter list — YouTube UC ids in rules)
//  - cennoxx.csv      (CennoxX/spotify-ai-blocker — "artist,id" CSV, name + Spotify id)
//  - eyewave.txt      (eye-wave/spotify-ai-blocklist — Spotify artist URLs, one per line)
//  - lovedmusic.csv   (gounetmusic/loved-music-ai-artists — "artist,id" CSV, CC BY 4.0, credit loved.music)
//  - zoundhub.json    (zoundhub.com/data/artists-all.json — Spotify id + heuristic rating 1-5)
//  - mankidev.json    (mankidev/aimusic-blocklist — crawler-scored YouTube Music channels)
//  - aislist.txt      (Override92/AiSList — YouTube channel ids, CC BY-NC 4.0)
//  - overrides.json   (local corrections: `drop` / `rename` by "sp:<id>" or "yt:<id>")
// Each entry carries whichever identifiers are known (channelId / spotifyId / name);
// the extension matches YT Music by channelId+name and Spotify by spotifyId+name.
// Usage: node tools/build-blocklist.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = (f) => join(root, 'sources', f);

// Curated-list entries are id-anchored and ship as 'confirmed' — the
// 'community' tier is reserved for crowd promotions made by the backend.
// 'heuristic' marks machine-scored lists: the extension matches them by id only
// (never by name) and never escalates them to a Spotify ban.
const CONFIDENCE_RANK = { confirmed: 2, community: 1, heuristic: 0 };
const norm = (s) => (s || '').trim().toLowerCase();

// Keyed by the strongest available identifier so entries for the same artist
// from different sources merge instead of duplicating.
const merged = new Map();
const keyFor = ({ channelId, spotifyId, name }) =>
  channelId ? `yt:${channelId}` : spotifyId ? `sp:${spotifyId}` : `name:${norm(name)}`;

function add({ name, channelId, spotifyId, confidence, source }) {
  if (!name && !channelId && !spotifyId) return;
  const key = keyFor({ channelId, spotifyId, name });
  const prev = merged.get(key);
  if (prev) {
    if (CONFIDENCE_RANK[confidence] > CONFIDENCE_RANK[prev.confidence]) prev.confidence = confidence;
    if (!prev.name && name) prev.name = name;
    if (!prev.spotifyId && spotifyId) prev.spotifyId = spotifyId;
    if (!prev.channelId && channelId) prev.channelId = channelId;
    if (!prev.source.includes(source)) prev.source += `,${source}`;
    return;
  }
  merged.set(key, { name: name ?? null, channelId: channelId ?? null, spotifyId: spotifyId ?? null, confidence, source });
}

// --- soul-over-ai (has both YT and Spotify ids) ---
const soa = JSON.parse(readFileSync(src('souloverai.json'), 'utf8'));
for (const a of soa) {
  if (a.removed) continue;
  add({ name: a.name, channelId: a.youtube || null, spotifyId: a.spotify || null, confidence: 'confirmed', source: 'soul-over-ai' });
}

// --- surasshu blocktube backup (YouTube only) ---
const sur = JSON.parse(readFileSync(src('surasshu.json'), 'utf8'));
let lastComment = null;
for (const line of sur.filterData.channelId) {
  if (typeof line !== 'string' || !line.trim()) continue;
  if (line.startsWith('//')) { lastComment = line; continue; }
  const id = line.match(/UC[\w-]{22}/)?.[0];
  if (!id) continue;
  add({ name: lastComment?.match(/\(([^)]+)\)/)?.[1] ?? null, channelId: id, confidence: 'confirmed', source: 'surasshu' });
  lastComment = null;
}

// --- cevval ublock list (YouTube only) ---
const cev = readFileSync(src('cevval.txt'), 'utf8');
for (const id of new Set(cev.match(/UC[\w-]{22}/g) ?? [])) {
  add({ channelId: id, confidence: 'confirmed', source: 'cevval' });
}

const spotifyIdsSoFar = () => new Set([...merged.values()].map((e) => e.spotifyId).filter(Boolean));

// --- cennoxx (Spotify id + name) — before eye-wave so its named entries win the dedup ---
const cennoxKnown = spotifyIdsSoFar();
const cen = readFileSync(src('cennoxx.csv'), 'utf8');
for (const line of cen.split('\n').slice(1)) {
  const m = line.trim().match(/^(.*),([a-zA-Z0-9]{22})$/);
  if (!m || cennoxKnown.has(m[2])) continue;
  add({ name: m[1].trim() || null, spotifyId: m[2], confidence: 'confirmed', source: 'cennoxx' });
}

// --- eye-wave (Spotify only) — dedup against Spotify ids already merged in ---
const knownSpotify = spotifyIdsSoFar();
const eye = readFileSync(src('eyewave.txt'), 'utf8');
for (const id of new Set(eye.match(/artist\/([a-zA-Z0-9]{22})/g)?.map((m) => m.split('/')[1]) ?? [])) {
  if (knownSpotify.has(id)) continue;
  add({ spotifyId: id, confidence: 'confirmed', source: 'eye-wave' });
}

// --- loved.music (hand-verified Spotify id + name, same CSV shape as cennoxx) ---
for (const line of readFileSync(src('lovedmusic.csv'), 'utf8').split('\n').slice(1)) {
  const m = line.trim().match(/^(.*),([a-zA-Z0-9]{22})$/);
  const name = m?.[1].trim().replace(/^"(.*)"$/, '$1').replace(/""/g, '"');
  if (m) add({ name: name || null, spotifyId: m[2], confidence: 'confirmed', source: 'loved.music' });
}

// --- zoundhub: rating 5 adds entries; rating 1 (weakest AI signals) drops the
// entry with that Spotify id, applied with the overrides below. soul-over-ai
// entries are kept: curated by hand with both ids, often with a disclosure. ---
const zoundhub = JSON.parse(readFileSync(src('zoundhub.json'), 'utf8')).artists;
for (const a of zoundhub) {
  if (a.rating === 5 && /^[a-zA-Z0-9]{22}$/.test(a.id)) add({ name: a.name, spotifyId: a.id, confidence: 'heuristic', source: 'zoundhub' });
}
const zoundhubLow = new Set(zoundhub.filter((a) => a.rating === 1).map((a) => `sp:${a.id}`));

// --- mankidev crawler (YouTube Music channel id + name) ---
for (const a of JSON.parse(readFileSync(src('mankidev.json'), 'utf8')).artists) {
  if (/^UC[\w-]{22}$/.test(a.channelId)) add({ name: a.name, channelId: a.channelId, confidence: 'heuristic', source: 'mankidev' });
}

// --- AiSList (curated YouTube channel ids, AI content in general, not only music) ---
for (const id of new Set(readFileSync(src('aislist.txt'), 'utf8').match(/^UC[\w-]{22}$/gm) ?? [])) {
  add({ channelId: id, confidence: 'confirmed', source: 'aislist' });
}

// --- local corrections from sources/overrides.json ---
// Upstream rows sometimes pair a name with another artist's id. `rename` fixes a
// stale name before the name-keyed enrichment can attach a homonym's channel;
// `drop` removes ids that belong to a different (real) artist, applied last.
const overrides = JSON.parse(readFileSync(src('overrides.json'), 'utf8'));
const idKeys = (e) => [e.channelId && `yt:${e.channelId}`, e.spotifyId && `sp:${e.spotifyId}`].filter(Boolean);
for (const e of merged.values()) {
  const k = idKeys(e).find((k) => overrides.rename[k]);
  if (k) e.name = overrides.rename[k].name;
}

// --- enrichment: name backfill from sources/resolved-names.json (tools/resolve-new.mjs) ---
// Id-only rows (nameless cevval channels, bare eye-wave ids) carry no name, so the
// id-keyed lookup must run before the name-keyed one below can reach them.
try {
  const names = JSON.parse(readFileSync(src('resolved-names.json'), 'utf8'));
  for (const e of merged.values()) {
    if (e.name) continue;
    const n = names[e.channelId] ?? names[e.spotifyId];
    if (typeof n === 'string' && n.trim()) e.name = n.trim();
  }
} catch { /* no resolved-names.json — id-only rows stay nameless */ }

// --- enrichment: fill missing ids from sources/resolved.json (tools/resolve-ids.mjs output) ---
// Regex-validate values so recorded misses (null) and odd keys never leak into ids.
try {
  const resolved = JSON.parse(readFileSync(src('resolved.json'), 'utf8'));
  for (const e of merged.values()) {
    if (!e.name) continue;
    const n = norm(e.name);
    const yt = resolved.yt?.[n], sp = resolved.sp?.[n];
    if (!e.channelId && /^UC[\w-]{22}$/.test(yt)) e.channelId = yt;
    if (!e.spotifyId && /^[a-zA-Z0-9]{22}$/.test(sp)) e.spotifyId = sp;
  }
} catch { /* no resolved.json — build proceeds unenriched */ }

// Enrichment can make an entry collide with entries keyed by the same id from
// other sources (e.g. a nameless cevval channel) — fold those together.
const fold = (into, e) => {
  if (CONFIDENCE_RANK[e.confidence] > CONFIDENCE_RANK[into.confidence]) into.confidence = e.confidence;
  if (!into.name && e.name) into.name = e.name;
  if (!into.channelId && e.channelId) into.channelId = e.channelId;
  if (!into.spotifyId && e.spotifyId) into.spotifyId = e.spotifyId;
  for (const s of e.source.split(',')) if (!into.source.includes(s)) into.source += `,${s}`;
};
const byId = new Map();
const folded = [];
for (const e of merged.values()) {
  const hits = [...new Set([byId.get(`yt:${e.channelId}`), byId.get(`sp:${e.spotifyId}`)].filter(Boolean))];
  let target = hits[0];
  if (!target) folded.push((target = e));
  else { fold(target, e); if (hits[1]) { fold(target, hits[1]); folded.splice(folded.indexOf(hits[1]), 1); } }
  if (target.channelId) byId.set(`yt:${target.channelId}`, target);
  if (target.spotifyId) byId.set(`sp:${target.spotifyId}`, target);
}

const lowRated = (e) => idKeys(e).some((k) => zoundhubLow.has(k)) && !e.source.split(',').includes('soul-over-ai');
const artists = folded
  .filter((e) => !idKeys(e).some((k) => overrides.drop[k]) && !lowRated(e))
  .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));

const artifact = (list) => ({
  version: 3,
  updated: new Date().toISOString().slice(0, 10),
  stats: {
    total: list.length,
    confirmed: list.filter((a) => a.confidence === 'confirmed').length,
    heuristic: list.filter((a) => a.confidence === 'heuristic').length,
    withChannelId: list.filter((a) => a.channelId).length,
    withSpotifyId: list.filter((a) => a.spotifyId).length,
  },
  artists: list,
});

// blocklist.json: the full list, the backend's SEED_URL (kept out of the package).
// blocklist-bundle.json: the packaged seed. addons-linter rejects files over 5 MB,
// so AiSList-only entries reach users only through the backend sync.
const full = artifact(artists);
const bundle = artifact(artists.filter((a) => a.source !== 'aislist'));
writeFileSync(join(root, 'extension', 'data', 'blocklist.json'), JSON.stringify(full, null, 1));
writeFileSync(join(root, 'extension', 'data', 'blocklist-bundle.json'), JSON.stringify(bundle, null, 1));
console.log('blocklist.json written:', JSON.stringify(full.stats));
console.log('blocklist-bundle.json written:', JSON.stringify(bundle.stats));

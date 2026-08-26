// Cross-resolve platform ids through MusicBrainz url-relationships.
// MusicBrainz stores per-artist links to Spotify and YouTube, so one lookup
// yields both sides — and when the entry already knows one id, the other link
// on the same artist confirms the match instead of trusting the name alone.
// Rate limit is 1 req/s (their published policy); the throttle honours it.
// Usage: node tools/resolve-musicbrainz.mjs --baseline <old-blocklist.json> [--limit N] [--dry]
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(root, 'sources', 'resolved.json');
const BL = join(root, 'extension/data/blocklist.json');

const argAt = (n) => { const i = process.argv.indexOf(n); return i === -1 ? null : process.argv[i + 1]; };
const BASELINE = argAt('--baseline');
const LIMIT = Number(argAt('--limit') ?? Infinity);
const THROTTLE = Number(argAt('--throttle') ?? 1100);
const DRY = process.argv.includes('--dry');
if (!BASELINE) { console.error('--baseline <old-blocklist.json> required'); process.exit(1); }

// MusicBrainz requires a contact-bearing User-Agent and blocks generic ones.
const UA = 'ammit-blocklist/0.7 (https://github.com/CappyT/ammit)';
const norm = (s) => (s || '').trim().toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const bl = JSON.parse(readFileSync(BL, 'utf8'));
const base = JSON.parse(readFileSync(BASELINE, 'utf8'));
const baseYT = new Set(base.artists.map((a) => a.channelId).filter(Boolean));
const baseSP = new Set(base.artists.map((a) => a.spotifyId).filter(Boolean));
const isNew = (a) => (!a.channelId || !baseYT.has(a.channelId)) && (!a.spotifyId || !baseSP.has(a.spotifyId));
const targets = bl.artists.filter(isNew).filter((a) => a.name && (a.channelId ? 1 : 0) + (a.spotifyId ? 1 : 0) === 1).slice(0, LIMIT);
console.log(`${targets.length} named new entries to cross-resolve via MusicBrainz`);

async function mb(path) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://musicbrainz.org/ws/2/${path}`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    if (res?.ok) return res.json();
    if (res && res.status !== 429 && res.status < 500) return null;
    if (attempt >= 4) return null;
    await sleep(2000 * 2 ** attempt);
  }
}

const SP_RE = /open\.spotify\.com\/(?:intl-[a-z]+\/)?artist\/([a-zA-Z0-9]{22})/;
const YT_RE = /youtube\.com\/(?:channel\/)?(UC[\w-]{22})/;

// A name alone never decides: MusicBrainz holds several distinct artists per
// common name (five different "RYNO", one of them a real NYC musician), so the
// side we already know must appear on the candidate for it to be the same act.
// Everything else is reported as ambiguous and left for a human.
async function lookup(name, ourSide, ourIsYT) {
  const found = await mb(`artist?query=${encodeURIComponent(`artist:"${name}"`)}&fmt=json&limit=25`);
  const exact = (found?.artists ?? []).filter((c) => norm(c.name) === norm(name));
  for (const c of exact) {
    const det = await mb(`artist/${c.id}?inc=url-rels&fmt=json`);
    await sleep(THROTTLE);
    const urls = (det?.relations ?? []).map((r) => r.url?.resource).filter(Boolean);
    const sp = urls.map((u) => u.match(SP_RE)?.[1]).find(Boolean) ?? null;
    const yt = urls.map((u) => u.match(YT_RE)?.[1]).find(Boolean) ?? null;
    if ((ourIsYT ? yt : sp) === ourSide) return { mbid: c.id, sp, yt, homonyms: exact.length };
  }
  return { ambiguous: exact.length > 0, homonyms: exact.length };
}

const stats = { confirmed: 0, noLink: 0, notFound: 0, ambiguous: 0 };
const pairs = [];
for (const a of targets) {
  const ourSide = a.channelId ?? a.spotifyId;
  const hit = await lookup(a.name, ourSide, Boolean(a.channelId));
  if (!hit.mbid) {
    if (hit.ambiguous) { stats.ambiguous++; console.log(`ambiguous ${JSON.stringify(a.name)}  ${hit.homonyms} same-name artists, none matching our id — skipped`); }
    else { stats.notFound++; console.log(`miss      ${JSON.stringify(a.name)}`); }
    await sleep(THROTTLE); continue;
  }
  const other = a.channelId ? hit.sp : hit.yt;
  if (!other) { stats.noLink++; console.log(`no-link   ${JSON.stringify(a.name)}  (mb has no ${a.channelId ? 'spotify' : 'youtube'} url)`); await sleep(THROTTLE); continue; }
  stats.confirmed++;
  pairs.push({ name: a.name, channelId: a.channelId ?? other, spotifyId: a.spotifyId ?? other });
  console.log(`PAIR      ${JSON.stringify(a.name)}  yt=${a.channelId ?? other}  sp=${a.spotifyId ?? other}  [id-confirmed, ${hit.homonyms} same-name candidate(s)]`);
  await sleep(THROTTLE);
}

console.log(`\npaired ${pairs.length} (all id-confirmed) | no link ${stats.noLink} | not in mb ${stats.notFound} | ambiguous dropped ${stats.ambiguous}`);

if (!DRY && pairs.length) {
  const store = { yt: {}, sp: {} };
  if (existsSync(OUT)) { const p = JSON.parse(readFileSync(OUT, 'utf8')); Object.assign(store.yt, p.yt ?? {}); Object.assign(store.sp, p.sp ?? {}); }
  for (const p of pairs) { const n = norm(p.name); if (p.channelId) store.yt[n] = p.channelId; if (p.spotifyId) store.sp[n] = p.spotifyId; }
  writeFileSync(OUT, JSON.stringify({ yt: store.yt, sp: store.sp, meta: { updatedAt: new Date().toISOString() } }, null, 1));
  console.log('resolved.json updated');
}

// Cross-resolve platform ids for a given set of entries (default: the entries
// that a source refresh added, computed against a baseline blocklist).
// resolve-ids.mjs only searches by name; id-only rows (cevval channels, bare
// eye-wave ids) first need id -> name, which is what this adds.
// Exact normalized-name matches only — a fuzzy hit would block an innocent artist.
// Usage: node tools/resolve-new.mjs --baseline <old-blocklist.json> [--limit N] [--dry]
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(root, 'sources', 'resolved.json');
const BL = join(root, 'extension/data/blocklist.json');

const argAt = (n) => { const i = process.argv.indexOf(n); return i === -1 ? null : process.argv[i + 1]; };
const BASELINE = argAt('--baseline');
const LIMIT = Number(argAt('--limit') ?? Infinity);
const THROTTLE = Number(argAt('--throttle') ?? 200);
const DRY = process.argv.includes('--dry');
const SKIP_SP = process.argv.includes('--skip-spotify'); // anonymous Spotify token is quota-limited
if (!BASELINE) { console.error('--baseline <old-blocklist.json> required'); process.exit(1); }

const norm = (s) => (s || '').trim().toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const bl = JSON.parse(readFileSync(BL, 'utf8'));
const base = JSON.parse(readFileSync(BASELINE, 'utf8'));
const baseYT = new Set(base.artists.map((a) => a.channelId).filter(Boolean));
const baseSP = new Set(base.artists.map((a) => a.spotifyId).filter(Boolean));
const isNew = (a) => (!a.channelId || !baseYT.has(a.channelId)) && (!a.spotifyId || !baseSP.has(a.spotifyId));

// only rows missing exactly one side — nothing to cross-resolve otherwise.
// Skip machine-scored entries and AiSList channels (AI content in general, not
// only music): a name-matched counterpart there would be a guess, then bannable.
const resolvable = (a) => a.confidence !== 'heuristic' && a.source !== 'aislist';
const targets = bl.artists.filter(isNew).filter(resolvable).filter((a) => (a.channelId ? 1 : 0) + (a.spotifyId ? 1 : 0) === 1).slice(0, LIMIT);
console.log(`${targets.length} new entries to cross-resolve`);

async function fetchBackoff(url, opts) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (res && res.status !== 429 && res.status !== 403 && res.status < 500) return res;
    if (attempt >= 5) return res;
    await sleep(1000 * 2 ** attempt);
  }
}

const YT_CLIENT = { clientName: 'WEB_REMIX', clientVersion: '1.20260701.03.00', hl: 'en', gl: 'US' };
async function innertube(path, body) {
  const res = await fetchBackoff(`https://music.youtube.com/youtubei/v1/${path}?prettyPrint=false`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ context: { client: YT_CLIENT }, ...body }),
  });
  if (!res?.ok) throw new Error(`yt http ${res?.status ?? 'ERR'}`);
  return res.json();
}

// UC id -> artist name, from whichever header shape the channel page returns
async function ytNameFor(channelId) {
  const j = await innertube('browse', { browseId: channelId });
  const h = j.header ?? {};
  return h.musicImmersiveHeaderRenderer?.title?.runs?.[0]?.text
    ?? h.musicVisualHeaderRenderer?.title?.runs?.[0]?.text
    ?? h.musicDetailHeaderRenderer?.title?.runs?.[0]?.text
    ?? j.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
         ?.sectionListRenderer?.contents?.[0]?.musicResponsiveHeaderRenderer?.title?.runs?.[0]?.text
    ?? null;
}

async function ytLookup(name) {
  const j = await innertube('search', { query: name, params: 'EgWKAQIgAWoKEAkQChADEAQQBQ==' });
  let hit = null;
  (function walk(o) {
    if (hit || !o || typeof o !== 'object') return;
    const r = o.musicResponsiveListItemRenderer;
    if (r) {
      const title = r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text;
      const ep = r.navigationEndpoint?.browseEndpoint;
      const isArtist = ep?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType === 'MUSIC_PAGE_TYPE_ARTIST';
      if (isArtist && ep.browseId?.startsWith('UC') && norm(title) === norm(name)) { hit = ep.browseId; return; }
    }
    for (const v of Object.values(o)) walk(v);
  })(j);
  return hit;
}

const UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0';
let spToken = null;
// client_credentials when SPOTIFY_CLIENT_ID/SECRET are set — the anonymous embed
// token shares one per-IP quota and answers 429 QUOTA_EXCEEDED under bulk use.
async function refreshSpToken() {
  const { SPOTIFY_CLIENT_ID: id, SPOTIFY_CLIENT_SECRET: secret } = process.env;
  if (id && secret) {
    const res = await fetchBackoff('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
      },
      body: 'grant_type=client_credentials',
    });
    const j = res?.ok ? await res.json() : null;
    if (!j?.access_token) throw new Error(`sp client_credentials failed (http ${res?.status ?? 'ERR'})`);
    spToken = j.access_token;
    return;
  }
  const res = await fetchBackoff('https://open.spotify.com/embed/artist/4PbKVheWA7ToOxOrqqzjol', { headers: { 'User-Agent': UA } });
  const m = res?.ok ? (await res.text()).match(/"accessToken":"([^"]+)"/) : null;
  if (!m) throw new Error(`sp embed token unavailable (http ${res?.status ?? 'ERR'})`);
  spToken = m[1];
}
async function spGet(url, retried = false) {
  if (!spToken) await refreshSpToken();
  const res = await fetchBackoff(url, { headers: { Authorization: `Bearer ${spToken}` } });
  if (res?.status === 401 && !retried) { spToken = null; return spGet(url, true); }
  if (!res?.ok) throw new Error(`sp http ${res?.status ?? 'ERR'}`);
  return res.json();
}
const spNameFor = async (id) => (await spGet(`https://api.spotify.com/v1/artists/${id}`)).name ?? null;
async function spLookup(name) {
  const j = await spGet(`https://api.spotify.com/v1/search?type=artist&q=${encodeURIComponent(name)}&limit=5`);
  return (j.artists?.items ?? []).find((a) => norm(a.name) === norm(name))?.id ?? null;
}

const stats = { named: 0, paired: 0, noName: 0, noMatch: 0, errors: 0 };
const resolvedNames = new Map();
const pairs = [];
for (const a of targets) {
  try {
    let name = a.name;
    if (!name) {
      name = a.channelId ? await ytNameFor(a.channelId) : await spNameFor(a.spotifyId);
      if (name) { stats.named++; resolvedNames.set(a.channelId ?? a.spotifyId, name); }
      else { stats.noName++; console.log(`no-name  ${a.channelId ?? a.spotifyId}`); continue; }
    }
    if (SKIP_SP && a.channelId) { console.log(`name-only ${JSON.stringify(name)}  yt=${a.channelId}`); pairs.push({ name, channelId: a.channelId, spotifyId: null }); continue; }
    const other = a.channelId ? await spLookup(name) : await ytLookup(name);
    if (other) {
      stats.paired++;
      pairs.push({ name, channelId: a.channelId ?? other, spotifyId: a.spotifyId ?? other });
      console.log(`PAIR     ${JSON.stringify(name)}  yt=${a.channelId ?? other}  sp=${a.spotifyId ?? other}`);
    } else {
      stats.noMatch++;
      pairs.push({ name, channelId: a.channelId ?? null, spotifyId: a.spotifyId ?? null });
      console.log(`one-side ${JSON.stringify(name)}  (${a.channelId ? 'no spotify' : 'no youtube'} exact match)`);
    }
  } catch (e) { stats.errors++; console.error(`ERR ${a.channelId ?? a.spotifyId}: ${e.message}`); }
  await sleep(THROTTLE);
}

console.log(`\nnames recovered ${stats.named} | cross-paired ${stats.paired} | one-side ${stats.noMatch} | no name ${stats.noName} | errors ${stats.errors}`);

if (!DRY) {
  const store = { yt: {}, sp: {} };
  if (existsSync(OUT)) { const p = JSON.parse(readFileSync(OUT, 'utf8')); Object.assign(store.yt, p.yt ?? {}); Object.assign(store.sp, p.sp ?? {}); }
  for (const p of pairs) {
    const n = norm(p.name);
    if (p.channelId) store.yt[n] = p.channelId;
    if (p.spotifyId) store.sp[n] = p.spotifyId;
  }
  writeFileSync(OUT, JSON.stringify({ yt: store.yt, sp: store.sp, meta: { updatedAt: new Date().toISOString() } }, null, 1));
  console.log(`resolved.json updated (${Object.keys(store.yt).length} yt, ${Object.keys(store.sp).length} sp)`);
  // Merge: targets only cover entries new since the baseline, so earlier runs' names must survive.
  const NAMES = join(root, 'sources', 'resolved-names.json');
  const prevNames = existsSync(NAMES) ? JSON.parse(readFileSync(NAMES, 'utf8')) : {};
  writeFileSync(NAMES, JSON.stringify({ ...prevNames, ...Object.fromEntries(resolvedNames) }, null, 1));
}

// Build the public TEFA snapshot with the same league/identity logic as the website.
import { readFile, writeFile, rename } from 'node:fs/promises';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { buildResultsPage } from './build-results.mjs';

const output = process.env.TEFA_OUTPUT || 'league-snapshot.json';
const site = await readFile('index.html', 'utf8');
const embedded = site.match(/<script type="__bundler\/template">([\s\S]*?)<\/script>/);
if (!embedded) throw Error('TEFA template missing');
const template = JSON.parse(embedded[1]);
const script = template.match(/<script type="text\/x-dc" data-dc-script="">([\s\S]*?)<\/script>/);
if (!script) throw Error('TEFA app missing');
const localStorage = { getItem: () => null, setItem: () => {} };
class DCLogic {
  setState(update) { Object.assign(this.state, typeof update === 'function' ? update(this.state) : update); }
}
const context = { DCLogic, localStorage, window: { localStorage }, Date, setTimeout, clearTimeout, AbortController, console };
vm.runInNewContext(script[1] + '\nthis.appClass=Component;this.leagues=LEAGUES;this.season=SEASONS[0];this.version=ESPN_MATCH_SYNC_VERSION;this.finishedFixture=finishedFixture;this.summaryUrl=espnSummaryUrl;', context);
let saved;
try {
  saved = JSON.parse(await readFile(output, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const old = saved?.version === context.version ? saved.buckets : {};
const buckets = { ...old };
const seasonKey = context.season.key;
const requested = process.env.TEFA_LEAGUES?.split(',')?.filter(Boolean);
const leagues = context.leagues.filter(l => l.source !== 'tsdb' && (!requested || requested.includes(l.key)));
if (!leagues.length) throw Error('No matching leagues');
const now = new Date();
const nearby = new Set([-1, 0, 1, 2].map(n => {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + n, 1));
  return d.toISOString().slice(0, 7).replace('-', '');
}));
const call = promisify(execFile);
async function getJson(url, options = {}) {
  const u = new URL(url);
  if (!['site.api.espn.com'].includes(u.hostname) || u.protocol !== 'https:') throw Error('Unexpected upstream host');
  if (process.env.TEFA_HTTP_CURL === '1') {
    const { stdout } = await call('curl', ['-fsS','--max-time','10',u.href], {maxBuffer:12 * 1024 * 1024});
    return JSON.parse(stdout);
  }
  const timeLimit = AbortSignal.timeout(10500);
  const signal = options.signal ? AbortSignal.any([options.signal, timeLimit]) : timeLimit;
  const r = await fetch(u, { signal });
  if (!r.ok) throw Error('HTTP '+r.status);
  return r.json();
}
let good = 0, preserved = 0;
const updatedIds = new Set();
async function syncOne(league) {
  const app = new context.appClass();
  const id = app.bucketId(league.key, seasonKey);
  const previous = old?.[id];
  const cold = !previous?.fullSeedAt || Date.now() - Date.parse(previous.fullSeedAt) > 7 * 86400000;
  if (previous) app.state.store.buckets[id] = structuredClone(previous);
  else if (league.key === 'eng.1') app.seedBuiltin();
  app.fetchJson = getJson;
  if (!cold) {
    // Older verified months stay in the bucket. Refresh only months where results or dates can change.
    const real = app.fetchEspnScoreboard.bind(app);
    app.fetchEspnScoreboard = (l, month) => nearby.has(month) ? real(l, month) : Promise.resolve([]);
  }
  try {
    await app.syncLeagueData(league.key, seasonKey, { skipSummaries: true, skipFpl: true, skipOpenFootball: true });
    const data = app.bucket(league.key, seasonKey), matches = Object.values(data.fixtures);
    const verified = matches.filter(f => f.src === 'espn');
    if (!data.sources.espnScores?.ok) {
      throw Error('scoreboard incomplete: ' + (data.sources.espnScores?.err || 'no usable response'));
    }
    const standings = data.standings || [];
    const distinct = new Set(standings.map(r => r.code));
    if (!data.sources.table?.ok || data.standingsComputed || !standings.length ||
        distinct.size !== standings.length || standings.some(r => !r.code || !Number.isInteger(r.played) || r.played < 0)) {
      throw Error('official standings unavailable or invalid: ' + (data.sources.table?.err || 'no complete official table'));
    }
    if (!verified.length) throw Error('no verified fixtures');
    // Only completed matches count. A future or postponed fixture cannot hide a gap.
    // If the feed covers a different competition phase than the table, fail closed.
    // Keep the previous verified snapshot (when available) instead of replacing it.
    const counts = new Map(standings.map(r => [r.code, 0]));
    const seenFinished = new Set();
    for (const f of verified.filter(context.finishedFixture)) {
      if (!counts.has(f.home) || !counts.has(f.away) || f.home === f.away) {
        throw Error('completed fixture outside official standings: ' + f.home + '/' + f.away);
      }
      const id = String(f.espnId || '');
      if (!id || seenFinished.has(id)) throw Error('missing or duplicate completed ESPN match ID: ' + id);
      seenFinished.add(id);
      counts.set(f.home, counts.get(f.home) + 1);
      counts.set(f.away, counts.get(f.away) + 1);
    }
    const gaps = standings.filter(r => counts.get(r.code) !== r.played);
    if (gaps.length) {
      const sample = gaps.slice(0, 6).map(r => r.code + ' ' + counts.get(r.code) + '/' + r.played);
      throw Error('completed matches differ from official table for ' + gaps.length +
        ' clubs (fixtures/table: ' + sample.join(', ') + ')');
    }
    // Never ship estimated fixtures into the shared feed.
    data.fixtures = Object.fromEntries(verified.map(f=>[f.uid,f]));
    const finishedIds = new Set(verified.filter(context.finishedFixture).map(f => String(f.espnId)));
    data.summaries = Object.fromEntries(Object.entries(data.summaries || {}).filter(([eid, m]) =>
      finishedIds.has(eid) && m?.statVersion === 1));
    data.statsRetry = Object.fromEntries(Object.entries(data.statsRetry || {}).filter(([eid, retry]) =>
      finishedIds.has(eid) && retry > Date.now()));
    data.fullSeedAt = cold ? now.toISOString() : previous.fullSeedAt;
    buckets[id] = data;
    updatedIds.add(id);
    good++;
    console.log(league.key, verified.length+' fixtures', distinct.size+' clubs');
  } catch (error) {
    if (previous) preserved++;
    console.warn(league.key, previous ? 'retained last verified snapshot' : 'no validated snapshot', error.message);
  }
}
let next = 0;
await Promise.all(Array.from({ length: 2 }, async () => {
  while (next < leagues.length) await syncOne(leagues[next++]);
}));
if (!good) throw Error('No league was validated; existing file was not changed');

// Per-run budget with round-robin league coverage: never query every match in one burst.
const budget = 72;
const queue = [];
const ready = leagues.map(l => {
  const bid = l.key + '|' + seasonKey, data = buckets[bid];
  if (!data || !updatedIds.has(bid)) return null;
  const app = new context.appClass();
  const candidates = Object.values(data.fixtures)
    .filter(f => context.finishedFixture(f) && f.espnId && !data.summaries[f.espnId] && !data.statsRetry[f.espnId])
    .sort((a,b) => new Date(b.date) - new Date(a.date));
  return { league:l.key, data, app, candidates };
}).filter(Boolean).sort((a,b) => Object.keys(a.data.summaries).length - Object.keys(b.data.summaries).length);
while (queue.length < budget && ready.some(r => r.candidates.length)) {
  for (const r of ready) {
    if (queue.length >= budget) break;
    if (r.candidates.length) queue.push([r, r.candidates.shift()]);
  }
}
let statNext = 0, statsNew = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (statNext < queue.length) {
    const [r, match] = queue[statNext++], id = String(match.espnId);
    try {
      const raw = await getJson(context.summaryUrl(r.league) + '?event=' + encodeURIComponent(id) + '&enable=lineups,rosters');
      const status = raw.header?.competitions?.[0]?.status?.type;
      if (status && status.completed === false) throw Error('not confirmed finished');
      const m = r.app.parseSummary(raw, match.home, match.away, r.data.teams);
      if (!m || (!Object.values(m.home).some(Number.isFinite) &&
          !Object.values(m.away).some(Number.isFinite) && !Object.values(m.goals?.coverage || {}).some(Boolean))) {
        r.data.statsRetry[id] = Date.now() + 24 * 3600000;
        continue;
      }
      // Compact stats only. Opening a match still loads the full lineups and timeline on demand.
      delete m.lineups;
      r.data.summaries[id] = m;
      statsNew++;
    } catch (error) {
      r.data.statsRetry[id] = Date.now() + 2 * 3600000;
      console.warn('summary',r.league,id,error.message);
    }
  }
}));
console.log('Added', statsNew, 'verified match summaries from', queue.length, 'requests.');
for (const key of Object.keys(buckets)) if (!key.endsWith('|'+seasonKey)) delete buckets[key];
await writeFile(output+'.tmp', JSON.stringify({ version:context.version, generatedAt:now.toISOString(), buckets })+'\n');
if (!process.env.TEFA_OUTPUT && !process.env.TEFA_LEAGUES) {
  const page = buildResultsPage({version:context.version, generatedAt:now.toISOString(), buckets}, Object.fromEntries(context.leagues.map(l=>[l.key,l.label])), +now);
  await writeFile('resultat.html.tmp',page);
}
await rename(output+'.tmp', output);
if (!process.env.TEFA_OUTPUT && !process.env.TEFA_LEAGUES) await rename('resultat.html.tmp','resultat.html');
console.log('Published',good,'updated;',preserved,'unchanged after source errors.');

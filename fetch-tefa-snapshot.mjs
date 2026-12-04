// Build the public TEFA snapshot with the same league/identity logic as the website.
import { readFile, writeFile, rename } from 'node:fs/promises';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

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
vm.runInNewContext(script[1] + '\nthis.appClass=Component;this.leagues=LEAGUES;this.season=SEASONS[0];this.version=ESPN_MATCH_SYNC_VERSION;', context);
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
    const distinct = new Set(data.standings?.map(r => r.code));
    const availability = code => verified.some(f => f.home === code || f.away === code);
    const coverage = data.standings?.every(row => !row.played || availability(row.code));
    if (!data.sources.espnScores?.ok || !data.sources.table?.ok || data.standingsComputed ||
        !data.standings?.length || distinct.size !== data.standings.length || !coverage || !verified.length) {
      throw Error('source coverage did not pass validation');
    }
    // Never ship estimated fixtures into the shared feed.
    data.fixtures = Object.fromEntries(verified.map(f=>[f.uid,f]));
    data.summaries = {};
    data.fullSeedAt = cold ? now.toISOString() : previous.fullSeedAt;
    buckets[id] = data;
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
for (const key of Object.keys(buckets)) if (!key.endsWith('|'+seasonKey)) delete buckets[key];
await writeFile(output+'.tmp', JSON.stringify({ version:context.version, generatedAt:now.toISOString(), buckets })+'\n');
await rename(output+'.tmp', output);
console.log('Published',good,'updated;',preserved,'unchanged after source errors.');

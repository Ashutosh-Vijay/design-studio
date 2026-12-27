// The Dashboard's reading of one organization or business group (PLAN 6.2): Exchange's assets and who published
// them, API Governance (is it on, what it covers, what conforms), API Manager (what's managed where) and Runtime
// Manager (what runs where). Each product is read on its own: a person with access to only some of them sees
// those, and the rest say why they're missing (access). Every call is a GET (or a Graph API read query) through
// anypoint_api, and call() refuses anything else on these paths. No UI in here, so the AI tools use it too.
import { invoke } from '@tauri-apps/api/core';
import { appCacheDir } from '@tauri-apps/api/path';
import { assetVersions, cmpVersion, compareModels, type Change, type Version } from './sync';
import { S as X, col, linkTo, sheetName, workbook, type Cell, type Sheet } from './xlsx';

type Reply = { status: number; json: any; text: string };
// A request that can't be sent at all (a dropped connection, among the dozens a reading makes) is tried once more;
// if that fails too it comes back as status 599 (LOST), so only the part that asked for it says so, not the whole reading.
const LOST = 599;
const send = async (args: Record<string, unknown>): Promise<Reply> => {
  for (let n = 0; ; n++) {
    try { return await invoke<Reply>('anypoint_api', args); }
    catch (e) { if (n) return { status: LOST, json: null, text: String(e).replace(/^Error: /, '') }; await new Promise((ok) => setTimeout(ok, 500)); }
  }
};
const get = (path: string, env?: { org: string; env: string }) => send({ method: 'GET', path, org: env?.org ?? null, env: env?.env ?? null });
const graph = (query: string) => send({ method: 'POST', path: '/graph/api/v2/graphql', body: { query } });
// The US Exchange's public Graph API, no sign-in (the Upgrade check: MuleSoft's connectors, every version).
const publicGraph = (query: string) => invoke<Reply>('exchange_public_graph', { query }).catch((e) => ({ status: LOST, json: null, text: String(e) }));

export type Gov = 'failing' | 'validating' | 'conformant' | 'none';
export type Api = {
  groupId: string; assetId: string; name: string; type: string; kind: 'api' | 'fragment' | 'other';
  version: string; versionGroup: string; stable: boolean;
  published: number; byId: string; by: string; // by: the publisher's name, once it's known
  gov: Gov; pass: number; fail: number; rulesets: number; urn: string | null; govAt: number;
  managed: { env: string; version: string; status: string }[];
  tags?: string[]; // Exchange's tags and category values, in lower case
  versions?: Version[]; // every version (the Graph API gives them at once; otherwise read in the background)
  counts?: Counts | null; // endpoints and the rest, from the latest version's spec (null: couldn't be read)
};
export type Profile = { id: string; name: string; live: boolean; filter: string; rulesets: string[]; total: number; pass: number; fail: number };
export type Env = { id: string; name: string; type: string; production: boolean };
export type Instance = { env: string; production: boolean; groupId: string; assetId: string; name: string; version: string; label: string; status: string; endpoint: string; id: string; technology: string };
export type App = { env: string; production: boolean; name: string; runtime: string; status: string; health: 'up' | 'down' | 'other'; mule: string; updated: number; url: string };
// ok: read. denied: this account isn't allowed (401 or 403). off: not in the organization's subscription.
// error: Anypoint answered something else (said in why). For each product the dashboard reads.
export type Access = 'ok' | 'denied' | 'off' | 'error';
export type Section = 'exchange' | 'governance' | 'apimanager' | 'runtime';
export const SECTION_LABEL: Record<Section, string> = { exchange: 'Exchange', governance: 'API Governance', apimanager: 'API Manager', runtime: 'Runtime Manager' };
export type Reading = {
  org: { id: string; name: string }; at: number;
  access: Record<Section, Access>; why: Partial<Record<Section, string>>;
  // on: profiles are checking APIs. empty: the organization has API Governance but no active profile.
  governance: 'on' | 'empty' | 'off' | 'unknown'; limit: number | null;
  severity: { high: number; medium: number; low: number };
  profiles: Profile[]; apis: Api[];
  environments: Env[]; instances: Instance[]; apps: App[];
  notes: string[]; // anything else worth knowing, in plain words
  contracts: Map<string, Contract[] | string>; contractsDenied?: boolean; // by API instance id (readContracts); a string says why it couldn't be read
  contractsRead: Set<string>; contractsBusy: Map<string, Promise<void>>; // read since this reading, and being read now
};

const kindOf = (type: string): Api['kind'] => (/api$/.test(type) ? 'api' : type.includes('fragment') || type === 'oas-components' ? 'fragment' : 'other');
export const KIND_LABEL: Record<string, string> = { 'rest-api': 'REST', 'http-api': 'HTTP', 'soap-api': 'SOAP', 'evented-api': 'AsyncAPI', 'async-api': 'AsyncAPI', 'graphql-api': 'GraphQL', 'grpc-api': 'gRPC', 'raml-fragment': 'Fragment', 'oas-components': 'Fragment', ruleset: 'Ruleset', custom: 'Custom', extension: 'Connector', 'mule-application': 'Mule app', example: 'Example', template: 'Template', policy: 'Policy' };
export const kindLabel = (type: string) => KIND_LABEL[type] ?? type.replace(/-/g, ' ');
const err = (e: unknown) => String(e).replace(/^Error: /, '');
const denied = (r: Reply) => r.status === 401 || r.status === 403;
const message = (r: Reply) => String(r.json?.message ?? r.json?.errors?.[0]?.message ?? r.json?.error?.[0]?.message ?? '').slice(0, 160);
const said = (what: string, r: Reply) => denied(r) ? `This account isn't allowed to read ${what}.` : r.status === LOST ? `${what} couldn't be reached. ${r.text}`.trim() : `${what} answered ${r.status}${message(r) ? `: ${message(r)}` : ''}.`;

// Business groups the person is in (Design Center's org picker): the dashboard reads one at a time.
export async function groups(): Promise<{ id: string; name: string }[]> {
  const r = await get('/accounts/api/me');
  return (r.json?.user?.memberOfOrganizations ?? []).map((o: { id: string; name: string }) => ({ id: o.id, name: o.name }));
}

export async function read(org: { id: string; name: string }, step: (text: string) => void = () => {}): Promise<Reading> {
  const notes: string[] = [];
  const access: Reading['access'] = { exchange: 'ok', governance: 'ok', apimanager: 'ok', runtime: 'ok' };
  const why: Reading['why'] = {};

  // ---------- Exchange: Graph API first (every version and its publisher in one query), the search if that fails ----------
  step('Reading Exchange…');
  let apis: Api[] = [];
  try { apis = await fromGraph(org.id, step); }
  catch (e) {
    const r = e as Reply;
    if (r?.status && denied(r)) { access.exchange = 'denied'; why.exchange = said('Exchange', r); }
    else {
      try { apis = await fromSearch(org.id, step, notes); }
      catch (e2) { const r2 = e2 as Reply; access.exchange = r2?.status && denied(r2) ? 'denied' : 'error'; why.exchange = r2?.status ? said('Exchange', r2) : err(e2); }
    }
  }

  // ---------- Governance: the entitlement says whether the organization has it; the console's own readings say the rest ----------
  step('Reading API Governance…');
  let governance: Reading['governance'] = 'unknown', limit: number | null = null;
  const severity = { high: 0, medium: 0, low: 0 };
  let profiles: Profile[] = [];
  const ent = await get(`/accounts/api/organizations/${org.id}/entitlements/apiGovernance`).catch(() => null);
  limit = typeof ent?.json?.values?.apisPerMonth === 'number' ? ent.json.values.apisPerMonth : null;
  if (ent && ent.status < 300 && ent.json?.values?.enabled === false) { governance = 'off'; access.governance = 'off'; }
  else {
    const q = `organization=${org.id}`, x = '/governance/xapi/api/v1';
    // Its server errors come and go (a 500 on one reading, fine on the next), so each call gets a second try.
    const twice = async (p: string) => { const r = await get(p); return r.status >= 500 ? get(p) : r; };
    try {
      const [stats, plist, pstats, targets] = await Promise.all([twice(`${x}/stats/tenant?${q}`), twice(`${x}/profiles?${q}`), twice(`${x}/stats/tenant/profiles?${q}`), twice(`${x}/stats/tenant/targets?${q}`)]);
      const bad = [stats, plist, pstats, targets].find((r) => r.status >= 300 || r.json == null);
      if (bad) { access.governance = denied(bad) ? 'denied' : 'error'; why.governance = said('API Governance', bad); }
      else {
        Object.assign(severity, { high: stats.json.failed?.high ?? 0, medium: stats.json.failed?.medium ?? 0, low: stats.json.failed?.low ?? 0 });
        const counts = new Map<string, { total: number; pass: number; fail: number }>((pstats.json.profiles ?? []).map((p: any) => [p.id?.id, { total: p.total ?? 0, pass: p.pass ?? 0, fail: p.fail ?? 0 }]));
        profiles = (Array.isArray(plist.json) ? plist.json : []).map((p: any) => ({
          id: p.id, name: p.name, live: p.status === 'LIVE', filter: p.filter ?? '',
          // gav://group/asset/version: the asset's name is enough to recognise a ruleset.
          rulesets: (p.rulesets ?? []).map((r: { version?: string; uri?: string }) => (r.version ?? r.uri ?? '').replace(/^gav:\/\/[^/]+\//, '').replace('/', ' ')),
          ...(counts.get(p.id) ?? { total: 0, pass: 0, fail: 0 }),
        }));
        governance = profiles.some((p) => p.live) ? 'on' : 'empty';
        // A target is one API's version group under the active profiles: urn:ms:{org}:api-project::{assetId}/{versionGroup}.
        const names = new Map<string, string>();
        // Exchange answers an account without its permission with an empty list, not a refusal (proven). APIs that
        // governance knows and Exchange didn't list mean exactly that: their rows come from governance.
        const exchangeEmpty = access.exchange === 'ok' && !apis.length && (targets.json.targets ?? []).length > 0;
        if (exchangeEmpty) { access.exchange = 'denied'; why.exchange = "Exchange listed nothing, though API Governance checks APIs here: this account most likely lacks the Exchange Viewer permission."; }
        for (const t of targets.json.targets ?? []) {
          // The id comes in two forms, both seen on real organizations: urn:ms:{org}:api-project::{assetId}/{versionGroup},
          // and gav://{org}/{assetId}/{version} (the version that was checked).
          const id = String(t.id?.id ?? ''), gav = id.startsWith('gav://');
          const m = gav ? /^gav:\/\/([^/]+)\/(.+)\/([^/]+)$/.exec(id) : /^urn:ms:([^:]+):[^:]*::(.+)\/([^/]+)$/.exec(id); if (!m) continue;
          if (t.owner?.id && t.owner?.label) names.set(t.owner.id, t.owner.label);
          let a = apis.find((y) => y.groupId === m[1] && y.assetId === m[2] && (gav || y.versionGroup === m[3] || !y.versionGroup));
          // Without Exchange, governance is the only list of APIs this account can see: its rows come from here.
          if (!a && access.exchange !== 'ok') {
            a = { groupId: m[1], assetId: m[2], name: t.id?.label || m[2], type: t.targetType ?? 'rest-api', kind: 'api', version: m[3], versionGroup: gav ? '' : m[3], stable: true,
              published: 0, byId: t.owner?.id ?? '', by: t.owner?.label ?? '', gov: 'none', pass: 0, fail: 0, rulesets: 0, urn: null, govAt: 0, managed: [], versions: [] };
            apis.push(a);
          }
          if (!a) continue;
          const done = (t.pass ?? 0) + (t.fail ?? 0) + (t.error ?? 0), at = Date.parse(t.time ?? '') || 0;
          Object.assign(a, { urn: t.id.id, pass: t.pass ?? 0, fail: (t.fail ?? 0) + (t.error ?? 0), rulesets: t.total ?? 0, govAt: at,
            // Fewer results than rulesets: Anypoint is still validating it (its console says "In validation 0/2").
            gov: (t.fail ?? 0) + (t.error ?? 0) > 0 ? 'failing' : done < (t.total ?? 0) || !t.total ? 'validating' : 'conformant' });
        }
        for (const a of apis) if (!a.by && names.has(a.byId)) a.by = names.get(a.byId)!;
        const shown = (targets.json.targets ?? []).length, all = targets.json.pageData?.total ?? shown;
        if (shown < all) notes.push(`API Governance listed ${shown} of ${all} governed APIs.`);
      }
    } catch (e) { access.governance = 'error'; why.governance = `API Governance couldn't be read: ${err(e)}.`; }
  }

  // ---------- Environments, then API Manager and Runtime Manager in each (design environments run nothing) ----------
  step('Reading API Manager and Runtime Manager…');
  let environments: Env[] = [];
  const instances: Instance[] = [], apps: App[] = [];
  const envs = await get(`/accounts/api/organizations/${org.id}/environments`).catch(() => null);
  // No environments at all means no permission to see them (every organization has at least one); Anypoint answers
  // that with an empty list as often as with a refusal (proven).
  if (!envs || envs.status >= 300 || !(envs.json?.data ?? []).length) {
    for (const s of ['apimanager', 'runtime'] as const) { access[s] = envs && (denied(envs) || envs.status < 300) ? 'denied' : 'error'; why[s] = envs ? (envs.status < 300 || denied(envs) ? "This account can't see the organization's environments, which API Manager and Runtime Manager need (the View Environment permission)." : said('The environments list', envs)) : "The environments couldn't be read."; }
  } else {
    environments = (envs.json?.data ?? []).map((e: { id: string; name: string; type: string; isProduction?: boolean }) => ({ id: e.id, name: e.name, type: e.type, production: !!e.isProduction || e.type === 'production' }));
    const run = environments.filter((e) => e.type !== 'design');
    const [mgr, rt] = await Promise.all([
      // API Manager answers a page at a time (total is the number of assets): every page is read.
      Promise.all(run.map(async (e) => {
        const page = (offset: number) => get(`/apimanager/api/v1/organizations/${org.id}/environments/${e.id}/apis?limit=100&offset=${offset}`);
        const r = await page(0);
        for (let n = 0; n < 40 && r.status < 300 && Array.isArray(r.json?.assets) && r.json.assets.length < (r.json.total ?? 0); n++) {
          const more = await page(r.json.assets.length);
          if (more.status >= 300 || !more.json?.assets?.length) { notes.push(`API Manager listed ${r.json.assets.length} of ${r.json.total} APIs in ${e.name}.`); break; }
          r.json.assets.push(...more.json.assets);
        }
        return { e, r };
      })),
      Promise.all(run.map(async (e) => ({ e, r: await get('/armui/api/v1/applications', { org: org.id, env: e.id }) }))),
    ]);
    const deniedAll = (l: { r: Reply }[]) => l.length > 0 && l.every((x) => denied(x.r));
    if (deniedAll(mgr)) { access.apimanager = 'denied'; why.apimanager = said('API Manager', mgr[0].r); }
    for (const { e, r } of mgr) {
      if (r.status >= 300) { if (access.apimanager === 'ok') notes.push(`API Manager's ${e.name} couldn't be read (${r.status === LOST ? 'no connection' : r.status}).`); continue; }
      for (const asset of r.json?.assets ?? []) for (const i of asset.apis ?? []) {
        instances.push({ env: e.name, production: e.production, groupId: asset.groupId ?? '', assetId: asset.assetId ?? '', name: asset.exchangeAssetName ?? asset.assetId ?? '',
          version: i.assetVersion ?? '', label: i.instanceLabel ?? '', status: i.status ?? '', endpoint: i.endpointUri ?? i.endpoint?.uri ?? '', id: String(i.id ?? ''), technology: i.technology ?? '' });
      }
    }
    if (deniedAll(rt)) { access.runtime = 'denied'; why.runtime = said('Runtime Manager', rt[0].r); }
    for (const { e, r } of rt) {
      if (r.status >= 300) { if (access.runtime === 'ok') notes.push(`Runtime Manager's ${e.name} couldn't be read (${r.status === LOST ? 'no connection' : r.status}).`); continue; }
      // Each kind of runtime answers on its own: one the subscription lacks (CloudHub 1 on newer organizations) says so, quietly.
      for (const x of r.json?.error ?? []) if (!/entitlement/i.test(`${x.reason ?? ''} ${x.message ?? ''}`)) notes.push(x.status === 401 || x.status === 403 ? `This account can't read ${runtimeLabel(x.targetType)} apps in ${e.name}.` : `Runtime Manager couldn't list ${runtimeLabel(x.targetType)} apps in ${e.name} (${x.status ?? 'no answer'}).`);
      for (const x of r.json?.data ?? []) apps.push(appOf(x, e));
      if (typeof r.json?.total === 'number' && (r.json?.data ?? []).length < r.json.total) notes.push(`Runtime Manager listed ${r.json.data.length} of ${r.json.total} apps in ${e.name}.`);
    }
  }
  for (const i of instances) { const a = apis.find((y) => y.assetId === i.assetId && y.groupId === i.groupId); if (a) a.managed.push({ env: i.env, version: i.version, status: i.status }); }
  // API Manager manages APIs that Exchange didn't list: the same empty answer, so the same conclusion.
  if (access.exchange === 'ok' && !apis.length && instances.length) { access.exchange = 'denied'; why.exchange = 'Exchange listed nothing, though API Manager manages APIs here: this account most likely lacks the Exchange Viewer permission.'; }

  const reading: Reading = { org, at: Date.now(), access, why, governance, limit, severity, profiles, apis, environments, instances, apps, notes, contracts: new Map(), contractsRead: new Set(), contractsBusy: new Map() };
  remember(reading);
  return reading;
}

const tagsOf = (a: { labels?: string[]; categories?: { value?: string[] | string }[] }) => [...(a.labels ?? []), ...(a.categories ?? []).flatMap((c) => c.value ?? [])].map((x) => String(x).toLowerCase());
// Every version of every asset, newest first per asset, with the publisher's name: one query a page. Throws the
// reply when Anypoint refuses, so the caller can tell "not allowed" from "the Graph API isn't answering".
async function fromGraph(org: string, step: (t: string) => void): Promise<Api[]> {
  type G = { groupId: string; assetId: string; version: string; versionGroup: string; name: string; type: string; status: string; createdDate: string; labels?: string[]; categories?: { value?: string[] | string }[]; createdBy?: { userName?: string; firstName?: string; lastName?: string } };
  const all: G[] = [];
  for (let offset = 0; offset < 20000; offset += 250) {
    // Development versions come only when every status is asked for by name (proven 2026-11-15).
    const r = await graph(`{ assets(organizationIds: ["${org}"], latestVersionsOnly: false, isGenerated: false, status: [development, published, deprecated], limit: 250, offset: ${offset}) { groupId assetId version versionGroup name type status createdDate labels categories { value } createdBy { userName firstName lastName } } }`);
    if (r.status >= 300 || !Array.isArray(r.json?.data?.assets)) throw r;
    all.push(...r.json.data.assets.filter((a: G) => a.groupId === org));
    step(`Reading Exchange… ${all.length} versions`);
    if (r.json.data.assets.length < 250) break;
  }
  // An empty answer isn't trusted: for some permissions the Graph API lists nothing while the REST search lists
  // the assets (proven 2026-11-15 with a real user who had API Manager and Runtime Manager only). Throwing the
  // (200) reply sends read() to the search.
  if (!all.length) throw { status: 200, json: null, text: 'The Graph API listed nothing.' };
  const byAsset = new Map<string, G[]>();
  for (const v of all) { const k = `${v.groupId}/${v.assetId}`; byAsset.set(k, [...(byAsset.get(k) ?? []), v]); }
  return [...byAsset.values()].map((vs) => {
    vs.sort((a, b) => cmpVersion(b.version, a.version));
    // The asset's current version, as Exchange shows it: the newest Stable one, or the newest at all when none is Stable yet.
    const latest = vs.find((v) => v.status === 'published') ?? vs.find((v) => v.status !== 'deprecated') ?? vs[0];
    const who = (v: G) => [v.createdBy?.firstName, v.createdBy?.lastName].filter(Boolean).join(' ') || v.createdBy?.userName || '';
    return {
      groupId: latest.groupId, assetId: latest.assetId, name: latest.name || latest.assetId, type: latest.type ?? '', kind: kindOf(latest.type ?? ''),
      version: latest.version, versionGroup: latest.versionGroup ?? '', stable: latest.status !== 'development',
      published: Date.parse(latest.createdDate) || 0, byId: '', by: who(latest),
      tags: tagsOf(latest),
      gov: 'none' as Gov, pass: 0, fail: 0, rulesets: 0, urn: null, govAt: 0, managed: [],
      versions: vs.map((v) => ({ version: v.version, status: v.status, created: Date.parse(v.createdDate) || 0, by: who(v) })),
    };
  });
}

// Exchange's REST search: each asset's latest version; who published the rest is read later (details).
async function fromSearch(org: string, step: (t: string) => void, notes: string[]): Promise<Api[]> {
  const assets: any[] = [];
  for (let offset = 0; offset < 5000; offset += 100) {
    const r = await get(`/exchange/api/v2/assets/search?organizationId=${org}&limit=100&offset=${offset}`);
    if (r.status >= 300 || !Array.isArray(r.json)) { if (!offset) throw r; notes.push(`Exchange stopped after ${assets.length} assets (${r.status}).`); break; }
    assets.push(...r.json.filter((a) => a.groupId === org || a.organizationId === org));
    step(`Reading Exchange… ${assets.length} assets`);
    if (r.json.length < 100) break;
  }
  return assets.map((a) => ({
    groupId: a.groupId, assetId: a.assetId, name: a.name || a.assetId, type: a.type ?? '', kind: kindOf(a.type ?? ''),
    version: a.version ?? '', versionGroup: a.versionGroup ?? '', stable: a.status !== 'development',
    published: Date.parse(a.createdAt ?? a.createdDate ?? '') || 0, byId: a.createdById ?? '', by: '', tags: tagsOf(a),
    gov: 'none', pass: 0, fail: 0, rulesets: 0, urn: null, govAt: 0, managed: [],
  }));
}

// Runtime Manager's list covers every kind of runtime. Its fields differ by kind, so each is read where it may be.
const runtimeLabel = (t?: string) => ({ MC: 'CloudHub 2', CLOUDHUB: 'CloudHub', SERVER: 'Hybrid', SERVER_GROUP: 'Hybrid', CLUSTER: 'Hybrid', RTF: 'Runtime Fabric', RUNTIME_FABRIC: 'Runtime Fabric' } as Record<string, string>)[String(t ?? '').toUpperCase()] ?? (t ? String(t) : 'Runtime');
function appOf(x: any, e: Env): App {
  const t = x.target ?? {};
  const kind = t.provider === 'MC' ? (/fabric/i.test(t.type ?? t.subtype ?? '') ? 'RTF' : 'MC') : t.type ?? x.targetType ?? x.type;
  const status = String(x.application?.status ?? x.lastReportedStatus ?? x.applicationStatus ?? x.status ?? x.state ?? '');
  // Hybrid: the app's status is its last report, which stays "started" after its server stops answering. The
  // server's own status (target.status: RUNNING, DISCONNECTED) says whether that report can still be trusted.
  const gone = /^(SERVER|SERVER_GROUP|CLUSTER)$/i.test(String(t.type ?? '')) && !!t.status && !/^(RUNNING|STARTED)$/i.test(String(t.status));
  const words = status.replace(/_/g, ' ').toLowerCase();
  return {
    env: e.name, production: e.production, name: x.name ?? x.artifact?.name ?? x.domain ?? '', runtime: runtimeLabel(kind), status: gone ? `${words || 'unknown'}, server ${String(t.status).replace(/_/g, ' ').toLowerCase()}` : words,
    health: gone ? 'down' : /^(RUNNING|STARTED|DEPLOYED|APPLIED)$/i.test(status) ? 'up' : /FAIL|STOPPED|UNDEPLOY|NOT_RUNNING|ERROR|DISCONNECTED/i.test(status) ? 'down' : 'other',
    // Hybrid (seen on a real org): target.runtimeVersion and artifact.lastUpdateTime, in milliseconds.
    mule: String(x.currentRuntimeVersion ?? t.runtimeVersion ?? x.muleVersion?.version ?? x.muleVersion ?? x.runtimeVersion ?? ''),
    updated: ((v) => typeof v === 'number' ? v : Date.parse(v ?? '') || 0)(x.artifact?.lastUpdateTime ?? x.lastModifiedDate ?? x.lastUpdateTime ?? x.lastModified ?? x.updated),
    url: x.publicUrl ?? t.deploymentSettings?.http?.inbound?.publicUrl ?? (x.fullDomain ? `https://${x.fullDomain}` : ''),
  };
}

// Who published each version, when the Graph API couldn't say: the asset's own Exchange record, a few at a time in
// the background, newest first. tick is called as each lands. Stops when alive() says the screen moved on.
export async function details(apis: Api[], tick: () => void, alive: () => boolean) {
  // Exchange names a publisher by user name, governance by their own name. Where one asset has both, the pair is
  // learnt, and everyone is shown by their own name wherever it's known.
  const known = new Map<string, string>();
  const queue = [...apis].filter((a) => !a.versions).sort((a, b) => b.published - a.published);
  if (!queue.length) return;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let a = queue.shift(); a && alive(); a = queue.shift()) {
      try {
        const v = await assetVersions(a.groupId, a.assetId, a.version);
        a.versions = v?.versions ?? [];
        const latest = a.versions.find((x) => x.version === a.version) ?? a.versions[0];
        if (latest?.by && a.by && a.by !== latest.by) known.set(latest.by, a.by); else if (latest?.by) a.by = latest.by;
      } catch { a.versions = []; }
      tick();
    }
  }));
  for (const a of apis) { a.by = known.get(a.by) ?? a.by; for (const v of a.versions ?? []) v.by = known.get(v.by) ?? v.by; }
  tick();
}

// ---------- Environments: one row per API, what runs and what's managed in each environment, and who may call it ----------
export type EnvCell = { apps: App[]; instances: Instance[] };
export type EnvRow = { key: string; name: string; api?: Api; layer: number; auto: number; // auto: the layer without the person's own choice
  cells: Map<string, EnvCell> };
export const LAYERS = ['Experience', 'Process', 'System', 'Other'];
// Which layer an API is in, for the grid's groups. Anypoint has no field for it, so: what the organization says in
// Exchange (a tag or category: sapi, "System API", "Process layer"), then its name (orders-sapi, papi-orders,
// orders-process-api; s-orders-api only where names start with x- or e-, p- and s-, so e-commerce-api isn't an
// Experience API). An organization that doesn't work in layers (under half are recognised) gets one list, A to Z.
function setLayers(rows: EnvRow[], own: Record<string, number>) {
  const at = (m: RegExpExecArray | null) => (m ? [1, 2, 3].findIndex((n) => m[n]) : -1);
  const starts = new Set(rows.map((x) => /^([exps])[-_]/i.exec(x.name)?.[1].toLowerCase())), letters = starts.has('p') && starts.has('s') && (starts.has('x') || starts.has('e'));
  for (const x of rows) {
    let n = -1;
    for (const tag of x.api?.tags ?? []) if (n < 0) n = at(/^(?:(eapi|xapi|exp|experience)|(papi|prc|process)|(sapi|sys|system))s?(?:[-_ ]?(?:apis?|layer))?$/.exec(tag));
    if (n < 0) n = at(/(?:^|[-_. ])(?:(eapi|xapi)|(papi)|(sapi))(?=$|[-_. ])/i.exec(x.name));
    if (n < 0) n = at(/(?:^|[-_. ])(?:(exp|experience)|(prc|process)|(sys|system))[-_. ]?api(?=$|[-_. ])/i.exec(x.name));
    if (n < 0 && letters) n = at(/^(?:([ex])|(p)|(s))[-_]/i.exec(x.name));
    x.layer = n < 0 ? 3 : n;
  }
  if (rows.filter((x) => x.layer < 3).length * 2 < rows.length) for (const x of rows) x.layer = 3;
  for (const x of rows) { x.auto = x.layer; x.layer = own[x.key] ?? x.auto; }
}
// The layers someone set by hand, per organization, on this computer.
export const savedLayers = (org: string): Record<string, number> => { try { return JSON.parse(localStorage.getItem(`ads.dash.layers:${org}`) || '{}'); } catch { return {}; } };
export const saveLayers = (org: string, l: Record<string, number>) => { try { localStorage.setItem(`ads.dash.layers:${org}`, JSON.stringify(l)); } catch { /* no storage: only for this session */ } };
const ENV_WORD = /^(dev|development|sit|qa|uat|stg|stage|staging|test|tst|prod|prd|production|preprod|nonprod|sandbox|sbx)\d*$/;
// Runtime Manager and API Manager don't name each other, so an app is matched to its API by name: as it is, then
// without the environment it carries (orders-sapi-uat, dev-orders-sapi), then without a version (orders-sapi-v1).
function appNames(name: string, env: string) {
  const plain = name.toLowerCase().split(/[-_.\s]+/).filter(Boolean).join('-'), e = env.toLowerCase().split(/[-_.\s]+/).filter(Boolean).join('-');
  let s = plain;
  if (s.endsWith(`-${e}`)) s = s.slice(0, -e.length - 1); else if (s.startsWith(`${e}-`)) s = s.slice(e.length + 1);
  const t = s.split('-');
  while (t.length > 1 && ENV_WORD.test(t[t.length - 1])) t.pop();
  while (t.length > 1 && ENV_WORD.test(t[0])) t.shift();
  s = t.join('-');
  return [plain, s, s.replace(/-v\d+$/, '')];
}
export function envRows(r: Reading, own: Record<string, number> = {}): EnvRow[] {
  const rows = new Map<string, EnvRow>(), byName = new Map<string, EnvRow>();
  const cellOf = (row: EnvRow, env: string) => { const c = row.cells.get(env) ?? { apps: [], instances: [] }; row.cells.set(env, c); return c; };
  const norm = (s: string) => s.toLowerCase().split(/[-_.\s]+/).filter(Boolean).join('-');
  for (const i of r.instances) {
    const key = `${i.groupId}/${i.assetId}`;
    let row = rows.get(key);
    if (!row) {
      row = { key, name: i.assetId || i.name, api: r.apis.find((a) => a.assetId === i.assetId && a.groupId === i.groupId), layer: 3, auto: 3, cells: new Map() };
      rows.set(key, row);
      for (const n of [norm(i.assetId), norm(i.name)]) if (n && !byName.has(n)) byName.set(n, row);
    }
    cellOf(row, i.env).instances.push(i);
  }
  for (const a of r.apps) {
    const names = appNames(a.name, a.env);
    let row = names.map((n) => byName.get(n)).find(Boolean);
    if (!row) { // nothing in API Manager by that name: its own row, one for the app across its environments
      row = { key: `app:${names[1]}`, name: names[1], layer: 3, auto: 3, cells: new Map(), api: r.apis.find((x) => x.kind === 'api' && names.includes(norm(x.assetId))) };
      rows.set(row.key, row); byName.set(names[1], row);
    }
    cellOf(row, a.env).apps.push(a);
  }
  setLayers([...rows.values()], own);
  return [...rows.values()].sort((a, b) => a.layer - b.layer || a.name.localeCompare(b.name));
}
// down: an app there isn't running. idle: managed, with no app there. loose: running, and not in API Manager.
// quiet: running, but API Manager hasn't heard from it (Autodiscovery). none: nothing there.
export type EnvState = 'up' | 'down' | 'idle' | 'loose' | 'quiet' | 'none';
export function envState(c: EnvCell | undefined, r: Reading): EnvState {
  if (!c) return 'none';
  if (r.access.runtime !== 'ok') return c.instances.some((i) => /^active$/i.test(i.status)) ? 'up' : 'idle';
  if (c.apps.some((a) => a.health === 'down')) return 'down';
  if (!c.apps.length) return 'idle';
  if (r.access.apimanager !== 'ok') return 'up';
  return !c.instances.length ? 'loose' : c.instances.some((i) => /^active$/i.test(i.status)) ? 'up' : 'quiet';
}
// The environments that have something, in the order work moves through them, production last.
export function envColumns(r: Reading): Env[] {
  const rank = (e: Env) => { const n = e.name.toLowerCase(); const i = [/sandbox|sbx/, /dev/, /sit|test|tst/, /qa/, /uat/, /stg|stag|pre/, /prod|prd/].findIndex((x) => x.test(n)); return (e.production ? 100 : 0) + (i < 0 ? 3.5 : i); };
  return r.environments.filter((e) => r.instances.some((i) => i.env === e.name) || r.apps.some((a) => a.env === e.name))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}
// The shortest names that still tell the environments apart: D, S, U, U2, P1 … (the full name is in each tooltip).
export function shortEnvs(envs: Env[]): Map<string, string> {
  const at = (s: string, n: number) => { const m = /^(.*?)[-_ ]?(\d*)$/.exec(s)!; return m[1].replace(/[-_ ]+/g, '').slice(0, n).toUpperCase() + m[2]; };
  return new Map(envs.map((e) => { let n = 1; while (n < 6 && envs.some((x) => x !== e && at(x.name, n) === at(e.name, n))) n++; return [e.name, at(e.name, n)]; }));
}

// Which client apps have a contract on an API instance. One request per instance, six at a time. The Dashboard reads
// them all in the background once an organization is read; a view that needs some of them sooner calls this too, and
// the two share the work: nothing is asked for twice. Kept with the reading.
export type Contract = { app: string; state: 'approved' | 'pending' | 'rejected' | 'revoked'; since: number; tier: string };
const BEST: Contract['state'][] = ['approved', 'pending', 'rejected', 'revoked'];
export async function readContracts(r: Reading, instances: Instance[], tick: () => void, alive: () => boolean) {
  const queue = instances.filter((i) => !r.contractsRead.has(i.id) || typeof r.contracts.get(i.id) === 'string');
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let i = queue.shift(); i && alive() && !r.contractsDenied; i = queue.shift()) {
      if (!r.contractsRead.has(i.id) || typeof r.contracts.get(i.id) === 'string') {
        let p = r.contractsBusy.get(i.id);
        if (!p) { const id = i.id; p = contractsOf(r, i).finally(() => r.contractsBusy.delete(id)); r.contractsBusy.set(id, p); }
        await p;
      }
      tick();
    }
  }));
  tick();
}
async function contractsOf(r: Reading, i: Instance) {
  const env = r.environments.find((e) => e.name === i.env)?.id, all: any[] = [];
  let why = '';
  for (let busy = 0; ;) {
    const x = await get(`/apimanager/api/v1/organizations/${r.org.id}/environments/${env}/apis/${i.id}/contracts?limit=100&offset=${all.length}`);
    if (x.status === 429 && busy++ < 4) { await new Promise((ok) => setTimeout(ok, 2000 * busy)); continue; } // too many at once: wait and go on
    if (denied(x)) { r.contractsDenied = true; return; }
    if (x.status >= 300 || !Array.isArray(x.json?.contracts)) { why = said('API Manager', x); break; }
    all.push(...x.json.contracts);
    if (!x.json.contracts.length || all.length >= (x.json.total ?? 0)) break;
  }
  // An old revoked contract can remain beside the live one: the best one counts.
  const by = new Map<string, Contract>();
  for (const c of all) {
    const state = ({ APPROVED: 'approved', PENDING: 'pending', PENDING_APPROVAL: 'pending', REJECTED: 'rejected', REVOKED: 'revoked' } as Record<string, Contract['state']>)[String(c.status).toUpperCase()] ?? 'pending';
    const app = c.application?.name ?? `Client app ${c.applicationId ?? ''}`.trim(), had = by.get(app);
    if (!had || BEST.indexOf(state) < BEST.indexOf(had.state)) by.set(app, { app, state, since: Date.parse(c.approvedDate ?? c.audit?.created?.date ?? '') || 0, tier: c.tier?.name ?? '' });
  }
  r.contracts.set(i.id, why || [...by.values()].sort((a, b) => a.app.localeCompare(b.app)));
  r.contractsRead.add(i.id);
}

// ---------- A published version's spec: downloaded once into the app's cache, read by AMF ----------
type Model = Parameters<typeof compareModels>[0];
export type Counts = { endpoints: number; operations: number; methods: Record<string, number>; types: number };
const models = new Map<string, Promise<{ model: Model; dir: string }>>();
export function versionModel(a: Pick<Api, 'groupId' | 'assetId'>, version: string, stable: boolean) {
  const k = `${a.groupId}/${a.assetId}/${version}`;
  if (!models.has(k)) models.set(k, (async () => {
    const root = `${(await appCacheDir()).replace(/\\/g, '/').replace(/\/$/, '')}/dashboard/${a.groupId}/${a.assetId}`;
    const dir = `.apidesigner/published/${version}`;
    // A Stable version never changes, so one download is enough; a Development one can be republished.
    const have = stable && await invoke<{ files: unknown[] }>('open_project', { root: `${root}/${dir}` }).then((p) => p.files.length > 0, () => false);
    if (!have) await invoke('anypoint_fetch_dependency', { root, group: a.groupId, asset: a.assetId, version, published: true });
    const files = (await invoke<{ files: { path: string }[] }>('open_project', { root: `${root}/${dir}` })).files.map((f) => f.path);
    let main = '';
    try { main = JSON.parse(await invoke<string>('read_text_file', { root, path: `${dir}/exchange.json` })).main ?? ''; } catch { /* no exchange.json in the zip */ }
    main = main.replace(/^\//, '');
    if (!files.includes(main)) main = files.find((f) => !f.includes('/') && /\.(raml|ya?ml|json)$/i.test(f) && f !== 'exchange.json') ?? '';
    if (!main) throw new Error(`${a.assetId} ${version} has no specification to read.`);
    const r = await invoke<{ model: Model }>('amf', { op: 'modelOf', args: { dir: `${root}/${dir}`, main } });
    return { model: r.model, dir: `${root}/${dir}` };
  })());
  const p = models.get(k)!;
  p.catch(() => models.delete(k)); // a failure (offline, say) is tried again next time
  return p;
}
export function counts(m: Model): Counts {
  const methods: Record<string, number> = {};
  for (const e of m.endpoints ?? []) for (const o of e.operations ?? []) methods[o.method.toUpperCase()] = (methods[o.method.toUpperCase()] ?? 0) + 1;
  return { endpoints: (m.endpoints ?? []).filter((e) => e.operations?.length).length, operations: Object.values(methods).reduce((a, b) => a + b, 0), methods, types: (m.types ?? []).filter((t) => t.name).length };
}
// The counts for the table, a couple of APIs at a time in the background (Stable versions are kept on this computer).
// Counts already kept cost nothing; a count that isn't kept means downloading that version's spec, so only the
// newest `max` are read by themselves and the rest wait until asked for (uncounted says how many).
export const uncounted = (apis: Api[]) => apis.filter((a) => a.kind === 'api' && a.counts === undefined && a.version).length;
export async function countAll(apis: Api[], tick: () => void, alive: () => boolean, max = Infinity) {
  const waiting = apis.filter((a) => a.kind === 'api' && a.counts === undefined && a.version).sort((a, b) => b.published - a.published);
  for (const a of waiting) if (a.stable) try { const c = JSON.parse(localStorage.getItem(`ads.dash.counts:${a.groupId}/${a.assetId}/${a.version}`) || 'null'); if (c) a.counts = c; } catch { /* none kept */ }
  tick();
  const queue = waiting.filter((a) => a.counts === undefined).slice(0, max);
  await Promise.all(Array.from({ length: 2 }, async () => {
    for (let a = queue.shift(); a && alive(); a = queue.shift()) {
      const key = `ads.dash.counts:${a.groupId}/${a.assetId}/${a.version}`;
      let c: Counts | null = null;
      try { c = a.stable ? JSON.parse(localStorage.getItem(key) || 'null') : null; } catch { /* none kept */ }
      if (!c) {
        try { c = counts((await versionModel(a, a.version, a.stable)).model); if (a.stable) try { localStorage.setItem(key, JSON.stringify(c)); } catch { /* full */ } }
        catch { c = null; }
      }
      a.counts = c; tick();
    }
  }));
}
// What changed from one published version to another, with the version number's promise checked: a breaking
// change published as a minor or patch version is flagged.
export async function changes(a: Pick<Api, 'groupId' | 'assetId'>, from: Version, to: Version) {
  const [o, n] = await Promise.all([versionModel(a, from.version, from.status !== 'development'), versionModel(a, to.version, to.status !== 'development')]);
  // Types are matched by file and name: each version's files sit in their own folder, so the folder is taken off.
  const local = (m: Model, dir: string): Model => ({ ...m, types: (m.types ?? []).map((t) => ({ ...t, at: t.at && { ...t.at, file: (t.at.file ?? '').replace(/\\/g, '/').replace(new RegExp('^' + dir.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '/?', 'i'), '') } })) });
  const r = compareModels(local(o.model, o.dir), local(n.model, n.dir), '');
  const [x, y] = [from.version, to.version].map((v) => v.split(/[.-]/).map(Number));
  const bump = x[0] !== y[0] ? 'major' : x[1] !== y[1] ? 'minor' : 'patch';
  return { changes: r.changes as Change[], needs: r.part, bump, flagged: r.part === 'major' && bump !== 'major' && x[0] >= 1 };
}

// ---------- Health: the request the person set up, timed. Only when they press Check, never on a timer ----------
// How a check is sent: one setting for the organization's rows, and any row can have its own. A header marked
// secret keeps its value in the system keychain (health_secret), under the key secretKey gives it: never here.
// success says which status codes mean up: "2xx", "200-399", "401", any mix with commas. Anything else is down.
export type Header = { name: string; value: string; secret: boolean };
export type Req = { method: string; headers: Header[]; body: string; success: string };
export const DEFAULT_REQ: Req = { method: 'GET', headers: [], body: '', success: '2xx' };
export const secretKey = (org: string, scope: string, header: string) => `${org}:${scope}:${header.trim().toLowerCase()}`;
const token = (t: string) => /^[1-5]xx$/i.test(t) || /^\d{3}$/.test(t) || /^\d{3}-\d{3}$/.test(t);
export const successValid = (spec: string) => spec.split(/[,\s]+/).filter(Boolean).length > 0 && spec.split(/[,\s]+/).filter(Boolean).every(token);
export function isSuccess(spec: string, code: number) {
  return spec.split(/[,\s]+/).filter(Boolean).some((t) => {
    if (/^[1-5]xx$/i.test(t)) return Math.floor(code / 100) === Number(t[0]);
    const m = /^(\d{3})-(\d{3})$/.exec(t); if (m) return code >= Number(m[1]) && code <= Number(m[2]);
    return /^\d{3}$/.test(t) && code === Number(t);
  });
}
// The request, in words, for a tooltip: "POST, 2 headers, a body; up on 2xx, 401".
export const describe = (q: Req) => [q.method, q.headers.filter((h) => h.name.trim()).length ? `${q.headers.filter((h) => h.name.trim()).length} ${q.headers.filter((h) => h.name.trim()).length === 1 ? 'header' : 'headers'}` : '', q.body.trim() && !/^(GET|HEAD)$/.test(q.method) ? 'a body' : ''].filter(Boolean).join(', ') + `; up on ${q.success}`;
export type Check = { ok: boolean; code: number | null; ms: number; at: number; note: string; method?: string };
export async function check(url: string, q: Req, org: string, scope: string): Promise<Check> {
  try {
    const r = await invoke<{ status: number | null; ms: number; note?: string }>('health_check', {
      method: q.method, url, body: /^(GET|HEAD)$/.test(q.method) ? null : q.body,
      headers: q.headers.filter((h) => h.name.trim()).map((h) => ({ name: h.name.trim(), value: h.secret ? '' : h.value, secret: h.secret ? secretKey(org, scope, h.name) : null })),
    });
    return { ok: r.status != null && isSuccess(q.success, r.status), code: r.status, ms: r.ms, at: Date.now(), note: r.note ?? '', method: q.method };
  } catch (e) { return { ok: false, code: null, ms: 0, at: Date.now(), note: err(e), method: q.method }; }
}
const healthKey = (org: string) => `ads.dash.health:${org}`;
// Per row: the address, the last result, and the row's own request when it has one (else the organization's).
export type Saved = Record<string, { url: string; last?: Check; req?: Req }>;
const reqKey = (org: string) => `ads.dash.healthreq:${org}`;
export function savedReq(org: string): Req { try { return { ...DEFAULT_REQ, ...JSON.parse(localStorage.getItem(reqKey(org)) || '{}') }; } catch { return { ...DEFAULT_REQ }; } }
export function saveReq(org: string, q: Req) { try { localStorage.setItem(reqKey(org), JSON.stringify(q)); } catch { /* not kept */ } }
// Each environment can have its own (credentials usually differ between them): by environment name.
const envReqKey = (org: string) => `ads.dash.healthreq.env:${org}`;
export function savedEnvReqs(org: string): Record<string, Req> { try { return JSON.parse(localStorage.getItem(envReqKey(org)) || '{}'); } catch { return {}; } }
export function saveEnvReqs(org: string, m: Record<string, Req>) { try { localStorage.setItem(envReqKey(org), JSON.stringify(m)); } catch { /* not kept */ } }
// Many addresses, a few at a time: 250 requests at once would be a burst on production and on this computer.
export async function checkMany<T>(items: T[], run: (x: T) => Promise<Check>, done: (x: T, c: Check) => void, at = 6) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(at, queue.length) }, async () => { for (let x = queue.shift(); x; x = queue.shift()) done(x, await run(x)); }));
}
export function savedHealth(org: string): Saved { try { return JSON.parse(localStorage.getItem(healthKey(org)) || '{}'); } catch { return {}; } }
export function saveHealth(org: string, s: Saved) { try { localStorage.setItem(healthKey(org), JSON.stringify(s)); } catch { /* not kept */ } }

// One API's conformance report: ruleset by ruleset, each failing rule with its message and the place in the spec.
export type Report = { status: string; rulesets: { name: string; version: string; status: string; aspect: string; rules: { id: string; message: string; severity: string; places: string[] }[] }[] };
export async function report(urn: string): Promise<Report> {
  const r = await get(`/governance/xapi/api/v1/report/summary?urn=${encodeURIComponent(urn)}`);
  if (r.status >= 300 || !r.json) throw new Error(denied(r) ? "This account isn't allowed to read API Governance's reports." : `The conformance report couldn't be read (${r.status}).`);
  return {
    status: r.json.status ?? '',
    rulesets: (r.json.aspects ?? []).flatMap((a: any) => (a.rulesets ?? []).map((s: any) => ({
      name: s.ruleset?.name ?? s.ruleset?.assetId ?? '', version: s.ruleset?.version ?? '', status: s.status ?? '', aspect: a.aspect?.label ?? '',
      rules: (s.rules ?? []).map((x: any) => ({
        id: x.rule?.id ?? '', severity: x.severity ?? '',
        message: (x.occurrences?.[0]?.message ?? x.rule?.message ?? '').replace(/^null /, 'It '),
        // ...#/web-api/endpoint/%2Fmemes/supportedOperation/get/...: the part after # reads as a path into the API.
        places: (x.occurrences ?? []).map((o: { location?: string }) => place(o.location ?? '')),
      })),
    }))),
  };
}
function place(location: string) {
  const parts = (location.split('#')[1] ?? '').split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i], next = parts[i + 1];
    if (p === 'endpoint' && next) { out.push(next); i++; }
    else if (p === 'supportedOperation' && next) { out.push(next.toUpperCase()); i++; }
    else if (p === 'returns' && next) { out.push(`response ${next}`); i++; }
    else if ((p === 'parameter' || p === 'header' || p === 'query' || p === 'payload') && next && !['parameter', 'header'].includes(next)) { out.push(`${p} ${next}`); i++; }
    else if (/\//.test(p)) out.push(p);
  }
  return out.join(' · ') || 'the API as a whole';
}

// ---------- What the tiles and lists count ----------
export const DAY = 86400000;
export function summary(r: Reading) {
  const apis = r.apis.filter((a) => a.kind === 'api');
  const governed = apis.filter((a) => a.gov !== 'none');
  const by = (k: Gov) => apis.filter((a) => a.gov === k).length;
  const kinds = new Map<string, number>(); for (const a of apis) kinds.set(kindLabel(a.type), (kinds.get(kindLabel(a.type)) ?? 0) + 1);
  const prodApps = r.apps.filter((a) => a.production);
  return {
    apis: apis.length, fragments: r.apis.filter((a) => a.kind === 'fragment').length, others: r.apis.filter((a) => a.kind === 'other').length,
    kinds: [...kinds].sort((a, b) => b[1] - a[1]),
    governed: governed.length, conformant: by('conformant'), failing: by('failing'), validating: by('validating'),
    recent: apis.filter((a) => a.published && r.at - a.published < 30 * DAY).length, stale: apis.filter((a) => a.published && r.at - a.published > 365 * DAY).length,
    development: apis.filter((a) => !a.stable).length, managed: apis.filter((a) => a.managed.length).length,
    apps: r.apps.length, appsUp: r.apps.filter((a) => a.health === 'up').length, appsDown: r.apps.filter((a) => a.health === 'down'),
    prodApps: prodApps.length, prodDown: prodApps.filter((a) => a.health === 'down').length, instances: r.instances.length,
  };
}

// ---------- The trend: one reading a day per organization, kept on this computer (Anypoint keeps no history) ----------
export type Point = { d: string; apis: number; governed: number; conformant: number; failing: number };
const key = (org: string) => `ads.dash.history:${org}`;
export function history(org: string): Point[] { try { return JSON.parse(localStorage.getItem(key(org)) || '[]'); } catch { return []; } }
function remember(r: Reading) {
  if (r.access.governance !== 'ok' || r.access.exchange !== 'ok') return; // half a reading would draw a false dip
  const s = summary(r), d = new Date(r.at).toISOString().slice(0, 10);
  const list = [...history(r.org.id).filter((p) => p.d !== d), { d, apis: s.apis, governed: s.governed, conformant: s.conformant, failing: s.failing }].slice(-180);
  try { localStorage.setItem(key(r.org.id), JSON.stringify(list)); } catch { /* no storage: no trend */ }
}

// ---------- Export: the rows as they're shown, for a spreadsheet ----------
export const GOV_LABEL: Record<Gov, string> = { conformant: 'Conformant', failing: 'Not conformant', validating: 'In validation', none: 'Not governed' };
const cell = (s: string | number) => { const t = typeof s === 'string' && /^[=+\-@\t]/.test(s) ? "'" + s : String(s); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
export function csv(apis: Api[]) {
  const head = ['Name', 'Asset ID', 'Kind', 'Latest version', 'Stage', 'Last published', 'Published by', 'Governance', 'Rulesets passing', 'Rulesets failing', 'Endpoints', 'Operations', 'Managed in'];
  const rows = apis.map((a) => [a.name, a.assetId, kindLabel(a.type), a.version, a.stable ? 'Stable' : 'Development', a.published ? new Date(a.published).toISOString().slice(0, 10) : '', a.by,
    GOV_LABEL[a.gov], a.gov === 'none' ? '' : a.pass, a.gov === 'none' ? '' : a.fail, a.counts?.endpoints ?? '', a.counts?.operations ?? '', a.managed.map((m) => `${m.env} ${m.version}`.trim()).join('; ')]);
  return [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
export function csvEnvs(rows: EnvRow[], envs: Env[]) {
  const head = ['API', 'Environment', 'Production', 'App', 'Status', 'Runtime', 'Mule version', 'Last changed', 'Managed version', 'API Manager status', 'Instance ID', 'Endpoint'];
  const out = rows.flatMap((x) => envs.flatMap((e) => {
    const c = x.cells.get(e.name); if (!c) return [];
    return Array.from({ length: Math.max(c.apps.length, c.instances.length) }, (_, n) => { const a = c.apps[n], i = c.instances[n];
      return [x.name, e.name, e.production ? 'Yes' : 'No', a?.name ?? '', a?.status ?? '', a?.runtime ?? '', a?.mule ?? '', a?.updated ? new Date(a.updated).toISOString().slice(0, 10) : '', i?.version ?? '', i?.status ?? '', i?.id ?? '', i?.endpoint || a?.url || '']; });
  }));
  return [head, ...out].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
export function csvAccess(r: Reading, rows: EnvRow[], envs: Env[]) {
  const head = ['API', 'Environment', 'Production', 'Client app', 'Access', 'Since', 'SLA tier'];
  const out = rows.flatMap((x) => envs.flatMap((e) => (x.cells.get(e.name)?.instances ?? []).flatMap((i) => { const l = r.contracts.get(i.id); return Array.isArray(l) ? l.map((c) => [x.name, e.name, e.production ? 'Yes' : 'No', c.app, c.state, c.since ? new Date(c.since).toISOString().slice(0, 10) : '', c.tier]) : []; })));
  return [head, ...out].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

// ---------- Export: every endpoint of the chosen APIs, as an Excel workbook ----------
// From each API's latest version in Exchange (the same downloaded spec the counts read). Only kinds with a spec
// AMF reads: REST (RAML, OAS) and AsyncAPI, whose channels and publish/subscribe stand in for paths and methods.
export const EXPORTABLE = new Set(['rest-api', 'evented-api', 'async-api']);
export type EndpointOpts = {
  style: 'plain' | 'workbook'; title: string;
  apiColumn: boolean; // the API's name in its own column (the plain list; All endpoints always has it)
  endpoint: 'path' | 'api' | 'base'; // /orders/{id}, /{asset-id}/orders/{id}, or the spec's base URI and the path
  method: 'column' | 'inline' | 'none'; // its own column, in the endpoint cell (GET /orders), or one row per path
  summary: boolean;
};
export type ApiEndpoints = { a: Api; base: string; ops: { path: string; method: string; summary: string }[]; error?: string };
const METHOD_ORDER = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const byMethod = (x: string, y: string) => { const i = METHOD_ORDER.indexOf(x), j = METHOD_ORDER.indexOf(y); return (i < 0 ? 99 : i) - (j < 0 ? 99 : j) || x.localeCompare(y); };

export async function readEndpoints(apis: Api[], tick: (done: number) => void, alive: () => boolean): Promise<ApiEndpoints[]> {
  const out: ApiEndpoints[] = apis.map((a) => ({ a, base: '', ops: [] }));
  const queue = out.slice();
  let done = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let x = queue.shift(); x && alive(); x = queue.shift()) {
      try {
        // The engine gives each text field as { v, at } (its value and where it is in the spec).
        type F = { v?: string } | undefined;
        const m = (await versionModel(x.a, x.a.version, x.a.stable)).model as unknown as { baseUri?: F; version?: F;
          endpoints?: { path: string; operations?: { method: string; summary?: F; description?: F }[] }[] };
        x.base = String(m.baseUri?.v ?? '').replace(/\{version\}/g, String(m.version?.v ?? '')).replace(/\/+$/, '');
        for (const e of m.endpoints ?? []) for (const o of e.operations ?? []) {
          const text = (String(o.summary?.v ?? '') || String(o.description?.v ?? '').split(/\r?\n/).find((l) => l.trim()) || '').trim();
          x.ops.push({ path: e.path, method: o.method.toUpperCase(), summary: text.length > 300 ? text.slice(0, 299) + '…' : text });
        }
        x.ops.sort((p, q) => p.path.localeCompare(q.path) || byMethod(p.method, q.method));
      } catch (e) { x.error = String(e).replace(/^Error: /, ''); }
      tick(++done);
    }
  }));
  return out.sort((p, q) => p.a.name.localeCompare(q.a.name, undefined, { sensitivity: 'base' }));
}

// How an endpoint reads with the chosen options. A spec without a base URI falls back to the API's ID in front.
export function endpointText(x: Pick<ApiEndpoints, 'a' | 'base'>, path: string, o: Pick<EndpointOpts, 'endpoint'>) {
  if (o.endpoint === 'path') return path;
  if (o.endpoint === 'base' && x.base) return x.base + path;
  return `/${x.a.assetId}${path}`;
}
const methodStyle = (m: string) => (X as Record<string, number>)[m] ?? X.method;
// The rows of one API or several, as the options say: one per operation, or one per path when methods are left out.
function rowsOf(list: ApiEndpoints[], o: EndpointOpts, withApi: boolean, linkFor?: (x: ApiEndpoints) => string): Cell[][] {
  const rows: Cell[][] = [];
  for (const x of list) {
    const seen = new Set<string>();
    for (const op of x.ops) {
      if (o.method === 'none') { if (seen.has(op.path)) continue; seen.add(op.path); }
      const where = endpointText(x, op.path, o);
      const r: Cell[] = [];
      if (withApi) r.push(linkFor ? { v: x.a.name, s: X.link, link: linkFor(x) } : { v: x.a.name, s: X.text });
      if (o.method === 'column') r.push({ v: op.method, s: methodStyle(op.method) });
      r.push({ v: o.method === 'inline' ? `${op.method} ${where}` : where, s: X.mono });
      if (o.summary && o.method !== 'none') r.push({ v: op.summary, s: X.muted });
      rows.push(r);
    }
  }
  return rows;
}
function headOf(o: EndpointOpts, withApi: boolean) {
  const h: string[] = [];
  if (withApi) h.push('API');
  if (o.method === 'column') h.push('Method');
  h.push('Endpoint');
  if (o.summary && o.method !== 'none') h.push('Summary');
  const w: Record<string, number> = { API: 34, Method: 10, Endpoint: o.endpoint === 'base' ? 70 : 52, Summary: 60 };
  return { cells: h.map((v) => ({ v, s: X.head })), widths: h.map((v) => w[v]) };
}

export function endpointWorkbook(list: ApiEndpoints[], o: EndpointOpts, org: string, at = new Date()) {
  const ok = list.filter((x) => !x.error);
  if (o.style === 'plain') {
    const h = headOf(o, o.apiColumn), rows = rowsOf(ok, o, o.apiColumn);
    return workbook([{ name: sheetName(o.title, new Set()), rows: [[{ v: o.title, s: X.section }], h.cells, ...rows], widths: h.widths, freeze: 2,
      filter: `A2:${col(h.cells.length - 1)}${rows.length + 2}` }], o.title);
  }

  // The decorated workbook: Dashboard, Index (each API links to its sheet), All endpoints, then a sheet per API.
  const date = `${at.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][at.getMonth()]} ${at.getFullYear()}`;
  const taken = new Set(['dashboard', 'index', 'all endpoints']);
  const names = new Map(ok.map((x) => [x, sheetName(x.a.name, taken)]));
  const link = (x: ApiEndpoints) => linkTo(names.get(x)!);
  const opsOf = (x: ApiEndpoints) => x.ops.length, pathsOf = (x: ApiEndpoints) => new Set(x.ops.map((p) => p.path)).size;
  const totalOps = ok.reduce((n, x) => n + opsOf(x), 0), totalPaths = ok.reduce((n, x) => n + pathsOf(x), 0);
  const methods = new Map<string, number>();
  for (const x of ok) for (const p of x.ops) methods.set(p.method, (methods.get(p.method) ?? 0) + 1);

  // Dashboard
  const d: Cell[][] = [
    [null, { v: o.title, s: X.title }],
    [null, { v: `${org}. The latest version of each API in Exchange, read ${date}.`, s: X.sub }],
    [],
    [null, { v: 'APIs', s: X.label }, { v: 'Endpoints', s: X.label }, { v: 'Operations', s: X.label }, { v: 'Operations per API', s: X.label }],
    [null, { v: ok.length, s: X.big }, { v: totalPaths, s: X.big }, { v: totalOps, s: X.big }, { v: ok.length ? Math.round((totalOps / ok.length) * 10) / 10 : 0, s: X.big }],
    [],
    [null, { v: 'By method', s: X.section }],
    [null, { v: 'Method', s: X.head }, { v: 'Operations', s: X.head }, { v: 'Share', s: X.head }],
  ];
  const bars: { range: string; color: string }[] = [], merges: string[] = [];
  let from = d.length + 1;
  for (const [m, n] of [...methods].sort((p, q) => byMethod(p[0], q[0]))) d.push([null, { v: m, s: methodStyle(m) }, { v: n, s: X.num }, { v: totalOps ? n / totalOps : 0, s: X.pct }]);
  if (d.length >= from) bars.push({ range: `C${from}:C${d.length}`, color: '638EC6' });
  d.push([], [null, { v: 'Most operations', s: X.section }], [null, { v: 'API', s: X.head }, { v: 'Operations', s: X.head }, { v: 'Endpoints', s: X.head }]);
  from = d.length + 1;
  for (const x of [...ok].sort((p, q) => opsOf(q) - opsOf(p)).slice(0, 10)) d.push([null, { v: x.a.name, s: X.link, link: link(x) }, { v: opsOf(x), s: X.num }, { v: pathsOf(x), s: X.num }]);
  if (d.length >= from) bars.push({ range: `C${from}:C${d.length}`, color: '63BE7B' });
  const failed = list.filter((x) => x.error);
  if (failed.length) {
    d.push([], [null, { v: `Couldn't read (${failed.length})`, s: X.section }], [null, { v: 'API', s: X.head }, { v: 'Why', s: X.head }, { v: '', s: X.head }, { v: '', s: X.head }]);
    merges.push(`C${d.length}:E${d.length}`);
    for (const x of failed) { d.push([null, { v: x.a.name, s: X.text }, { v: x.error!, s: X.muted }, { v: '', s: X.muted }, { v: '', s: X.muted }]); merges.push(`C${d.length}:E${d.length}`); }
  }
  d.push([], [null, { v: 'Open the Index', s: X.back, link: linkTo('Index') }]);
  const dash: Sheet = { name: 'Dashboard', rows: d, widths: [3, 50, 16, 16, 20], grid: false, tab: '24364B', bars, merges };

  // Index
  const cols = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
  const ih = ['#', 'API', 'Asset ID', 'Version', 'Endpoints', 'Operations', ...cols, 'Other', 'Base URI'];
  const ir: Cell[][] = [
    [{ v: 'Index', s: X.title }],
    [{ v: `${list.length} ${list.length === 1 ? 'API' : 'APIs'}. Click a name to open its sheet.`, s: X.sub }],
    [],
    ih.map((v) => ({ v, s: X.head })),
  ];
  list.forEach((x, i) => {
    const per = (m: string) => x.ops.filter((p) => p.method === m).length;
    ir.push([{ v: i + 1, s: X.num }, x.error ? { v: x.a.name, s: X.text } : { v: x.a.name, s: X.link, link: link(x) }, { v: x.a.assetId, s: X.mono }, { v: x.a.version, s: X.text },
      x.error ? null : { v: pathsOf(x), s: X.num }, x.error ? null : { v: opsOf(x), s: X.num }, ...cols.map((m): Cell => (x.error ? null : { v: per(m), s: X.num })),
      x.error ? null : { v: x.ops.filter((p) => !cols.includes(p.method)).length, s: X.num }, { v: x.error ? `Couldn't read: ${x.error}` : x.base, s: x.error ? X.muted : X.mono }]);
  });
  const index: Sheet = { name: 'Index', rows: ir, widths: [5, 46, 32, 11, 11, 11, 7, 7, 7, 7, 8, 7, 56], freeze: 4, filter: `A4:${col(ih.length - 1)}${list.length + 4}`, tab: '0969DA',
    bars: list.length ? [{ range: `F5:F${list.length + 4}`, color: '638EC6' }] : [] };

  // All endpoints: every API's rows in one list, each name linking to its sheet.
  const ah = headOf(o, true), arows = rowsOf(ok, o, true, link);
  const all: Sheet = { name: 'All endpoints', rows: [[{ v: 'All endpoints', s: X.title }], [{ v: 'Back to Index', s: X.back, link: linkTo('Index') }], [], ah.cells, ...arows],
    widths: ah.widths, freeze: 4, filter: `A4:${col(ah.cells.length - 1)}${arows.length + 4}`, tab: '1A7F37' };

  // One sheet per API.
  const per: Sheet[] = ok.map((x) => {
    const h = headOf(o, false), rows = rowsOf([x], o, false);
    return { name: names.get(x)!, widths: h.widths, freeze: 5, rows: [[{ v: 'Back to Index', s: X.back, link: linkTo('Index') }], [{ v: x.a.name, s: X.title }],
      [{ v: [x.a.assetId, `version ${x.a.version}`, x.base].filter(Boolean).join('   |   '), s: X.sub }], [], h.cells, ...rows] };
  });
  return workbook([dash, index, all, ...per], o.title);
}

// ---------- Upgrade check (PLAN 10.18): a Mule app's connectors and modules against a target runtime ----------
// Exchange records, per connector version, the lowest runtime it needs (min-mule-version) and the Java versions it's
// certified on (is-java-N-supported). A version works on runtime T when it needs no newer runtime than T and runs
// on a Java that T runs. Proven 2026-12-01; the Java table is MuleSoft's (docs.mulesoft.com/general/java-support).
export const javaOf = (runtime: string) => cmpVersion(runtime, '4.9.0') >= 0 ? [17] : cmpVersion(runtime, '4.6.0') >= 0 ? [8, 11, 17] : [8, 11];
export const TARGETS = ['4.9.0', '4.10.0', '4.8.0', '4.6.0'];

export type Dep = { groupId: string; artifactId: string; version: string; classifier: string; scope: string; type: string };
export type Pom = { path: string; groupId: string; artifactId: string; version: string; packaging: string; name: string;
  parent: { groupId: string; artifactId: string; version: string; relativePath: string } | null; props: Record<string, string>; deps: Dep[]; managed: Dep[] };
// A pom's own text, nothing resolved yet. Not a pom (or not XML): null.
export function readPom(path: string, text: string): Pom | null {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const project = doc.documentElement;
  if (!project || project.nodeName !== 'project' || doc.getElementsByTagName('parsererror').length) return null;
  const kids = (el: Element | null | undefined, name: string) => (el ? [...el.children].filter((c) => c.localName === name) : []);
  const one = (el: Element | null | undefined, name: string) => kids(el, name)[0];
  const txt = (el: Element | null | undefined, name: string) => one(el, name)?.textContent?.trim() ?? '';
  const depsIn = (el: Element | undefined) => kids(one(el, 'dependencies'), 'dependency').map((d) => ({ groupId: txt(d, 'groupId'), artifactId: txt(d, 'artifactId'), version: txt(d, 'version'), classifier: txt(d, 'classifier'), scope: txt(d, 'scope'), type: txt(d, 'type') }));
  const p = one(project, 'parent');
  const props: Record<string, string> = {};
  for (const c of [...(one(project, 'properties')?.children ?? [])]) props[c.localName] = c.textContent?.trim() ?? '';
  return {
    path, groupId: txt(project, 'groupId') || txt(p, 'groupId'), artifactId: txt(project, 'artifactId'), version: txt(project, 'version') || txt(p, 'version'),
    packaging: txt(project, 'packaging') || 'jar', name: txt(project, 'name') || txt(project, 'artifactId'),
    parent: p ? { groupId: txt(p, 'groupId'), artifactId: txt(p, 'artifactId'), version: txt(p, 'version'), relativePath: txt(p, 'relativePath') } : null,
    props, deps: depsIn(project), managed: depsIn(one(project, 'dependencyManagement')),
  };
}

// Parents and BOMs the poms name but don't include, from the signed-in organization's Exchange, where the build
// gets them too: each Exchange asset carries its pom (a signed download link, proven 2026-12-01). Then theirs, a
// few levels up. Fetched poms get the path exchange:group/artifact/version. What can't be fetched stays missing and
// resolveApps says so.
export async function fetchMissing(poms: Pom[], step: (t: string) => void = () => {}): Promise<Pom[]> {
  const out: Pom[] = [], tried = new Set<string>();
  const have = (g: string, a: string, v: string) => [...poms, ...out].some((p) => p.groupId === g && p.artifactId === a && p.version === v);
  for (let round = 0; round < 6; round++) {
    const want: { g: string; a: string; v: string }[] = [];
    for (const p of [...poms, ...out]) {
      const fill = (s: string) => s.replace(/\$\{([^}]+)\}/g, (m, k) => p.props[k] ?? (k === 'project.version' ? p.version : m));
      const refs = [...(p.parent ? [{ g: p.parent.groupId, a: p.parent.artifactId, v: p.parent.version }] : []),
        ...p.managed.filter((d) => d.scope === 'import' && d.type === 'pom').map((d) => ({ g: fill(d.groupId), a: fill(d.artifactId), v: fill(d.version) }))];
      for (const r of refs) { const k = `${r.g}:${r.a}:${r.v}`; if (r.v && !/\$\{/.test(k) && !have(r.g, r.a, r.v) && !tried.has(k)) { tried.add(k); want.push(r); } }
    }
    if (!want.length) break;
    for (const r of want) {
      step(`Reading ${r.a} ${r.v} from Exchange…`);
      const x = await get(`/exchange/api/v2/assets/${r.g}/${r.a}/${r.v}`);
      const link = x.status === 200 ? (x.json?.files as { packaging?: string; externalLink?: string }[] | undefined)?.find((f) => f.packaging === 'pom')?.externalLink : undefined;
      if (!link) continue;
      try { const p = readPom(`exchange:${r.g}/${r.a}/${r.v}`, await invoke<string>('fetch_url', { url: link })); if (p) out.push(p); } catch { /* left missing */ }
    }
  }
  return out;
}

// What each app uses, with parents and BOMs from the same set filled in: inherited properties, dependencies and
// managed versions, ${...} resolved. A version that can't be found says where it was looked for, never a guess.
export type Use = { groupId: string; artifactId: string; version: string; note: string };
export type AppPoms = { pom: Pom; runtime: string; uses: Use[]; notes: string[] };
export function resolveApps(poms: Pom[]): AppPoms[] {
  const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const dirOf = (s: string) => norm(s).replace(/\/[^/]*$/, '');
  // Parents and BOMs are found by group, artifact and version, as Maven does: two copies of a parent at different
  // versions (an old checkout beside the new) never stand in for each other. Without the version, the last one read.
  const byGav = new Map(poms.map((p) => [`${p.groupId}:${p.artifactId}:${p.version}`, p]));
  const byGa = new Map(poms.map((p) => [`${p.groupId}:${p.artifactId}`, p]));
  const find = (g: string, a: string, v: string) => (v ? byGav.get(`${g}:${a}:${v}`) : byGa.get(`${g}:${a}`)) ?? null;
  const byPath = new Map(poms.map((p) => [norm(p.path), p]));
  const parentOf = (p: Pom) => {
    if (!p.parent) return null;
    const rel = (p.parent.relativePath || '../pom.xml').replace(/\\/g, '/');
    const parts = [...dirOf(p.path).split('/'), ...rel.split('/')], out: string[] = [];
    for (const x of parts) { if (x === '..') out.pop(); else if (x && x !== '.') out.push(x); }
    const file = (dirOf(p.path).startsWith('/') ? '/' : '') + out.join('/');
    const at = byPath.get(norm(/\.xml$/i.test(file) ? file : `${file}/pom.xml`));
    // Maven uses the pom at relativePath only when it is the parent asked for, version included.
    const found = at && at.groupId === p.parent.groupId && at.artifactId === p.parent.artifactId && (!p.parent.version || at.version === p.parent.version) ? at : find(p.parent.groupId, p.parent.artifactId, p.parent.version);
    return found === p ? null : found;
  };
  const chain = (p: Pom) => { const c: Pom[] = []; for (let x: Pom | null = p; x && !c.includes(x) && c.length < 20; x = parentOf(x)) c.unshift(x); return c; };
  const propsOf = (p: Pom) => {
    const all: Record<string, string> = {};
    for (const x of chain(p)) Object.assign(all, x.props, { 'project.version': x.version, 'project.groupId': x.groupId, 'project.artifactId': x.artifactId });
    if (p.parent) Object.assign(all, { 'project.parent.version': p.parent.version, 'parent.version': p.parent.version });
    return all;
  };
  const fill = (s: string, props: Record<string, string>) => { let v = s; for (let i = 0; i < 10 && /\$\{/.test(v); i++) v = v.replace(/\$\{([^}]+)\}/g, (m, k) => props[k] ?? m); return v; };
  // Managed versions, in Maven's order of precedence (checked with Maven 3.9.16, 2026-12-01): what the app and its
  // parents declare themselves comes first, the app over its parents; then BOMs (scope import, type pom) fill only
  // what's still missing, the first one imported winning over later ones. Each BOM is read with its own properties.
  const managedOf = (p: Pom, seen = new Set<Pom>()): Map<string, string> => {
    const out = new Map<string, string>();
    if (seen.has(p)) return out; seen.add(p);
    const props = propsOf(p), boms: Pom[] = [];
    for (const x of [...chain(p)].reverse()) for (const d of x.managed) {
      if (d.scope === 'import' && d.type === 'pom') { const bom = find(fill(d.groupId, props), fill(d.artifactId, props), fill(d.version, props)); if (bom) boms.push(bom); }
      else if (d.version) { const k = `${fill(d.groupId, props)}:${fill(d.artifactId, props)}`; if (!out.has(k)) out.set(k, fill(d.version, props)); }
    }
    for (const bom of boms) for (const [k, v] of managedOf(bom, seen)) if (!out.has(k)) out.set(k, v);
    return out;
  };
  const apps = poms.filter((p) => /^mule-(application|domain)$/.test(p.packaging) || (p.packaging !== 'pom' && p.deps.some((d) => d.classifier === 'mule-plugin')));
  // The same app in more than one folder (a copy, an old checkout): each is checked on its own, and it's said.
  const copies = new Map<string, string[]>();
  for (const p of apps) { const k = `${p.groupId}:${p.artifactId}`; copies.set(k, [...(copies.get(k) ?? []), p.path]); }
  return apps.map((pom) => {
    const props = propsOf(pom), managed = managedOf(pom), notes: string[] = [];
    const twins = copies.get(`${pom.groupId}:${pom.artifactId}`) ?? [];
    if (twins.length > 1) notes.push(`${pom.name} is in ${twins.length} folders (${twins.map((t) => t.replace(/[\\/]pom\.xml$/i, '')).join(', ')}); each is checked on its own.`);
    // The first pom up the chain that couldn't be found, the app's own parent or one further up.
    const top = chain(pom)[0];
    if (top.parent && !parentOf(top)) notes.push(`${pom.name}'s ${top === pom ? 'parent' : `parent chain needs ${top.artifactId}'s parent,`} ${top.parent.artifactId} ${top.parent.version}, which isn't among these poms or in Exchange, so the versions it sets aren't known.`);
    const uses = new Map<string, Use>();
    // Declared twice in one pom: Maven warns and uses the last one (checked with Maven 3.9.16), so this does too, and says so.
    for (const x of chain(pom)) {
      const seenHere = new Map<string, string[]>();
      for (const d of x.deps) if (d.classifier === 'mule-plugin') { const k = `${fill(d.groupId, props)}:${fill(d.artifactId, props)}`; seenHere.set(k, [...(seenHere.get(k) ?? []), d.version ? fill(d.version, props) : '(managed)']); }
      for (const [k, vs] of seenHere) if (vs.length > 1) notes.push(`${x === pom ? pom.name : `Its parent ${x.artifactId}`} declares ${k.split(':')[1]} ${vs.length} times (${vs.join(', ')}); Maven uses the last, ${vs[vs.length - 1]}.`);
    }
    for (const x of chain(pom)) for (const d of x.deps) {
      if (d.classifier !== 'mule-plugin') continue;
      const g = fill(d.groupId, props), a = fill(d.artifactId, props), k = `${g}:${a}`;
      const raw = d.version ? fill(d.version, props) : managed.get(k) ?? '';
      const version = /\$\{/.test(raw) ? '' : raw;
      uses.set(k, { groupId: g, artifactId: a, version, note: version ? '' : raw ? `Version ${raw} isn't set in these poms.` : 'No version here: it comes from a parent or BOM that isn\'t among these poms.' });
    }
    const runtime = fill(props['app.runtime'] ?? '', props);
    return { pom, runtime: /\$\{/.test(runtime) ? '' : runtime, uses: [...uses.values()], notes };
  });
}

// Every version of one connector or module with what it needs, newest first. The Graph API's search, paged and kept
// to the exact asset (proven: all 178 Salesforce versions in about 7 s). Read once per app session.
export type ConnVersion = { version: string; minMule: string; java: number[] };
// recorded: Exchange has min-mule-version or Java support for it (MuleSoft's and partners' connectors do; an
// organization's own plugin usually doesn't, and then nothing can be said about it from Exchange).
export type Connector = { groupId: string; assetId: string; name: string; versions: ConnVersion[]; recorded: boolean };
const connectors = new Map<string, Promise<Connector | null>>();
function listedVersions(groupId: string, assetId: string): Promise<Connector | null> {
  const k = `${groupId}:${assetId}`;
  if (!connectors.has(k)) connectors.set(k, (async () => {
    type G = { groupId: string; assetId: string; name: string; version: string; attributes?: { key: string | null; value: string }[] };
    // MuleSoft's own and partners' connectors from the US Exchange (every version; regional ones keep only recent
    // versions), then, if it isn't there, the signed-in organization's (a custom connector).
    // The organization's own plugins (a shared flows library) aren't "extension" assets, so that filter is public-only.
    const read = async (ask: (q: string) => Promise<Reply>, types: string) => {
      const all: G[] = [];
      for (let offset = 0; offset < 3000; offset += 250) {
        const r = await ask(`{ assets(searchTerm: ${JSON.stringify(assetId)}, ${types}latestVersionsOnly: false, limit: 250, offset: ${offset}) { groupId assetId name version attributes { key value } } }`);
        if (r.status >= 300 || !Array.isArray(r.json?.data?.assets)) throw new Error(`Exchange didn't answer for ${assetId} (${r.status}).`);
        all.push(...r.json.data.assets.filter((a: G) => a.groupId === groupId && a.assetId === assetId));
        if (r.json.data.assets.length < 250) break;
      }
      return all;
    };
    let all: G[];
    try { all = await read(publicGraph, 'types: ["extension"], '); if (!all.length) all = await read(graph, '').catch(() => []); }
    catch (e) { connectors.delete(k); throw e; }
    if (!all.length) return null;
    const at = (a: G, key: string) => a.attributes?.find((x) => x.key === key)?.value;
    const versions = all.map((a) => ({ version: a.version, minMule: at(a, 'min-mule-version') ?? '', java: [8, 11, 17, 21].filter((j) => at(a, `is-java-${j}-supported`) === 'true') }))
      .filter((v, i, l) => l.findIndex((x) => x.version === v.version) === i).sort((a, b) => cmpVersion(b.version, a.version));
    return { groupId, assetId, name: all[0].name || assetId, versions, recorded: versions.some((v) => v.minMule || v.java.length) };
  })());
  return connectors.get(k)!;
}
// Exchange's search (and a read without a version) leaves out snapshots, so a version in use that isn't listed is
// read on its own, pinned (proven 2026-12-01: an organization's 1.0.0-SNAPSHOT plugin, absent from every search,
// answered a pinned read with its min-mule-version and Java support). hints: the versions in use.
const pinned = new Map<string, Promise<(ConnVersion & { name: string }) | null>>();
// Clear in the Upgrade check: answers are read again, as after signing in to another organization.
export const forgetConnectors = () => { connectors.clear(); pinned.clear(); };
export async function connectorVersions(groupId: string, assetId: string, hints: string[] = []): Promise<Connector | null> {
  const base = await listedVersions(groupId, assetId);
  const extra: (ConnVersion & { name: string })[] = [];
  for (const h of hints.filter((h) => h && !base?.versions.some((v) => v.version === h))) {
    const k = `${groupId}:${assetId}:${h}`;
    if (!pinned.has(k)) pinned.set(k, get(`/exchange/api/v2/assets/${groupId}/${assetId}/${h}`).then((x) => {
      if (x.status !== 200) return null;
      const at = (key: string) => (x.json?.attributes as { key: string | null; value: string }[] | undefined)?.find((a) => a.key === key)?.value;
      return { version: h, name: x.json?.name || assetId, minMule: at('min-mule-version') ?? '', java: [8, 11, 17, 21].filter((j) => at(`is-java-${j}-supported`) === 'true') };
    }, () => null));
    const one = await pinned.get(k)!; if (one) extra.push(one);
  }
  if (!extra.length) return base;
  const versions = [...(base?.versions ?? []), ...extra.map(({ name: _, ...v }) => v)].sort((a, b) => cmpVersion(b.version, a.version));
  return { groupId, assetId, name: base?.name ?? extra[0].name, versions, recorded: versions.some((v) => v.minMule || v.java.length) };
}
// Old versions carry no Java attributes: they predate the Java 17 work and were made for Java 8 and 11.
const javaOfVersion = (v: ConnVersion) => (v.java.length ? v.java : [8, 11]);
export const works = (v: ConnVersion, target: string) => (!v.minMule || cmpVersion(v.minMule, target) <= 0) && javaOfVersion(v).some((j) => javaOf(target).includes(j));
export function whyNot(v: ConnVersion, target: string) {
  if (v.minMule && cmpVersion(v.minMule, target) > 0) return `needs Mule ${v.minMule}`;
  if (!javaOfVersion(v).some((j) => javaOf(target).includes(j))) return `not certified on Java ${javaOf(target).join(' or ')}`;
  return '';
}
// The lowest and the newest version that work on the target; the lowest is the smallest step from what's in use.
export function verdict(c: Connector, current: string, target: string) {
  const ok = c.versions.filter((v) => works(v, target));
  const now = c.versions.find((v) => v.version === current);
  const lowest = [...ok].sort((a, b) => cmpVersion(a.version, b.version)).find((v) => !current || cmpVersion(v.version, current) >= 0) ?? ok[ok.length - 1];
  return { current: now ?? null, fine: now ? works(now, target) : null, why: now ? whyNot(now, target) : current ? `${current} isn't in Exchange` : '', lowest: lowest?.version ?? '', newest: ok[0]?.version ?? '' };
}
// Connectors and modules by name, for the search box: the latest version of each.
export async function searchConnectors(q: string) {
  type H = { groupId: string; assetId: string; name: string; version: string };
  const query = `{ assets(searchTerm: ${JSON.stringify(q)}, types: ["extension"], latestVersionsOnly: true, limit: 40, offset: 0) { groupId assetId name version } }`;
  const [pub, own] = await Promise.all([publicGraph(query), graph(query).catch(() => null)]);
  if (pub.status >= 300 || !Array.isArray(pub.json?.data?.assets)) throw new Error(`Exchange didn't answer the search (${pub.status}).`);
  const all: H[] = [...pub.json.data.assets, ...(Array.isArray(own?.json?.data?.assets) ? own!.json.data.assets : [])];
  // API specs packaged as plugins (MuleSoft's examples, mule-plugin-*-api-spec) are "extension" assets too, not connectors.
  return all.filter((h, i) => !h.assetId.startsWith('mule-plugin-') && all.findIndex((x) => x.groupId === h.groupId && x.assetId === h.assetId) === i);
}
// MUnit and the Maven plugins aren't in Exchange: MuleSoft's notes instead (Mule 4.9.0 release notes, read 2026-12-01).
export const NOT_IN_EXCHANGE: Record<string, string> = {
  'com.mulesoft.munit': 'MUnit isn\'t in Exchange. Mule 4.9.12 and later need MUnit 3.6.3 or later (Mule 4.9 release notes).',
};

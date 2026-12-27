// The AI tools: what a person can do in Design Studio, as tools an agent can call. The definitions and their code
// live here, apart from the panel (mcp.tsx), and nothing here touches the page when it loads, so a Node script can
// read the definitions too: the VS Code extension declares each tool to VS Code from them
// (vscode-extension/scripts/gen-tools.mjs, checked by release:check).
// The tools run against the open project (host.project, lent by the project view each render) and the app (host.app).
import { invoke } from '@tauri-apps/api/core';
import type { Outline, Resource } from './raml';
import * as S from './sync';
import * as D from './dashdata';
import type { Kind } from './Create';
import type { Me } from './SyncUI';

type Problem = { severity: string; message: string; file: string; line: number; col: number };
type Ref = { file: string; line: number; text: string; decl?: boolean };
export type ProjectHost = {
  root: string; name: string; main: string | null; files: string[]; open: string[]; active: string | null; unsaved: string[]; viewOnly: boolean;
  read: (path: string) => Promise<string>;
  write: (path: string, text: string) => Promise<void>; // shows the file, writes it, saves it
  remove: (path: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  setRoot: (path: string) => Promise<void>;
  saveAll: () => Promise<void>;
  check: () => Promise<Problem[] | undefined>;
  governance: () => Promise<unknown[] | undefined>;
  outline: () => Outline | null;
  refs: (name: string, file?: string) => Promise<Ref[] | null>;
  renameSymbol: (name: string, nu: string, file?: string) => Promise<string>;
  convert: (path: string, to: string, syntax: string) => Promise<string>;
  jsonSchema: (name: string, file: string) => Promise<string>;
  ramlType: (name: string, file: string) => Promise<string>;
  checkPayload: (name: string, file: string, payload: string) => Promise<unknown>;
  mockPort: () => Promise<number>;
  show: (path: string, line?: number) => Promise<void>;
  reload: () => Promise<void>;
};
export type AppHost = {
  recent: { root: string; name: string; opened: number }[];
  open: (root: string) => Promise<unknown>; // 'elsewhere': another window has it, and came to the front
  close: () => Promise<void>;
};
export const host: { app: AppHost | null; project: ProjectHost | null } = { app: null, project: null };

const pref = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
export const remoteOk = () => pref('ads.mcp.remote') === '1';

// ---------- The tools ----------
export type Args = Record<string, unknown>;
type Tool = { name: string; description: string; props?: Record<string, { type: string; description: string; enum?: string[] }>; required?: string[]; readOnly?: boolean; remote?: boolean; run: (a: Args) => Promise<unknown> };
const str = (description: string) => ({ type: 'string', description });
const bool = (description: string) => ({ type: 'boolean', description });

function proj() {
  const p = host.project;
  if (!p) throw new Error('No project is open in Design Studio. Use open_project, create_project or pull_design_center_project first.');
  return p;
}
async function linked() {
  const p = proj(), l = await S.readLink(p.root);
  if (!l) throw new Error("This project isn't linked to a Design Center project (it was opened from a folder or a zip).");
  return { p, l };
}
// Opening shows the project view a moment later; tools after this one need it there.
async function openAndWait(root: string) {
  const norm = (x: string) => x.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
  const same = (x?: string) => !!x && norm(x) === norm(root);
  if (await host.app!.open(root) === 'elsewhere') throw new Error(`${root} is open in another Design Studio window or tab, which is now in front. Tools run in the one used last: call this tool again to work there.`);
  for (let i = 0; i < 100 && !same(host.project?.root); i++) await new Promise((r) => setTimeout(r, 100));
  if (!same(host.project?.root)) throw new Error(`${root} didn't open (it may not be a folder, or the person kept the current project).`);
}
const filesNow = async (root: string) => (await invoke<{ files: { path: string }[] }>('open_project', { root })).files.map((f) => f.path);
const outlineText = (o: Outline) => {
  const res: string[] = [];
  const walk = (r: Resource, d: number) => { res.push(`${'  '.repeat(d)}${r.path}  ${r.methods.map((m) => m.m.toUpperCase()).join(' ')}`); r.children.forEach((c) => walk(c, d + 1)); };
  o.resources.forEach((r) => walk(r, 0));
  const decl = (title: string, ds: { name: string; alias: string | null; file: string }[]) => ds.length ? `\n${title}:\n${ds.map((d) => `  ${d.alias ? d.alias + '.' : ''}${d.name}  (${d.file})`).join('\n')}` : '';
  return `Resources:\n${res.join('\n') || '  (none)'}${decl('Types', o.types)}${decl('Traits', o.traits)}${decl('Resource types', o.resourceTypes)}${decl('Security schemes', o.securitySchemes)}`
    + (o.libraries.length ? `\nLibraries (uses:):\n${o.libraries.map((l) => `  ${l.alias}: ${l.path}`).join('\n')}` : '');
};

export const TOOLS: Tool[] = [
  // The app
  { name: 'get_state', readOnly: true, description: 'What Design Studio has open (project, root file, files, unsaved files, open tabs), recent projects, who is signed in to Anypoint, and whether changes in Design Center and Exchange are allowed for AI tools. Call it first.',
    run: async () => {
      // A slow network shouldn't hold up the first call: Anypoint gets a few seconds.
      const me = await Promise.race([invoke<Me | null>('anypoint_status').catch(() => null), new Promise<'slow'>((r) => setTimeout(() => r('slow'), 4000))]);
      const p = host.project;
      return {
        project: p && { root: p.root, name: p.name, rootFile: p.main, files: p.files, openTabs: p.open, activeFile: p.active, unsaved: p.unsaved, viewOnly: p.viewOnly, designCenter: await S.readLink(p.root).then((l) => l && { project: l.projectName, branch: l.branch }) },
        recentProjects: host.app?.recent.slice(0, 15).map((r) => ({ name: r.name, path: r.root })),
        anypoint: me === 'slow' ? "Anypoint didn't answer in time; try again" : me ? { user: me.username, organization: me.org_name, readOnlyConnection: me.read_only } : 'not signed in',
        designCenterChangesAllowed: remoteOk(),
      };
    } },
  { name: 'open_project', description: 'Open a spec project folder on this computer (a path from get_state recentProjects, or any folder). If the open project has unsaved changes, Design Studio asks the person first.',
    props: { path: str('The project folder') }, required: ['path'],
    run: async (a) => { await openAndWait(String(a.path)); return `Opened ${host.project!.name}.`; } },
  { name: 'create_project', description: "Create a new API specification or fragment project, as Design Center's Create does, and open it. With in_design_center it is created in Design Center too (needs changes allowed and a sign-in that isn't read only).",
    props: { name: str('Project name'), kind: { type: 'string', description: 'Language or fragment type', enum: ['raml', 'oas3yaml', 'oas3json', 'oas31yaml', 'oas31json', 'oas2json', 'oas2yaml', 'asyncyaml', 'asyncjson', 'library', 'type', 'trait', 'resourceType', 'example', 'docs', 'annotationType', 'securityScheme', 'overlay', 'extension'] }, in_design_center: bool('Also create it in Design Center (default false)'), secured: bool("Start from the secured starter (raml, oas3yaml, oas3json, oas31yaml, oas31json, asyncyaml, asyncjson): an Orders API with HTTPS only, OAuth 2.0 on every call, error and rate-limit responses and correlation ids, clean on MuleSoft's best-practice and OWASP rulesets. Rename it to the person's API (default false)") }, required: ['name', 'kind'],
    run: async (a) => {
      const dc = a.in_design_center === true;
      if (dc && !remoteOk()) throw new Error(REMOTE_OFF);
      const me = dc ? await invoke<Me | null>('anypoint_status') : null;
      if (dc && (!me || me.read_only)) throw new Error(!me ? 'Not signed in to Anypoint.' : 'The Anypoint connection is read only.');
      const { makeProject } = await import('./Create'); // loaded when used: Create pulls in the whole UI
      const root = await makeProject(String(a.name).trim(), a.kind as Kind, dc, me, undefined, a.secured === true);
      await openAndWait(root);
      return `Created ${a.name} at ${root} and opened it.`;
    } },
  { name: 'close_project', description: 'Close the open project and go back to the start screen (asks the person if files are unsaved).', run: async () => { await host.app!.close(); return 'Closed.'; } },

  // Files
  { name: 'list_files', readOnly: true, description: 'Every file in the open project, the root file, and which are unsaved. Files under exchange_modules/ are Exchange dependencies and are read only.',
    run: async () => { const p = proj(); return { rootFile: p.main, files: await filesNow(p.root), unsaved: p.unsaved }; } },
  { name: 'read_file', readOnly: true, description: "A file's text as the editor holds it (unsaved edits included). Paths are relative to the project, with forward slashes.",
    props: { path: str('File path in the project') }, required: ['path'], run: async (a) => proj().read(String(a.path)) },
  { name: 'write_file', description: 'Create a file or replace its whole text, then save it. It opens in the editor so the person sees it. Prefer edit_file for changes to an existing file: it keeps the rest byte for byte.',
    props: { path: str('File path in the project; folders are made as needed'), content: str('The full text') }, required: ['path', 'content'],
    run: async (a) => { await proj().write(String(a.path), String(a.content)); return `Saved ${a.path}.`; } },
  { name: 'edit_file', description: 'Replace an exact piece of text in a file and save it. old_text must match exactly once (include enough surrounding lines), unless replace_all is true. Indentation is YAML structure in RAML and OAS: keep it right.',
    props: { path: str('File path in the project'), old_text: str('The exact text to replace'), new_text: str('The replacement'), replace_all: bool('Replace every match instead of exactly one') }, required: ['path', 'old_text', 'new_text'],
    run: async (a) => {
      const p = proj(), path = String(a.path), text = await p.read(path), old = String(a.old_text);
      const n = old ? text.split(old).length - 1 : 0;
      if (!n) throw new Error(`old_text wasn't found in ${path}. Read the file again: it must match exactly, spaces included.`);
      if (n > 1 && a.replace_all !== true) throw new Error(`old_text matches ${n} places in ${path}. Add surrounding lines so it matches one, or set replace_all.`);
      await p.write(path, a.replace_all === true ? text.split(old).join(String(a.new_text)) : text.replace(old, () => String(a.new_text)));
      return `Edited ${path} (${n} ${n === 1 ? 'place' : 'places'}).`;
    } },
  { name: 'delete_file', description: 'Move a file to the Recycle Bin or Trash (it can be restored from there).', props: { path: str('File path in the project') }, required: ['path'],
    run: async (a) => { await proj().remove(String(a.path)); return `Moved ${a.path} to the trash.`; } },
  { name: 'rename_file', description: 'Rename or move a file. Every !include and uses: path that points at it is updated, as Design Center does.',
    props: { path: str('Current path'), new_path: str('New path in the project') }, required: ['path', 'new_path'],
    run: async (a) => { await proj().rename(String(a.path), String(a.new_path)); return `Renamed ${a.path} to ${a.new_path}.`; } },
  { name: 'set_root_file', description: "Make a file the project's root file (Design Center's Set as root file; written to exchange.json).", props: { path: str('File path') }, required: ['path'],
    run: async (a) => { await proj().setRoot(String(a.path)); return `${a.path} is the root file now.`; } },
  { name: 'show_in_editor', readOnly: true, description: 'Open a file in the editor for the person, optionally at a line.', props: { path: str('File path'), line: { type: 'number', description: 'Line number (1 based)' } }, required: ['path'],
    run: async (a) => { await proj().show(String(a.path), a.line == null ? undefined : Number(a.line)); return 'Shown.'; } },

  // Checking and understanding the spec
  { name: 'check_spec', readOnly: true, description: "Run AMF's full check (the same engine and rules as Design Center) on the project, unsaved edits included. Returns every error and warning with file and line. Run it after every change and fix what it reports until it is clean.",
    run: async () => {
      const r = await proj().check();
      if (!r) return 'This project has no root file AMF can check (set one with set_root_file).';
      return r.length ? r.map((x) => `${x.severity} ${x.file}:${x.line}:${x.col + 1} ${x.message}`).join('\n') : 'No problems: AMF reads the spec as valid.';
    } },
  { name: 'get_outline', readOnly: true, description: 'The API as a tree: resources and their methods, types, traits, resource types, security schemes and libraries, with the file each is declared in.',
    run: async () => { const o = proj().outline(); return o ? outlineText(o) : 'No outline yet (no root file, or it is still being read).'; } },
  { name: 'find_references', readOnly: true, description: "Where a type, trait, resource type or security scheme is declared and used, in every file (Design Center's Go to References). Library members are written alias.Name.",
    props: { name: str('The name, like Order or lib.Order'), file: str('Optional: the file you see the name in, for library aliases') }, required: ['name'],
    run: async (a) => { const r = await proj().refs(String(a.name), a.file as string | undefined); if (!r) throw new Error(`${a.name} isn't a declared type, trait, resource type or security scheme.`); return r.map((x) => `${x.decl ? 'declared' : 'used'} ${x.file}:${x.line}  ${x.text}`).join('\n'); } },
  { name: 'rename_symbol', description: "Rename a type, trait, resource type or security scheme and every use of it in every file (Design Center's Rename), never plain mentions in descriptions.",
    props: { name: str('Current name (alias.Name for a library member)'), new_name: str('New name'), file: str('Optional: the file you see the name in') }, required: ['name', 'new_name'],
    run: async (a) => proj().renameSymbol(String(a.name), String(a.new_name), a.file as string | undefined) },
  { name: 'convert_spec', description: "Convert a RAML root file to OAS with AMF (Design Center's Duplicate As) and save the result as a new file.",
    props: { path: str('The RAML root file'), to: { type: 'string', description: 'Target', enum: ['oas31', 'oas30', 'oas20'] }, syntax: { type: 'string', description: 'Output syntax', enum: ['yaml', 'json'] }, target_path: str('Where to save the converted file') }, required: ['path', 'to', 'syntax', 'target_path'],
    run: async (a) => { const p = proj(); await p.write(String(a.target_path), await p.convert(String(a.path), String(a.to), String(a.syntax))); return `Converted to ${a.target_path}.`; } },
  { name: 'type_as_json_schema', readOnly: true, description: 'A RAML type or OAS schema rendered by AMF as JSON Schema.', props: { name: str('Type name'), file: str('The file that declares it') }, required: ['name', 'file'],
    run: async (a) => proj().jsonSchema(String(a.name), String(a.file)) },
  { name: 'type_as_raml', readOnly: true, description: 'A type (an OAS schema, say) rendered by AMF as a RAML 1.0 data type, as a library.', props: { name: str('Type name'), file: str('The file that declares it') }, required: ['name', 'file'],
    run: async (a) => proj().ramlType(String(a.name), String(a.file)) },
  { name: 'validate_payload', readOnly: true, description: "Check a sample body (JSON, YAML or XML) against a declared type with AMF's payload validator, the check the mock and API Manager apply. Returns conforms and the problems, each with a JSON path. Unsaved edits count.",
    props: { name: str('Type name'), file: str('The file that declares it (optional when the name is unique)'), payload: str('The body, as text') }, required: ['name', 'payload'],
    run: async (a) => proj().checkPayload(String(a.name), a.file ? String(a.file) : '', String(a.payload)) },
  { name: 'run_governance', readOnly: true, description: "Check the API against the governance rulesets it depends on (Exchange rulesets in exchange.json), as Design Center's Governance does. Returns each finding with its rule, level and place.",
    run: async () => { const r = await proj().governance(); return r === undefined ? 'No governance results (no rulesets, or no root file).' : r.length ? r : 'No findings: the API meets its rulesets.'; } },
  { name: 'mock_request', readOnly: true, description: "Call the API's local mock (Design Center's mocking service, unsaved edits included) and get the status, headers and body it answers with. Supports Design Center's MS2-Status-Code and MS2-Example headers.",
    props: { method: str('HTTP method'), path: str('Path with query, like /orders/1?limit=2 (the baseUri path is not needed)'), headers: { type: 'object', description: 'Request headers' } as never, body: str('Request body') }, required: ['method', 'path'],
    run: async (a) => {
      const port = await proj().mockPort();
      const r = await fetch(`http://127.0.0.1:${port}${String(a.path).startsWith('/') ? '' : '/'}${a.path}`, { method: String(a.method).toUpperCase(), headers: (a.headers ?? {}) as Record<string, string>, body: a.body && !/^(get|head)$/i.test(String(a.method)) ? String(a.body) : undefined });
      return `${r.status} ${r.statusText}\n${[...r.headers].map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${await r.text()}`;
    } },

  // Design Center
  { name: 'design_center_status', readOnly: true, description: "The open project's Design Center link: project, branch, whether Design Center has commits not pulled yet, who holds the lock, and the local changes not pushed yet.",
    run: async () => {
      const { p, l } = await linked();
      const [st, ch] = await Promise.all([S.remoteState(l), S.localChanges(p.root, l, await filesNow(p.root))]);
      return { project: l.projectName, branch: l.branch, behind: st.behind, lockedBy: st.lockedBy, toPush: { added: ch.added, modified: ch.modified, deleted: ch.deleted }, unsavedInEditor: p.unsaved };
    } },
  { name: 'pull', description: "Bring Design Center's latest commits in, merging with local changes (like git). Conflicting lines get both versions between markers, to resolve with edit_file.",
    run: async () => {
      const { p, l } = await linked(); await p.saveAll();
      const r = await S.pull(p.root, l); await p.reload();
      return r.upToDate ? 'Already up to date.' : { updated: r.updated, removed: r.removed, conflicts: r.conflicts, dependencies: r.deps };
    } },
  { name: 'push', remote: true, description: 'Save every file and send the local changes to Design Center, holding the branch lock. Refuses when Design Center has commits not pulled yet (pull first).',
    run: async () => { const { p, l } = await linked(); await p.saveAll(); const r = await S.push(p.root, l, await filesNow(p.root)); window.dispatchEvent(new Event('ads-files-changed')); return (r.sent ? `Pushed ${r.sent} ${r.sent === 1 ? 'change' : 'changes'}.` : 'Nothing to push.') + (r.binary.length ? ` Not sent (not text): ${r.binary.join(', ')}.` : ''); } },
  { name: 'list_branches', readOnly: true, description: "The Design Center project's branches.", run: async () => { const { l } = await linked(); return { current: l.branch, branches: (await S.branches(l.projectId)).map((b) => b.name) }; } },
  { name: 'switch_branch', description: 'Switch the project to another Design Center branch (local changes must be pushed or discarded first).', props: { name: str('Branch name') }, required: ['name'],
    run: async (a) => { const { p, l } = await linked(); await p.saveAll(); await S.switchBranch(p.root, l, String(a.name), await filesNow(p.root)); await p.reload(); return `On ${a.name} now.`; } },
  { name: 'create_branch', remote: true, description: 'Create a Design Center branch from the current one and switch to it.', props: { name: str('New branch name') }, required: ['name'],
    run: async (a) => { const { p, l } = await linked(); await S.createBranch(l, String(a.name)); await S.switchBranch(p.root, (await S.readLink(p.root))!, String(a.name), await filesNow(p.root)); await p.reload(); return `Created ${a.name} and switched to it.`; } },
  { name: 'list_design_center_projects', readOnly: true, description: "The Design Center projects in the signed-in organization (Design Center's project list).",
    run: async () => (await S.projects()).map((x) => ({ id: x.id, name: x.name, updated: new Date(x.updated).toISOString() })) },
  { name: 'pull_design_center_project', description: 'Pull a Design Center project to this computer (or find the copy already here) and open it.', props: { id: str('Project id from list_design_center_projects'), branch: str('Branch (default master)') }, required: ['id'],
    run: async (a) => {
      const me = await invoke<Me | null>('anypoint_status'); if (!me) throw new Error('Not signed in to Anypoint.');
      const x = (await S.projects()).find((y) => y.id === a.id); if (!x) throw new Error(`No Design Center project has id ${a.id}.`);
      const home = await S.projectHome(me.org_name || 'Anypoint', x.name, x.id);
      if (!(await S.readLink(home.root))) await S.clone(home.root, x.id, x.name, String(a.branch ?? 'master'));
      await openAndWait(home.root);
      return `Opened ${x.name} (${home.root}).`;
    } },

  // Exchange
  { name: 'publish_to_exchange', remote: true, description: "Publish the project to Exchange. A project linked to Design Center publishes through it (Design Center's Publish: pushes unsent changes first, holds the lock, publishes, pulls back exchange.json); any other project goes straight to Exchange from this computer and exchange.json records the version (made if missing). A Stable version can't be published twice; use development for a version you will republish.",
    props: { version: str('Asset version, like 1.0.1'), development: bool('Publish as a Development version (default false: Stable)'), api_version: str('API version, like v1 (default from the spec)'), name: str('Asset name (default from exchange.json, or the folder name)'), asset_id: str('Asset ID for a project never published (default from exchange.json, or the folder name)') }, required: ['version'],
    run: async (a) => {
      const p = proj(); await p.saveAll();
      const errs = (await p.check())?.filter((x) => x.severity === 'error') ?? [];
      if (errs.length) throw new Error(`Not published: the spec has ${errs.length} ${errs.length === 1 ? 'error' : 'errors'}. Fix them first (check_spec lists them):\n${errs.slice(0, 10).map((x) => `${x.file}:${x.line}:${x.col + 1} ${x.message}`).join('\n')}`);
      const l = await S.readLink(p.root), k = await S.dcKind(p.root), x = k.x;
      if (l && !x) throw new Error('This project has no exchange.json.');
      const me = await invoke<Me | null>('anypoint_status'); if (!me) throw new Error('Not signed in to Anypoint.');
      const folder = p.root.split(/[\\/]/).filter(Boolean).pop() ?? 'api';
      const d = x?.d ?? { groupId: me.org_id, assetId: folder.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'api', name: folder };
      const main = p.main ?? d.main ?? k.main;
      const apiVersion = String(a.api_version ?? ((await p.read(main).catch(() => '')).match(/^version:\s*(\S+)/m)?.[1] ?? 'v1'));
      const o = { name: String(a.name ?? d.name), assetId: String(a.asset_id ?? d.assetId), groupId: d.groupId, version: String(a.version), apiVersion, main, development: a.development === true };
      const r = l ? await S.publish(p.root, await filesNow(p.root), { ...o, classifier: d.classifier ?? 'raml' })
        : (await S.publishDirect(p.root, await filesNow(p.root), { ...o, classifier: k.classifier }), { pushed: 0 });
      await p.reload();
      return `Published ${o.assetId} ${a.version}${a.development ? ' as Development' : ''}${l ? '' : ' straight to Exchange'}.${r.pushed ? ` ${r.pushed} changes were pushed first.` : ''}`;
    } },
  { name: 'org_dashboard', readOnly: true, description: "The signed-in organization's APIs at a glance (the Dashboard): every Exchange asset with its latest version, who published it and when, whether API Governance is on, and each governed API's conformance (rulesets passing and failing). Read only.",
    props: { org_id: str('A business group id (default: the signed-in organization)') },
    run: async (a) => {
      const me = await invoke<Me | null>('anypoint_status'); if (!me) throw new Error('Not signed in to Anypoint.');
      const id = a.org_id ? String(a.org_id) : me.org_id;
      const r = await D.read({ id, name: id === me.org_id ? me.org_name : id });
      return { organization: r.org.name, governance: r.governance, access: r.access, why: r.why, summary: D.summary(r), severity: r.severity,
        profiles: r.profiles.map((p) => ({ name: p.name, active: p.live, rulesets: p.rulesets, apis: p.total, conformant: p.pass, notConformant: p.fail })),
        assets: r.apis.map((x) => ({ name: x.name, assetId: x.assetId, groupId: x.groupId, kind: D.kindLabel(x.type), version: x.version, stage: x.stable ? 'Stable' : 'Development',
          published: x.published ? new Date(x.published).toISOString() : null, governance: D.GOV_LABEL[x.gov], rulesetsPassing: x.pass, rulesetsFailing: x.fail,
          managedIn: x.managed.map((m) => m.env), urn: x.urn })),
        notes: r.notes };
    } },
  { name: 'upgrade_check', readOnly: true, description: "Check Mule apps' connectors and modules against a target Mule runtime (the Dashboard's Upgrade check): give a folder (every pom.xml under it, parents and BOMs used to fill in inherited versions) or pom.xml paths, or one connector by name. For each use: the version in use, whether it runs on the target (Exchange's min-mule-version and Java support; Mule 4.9 and later run on Java 17 only), and the lowest and newest versions that do. Reads Exchange only.",
    props: { folder: str('A folder to scan for pom.xml files, at any depth'), pom_paths: { type: 'array', description: 'pom.xml file paths' } as never, connector: str('Instead: one connector or module, by asset id or name, like mule-salesforce-connector'), target: str('Target Mule runtime, like 4.9.0 (default 4.9.0)') },
    run: async (a) => {
      // MuleSoft's public connectors need no sign-in; custom ones of the person's organization do (connectorVersions).
      const target = String(a.target ?? '4.9.0');
      if (a.connector) {
        const hits = await D.searchConnectors(String(a.connector));
        const h = hits.find((x) => x.assetId === a.connector) ?? hits[0];
        if (!h) return `Nothing in Exchange matches ${a.connector}.`;
        const c = await D.connectorVersions(h.groupId, h.assetId); if (!c) return `${h.assetId} has no versions in Exchange.`;
        const v = D.verdict(c, '', target);
        return { connector: c.name, groupId: c.groupId, assetId: c.assetId, target, java: D.javaOf(target), lowestThatWorks: v.lowest || null, newestThatWorks: v.newest || null,
          versions: c.versions.slice(0, 40).map((x) => ({ version: x.version, needsMule: x.minMule || null, java: x.java.length ? x.java : [8, 11], works: D.works(x, target) })) };
      }
      let files: { path: string; text: string }[] = [];
      if (a.folder) {
        const r = await invoke<{ poms: { path: string; text: string }[]; folders: number; capped: boolean }>('find_poms', { root: String(a.folder) });
        files = r.poms;
      }
      for (const p of (Array.isArray(a.pom_paths) ? a.pom_paths : []) as string[]) {
        const s = p.replace(/\\/g, '/'), cut = s.lastIndexOf('/');
        files.push({ path: p, text: await invoke<string>('read_text_file', { root: s.slice(0, cut) || '/', path: s.slice(cut + 1) }) });
      }
      if (!files.length) throw new Error('Give a folder, pom_paths or a connector.');
      const local = files.map((f) => D.readPom(f.path, f.text)).filter((p): p is D.Pom => !!p);
      const fromExchange = await D.fetchMissing(local); // parents and BOMs not among them, as a build gets them
      const apps = D.resolveApps([...local, ...fromExchange]);
      const keys = [...new Set(apps.flatMap((x) => x.uses.map((u) => `${u.groupId}:${u.artifactId}`)))];
      const got = new Map<string, D.Connector | null | string>();
      let i = 0;
      const next = async (): Promise<void> => { const k = keys[i++]; if (!k) return; const [g, id] = k.split(':'); if (D.NOT_IN_EXCHANGE[g]) got.set(k, D.NOT_IN_EXCHANGE[g]); else try { got.set(k, await D.connectorVersions(g, id, [...new Set(apps.flatMap((x) => x.uses.filter((u) => `${u.groupId}:${u.artifactId}` === k).map((u) => u.version)))])); } catch (e) { got.set(k, String(e)); } return next(); };
      await Promise.all(Array.from({ length: 6 }, next));
      let change = 0;
      const out = apps.map((x) => ({ app: x.pom.name, pom: x.pom.path, runtime: x.runtime || null, notes: x.notes,
        uses: x.uses.map((u) => {
          const c = got.get(`${u.groupId}:${u.artifactId}`);
          if (!c || typeof c === 'string') return { groupId: u.groupId, artifactId: u.artifactId, version: u.version || null, status: c ? 'not checked' : 'not found in Exchange', note: typeof c === 'string' ? c : u.note };
          if (!c.recorded) return { name: c.name, groupId: u.groupId, artifactId: u.artifactId, version: u.version || null, status: 'check it yourself', note: `Exchange records no runtime or Java for it (usually an organization's own plugin): rebuild it for Java 17 and test it on Mule ${target}.` };
          const v = D.verdict(c, u.version, target);
          if (v.fine === false) change++;
          return { name: c.name, groupId: u.groupId, artifactId: u.artifactId, version: u.version || null, worksOnTarget: v.fine, why: (v.fine === false && !v.newest ? `${v.why}; no version in Exchange works: rebuild it for Java 17 and publish a new version` : v.why) || u.note || undefined, lowestThatWorks: v.lowest || null, newestThatWorks: v.newest || null };
        }) }));
      return { target, java: D.javaOf(target), apps: out.length, poms: files.length, parentsAndBomsFromExchange: fromExchange.map((p) => p.path.replace(/^exchange:/, '')), usesToChange: change, results: out };
    } },
  { name: 'conformance_report', readOnly: true, description: "One governed API's API Governance report: each ruleset passed or failed, and each failing rule with its message and the place in the spec. Take the urn from org_dashboard.",
    props: { urn: str('The API\'s urn from org_dashboard') }, required: ['urn'],
    run: async (a) => D.report(String(a.urn)) },
  { name: 'deployments', readOnly: true, description: "What runs where (the Dashboard's Environments): each environment, the apps in Runtime Manager with their status, runtime and Mule version, and the APIs managed in API Manager with their version, status and endpoint. Read only.",
    props: { org_id: str('A business group id (default: the signed-in organization)'), environment: str('Only this environment, by name') },
    run: async (a) => {
      const me = await invoke<Me | null>('anypoint_status'); if (!me) throw new Error('Not signed in to Anypoint.');
      const id = a.org_id ? String(a.org_id) : me.org_id;
      const r = await D.read({ id, name: id === me.org_id ? me.org_name : id });
      const env = a.environment ? String(a.environment).toLowerCase() : null, keep = (e: string) => !env || e.toLowerCase() === env;
      return { organization: r.org.name, access: { runtimeManager: r.access.runtime, apiManager: r.access.apimanager }, why: r.why,
        environments: r.environments.filter((e) => keep(e.name)).map((e) => ({ name: e.name, type: e.type, production: e.production })),
        apps: r.apps.filter((x) => keep(x.env)).map((x) => ({ environment: x.env, name: x.name, status: x.status, runningOk: x.health === 'up' ? true : x.health === 'down' ? false : null,
          runtime: x.runtime, mule: x.mule, updated: x.updated ? new Date(x.updated).toISOString() : null, url: x.url || null })),
        managedApis: r.instances.filter((x) => keep(x.env)).map((x) => ({ environment: x.env, name: x.name, groupId: x.groupId, assetId: x.assetId, version: x.version, label: x.label || null,
          status: x.status, endpoint: x.endpoint || null, technology: x.technology })),
        notes: r.notes };
    } },
  { name: 'api_endpoints', readOnly: true, description: "A published API's endpoints, read by AMF from its Exchange version (the Dashboard's endpoint list and Excel export): base URI, and each path with its methods and summary. Defaults to the latest version.",
    props: { group_id: str('Group (organization) id; default the signed-in organization'), asset_id: str('Asset id, from org_dashboard'), version: str('A version (default the latest)') }, required: ['asset_id'],
    run: async (a) => {
      const me = await invoke<Me | null>('anypoint_status'); if (!me) throw new Error('Not signed in to Anypoint.');
      const groupId = a.group_id ? String(a.group_id) : me.org_id, assetId = String(a.asset_id);
      const vs = (await S.assetVersions(groupId, assetId))?.versions ?? [];
      const v = a.version ? vs.find((x) => x.version === String(a.version)) : vs[0];
      if (!v) throw new Error(a.version ? `${assetId} has no version ${a.version}.` : `${assetId} has no versions in Exchange.`);
      const api = { groupId, assetId, name: assetId, version: v.version, stable: v.status !== 'development' } as D.Api;
      const [x] = await D.readEndpoints([api], () => {}, () => true);
      if (x.error) throw new Error(x.error);
      return { assetId, version: v.version, stage: v.status === 'development' ? 'Development' : 'Stable', baseUri: x.base || null,
        endpoints: new Set(x.ops.map((o) => o.path)).size, operations: x.ops.map((o) => ({ method: o.method, path: o.path, summary: o.summary || undefined })) };
    } },
  { name: 'version_changes', readOnly: true, description: "What changed between two published versions of an API (the Exchange panel's What changed): methods and types added, removed or changed, which changes break clients, and whether the version number says so. Defaults to the latest version against the one before.",
    props: { group_id: str('Group (organization) id; default the signed-in organization'), asset_id: str('Asset id'), from: str('The older version (default the one before to)'), to: str('The newer version (default the latest)') }, required: ['asset_id'],
    run: async (a) => {
      const me = await invoke<Me | null>('anypoint_status'); if (!me) throw new Error('Not signed in to Anypoint.');
      const groupId = a.group_id ? String(a.group_id) : me.org_id, assetId = String(a.asset_id);
      const vs = (await S.assetVersions(groupId, assetId))?.versions ?? [];
      const to = a.to ? vs.find((x) => x.version === String(a.to)) : vs[0];
      if (!to) throw new Error(a.to ? `${assetId} has no version ${a.to}.` : `${assetId} has no versions in Exchange.`);
      const from = a.from ? vs.find((x) => x.version === String(a.from)) : vs[vs.indexOf(to) + 1];
      if (!from) throw new Error(a.from ? `${assetId} has no version ${a.from}.` : `${to.version} is ${assetId}'s first version: nothing to compare it with.`);
      const r = await D.changes({ groupId, assetId }, from, to);
      return { assetId, from: from.version, to: to.version, versionBump: r.bump, changeNeeds: r.needs ?? 'none', flagged: r.flagged ? `Breaking changes published as a ${r.bump} version.` : undefined,
        changes: r.changes.map((c) => ({ change: c.kind === '+' ? 'added' : c.kind === '-' ? 'removed' : 'changed', what: c.what, method: c.method, name: c.name, detail: c.detail, breaking: c.breaking })) };
    } },
  { name: 'search_exchange', readOnly: true, description: 'Search Exchange for assets to depend on: RAML fragments (libraries, types, traits), rulesets, or APIs.',
    props: { query: str('Search words'), types: { type: 'array', description: 'Asset types, like raml-fragment, rest-api, ruleset (default raml-fragment)' } as never }, required: ['query'],
    run: async (a) => S.searchAssets(String(a.query), (a.types as string[] | undefined) ?? ['raml-fragment']) },
  { name: 'asset_versions', readOnly: true, description: "An Exchange asset's versions, newest first, with Stable or Development status.", props: { group_id: str('Group (organization) id'), asset_id: str('Asset id') }, required: ['group_id', 'asset_id'],
    run: async (a) => S.assetVersions(String(a.group_id), String(a.asset_id)) },
  { name: 'add_dependency', description: "Add an Exchange asset as a dependency (Design Center's Exchange dependencies): written to exchange.json and fetched into exchange_modules/. Returns the path to use in !include or uses:.",
    props: { group_id: str('Group id'), asset_id: str('Asset id'), version: str('Version') }, required: ['group_id', 'asset_id', 'version'],
    run: async (a) => { const p = proj(); const r = await S.addDependency(p.root, { groupId: String(a.group_id), assetId: String(a.asset_id), version: String(a.version) }); await p.reload(); window.dispatchEvent(new Event('ads-governance-changed')); return r; } },
  { name: 'remove_dependency', description: 'Remove an Exchange dependency (refused while a file still uses it).', props: { group_id: str('Group id'), asset_id: str('Asset id'), version: str('Version') }, required: ['group_id', 'asset_id', 'version'],
    run: async (a) => { const p = proj(); await S.removeDependency(p.root, await filesNow(p.root), { groupId: String(a.group_id), assetId: String(a.asset_id), version: String(a.version) }); await p.reload(); window.dispatchEvent(new Event('ads-governance-changed')); return `Removed ${a.asset_id}.`; } },
];
export const REMOTE_OFF = "Changes in Design Center and Exchange are off for AI tools. The person can turn on 'Allow changes in Design Center and Exchange' in Design Studio's Settings, under AI tools.";

export const INSTRUCTIONS = `Design Studio is a desktop designer for MuleSoft Anypoint Design Center API specs (RAML 1.0 and OAS 3.0/2.0). These tools act in the person's open Design Studio window: everything a person can do there, you can do, and they watch it happen.

How to work:
1. Call get_state first. If no project is open, open_project, create_project or pull_design_center_project.
2. Read before you edit (read_file, get_outline). Make changes with edit_file (exact text replacement); use write_file for new files. Keep YAML indentation right: it is structure.
3. After every change, run check_spec. It is AMF, the engine Design Center itself uses: its answer is the truth. Fix what it reports and check again until it is clean. Never tell the person a spec is done while check_spec reports errors.
4. Renaming a type, trait or resource type: use rename_symbol (it updates every use, in every file). Renaming a file: rename_file (it updates every !include and uses:).
5. To try an endpoint, mock_request calls the local mock with the spec's own examples.
6. Design Center: pull before you push. push, create_branch, publish_to_exchange and create_project in Design Center need the person's setting 'Allow changes in Design Center and Exchange'; if refused, tell the person instead of retrying.

RAML notes: libraries are used through uses: aliases (lib.TypeName); fragments are pulled in with !include; Exchange dependencies live under exchange_modules/ and are read only.`;

// What a client is told about each tool: the MCP list, and the VS Code declarations.
export const definitions = () => TOOLS.map((t) => ({
  name: t.name, description: t.description,
  inputSchema: { type: 'object', properties: t.props ?? {}, ...(t.required ? { required: t.required } : {}) },
  annotations: { readOnlyHint: !!t.readOnly, destructiveHint: t.name === 'delete_file', openWorldHint: !!t.remote },
}));

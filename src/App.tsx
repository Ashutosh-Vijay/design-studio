import { Component, memo, useEffect, useId, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import logo from './assets/logo.svg';
import govWorkerUrl from './governance.worker.ts?worker&url';
import logoSmall from './assets/logo-small.svg';
import { Compartment, EditorState, type Extension, type StateEffect } from '@codemirror/state';
import { autocompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { EditorView, hoverTooltip, keymap } from '@codemirror/view';
import { setDiagnostics, type Diagnostic } from '@codemirror/lint';
import { undo, redo, undoDepth, redoDepth } from '@codemirror/commands';
import { listen } from '@tauri-apps/api/event';
import { METHODS, baseExtensions, languageFor, yamlPathAt, setUses, growSelection, shrinkSelection } from './editor';
import { BUILTIN_TYPES, SCALAR_KEYS, entries, kids, normalizePath, buildOutline, buildOasOutline, buildAsyncOutline, isAsync, keyPathAt, libraryPaths, shelfContext, shelfEdit, type Decl, type Outline, type Resource, type ShelfCtx } from './raml';
import { invoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { Icons } from './components/Icons';
import { Select } from './components/Popup';
import { NavigationTree } from './components/NavigationTree';
import { PaneDivider } from './components/PaneDivider';
import { SettingsScreen } from './Settings';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getVersion } from '@tauri-apps/api/app';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { APP_NAME, About, Splash, ask, choose, setAsker, checkForUpdate, installUpdate, useUpdate, NOTES, type Question } from './Brand';
import { WindowControls, isTauri, isVsCode, windowLabel, multiWindow, WINDOW } from './components/WindowControls';
import { AsyncForms } from './AsyncApi';
import { Inspector, OasInspector, type AmfModel, type At, type SampleResult } from './Inspector';
import { OasJsonInspector, buildOasJsonOutline, oasJsonSelection, oasJsonAdd } from './OasJson';
import { ConnectDialog, SyncBar, ProjectMenu, TRASH, type Me } from './SyncUI';
import { host as mcpHost, startDispatcher, McpPanel, useMcpStatus, autoStartError } from './mcp';
import { AcademyScreen, academyDone } from './Academy';
import { DashboardScreen } from './Dashboard';
import { LESSONS } from './course';
import { PublishDialog, ExchangePanel, DepsPanel } from './ExchangeUI';
import { readLink, projectPermissions } from './sync';
import { DocsPanel } from './Docs';
import { ApiMap } from './ApiMap';
import { CreateDialog, NewFileDialog } from './Create';
import { rulesets as projectRulesets, readSettings as readGovSettings, profileFor, type Finding, type Settings as GovSettings } from './governance';
import { diff, remove as removeNode, dropRefs, declLines, usesName, qualify, addChild, find, freeName } from './splice';
import { ThemePref, applyTheme, isDarkPref, savedTheme, K } from './theme';

// What the Rust side returns for an opened folder (src-tauri/src/lib.rs, open_project).
type Project = { root: string; name: string; main: string | null; files: { path: string; size: number }[]; dirs: string[] };
type Recent = { root: string; name: string; opened: number };
type SyncHooks = { saveAll: () => Promise<void>; notice: (t: string, err: boolean) => void; reload: () => Promise<void>; publish: () => void };


// One entry per folder, the newest kept: the same folder can arrive as C:/x and c:\x (VS Code's folder picker
// gives a lower-case drive and backslashes), and Windows paths ignore case.
const sameFolder = (r: Recent) => { const p = r.root.replace(/\\/g, '/').replace(/\/+$/, ''); return /^[a-z]:\//i.test(p) ? p.toLowerCase() : p; };
const oncePerFolder = (list: Recent[]) => list.filter((r, i) => list.findIndex((x) => sameFolder(x) === sameFolder(r)) === i);
function readRecent(): Recent[] {
  try { return oncePerFolder(JSON.parse(localStorage.getItem('ads.recent') || '[]')); } catch { return []; }
}
function writeRecent(list: Recent[]) {
  try { localStorage.setItem('ads.recent', JSON.stringify(oncePerFolder(list).slice(0, 12))); } catch { /* ignore */ }
}
function ago(t: number) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'Now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24); return d === 1 ? 'Yesterday' : `${d} days ago`;
}
const base = (p: string) => p.split('/').pop() || p;
// AMF's syntax error quotes everything after the slip, as Design Center shows it. Here the list and the hover keep
// the start; the copy button still gives all of it.
const short = (m: string) => (m.length > 280 ? m.slice(0, 280).trimEnd() + '…' : m);
// Exchange's files are never edited here; and with a Viewer role in Design Center, nothing is (viewerOnly).
let viewerOnly = false;
const isExchangeFile = (p: string) => p === 'exchange.json' || p.startsWith('exchange_modules/');
const isReadOnly = (p: string) => viewerOnly || isExchangeFile(p);
const roCompartment = new Compartment();
const roExtensions = (ro: boolean) => [EditorState.readOnly.of(ro), EditorView.editable.of(!ro)];
// An OpenAPI 3 file written in YAML: the forms, tree and outline read it with the same line parser as RAML.
const isOasYaml = (p: string, text: string) => /\.ya?ml$/i.test(p) && /^\s*openapi\s*:\s*['"]?3\./m.test(text);
const isOasJson = (p: string, text: string) => /\.json$/i.test(p) && /"openapi"\s*:\s*"3\./.test(text);

export default function App() {
  const [project, setProject] = useState<Project | null>(null);
  const [recent, setRecent] = useState<Recent[]>(readRecent);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A passing note on the start screen (a recent project that's gone).
  const [toast, setToast] = useState<string | null>(null);
  const [theme, setTheme] = useState(savedTheme);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [about, setAbout] = useState(false);
  const [aboutNotes, setAboutNotes] = useState(false); // About opened by itself after an update: What's new unfolded
  // Updates: a quiet check a few seconds after start; once downloaded, one "Update ready" in the title bar.
  const upd = useUpdate();
  useEffect(() => { const t = setTimeout(() => checkForUpdate(), 8000); return () => clearTimeout(t); }, []);
  const restartToUpdate = async () => {
    // The installer closes the app directly (no close prompt), so unsaved work is dealt with here.
    if (dirtyCount && !(await ask(`${dirtyCount} ${dirtyCount === 1 ? 'file has' : 'files have'} unsaved changes. Save and restart to update?`, 'Save and restart'))) return;
    if (dirtyCount) await syncRef.current?.saveAll();
    await installUpdate();
  };
  const [version, setVersion] = useState('');
  useEffect(() => { if (isTauri) getVersion().then(setVersion, () => {}); }, []);
  // After an update, About opens once, on its What's new. A fresh install only remembers the version.
  useEffect(() => {
    if (!version) return;
    let seen: string | null = null; try { seen = localStorage.getItem('ads.seenVersion'); localStorage.setItem('ads.seenVersion', version); } catch { return; }
    if (seen && seen !== version && NOTES.some((r) => r.version === version)) { setAboutNotes(true); setAbout(true); }
  }, [version]);
  // The palette: '' everything (Ctrl K), '@' symbols (Ctrl Shift O), '>' commands (F1).
  const [paletteOpen, setPaletteOpen] = useState<false | '' | '@' | '>' | '#'>(false);
  const paletteRef = useRef<PaletteLent | null>(null);
  const [dirtyCount, setDirtyCount] = useState(0);
  // 'signin': opened to sign in for something else (Publish), so it closes once signed in.
  const [connectOpen, setConnectOpen] = useState<boolean | 'signin'>(false);
  const [creating, setCreating] = useState<'api' | 'fragment' | null>(null);
  // What the project view lends the title bar's sync controls: save everything, show a notice, reload.
  const syncRef = useRef<SyncHooks | null>(null);
  const openFileRef = useRef<(path: string) => void>(() => {});
  // AI tools (MCP): the panel, and what the app lends the tools (open, close, recent projects).
  const [mcpOpen, setMcpOpen] = useState(false);
  // API Design Academy: from the start screen, or the palette anywhere (a window event, since the project view has the palette).
  const [academy, setAcademy] = useState(false);
  useEffect(() => { const f = () => { setDashboard(false); setAcademy(true); }; window.addEventListener('ads-academy', f); return () => window.removeEventListener('ads-academy', f); }, []);
  useEffect(() => { const f = () => setPaletteOpen('#'); window.addEventListener('ads-find-in-files', f); return () => window.removeEventListener('ads-find-in-files', f); }, []);
  // The Dashboard (PLAN 6.2): the organization's APIs and their governance, from the start screen or the palette.
  const [dashboard, setDashboard] = useState(false);
  useEffect(() => { const f = () => { setAcademy(false); setDashboard(true); }; window.addEventListener('ads-dashboard', f); return () => window.removeEventListener('ads-dashboard', f); }, []);
  // Panels that need Anypoint (Dependencies' + when signed out) ask for the sign-in dialog.
  useEffect(() => { const f = (e: Event) => setConnectOpen((e as CustomEvent).detail === 'signin' ? 'signin' : true); window.addEventListener('ads-connect', f); return () => window.removeEventListener('ads-connect', f); }, []);
  const mcp = useMcpStatus();
  useEffect(() => { if (isTauri) startDispatcher(); }, []);
  // Who is signed in to Anypoint, for the title bar: read at the start, when the window comes back, and after
  // anything that can change it (sign-in, Settings, Allow changes).
  const [me, setMe] = useState<Me | null>(null);
  const [settingsStart, setSettingsStart] = useState<'anypoint' | undefined>(undefined);
  useEffect(() => {
    if (!isTauri) return;
    const f = () => { invoke<Me | null>('anypoint_status').then(setMe, () => setMe(null)); };
    f();
    window.addEventListener('focus', f); window.addEventListener('ads-signed-in', f);
    return () => { window.removeEventListener('focus', f); window.removeEventListener('ads-signed-in', f); };
  }, [settingsOpen, connectOpen]);

  useEffect(() => {
    applyTheme(theme.pref, theme.accent);
    // The desktop window starts in this colour next time, before the page loads (no white flash).
    if (isTauri && !isVsCode) invoke('remember_theme', { dark: isDarkPref(theme.pref) }).catch(() => {});
  }, [theme]);

  // Leaving a project (or the window) with unsaved files asks first.
  // Three answers: save and go, go without saving, or stay. A file that can't be saved keeps you here (it says why).
  const leaveOrSave = async (n: number, verb: 'leave' | 'close') => {
    if (!n) return true;
    const a = await choose(`${n} ${n === 1 ? 'file has' : 'files have'} unsaved changes.`, `Save and ${verb}`, `${verb === 'leave' ? 'Leave' : 'Close'} without saving`);
    if (a === 'ok') return syncRef.current ? syncRef.current.saveAll().then(() => true, () => false) : true;
    return a === 'alt';
  };
  const okToLeave = () => leaveOrSave(dirtyCount, 'leave');
  // Closing the window with unsaved files asks first. (A browser-style beforeunload prompt would be
  // a blocking native dialog in WebView2, so the guard sits on Tauri's close request instead.)
  const dirtyRef = useRef(0);
  dirtyRef.current = dirtyCount;
  useEffect(() => {
    if (!isTauri) return;
    const un = getCurrentWindow().onCloseRequested(async (e) => {
      if (!(await leaveOrSave(dirtyRef.current, 'close'))) e.preventDefault();
    });
    return () => { un.then((f) => f()); };
  }, []);

  // In VS Code, "Open in Design Studio" on a folder (and the Academy command) arrive from the extension.
  const openRef = useRef(openFolder); openRef.current = openFolder;
  useEffect(() => {
    if (!isVsCode) return;
    // The Academy and the Dashboard are full-screen layers: the one asked for replaces the other (the Academy sits on
    // top, so a Dashboard opened under it went unseen), and a folder to open closes both so its project shows.
    const go = (p: { root?: string; academy?: boolean; dashboard?: boolean } | null) => {
      if (p?.root) { setAcademy(false); setDashboard(false); openRef.current(p.root); }
      if (p?.academy) { setDashboard(false); setAcademy(true); }
      if (p?.dashboard) { setAcademy(false); setDashboard(true); }
    };
    invoke<{ root?: string; academy?: boolean; dashboard?: boolean } | null>('vscode_take_pending').then(go, () => {});
    const un = listen<{ root?: string; academy?: boolean; dashboard?: boolean }>('ds-open', (e) => go(e.payload));
    return () => { un.then((f) => f()); };
  }, []);
  mcpHost.app = { recent, open: (root) => openFolder(root), close: async () => { if (await okToLeave()) { setProject(null); setDirtyCount(0); } } };
  async function openFolder(root?: string) {
    let dir = root;
    if (!dir) {
      const picked = await openDialog({ directory: true, title: 'Open a spec project folder' });
      if (typeof picked !== 'string') return;
      dir = picked;
    }
    // Open in another window already: that window comes to the front instead.
    if (multiWindow && await invoke<boolean>('project_window', { root: dir })) return 'elsewhere';
    if (project && !(await okToLeave())) return;
    setError(null); setToast(null);
    setOpening(dir);
    try {
      const p = await invoke<Project>('open_project', { root: dir });
      setProject(p); setDirtyCount(0);
      const list = oncePerFolder([{ root: p.root, name: p.name, opened: Date.now() }, ...readRecent()]);
      writeRecent(list); setRecent(list);
    } catch (e) {
      // A recent project that was moved or deleted leaves the list, and says so by name.
      const gone = /isn't there any more/.test(String(e)) && readRecent().find((r) => r.root === dir);
      if (gone) { const list = readRecent().filter((r) => r.root !== dir); writeRecent(list); setRecent(list); setToast(`${gone.name} was moved or deleted, so it's off Recent projects. If you moved it, open it from its new folder.`); }
      else setError(String(e).replace(/^Error: /, ''));
    } finally {
      setOpening(null);
    }
  }

  // Windows: a new one (Ctrl Shift N, the palette, Ctrl or middle click on a recent project), opened by the
  // address (?open=); and the project this window has, so another window never opens it too.
  const newWindow = (root?: string) => { invoke('open_window', { root: root ?? null }).catch((e) => setError(String(e))); };
  useEffect(() => {
    const root = multiWindow && new URLSearchParams(location.search).get('open');
    if (root) openFolder(root);
  }, []);
  useEffect(() => { if (multiWindow) invoke('claim_project', { root: project?.root ?? null }).catch(() => {}); }, [project?.root]);

  // A zip is unpacked into a new folder, and that folder is the project from then on.
  const [zipAsk, setZipAsk] = useState<{ zip: string; dest: string } | null>(null);
  const [pendingNotice, setPendingNotice] = useState<string | null>(null);
  async function openZip() {
    const zip = await openDialog({ title: 'Open a Design Center or Exchange zip', filters: [{ name: 'Zip', extensions: ['zip'] }] });
    if (typeof zip !== 'string') return;
    const norm = zip.replace(/\\/g, '/');
    const dir = norm.slice(0, norm.lastIndexOf('/'));
    const stem = norm.slice(norm.lastIndexOf('/') + 1).replace(/\.zip$/i, '').replace(/-\d+\.\d+\.\d+(-[\w.]+)?$/, '');
    setZipAsk({ zip, dest: `${dir}/${stem}` });
  }
  async function unpack(zip: string, dest: string) {
    const r = await invoke<{ root: string; files: number; duplicates: string[] }>('import_zip', { zipPath: zip, dest });
    setZipAsk(null);
    if (r.duplicates.length) setPendingNotice(`The zip held ${r.duplicates.length === 1 ? 'a file' : r.duplicates.length + ' files'} twice: ${r.duplicates.join(', ')}. The last copy was used, as Design Center does.`);
    await openFolder(r.root);
  }

  // App-wide keys. The editor handles its own (Ctrl S lives in the project view).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      // The webview's browser keys: reload (drops unsaved work) and print.
      if (import.meta.env.PROD && (e.key === 'F5' || (mod && (e.key.toLowerCase() === 'r' || e.key.toLowerCase() === 'p')))) { e.preventDefault(); return; }
      // F11 full screen, as in a browser. A Mac gets Ctrl Cmd F and the green button from its native title bar.
      if (e.key === 'F11' && !mod && !e.altKey && !isVsCode && !/Mac/.test(navigator.userAgent) && '__TAURI_INTERNALS__' in window) {
        e.preventDefault();
        import('@tauri-apps/api/window').then(async ({ getCurrentWindow }) => { const w = getCurrentWindow(); await w.setFullscreen(!(await w.isFullscreen())); });
        return;
      }
      if (!isVsCode && mod && (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '0') && !e.altKey) {
        e.preventDefault();
        const i = ZOOMS.indexOf(savedZoom());
        setZoom(e.key === '0' ? 1 : ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + (e.key === '-' ? -1 : 1)))]);
        return;
      }
      // Ctrl , as in DataWeave Studio; in VS Code it stays VS Code's own settings.
      if (!isVsCode && mod && e.key === ',') { e.preventDefault(); setSettingsOpen(!settingsOpen); return; }
      if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); setPaletteOpen(''); }
      else if (mod && e.shiftKey && e.key.toLowerCase() === 'o') { e.preventDefault(); setPaletteOpen('@'); }
      // Find in files. In VS Code the key stays its own search; the palette's # does the same there.
      else if (!isVsCode && project && mod && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); setPaletteOpen('#'); }
      else if (e.key === 'F1') { e.preventDefault(); setPaletteOpen('>'); }
      else if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); if (isTauri) openFolder(); }
      else if (multiWindow && !isVsCode && mod && e.shiftKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newWindow(); }
      else if (e.key === 'Escape') { setSettingsOpen(false); setPaletteOpen(false); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const settingsBtn = (cls: string) => (
    <button className={cls} title={isVsCode ? 'Settings' : K('Settings (Ctrl ,)')} aria-label="Settings" onClick={() => setSettingsOpen(true)}>
      <Icons.Settings size={16} />
    </button>
  );

  return (
    <div className="h-screen w-screen flex flex-col bg-bg text-content select-none">
      {/* Title bar: the window has no OS decorations, so this is the drag region */}
      <header data-tauri-drag-region className="h-11 shrink-0 flex items-center gap-2.5 pl-3 bg-surface border-b border-line">
        <button className="w-8 h-7 shrink-0 flex items-center justify-center rounded-md hover:bg-surface-2" title={`About ${APP_NAME}`} onClick={() => setAbout(true)}>
          <img src={logoSmall} width={22} height={22} alt="" />
        </button>
        {project && <button title="Back to all projects" onClick={async () => { if (await okToLeave()) { setProject(null); setDirtyCount(0); } }}
          className="h-7 pl-1.5 pr-2.5 -ml-1 shrink-0 whitespace-nowrap flex items-center gap-1 rounded-md text-[12px] text-content-muted hover:bg-surface-2 hover:text-content">
          <Icons.ArrowLeft size={14} />Projects</button>}
        {project && <span className="w-px h-4 bg-line" />}
        <span data-tauri-drag-region className="text-[13px] font-semibold whitespace-nowrap truncate min-w-[60px] max-w-[280px]" title={project ? project.name : undefined}>{project ? project.name : APP_NAME}</span>
        {project && isTauri && <ProjectMenu key={`menu:${project.root}`} root={project.root} name={project.name} onNotice={(t, err) => syncRef.current?.notice(t, err)}
          onChanged={() => { syncRef.current?.reload(); }} onOpen={(root) => openFolder(root)} onGone={() => { const l = recent.filter((r) => r.root !== project.root); writeRecent(l); setRecent(l); setProject(null); setDirtyCount(0); }} />}
        {project && <span data-tauri-drag-region className="text-[12px] text-content-faint whitespace-nowrap truncate min-w-0 shrink-[2]">{dirtyCount ? `${dirtyCount} unsaved` : 'All changes saved'}</span>}
        <div data-tauri-drag-region className="flex-1 h-full" />
        {project && isTauri && (
          <SyncBar key={`sync:${project.root}`} root={project.root} dirty={dirtyCount}
            listFiles={async () => (await invoke<Project>('open_project', { root: project.root })).files.map((f) => f.path)}
            saveAll={async () => { await syncRef.current?.saveAll(); }}
            onNotice={(t, err) => syncRef.current?.notice(t, err)}
            onChanged={async () => { await syncRef.current?.reload(); }} onPublish={() => syncRef.current?.publish()} />
        )}
        <div data-tauri-drag-region className="flex-1 h-full" />
        <button className="w-8 h-7 flex items-center justify-center rounded-md text-content-faint hover:bg-surface-2 hover:text-content" title={K("Search files and commands (Ctrl K)")} onClick={() => setPaletteOpen('')}>
          <Icons.Search size={15} />
        </button>
        {mcp?.running && <button onClick={() => setMcpOpen(true)} title={`AI tools are connected at 127.0.0.1:${mcp.port} (${mcp.requests} ${mcp.requests === 1 ? 'call' : 'calls'}). Click for details.`}
          className="h-7 px-2 flex items-center gap-1.5 rounded-md text-[11.5px] text-content-muted hover:bg-surface-2 hover:text-content"><Icons.Sparkle size={13} />AI tools</button>}
        {!mcp?.running && autoStartError && <button onClick={() => setMcpOpen(true)} title={autoStartError}
          className="h-7 px-2 flex items-center gap-1.5 rounded-md text-[11.5px] text-err hover:bg-surface-2"><Icons.Sparkle size={13} />AI tools didn't start</button>}
        {me && <button onClick={() => { setSettingsStart('anypoint'); setSettingsOpen(true); }}
          title={`Signed in to Anypoint as ${me.username}${me.org_name ? ` in ${me.org_name}` : ''}. ${me.read_only ? 'Read only: nothing is sent to Design Center or Exchange.' : 'Changes are allowed: push, lock and publish.'} Click for the connection.`}
          className="h-7 max-w-[220px] min-w-[40px] shrink px-2 flex items-center gap-1.5 rounded-md text-[11.5px] text-content-muted whitespace-nowrap hover:bg-surface-2 hover:text-content">
          <Icons.DesignCenter size={14} className="shrink-0" /><span className="truncate min-w-0">{me.org_name || me.username}</span>{me.read_only && <Icons.Lock size={11} className="shrink-0" />}</button>}
        {upd.state === 'ready' && <button onClick={restartToUpdate} title={`Version ${upd.version} is downloaded. Restart to use it (a few seconds).`}
          className="h-7 px-2.5 flex items-center gap-1.5 rounded-md text-[12px] font-medium text-accent border border-accent-border bg-accent-dim hover:brightness-110">
          <span className="w-1.5 h-1.5 rounded-full bg-accent" />Update ready</button>}
        {settingsBtn('w-8 h-7 flex items-center justify-center rounded-md text-content-faint hover:bg-surface-2 hover:text-content')}
        <WindowControls />
      </header>

      {project ? (
        <Boundary resetKey={project.root} fallback={(e) => (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 text-[13px] text-content-secondary select-text">
            <span className="text-err">Something went wrong: {e}</span>
            <span className="text-content-faint">Unsaved work, as of a few seconds ago, is offered back when the project opens again.</span>
            <button className="h-[28px] px-3 rounded-md border border-line bg-surface-2 hover:text-content" onClick={() => location.reload()}>Reload the window</button>
          </div>
        )}>
        <ProjectView
          key={project.root}
          project={project}
          onDirtyCount={setDirtyCount}
          initialNotice={pendingNotice}
          onRefresh={async () => { const p = await invoke<Project>('open_project', { root: project.root }); setProject(p); }}
          openFileRef={openFileRef}
          paletteRef={paletteRef}
          syncRef={syncRef}
        />
        </Boundary>
      ) : (
        <StartView recent={recent} opening={opening} error={error} onOpen={openFolder} onNewWindow={newWindow} onOpenZip={openZip} onPull={() => setConnectOpen(true)} onCreate={setCreating} onAcademy={() => setAcademy(true)} onDashboard={() => setDashboard(true)}
          onRemove={(root) => { const l = recent.filter((r) => r.root !== root); writeRecent(l); setRecent(l); }} />
      )}

      {toast && !project && <div className="fixed bottom-10 right-4 z-50"><Toast key={toast} text={toast} onClose={() => setToast(null)} /></div>}
      <AskHost />
      {connectOpen && <ConnectDialog openRoot={project?.root} signInOnly={connectOpen === 'signin'} onClose={() => setConnectOpen(false)} onPulled={(root, note) => { setConnectOpen(false); if (note) setPendingNotice(note); openFolder(root); }} />}
      {creating && <CreateDialog what={creating} onClose={() => setCreating(null)} onCreated={(root) => { setCreating(null); openFolder(root); }} />}
      {zipAsk && <ZipDialog zip={zipAsk.zip} dest={zipAsk.dest} onCancel={() => setZipAsk(null)} onOk={unpack} />}
      {about && <About version={version} whatsNew={aboutNotes} onClose={() => { setAbout(false); setAboutNotes(false); }} onRestart={restartToUpdate} />}
      {mcpOpen && <McpPanel onClose={() => setMcpOpen(false)} />}
      {academy && <AcademyScreen onClose={() => setAcademy(false)} onCreate={() => { setAcademy(false); if (project) setPendingNotice('Go back to all projects to create one.'); else setCreating('api'); }} />}
      {dashboard && <DashboardScreen onClose={() => setDashboard(false)} onConnect={() => setConnectOpen('signin')} openRoot={project?.root} openName={project?.name}
        onOpenProject={(root) => { setDashboard(false); if (project?.root !== root) openFolder(root); }} />}
      <Splash />
      {settingsOpen && <SettingsScreen pref={theme.pref} accent={theme.accent} onTheme={(pref, accent) => setTheme({ pref, accent })} start={settingsStart} onClose={() => { setSettingsOpen(false); setSettingsStart(undefined); }}
        onConnect={() => { setSettingsOpen(false); setConnectOpen(true); }} onMcp={() => { setSettingsOpen(false); setMcpOpen(true); }} onAbout={() => { setSettingsOpen(false); setAbout(true); }} projectRoot={project?.root} />}
      {paletteOpen !== false && (
        <Palette project={project} recent={recent} start={paletteOpen} lent={project ? paletteRef.current : null} onClose={() => setPaletteOpen(false)}
          onOpenFile={(p) => openFileRef.current(p)} onOpenFolder={(root) => openFolder(root)} onTheme={(pref) => setTheme((t) => ({ ...t, pref }))} />
      )}
    </div>
  );
}

// The app's question dialog (Brand.tsx's ask and choose). One at a time: a newer question answers the older "no".
function AskHost() {
  const [q, setQ] = useState<Question | null>(null);
  const cur = useRef<Question | null>(null);
  useEffect(() => { setAsker((n) => { cur.current?.done(null); cur.current = n; setQ(n); }); return () => setAsker(null); }, []);
  if (!q) return null;
  const answer = (a: 'ok' | 'alt' | null) => { cur.current = null; setQ(null); q.done(a); };
  return (
    <Modal title={APP_NAME} width={440} onCancel={() => answer(null)} footer={<>
      <button className={btnQuiet} onClick={() => answer(null)}>Cancel</button>
      {q.alt && <button className={btnQuiet} onClick={() => answer('alt')}>{q.alt}</button>}
      <button autoFocus className={q.danger ? btnDanger : btnMain} onClick={() => answer('ok')}>{q.ok}</button>
    </>}>
      <p className="m-0 text-[13px] leading-relaxed text-content select-text">{q.message}</p>
    </Modal>
  );
}
const btnQuiet = 'h-[28px] px-3 rounded-md text-[12.5px] font-medium border border-line bg-surface-2 text-content-secondary hover:text-content hover:border-content-ghost';
const btnMain = 'h-[28px] px-3 rounded-md text-[12.5px] font-semibold bg-accent text-accent-ink hover:bg-accent-hover';
const btnDanger = 'h-[28px] px-3 rounded-md text-[12.5px] font-semibold bg-err text-white hover:brightness-110';

// The app's toasts, bottom right over everything (their place comes from the stack that holds them). Plain notes and successes leave by themselves after a few
// seconds (not while the pointer is on them); errors and notes with buttons stay until closed or answered.
function Toast({ text, err, ok, actions, onClose }: { text: string; err?: boolean; ok?: boolean; actions?: [string, () => void][]; onClose: () => void }) {
  const [hover, setHover] = useState(false);
  const stays = err || !!actions?.length;
  useEffect(() => { if (stays || hover) return; const t = setTimeout(onClose, 6000); return () => clearTimeout(t); }, [stays, hover]);
  return (
    <div role={err ? 'alert' : 'status'} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      className={`ds-toast w-max max-w-[min(440px,calc(100vw-32px))] flex items-start gap-2.5 pl-3.5 pr-2.5 py-2.5 rounded-lg bg-surface-2 border shadow-[var(--shadow)] text-[12.5px] ${ok ? 'border-[color-mix(in_oklch,var(--ok)_45%,transparent)]' : err ? 'border-[color-mix(in_oklch,var(--err)_45%,transparent)]' : 'border-line'}`}>
      <span className={`flex mt-0.5 ${ok ? 'text-ok' : err ? 'text-err' : 'text-accent'}`}>{ok ? <Icons.Check size={14} /> : <Icons.Dot size={12} />}</span>
      <div className="flex-1 min-w-0">
        <p className={`select-text break-words ${err ? 'text-err' : 'text-content'}`}>{text}</p>
        {!!actions?.length && <div className="mt-2 flex gap-1.5">{actions.map(([label, run]) => (
          <button key={label} onClick={run} className="h-6 px-2.5 rounded-md text-[12px] font-medium border border-line bg-surface text-content-secondary hover:text-content hover:border-content-ghost">{label}</button>
        ))}</div>}
      </div>
      <button onClick={onClose} aria-label="Dismiss" className="text-content-faint hover:text-content mt-px"><Icons.X size={13} /></button>
    </div>
  );
}

function StartView({ recent, opening, error, onOpen, onNewWindow, onOpenZip, onPull, onCreate, onRemove, onAcademy, onDashboard }: {
  recent: Recent[]; opening: string | null; error: string | null;
  onOpen: (root?: string) => void; onNewWindow: (root: string) => void; onOpenZip: () => void; onPull: () => void; onCreate: (what: 'api' | 'fragment') => void; onRemove: (root: string) => void; onAcademy: () => void; onDashboard: () => void;
}) {
  const learned = academyDone();
  const [createMenu, setCreateMenu] = useState(false);
  return (
    <div className="flex-1 min-h-0 overflow-auto flex justify-center">
      <div className="w-full max-w-[1000px] grid grid-cols-[340px_minmax(0,1fr)] gap-12 px-10 pt-14 pb-8 content-start">
        <section>
          <img src={logo} width={120} height={120} alt="Design Studio" className="-ml-2.5 -mt-3 drop-shadow-[0_6px_18px_rgba(0,90,255,0.25)]" />
          <h1 className="mt-2 mb-1.5 text-[22px] font-bold">Design Center specs, {isVsCode ? 'in VS Code' : 'on your desktop'}</h1>
          <p className="text-content-muted leading-relaxed">A desktop designer for Anypoint Design Center specs, RAML and OAS. Big specs open in seconds, and every edit is checked as you type.</p>
          <div className="relative mt-6">
            <button disabled={!isTauri || !!opening} onClick={() => setCreateMenu(!createMenu)}
              className="w-full flex items-center gap-3 p-3 rounded-lg border border-accent-border bg-accent-dim text-left hover:border-accent disabled:opacity-50 disabled:cursor-not-allowed">
              <span className="w-9 h-9 rounded-lg flex items-center justify-center text-accent-ink bg-accent"><Icons.Plus size={17} /></span>
              <span className="flex-1"><span className="block font-semibold">Create</span><span className="block text-[11.5px] text-content-faint">A new API specification or fragment</span></span>
              <Icons.ChevronDown size={13} />
            </button>
            {/* The choices open in place and push the cards below down, so nothing peeks out from under them. */}
            {createMenu && (
              <div className="mt-1 p-1 rounded-lg bg-surface-2 border border-line" onKeyDown={(e) => { if (e.key === 'Escape') setCreateMenu(false); }}>
                {([['api', 'New API Specification', 'How the API behaves and what it exchanges: RAML or OAS'], ['fragment', 'New Fragment', 'Pieces to reuse across APIs: a library, data type, trait…']] as const).map(([id, t, d], i) => (
                  <button key={id} autoFocus={i === 0} onClick={() => { setCreateMenu(false); onCreate(id); }} className="w-full px-2.5 py-2 rounded-md text-left hover:bg-surface-3 focus-visible:bg-surface-3 outline-none">
                    <span className="block font-semibold text-[12.5px]">{t}</span><span className="block text-[11.5px] text-content-faint">{d}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            disabled={!isTauri || !!opening}
            onClick={() => onOpen()}
            className="mt-2 w-full flex items-center gap-3 p-3 rounded-lg border border-line bg-surface text-left hover:border-accent-border disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <span className="w-9 h-9 rounded-lg flex items-center justify-center text-accent bg-accent-dim"><Icons.Folder size={17} /></span>
            <span className="flex-1"><span className="block font-semibold">Open folder</span><span className="block text-[11.5px] text-content-faint">A spec project on this computer</span></span>
            <span className="font-mono text-[10.5px] px-1.5 py-0.5 rounded bg-surface-3 text-content-muted">{K('Ctrl O')}</span>
          </button>
          <button disabled={!isTauri || !!opening} onClick={onOpenZip}
            className="mt-2 w-full flex items-center gap-3 p-3 rounded-lg border border-line bg-surface text-left hover:border-accent-border disabled:opacity-50 disabled:cursor-not-allowed">
            <span className="w-9 h-9 rounded-lg flex items-center justify-center text-accent bg-accent-dim"><Icons.Package size={17} /></span>
            <span className="flex-1"><span className="block font-semibold">Open Design Center zip</span><span className="block text-[11.5px] text-content-faint">The zip from Download Project or Exchange</span></span>
          </button>
          <button disabled={!isTauri || !!opening} onClick={onPull}
            className="mt-2 w-full flex items-center gap-3 p-3 rounded-lg border border-line bg-surface text-left hover:border-accent-border disabled:opacity-50 disabled:cursor-not-allowed">
            <span className="w-9 h-9 rounded-lg flex items-center justify-center text-accent bg-accent-dim"><Icons.DesignCenter size={19} /></span>
            <span className="flex-1"><span className="block font-semibold">Pull from Design Center</span><span className="block text-[11.5px] text-content-faint">Sign in, open one project or pull them all</span></span>
          </button>
          <button disabled={!isTauri || !!opening} onClick={onDashboard}
            className="mt-2 w-full flex items-center gap-3 p-3 rounded-lg border border-line bg-surface text-left hover:border-accent-border disabled:opacity-50 disabled:cursor-not-allowed">
            <span className="w-9 h-9 rounded-lg flex items-center justify-center text-accent bg-accent-dim"><Icons.Activity size={17} /></span>
            <span className="flex-1"><span className="block font-semibold">Dashboard</span><span className="block text-[11.5px] text-content-faint">Your organization's APIs, who published them, and governance</span></span>
          </button>
          {!isTauri && <p className="mt-3 text-[12px] text-warn">Running in a plain browser. Start the app with npm run tauri dev to open folders.</p>}
          {opening && <p className="mt-3 text-[12px] text-content-faint">Opening {opening}…</p>}
          {error && <p className="mt-3 text-[12px] text-err select-text">{error}</p>}
          <button onClick={onAcademy} className="mt-5 w-full flex items-center gap-3 px-3 py-2.5 rounded-lg border border-dashed border-line text-left hover:border-accent-border">
            <span className="w-9 h-9 rounded-lg flex items-center justify-center text-violet bg-violet-tint"><Icons.Book size={17} /></span>
            <span className="flex-1"><span className="block font-semibold">{learned ? 'API Design Academy' : 'New to API design? Start here'}</span>
              <span className="block text-[11.5px] text-content-faint">{learned ? `${learned} of ${LESSONS.length} lessons done` : `${LESSONS.length} short lessons, checked by AMF as you type`}</span></span>
          </button>
          <p className="mt-4 flex gap-2 text-[12px] text-content-faint"><span className="text-accent"><Icons.Dot size={12} /></span>Works offline. You only sign in to pull, push and publish.</p>
        </section>
        <section>
          <h2 className="text-[13px] font-semibold h-8 flex items-center">Recent projects</h2>
          {recent.length === 0 ? (
            <div className="mt-2 rounded-lg border border-line bg-surface p-10 text-center text-content-faint">
              <div className="font-semibold text-content">No recent projects yet</div>
              <div className="mt-1 text-[12.5px]">Projects you open show up here.</div>
            </div>
          ) : (
            <div className="mt-2 rounded-lg border border-line bg-surface overflow-hidden">
              {recent.map((r) => (
                <div key={r.root} onClick={(e) => { if (!isTauri) return; if (multiWindow && (e.ctrlKey || e.metaKey)) onNewWindow(r.root); else onOpen(r.root); }}
                  onAuxClick={(e) => { if (multiWindow && e.button === 1) { e.preventDefault(); onNewWindow(r.root); } }}
                  className="group flex items-center gap-3 px-3 py-2.5 border-b border-line-secondary last:border-b-0 cursor-pointer hover:bg-surface-2">
                  <span className="w-[30px] h-[30px] rounded-md flex items-center justify-center bg-surface-2 border border-line-secondary text-content-muted"><Icons.Folder size={15} /></span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold">{r.name}</span>
                    <span className="block font-mono text-[11px] text-content-faint truncate">{r.root}</span>
                  </span>
                  <span className="text-[11.5px] text-content-faint">{ago(r.opened)}</span>
                  {multiWindow && <button title={`Open in a new ${WINDOW} (${K('Ctrl click')})`} aria-label={`Open ${r.name} in a new ${WINDOW}`} onClick={(e) => { e.stopPropagation(); onNewWindow(r.root); }}
                    className="opacity-0 group-hover:opacity-100 focus:opacity-100 w-6 h-6 rounded flex items-center justify-center text-content-faint hover:bg-surface-3 hover:text-content">
                    <Icons.NewWindow size={13} />
                  </button>}
                  <button title="Remove from this list. The files stay where they are." onClick={(e) => { e.stopPropagation(); onRemove(r.root); }}
                    className="opacity-0 group-hover:opacity-100 w-6 h-6 rounded flex items-center justify-center text-content-faint hover:bg-surface-3 hover:text-content">
                    <Icons.X size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

// One open file: its editor state and the text on disk (with LF line endings, as the editor holds it).
type OpenFile = { state: EditorState; disk: string; snap?: StateEffect<unknown> }; // snap: where it was scrolled when left

type PaletteItem = { group: string; label: string; detail?: string; run: () => void };
// What the project view lends the palette: its symbols and commands, and for Find in files (#) the project's text
// (unsaved edits included) and a way to a place in a file.
type PaletteLent = { symbols: () => PaletteItem[]; commands: () => PaletteItem[]; texts: () => Promise<[string, string][]>; goTo: (path: string, from: number) => void };
function ProjectView({ project, initialNotice, onDirtyCount, onRefresh, openFileRef, paletteRef, syncRef }: {
  project: Project; initialNotice: string | null; onDirtyCount: (n: number) => void; onRefresh: () => Promise<void>; openFileRef: MutableRefObject<(path: string) => void>;
  paletteRef: MutableRefObject<PaletteLent | null>;
  syncRef: MutableRefObject<SyncHooks | null>;
}) {
  const [filter, setFilter] = useState('');
  const [openDirs, setOpenDirs] = useState<Set<string>>(new Set());
  const [tabs, setTabs] = useState<string[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [dirty, setDirty] = useState<Set<string>>(new Set());
  const [crumb, setCrumb] = useState<{ key: string; from: number }[]>([]);
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  // Notes with buttons (unsaved work found, a file changed on disk) wait in their own list until answered: a later
  // note, like "Copied", never takes their place.
  type Note = { text: string; err: boolean; ok?: boolean; actions?: [string, () => void][] };
  const [notice, setPlain] = useState<Note | null>(null);
  const [questions, setQuestions] = useState<Note[]>([]);
  const setNotice = (n: Note | null) => { if (n?.actions?.length) setQuestions((q) => [...q.filter((x) => x.text !== n.text), n]); else setPlain(n); };
  const fail = (e: unknown) => setNotice({ text: String(e), err: true });
  useEffect(() => { if (initialNotice) setNotice({ text: initialNotice, err: false }); }, [initialNotice]);
  const [rail, setRail] = useState<'files' | 'api' | 'deps' | 'exchange' | 'map'>('api');
  const [navOpen, setNavOpen] = useState(() => window.innerWidth >= 900);
  const workspace = useRef<HTMLDivElement>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(window.innerWidth);
  const [panes, setPanes] = useState(() => {
    try {
      const p = JSON.parse(localStorage.getItem('ads.panes') ?? '{}');
      return { left: Math.max(220, Math.min(480, Number(p.left) || 272)), right: Math.max(260, Math.min(700, Number(p.right) || 350)), code: Math.max(25, Math.min(60, Number(p.code) || 42)) };
    } catch { return { left: 272, right: 350, code: 42 }; }
  });
  useEffect(() => {
    let previous = window.innerWidth;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      setWorkspaceWidth(width);
      if (width < 760 && previous >= 760) { setNavOpen(false); setInspOpen(false); }
      previous = width;
    });
    if (workspace.current) observer.observe(workspace.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { try { localStorage.setItem('ads.panes', JSON.stringify(panes)); } catch { /* unavailable storage */ } }, [panes]);
  // The Publish dialog, open with a suggested version (or '' for Design Center's own rule).
  const [publishing, setPublishing] = useState<string | null>(null);
  const [published, setPublished] = useState(0); // remounts the Exchange panel after a publish
  // The root file's text for the API map (its !include lines place example files): open, or from disk.
  const [mapRoot, setMapRoot] = useState('');
  const [outline, setOutline] = useState<Outline | null>(null);
  const [shelf, setShelf] = useState<ShelfCtx | null>(null);
  const [shelfOpen, setShelfOpen] = useState(true);
  const [inspOpen, setInspOpen] = useState(() => { try { return window.innerWidth >= 900 && localStorage.getItem('ads.inspector') !== '0'; } catch { return window.innerWidth >= 900; } });
  const [rpanel, setRpanel] = useState<'insp' | 'docs'>('insp');
  // Design Center's "Guide me through it", minus its one-way door: the forms take the middle and the code sits
  // beside them, both live. Per project; Create sets it for a project started that way.
  const guidedKey = 'ads.guided:' + project.root;
  const [guided, setGuidedState] = useState(() => { try { return localStorage.getItem(guidedKey) === '1'; } catch { return false; } });
  const setGuided = (on: boolean) => { setGuidedState(on); try { if (on) localStorage.setItem(guidedKey, '1'); else localStorage.removeItem(guidedKey); } catch { /* ignore */ } };
  useEffect(() => { try { localStorage.setItem('ads.inspector', inspOpen ? '1' : '0'); } catch { /* ignore */ } }, [inspOpen]);
  // What the Inspector shows: the active file's text and the cursor's line.
  const [doc, setDoc] = useState<{ path: string; text: string; line: number } | null>(null);
  const [selId, setSelId] = useState<string | null>(null);
  const [closedSecs, setClosedSecs] = useState<Set<string>>(new Set(['Resource types', 'Security schemes']));
  const libTexts = useRef(new Map<string, string>());
  const [problems, setProblems] = useState<Problem[]>([]);
  // The API as AMF reads it (types, their uses, positions), refreshed by each full check.
  const [amfModel, setAmfModel] = useState<AmfModel | null>(null);
  const [problemsOpen, setProblemsOpen] = useState(false);
  const [engine, setEngine] = useState<{ state: string; detail: string; ms?: string }>({ state: 'starting', detail: '' });
  // A Viewer in Design Center can look but not edit: every file goes read-only, open ones too, with a banner.
  const [viewOnly, setViewOnly] = useState(false);
  useEffect(() => {
    viewerOnly = false; setViewOnly(false);
    let gone = false;
    (async () => {
      const l = await readLink(project.root); if (!l || gone) return;
      const me = await invoke<{ read_only: boolean } | null>('anypoint_status').catch(() => null); if (!me || gone) return;
      // __ADS_VIEWER (development only) acts as a Viewer, for testing without a second account.
      const perms = import.meta.env.DEV && (window as unknown as { __ADS_VIEWER?: boolean }).__ADS_VIEWER ? { canModify: false }
        : await projectPermissions(l.projectId).catch(() => ({} as { canModify?: boolean }));
      if (gone || perms.canModify !== false) return;
      viewerOnly = true; setViewOnly(true);
      for (const f of files.current.values()) f.state = f.state.update({ effects: roCompartment.reconfigure(roExtensions(true)) }).state;
      const v = view.current, a = activeRef.current;
      if (v && a) { v.dispatch({ effects: roCompartment.reconfigure(roExtensions(true)) }); files.current.get(a)!.state = v.state; }
    })();
    return () => { gone = true; viewerOnly = false; };
  }, [project.root]);
  const gen = useRef(0), applied = useRef(0), sentOverlay = useRef(new Set<string>());
  const checkTimers = useRef<number[]>([]);
  const scheduleRef = useRef<() => void>(() => {});
  const outlineTimer = useRef<number>(0);
  const files = useRef(new Map<string, OpenFile>());
  const activeRef = useRef<string | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // Long-lived listeners (editor, engine, disk) read this render's project and functions, not the first one's.
  const live = useRef({} as { main: string | null | undefined; checkable: boolean; updateCursorViews: typeof updateCursorViews; rebuildOutline: typeof rebuildOutline; runCheck: typeof runCheck; onDiskChange: typeof onDiskChange });

  useEffect(() => { onDirtyCount(dirty.size); }, [dirty, onDirtyCount]);

  // Keeps React in step with the editor: dirty dots, breadcrumb, Ln/Col.
  const listener = useMemo(() => EditorView.updateListener.of((u) => {
    const path = activeRef.current; if (!path) return;
    if (u.docChanged) {
      const f = files.current.get(path);
      const isDirty = !!f && u.state.doc.toString() !== f.disk;
      setDirty((d) => { if (d.has(path) === isDirty) return d; const n = new Set(d); isDirty ? n.add(path) : n.delete(path); return n; });
    }
    if (u.docChanged || u.selectionSet) {
      const pos = u.state.selection.main.head, line = u.state.doc.lineAt(pos);
      setCursor({ line: line.number, col: pos - line.from + 1 });
      setCrumb(/\.(raml|ya?ml)$/i.test(path) ? yamlPathAt(u.state, pos) : []);
      live.current.updateCursorViews(path, u.state);
      setDoc({ path, text: u.state.doc.toString(), line: line.number - 1 });
    }
    if (u.docChanged) scheduleRef.current();
    if (u.docChanged || u.selectionSet) { clearTimeout(usesTimer.current); usesTimer.current = window.setTimeout(() => highlightRef.current(), 150); }
    if (u.docChanged && (path === live.current.main || libraryFiles.current.has(path))) {
      clearTimeout(outlineTimer.current);
      outlineTimer.current = window.setTimeout(() => live.current.rebuildOutline(), 120);
    }
  }), []);
  const libraryFiles = useRef(new Set<string>());
  const usesTimer = useRef(0);
  // The name under the cursor: if it's a declaration, mark it and its uses in this file (Highlight uses).
  const highlightRef = useRef(() => {});
  highlightRef.current = () => {
    const v = view.current, path = activeRef.current; if (!v || !path || !/\.(raml|ya?ml)$/i.test(path)) return;
    const w = wordAt(v.state, v.state.selection.main.head);
    const d = w.text ? findDecl(path, w.text) : null;
    const text = v.state.doc.toString();
    const ranges: [number, number][] = d ? usesInText(path, text, d) : [];
    if (d && d.file === path) { const m = text.slice(d.from).match(/^\s*/); const at = d.from + (m ? m[0].length : 0); if (text.startsWith(d.name, at)) ranges.push([at, at + d.name.length]); }
    // Only when it's the declaration or one of its uses that's under the cursor.
    const head = v.state.selection.main.head;
    v.dispatch({ effects: setUses.of(ranges.some(([a, b]) => head >= a && head <= b) ? ranges : []) });
  };

  // The text of a file as the user sees it: the editor's when it's open, else what we read from disk.
  const textOf = (path: string): string | undefined => {
    if (path === activeRef.current && view.current) return view.current.state.doc.toString();
    return files.current.get(path)?.state.doc.toString() ?? libTexts.current.get(path);
  };

  async function rebuildOutline() {
    const main = project.main; if (!main) { setOutline(null); return; }
    const rootText = textOf(main); if (rootText == null) return;
    if (isAsync(main, rootText)) { const o = buildAsyncOutline(main, rootText); if (o) setOutline(o); return; } // unreadable keeps the last tree
    if (isOasYaml(main, rootText)) { setOutline(buildOasOutline(main, rootText)); return; }
    if (isOasJson(main, rootText)) { const o = buildOasJsonOutline(main, rootText); if (o) setOutline(o); return; } // unreadable JSON keeps the last tree
    if (!/\.raml$/i.test(main)) { setOutline(null); return; }
    const libs = libraryPaths(main, rootText);
    libraryFiles.current = new Set(libs.map((l) => l.path));
    for (const l of libs) {
      if (textOf(l.path) == null && project.files.some((f) => f.path === l.path)) {
        try { libTexts.current.set(l.path, (await invoke<string>('read_text_file', { root: project.root, path: l.path })).replace(/\r\n/g, '\n')); } catch { /* a missing library shows as a problem later */ }
      }
    }
    const texts = new Map<string, string>();
    libs.forEach((l) => { const t = textOf(l.path); if (t != null) texts.set(l.path, t); });
    setOutline(buildOutline(main, rootText, texts));
  }

  // Shelf context and tree selection follow the cursor in the root file.
  function updateCursorViews(path: string, state: EditorState) {
    const pos = state.selection.main.head, line = state.doc.lineAt(pos), text = state.doc.toString();
    // OAS: the tree selection follows paths, operations and schemas; there's no shelf for OAS.
    // AsyncAPI: channels and their publish and subscribe, and components (YAML; JSON keys come quoted).
    if (path === project.main && isAsync(path, text)) {
      setShelf(null);
      const k = keyPathAt(text, line.number - 1).map((e) => e.key.replace(/^["']|["']$/g, ''));
      const decl = ({ schemas: 'type', messages: 'msg', securitySchemes: 'sec' } as Record<string, string>)[k[1]];
      setSelId(k[0] === 'channels' && k[1] ? (['publish', 'subscribe'].includes(k[2]) ? `m:${k[2]}:${k[1]}` : 'res:' + k[1]) : k[0] === 'components' && decl && k[2] ? `${decl}:${k[2]}` : null);
      return;
    }
    if (path === project.main && isOasJson(path, text)) { setShelf(null); setSelId(oasJsonSelection(text, line.from + line.text.search(/\S|$/))); return; }
    if (path === project.main && isOasYaml(path, text)) {
      setShelf(null);
      const k = keyPathAt(text, line.number - 1).map((e) => e.key);
      setSelId(k[0] === 'paths' && k[1] ? (METHODS.includes(k[2]) ? `m:${k[2]}:${k[1]}` : 'res:' + k[1]) : k[0] === 'components' && k[1] === 'schemas' && k[2] ? 'type:' + k[2] : null);
      return;
    }
    if (path !== project.main || !/\.raml$/i.test(path)) { setShelf(null); return; }
    setShelf(shelfContext(text, line.number - 1, pos - line.from));
    const kp = keyPathAt(text, line.number - 1);
    const mi = kp.findIndex((e) => METHODS.includes(e.key));
    const resPath = kp.filter((e, i) => e.key.startsWith('/') && (mi < 0 || i < mi)).map((e) => e.key).join('');
    setSelId(mi >= 0 ? `m:${kp[mi].key}:${resPath}` : resPath ? 'res:' + resPath : null);
  }

  function shelfInsert(item: string) {
    const v = view.current, path = activeRef.current; if (!v || !path || !shelf || isReadOnly(path)) return;
    const pos = v.state.selection.main.head, line = v.state.doc.lineAt(pos).number - 1;
    const edit = shelfEdit(v.state.doc.toString(), line, shelf, item); if (!edit) return;
    v.dispatch({ changes: { from: edit.from, to: edit.to, insert: edit.insert }, selection: { anchor: edit.cursor }, scrollIntoView: true });
    v.focus();
  }

  // A form edit from the Inspector: the smallest change to the active file, one undo step, editor focus left alone.
  function applyForm(fn: (t: string) => string) {
    const v = view.current; if (!v || !activeRef.current || isReadOnly(activeRef.current)) return;
    const t = v.state.doc.toString(), nt = fn(t); if (nt === t) return;
    v.dispatch({ changes: diff(t, nt), userEvent: 'input.form' });
  }
  // The API tree's +: adds a resource, type, trait, resource type or security scheme to the root file, named as
  // Design Center names new ones, and puts the cursor in it so its form opens. One undo step, as any form edit.
  async function addToApi(sec: string) {
    const main = project.main; if (!main) return;
    if (activeRef.current !== main) await openFile(main);
    const v = view.current; if (!v || activeRef.current !== main) return;
    const t = v.state.doc.toString();
    const free = (base: string, has: (n: string) => boolean) => { let n = base, i = 2; while (has(n)) n = base + i++; return n; };
    let path: string[], nt: string;
    // OAS 3.0: a path, a schema or a security scheme, under paths and components. AsyncAPI: a channel, a
    // message, a schema or a security scheme.
    if (isOasYaml(main, t) || isOasJson(main, t) || isAsync(main, t)) {
      const [parent, base, value] = (isAsync(main, t) ? {
        Channels: [['channels'], 'new-channel', { description: 'A new channel.' }],
        Messages: [['components', 'messages'], 'NewMessage', { name: 'NewMessage', contentType: 'application/json', payload: { type: 'object' } }],
        Schemas: [['components', 'schemas'], 'DataType', { type: 'object' }],
        'Security schemes': [['components', 'securitySchemes'], 'SecurityScheme', { type: 'userPassword' }],
      } as Record<string, [string[], string, Record<string, unknown>]> : {
        Paths: [['paths'], '/new-resource', {}],
        Schemas: [['components', 'schemas'], 'DataType', { type: 'object' }],
        'Security schemes': [['components', 'securitySchemes'], 'SecurityScheme', { type: 'http', scheme: 'bearer' }],
      } as Record<string, [string[], string, Record<string, unknown>]>)[sec];
      if (/\.json$/i.test(main)) {
        const r = oasJsonAdd(t, parent, base, value);
        v.dispatch({ changes: diff(t, r.text), userEvent: 'input.form' });
        goOffset(r.at);
        return;
      }
      const E = entries(t), n = free(base, (x) => find(E, [...parent, x]) >= 0);
      // One level of nesting at most (a message's payload): written out as a block.
      const lines = !Object.keys(value).length ? [n + ': {}'] : [n + ':', ...Object.entries(value).flatMap(([a, b]) => typeof b === 'object' && b
        ? [`  ${a}:`, ...Object.entries(b).map(([c, d]) => `    ${c}: ${d}`)] : [`  ${a}: ${b}`])];
      path = [...parent, n]; nt = addChild(t, parent, lines);
    } else if (sec === 'Resources') {
      const E = entries(t), n = free('/new-resource', (x) => find(E, [x]) >= 0);
      path = [n]; nt = addChild(t, [], [n + ':']);
    } else {
      const [key, base, lines] = ({
        Types: ['types', 'DataType', ['type: object']],
        Traits: ['traits', 'newTrait', null],
        'Resource types': ['resourceTypes', 'newResourceType', null],
        'Security schemes': ['securitySchemes', 'SecurityScheme', ['type: OAuth 2.0']],
      } as Record<string, [string, string, string[] | null]>)[sec];
      const n = freeName(t, key, base);
      path = [key, n]; nt = addChild(t, [key], lines ? [n + ':', ...lines.map((l) => '  ' + l)] : [n + ': {}']);
    }
    v.dispatch({ changes: diff(t, nt), userEvent: 'input.form' });
    const E = entries(nt), k = find(E, path);
    if (k >= 0) goLine(E[k].line);
  }
  function goOffset(pos: number) {
    const v = view.current; if (!v) return;
    pos = Math.min(pos, v.state.doc.length);
    v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'nearest', yMargin: 60 }) });
  }
  // Selecting something in the Inspector selects it in the code.
  function goLine(n: number) {
    const v = view.current; if (!v) return;
    const l = v.state.doc.line(Math.min(n + 1, v.state.doc.lines)), pos = l.from + (l.text.match(/^\s*(- )?/)?.[0].length ?? 0);
    v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'nearest', yMargin: 60 }) });
  }

  useEffect(() => {
    view.current = new EditorView({ parent: host.current! });
    window.addEventListener('ads-editor-prefs', () => view.current?.requestMeasure());
    if (import.meta.env.DEV) (window as unknown as { __view: EditorView }).__view = view.current; // for UI checks over CDP
    return () => view.current?.destroy();
  }, []);

  function show(path: string) {
    const v = view.current!, f = files.current.get(path)!;
    if (activeRef.current && files.current.has(activeRef.current)) { const o = files.current.get(activeRef.current)!; o.state = v.state; o.snap = v.scrollSnapshot(); }
    activeRef.current = path;
    v.setState(f.state);
    // Back where it was left (setState scrolls to the top). Going to a place (definition, problem) scrolls after this.
    if (f.snap) v.dispatch({ effects: f.snap });
    setActive(path);
    const pos = f.state.selection.main.head, line = f.state.doc.lineAt(pos);
    setCursor({ line: line.number, col: pos - line.from + 1 });
    setCrumb(/\.(raml|ya?ml)$/i.test(path) ? yamlPathAt(f.state, pos) : []);
    setDoc({ path, text: f.state.doc.toString(), line: line.number - 1 });
    updateCursorViews(path, f.state);
    v.focus();
  }

  async function openFile(path: string) {
    if (!files.current.has(path)) {
      let text: string;
      try { text = (await invoke<string>('read_text_file', { root: project.root, path })).replace(/\r\n/g, '\n'); }
      catch (e) { fail(e); return; }
      const ro = isReadOnly(path);
      files.current.set(path, {
        disk: text,
        state: EditorState.create({ doc: text, extensions: [...baseExtensions(), languageFor(path), ...assist(path), listener, roCompartment.of(roExtensions(ro))] }),
      });
    }
    setTabs((t) => (t.includes(path) ? t : [...t, path]));
    show(path);
  }
  openFileRef.current = openFile;
  // What the palette can reach in this project: every declaration and resource, and the project's commands.
  paletteRef.current = {
    // Every text file of the project but Exchange's own copies, as it is now (an open file's unsaved text, else the disk's).
    texts: async () => {
      const out: [string, string][] = [];
      for (const f of project.files) {
        if (f.path.startsWith('exchange_modules/') || f.size > 2_000_000) continue;
        try { out.push([f.path, await readAny(f.path)]); } catch { /* not text: nothing to find in it */ }
      }
      return out;
    },
    goTo: (path, from) => { reveal(path, from); },
    symbols: () => {
      const o = outlineRef.current; if (!o) return [];
      const res: PaletteItem[] = [];
      const walk = (r: Resource) => { res.push({ group: 'Symbols', label: r.path, detail: r.methods.map((m) => m.m.toUpperCase()).join(' '), run: () => reveal(project.main!, r.from) }); r.children.forEach(walk); };
      o.resources.forEach(walk);
      const decl = (d: Decl, kind: string) => ({ group: 'Symbols', label: d.alias ? `${d.alias}.${d.name}` : d.name, detail: `${kind} · ${d.file}`, run: () => reveal(d.file, d.from) });
      return [...res, ...o.types.map((d) => decl(d, 'type')), ...o.traits.map((d) => decl(d, 'trait')), ...o.resourceTypes.map((d) => decl(d, 'resource type')), ...o.securitySchemes.map((d) => decl(d, 'security scheme'))];
    },
    commands: () => {
      const at = (fn: (path: string, state: EditorState, pos: number) => unknown) => () => { const v = view.current, p = activeRef.current; if (v && p) fn(p, v.state, v.state.selection.main.head); };
      const c = (label: string, detail: string, run: () => void): PaletteItem => ({ group: 'Commands', label, detail, run });
      return [
        c('Go to definition', 'F12', at(goToDefinition)), c('Find references', 'Shift F12', at(findReferences)), c('Rename symbol', 'F2', at(renameSymbol)),
        c('Save all', K('Ctrl S saves one'), () => { for (const p of [...dirty]) save(p); }), c('Check the spec now', 'full AMF check', () => runCheck('validate')),
        c('New file…', 'Files +', () => fileMenuItems('')[0][1]?.()), c('New folder…', 'Files +', () => fileMenuItems('')[1][1]?.()),
        c('Show Files', 'left rail', () => setRail('files')), c('Show API', 'left rail', () => setRail('api')), c('Show Dependencies', 'left rail', () => setRail('deps')),
        c('Show Exchange', 'left rail', () => setRail('exchange')), c('Show API map', 'left rail', () => setRail('map')),
        c('Show Inspector', K('right rail, Ctrl Alt B'), () => { setRpanel('insp'); setInspOpen(true); }), c('Show Documentation', 'right rail', () => { setRpanel('docs'); setInspOpen(true); }),
        c('Show Project errors', 'bottom', () => setProblemsOpen(true)), c('Publish to Exchange…', 'title bar', () => setPublishing('')),
        c('Grow selection', K('Ctrl Shift Right'), () => { if (view.current) { growSelection(view.current); view.current.focus(); } }),
        c('Shrink selection', K('Ctrl Shift Left'), () => { if (view.current) { shrinkSelection(view.current); view.current.focus(); } }),
        c('API Design Academy', 'lessons', () => window.dispatchEvent(new Event('ads-academy'))),
        c('Find in files', isVsCode ? '# in this box' : K('Ctrl Shift F'), () => setTimeout(() => window.dispatchEvent(new Event('ads-find-in-files')), 0)),
        c('Go to symbol', K('Ctrl Shift O'), () => setTimeout(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'O', ctrlKey: true, shiftKey: true })), 0)),
      ];
    },
  };
  // What the AI tools (mcp.tsx) can do in this project: the same functions the UI uses.
  const declFor = (name: string, file?: string) => findDecl(file ?? project.main ?? '', name);
  // A full check now, unsaved edits included (the AI tools' check_spec, and Publish before it sends anything).
  const checkNow = async () => { if (!checkable) return undefined; for (let i = 0; i < 6; i++) { const r = await runCheck('validate'); if (r) return r; await new Promise((ok) => setTimeout(ok, 300)); } throw new Error(engine.state === 'failed' ? `The AMF engine isn't running: ${engine.detail}` : "The check didn't finish; try again."); };
  const lent: typeof mcpHost.project = {
    root: project.root, name: project.name, main: project.main, files: project.files.map((f) => f.path), open: tabs, active, unsaved: [...dirty], viewOnly,
    read: readAny,
    write: async (path, text) => {
      if (isReadOnly(path)) throw new Error(viewerOnly ? 'This project is view only.' : `${path} is an Exchange dependency, so it's read only.`);
      if (!project.files.some((f) => f.path === path) && !files.current.has(path)) {
        await invoke('save_text_file', { root: project.root, path, text }); await onRefresh(); await openFile(path); return;
      }
      await openFile(path); await writeAny(path, text);
      if (!(await save(path))) throw new Error(`${path} couldn't be saved.`);
    },
    remove: async (path) => {
      if (isReadOnly(path)) throw new Error(`${path} is read only.`);
      await invoke('delete_file', { root: project.root, path });
      if (files.current.has(path)) { setDirty((d) => { const n = new Set(d); n.delete(path); return n; }); closeTabQuiet(path); }
      await onRefresh();
    },
    rename: async (from, to) => { if (isReadOnly(from)) throw new Error(`${from} is read only.`); await renameFile(from, to, true); },
    setRoot: async (path) => { if (viewerOnly) throw new Error('This project is view only.'); await setRootFile(path); },
    saveAll: async () => { for (const p of [...dirty]) if (!(await save(p))) throw new Error(`${p} couldn't be saved.`); },
    // A check started meanwhile (typing, a save) can supersede this one: then it asks again.
    check: checkNow,
    // A run already going (the one after each check) answers for this one too.
    governance: async () => { const r = await runGovernance(); if (r !== undefined) return r; while (govBusy.current) await new Promise((ok) => setTimeout(ok, 300)); return govLast.current; },
    outline: () => outlineRef.current,
    refs: async (name, file) => { const d = declFor(name, file); return d ? (await refsOf(d)).map((r) => ({ file: r.file, line: r.line, text: r.text, decl: r.decl })) : null; },
    renameSymbol: async (name, nu, file) => { const d = declFor(name, file); if (!d) throw new Error(`${name} isn't a declared type, trait, resource type or security scheme.`); return doRename(d, nu); },
    convert: async (path, to, syntax) => { await syncOverlays(); return (await amf('convert', { path, to, syntax })).text; },
    jsonSchema: async (name, file) => { await syncOverlays(); return (await amf('jsonSchema', { name, file })).text; },
    ramlType: async (name, file) => { await syncOverlays(); return (await amf('ramlType', { name, file })).text; },
    checkPayload: (name, file, payload) => checkSample(name, file, payload),
    mockPort: async () => { await syncOverlays(); return (await amf('mock', { on: true })).port; },
    show: async (path, line) => { await openFile(path); if (line) goLine(line - 1); },
    reload: async () => { await syncRef.current?.reload(); },
  };
  // Lent after every render (and taken back on close); an effect, so a double mount in development can't leave it unset.
  useEffect(() => { mcpHost.project = lent; return () => { if (mcpHost.project === lent) mcpHost.project = null; }; });
  // The title bar's sync controls: save every unsaved file first, show what happened, reload after a pull.
  syncRef.current = {
    saveAll: async () => { for (const p of [...dirty]) if (!(await save(p))) throw new Error(`${base(p)} couldn't be saved, so nothing was sent.`); },
    notice: (text, err) => setNotice({ text, err }),
    // The title bar's sync state recounts too: files can change on disk without an edit (dependencies, publish).
    reload: async () => { await onRefresh(); rebuildOutline(); scheduleRef.current(); window.dispatchEvent(new Event('ads-files-changed')); },
    publish: () => setPublishing(''),
  };
  const listPaths = async () => (await invoke<Project>('open_project', { root: project.root })).files.map((f) => f.path);
  useEffect(() => {
    if (rail !== 'map' || !project.main) return;
    const t = textOf(project.main);
    if (t != null) setMapRoot(t); else invoke<string>('read_text_file', { root: project.root, path: project.main }).then((x) => setMapRoot(x.replace(/\r\n/g, '\n')), () => {});
  }, [rail, amfModel]);

  // ---------- Autocomplete, hover and go to definition (M1 step 5). All local, from the outline. ----------
  const outlineRef = useRef<Outline | null>(null);
  outlineRef.current = outline;

  // Names a file can use: its own declarations bare, library ones as alias.Name through the root's uses:.
  function namesFor(path: string, kind: 'types' | 'traits' | 'resourceTypes') {
    const o = outlineRef.current; if (!o) return [];
    const own = o.libraries.find((l) => l.path === path)?.alias ?? null;
    return o[kind].map((d) => ({ d, label: d.alias && d.alias !== own ? `${d.alias}.${d.name}` : d.name }))
      .filter(({ d }) => path === project.main || d.alias === own || d.alias !== null);
  }

  function findDecl(path: string, word: string) {
    const o = outlineRef.current; if (!o) return null;
    const own = o.libraries.find((l) => l.path === path)?.alias ?? null;
    const [a, n] = word.includes('.') ? word.split('.') : [own, word];
    return [...o.types, ...o.traits, ...o.resourceTypes, ...o.securitySchemes].find((d) => d.name === n && (d.alias ?? null) === (a ?? null)) ?? null;
  }

  function relInclude(from: string, target: string) {
    const fromDir = from.includes('/') ? from.slice(0, from.lastIndexOf('/')).split('/') : [];
    const t = target.split('/');
    let i = 0; while (i < fromDir.length && i < t.length - 1 && fromDir[i] === t[i]) i++;
    return [...fromDir.slice(i).map(() => '..'), ...t.slice(i)].join('/');
  }

  const completions = (path: string) => (ctx: CompletionContext): CompletionResult | null => {
    const line = ctx.state.doc.lineAt(ctx.pos), before = line.text.slice(0, ctx.pos - line.from);
    const inc = before.match(/!include\s+(\S*)$/);
    if (inc) {
      const opts = project.files.map((f) => f.path).filter((p) => p !== path && /\.(raml|json|ya?ml|xsd|xml|md)$/i.test(p))
        .map((p) => ({ label: relInclude(path, p), detail: p.startsWith('exchange_modules/') ? 'Exchange' : undefined, type: 'text' }));
      return { from: ctx.pos - inc[1].length, options: opts, validFor: /^[\w./-]*$/ };
    }
    const tv = before.match(/(?:^|\s)(?:type|items):\s*([\w.]*)$/) || before.match(/\|\s*([\w.]*)$/);
    if (tv) {
      const crumb = yamlPathAt(ctx.state, ctx.pos);
      const underResource = crumb.length >= 2 && crumb[crumb.length - 2].key.startsWith('/');
      const opts = underResource
        ? namesFor(path, 'resourceTypes').map(({ label }) => ({ label, type: 'class', detail: 'resource type' }))
        : [...namesFor(path, 'types').map(({ d, label }) => ({ label, type: 'class', detail: d.alias ?? 'type' })), ...BUILTIN_TYPES.map((t) => ({ label: t, type: 'keyword', detail: 'built-in' }))];
      return { from: ctx.pos - tv[1].length, options: opts, validFor: /^[\w.]*$/ };
    }
    const is = before.match(/is:\s*\[[^\]]*?([\w.-]*)$/);
    if (is) return { from: ctx.pos - is[1].length, options: namesFor(path, 'traits').map(({ d, label }) => ({ label, type: 'interface', detail: d.alias ?? 'trait' })), validFor: /^[\w.-]*$/ };
    // A key being typed: what the shelf would offer here, plus media types and status codes.
    const key = before.match(/^(\s*)([\w/{}.-]*)$/);
    if (key && (ctx.explicit || key[2].length > 0) && path === project.main) {
      const sc = shelfContext(ctx.state.doc.toString(), line.number - 1, key[1].length);
      if (sc.kind !== 'keys') return null;
      const opts = sc.cols.flatMap((c) => c.items.map((i) => ({ label: i, type: METHODS.includes(i) ? 'method' : /^\d{3}$/.test(i) ? 'constant' : 'property', detail: c.title.toLowerCase(), apply: i + ':' + (SCALAR_KEYS.includes(i) ? ' ' : '') })));
      return { from: ctx.pos - key[2].length, options: opts, validFor: /^[\w/{}.-]*$/ };
    }
    return null;
  };

  // The word under a position that could name a declaration: alias.Name or Name.
  const wordAt = (state: EditorState, pos: number) => {
    const line = state.doc.lineAt(pos), t = line.text, i = pos - line.from;
    let s = i, e = i;
    while (s > 0 && /[\w.-]/.test(t[s - 1])) s--;
    while (e < t.length && /[\w.-]/.test(t[e])) e++;
    return { text: t.slice(s, e).replace(/\[\]$/, ''), from: line.from + s, to: line.from + e, line: t };
  };
  async function goToDefinition(path: string, state: EditorState, pos: number) {
    const w = wordAt(state, pos);
    const inc = w.line.match(/!include\s+(\S+)/) || w.line.match(/^\s*(?:- )?[\w-]+\s*:\s*(\S+\.(?:raml|json|ya?ml|xsd|xml|md))\s*$/);
    if (inc && w.line.indexOf(inc[1]) <= pos - state.doc.lineAt(pos).from) {
      const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
      const target = inc[1].startsWith('/') ? inc[1].slice(1) : normalizePath(dir + inc[1]);
      if (project.files.some((f) => f.path === target)) { await openFile(target); return true; }
      fail(`${target} doesn't exist.`); return true;
    }
    const d = findDecl(path, w.text); if (!d) return false;
    await reveal(d.file, d.from); setSelId(d.id); return true;
  }
  const hover = (path: string) => hoverTooltip((view, pos) => {
    const w = wordAt(view.state, pos); const d = w.text && findDecl(path, w.text); if (!d) return null;
    const text = textOf(d.file); if (text == null) return null;
    const startLine = text.slice(0, d.from).split('\n').length - 1, L = text.split('\n');
    const ind = L[startLine].match(/^\s*/)![0].length;
    let end = startLine + 1; while (end < L.length && (L[end].trim() === '' || L[end].match(/^\s*/)![0].length > ind)) end++;
    const body = L.slice(startLine, Math.min(end, startLine + 14)).map((l) => l.slice(ind)).join('\n').trimEnd();
    return { pos: w.from, end: w.to, above: true, create: () => {
      const dom = document.createElement('div');
      dom.style.cssText = 'padding:8px 10px;max-width:460px;font-family:var(--font-mono);font-size:12px;white-space:pre;color:var(--content-secondary)';
      dom.textContent = body + (end - startLine > 14 ? '\n…' : '') + `\n\n${d.file}  (F12 to open)`;
      return { dom };
    } };
  });

  // Where a declaration is used in one file's text, as [from, to) of the name: alias.Name through this file's
  // own aliases for the declaring library, and in the declaring file bare names in value positions (type: X,
  // X[], X | Y, [X, Y], "- X" items), never plain mentions in descriptions. Rename, Find references and the
  // highlight of uses all go by it.
  function usesInText(f: string, text: string, d: Decl): [number, number][] {
    const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const out: [number, number][] = [];
    const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/') + 1) : '';
    const E = entries(text), u = E.findIndex((e) => e.ind === 0 && e.key === 'uses');
    const aliases = u < 0 ? [] : kids(E, u).filter((j) => (E[j].val.startsWith('/') ? E[j].val.slice(1) : normalizePath(dir + E[j].val)) === d.file).map((j) => E[j].key);
    for (const a of aliases) { const re = new RegExp(`\\b${esc(a)}\\.${esc(d.name)}\\b`, 'g'); let m; while ((m = re.exec(text))) out.push([m.index + a.length + 1, m.index + m[0].length]); }
    if (f === d.file) {
      let pos = 0;
      for (const line of text.split('\n')) {
        const item = line.match(/^(\s*-\s+)([^\s#:]+)(\s*(#.*)?)$/);
        if (item) { if (item[2].replace(/\[\]$/, '') === d.name) out.push([pos + item[1].length, pos + item[1].length + d.name.length]); }
        else {
          const m = line.match(/^(\s*(?:- )?[^:#]+?\s*:\s*)(.+)$/);
          if (m && !/^\s*(description|displayName|usage|title|example)\s*:/.test(line)) {
            const re = new RegExp(`(^|[\\s|(\\[,])${esc(d.name)}(?=(\\[\\])?($|[\\s|),\\]]))`, 'g'); let x;
            while ((x = re.exec(m[2]))) { const at = pos + m[1].length + x.index + x[1].length; out.push([at, at + d.name.length]); }
          }
        }
        pos += line.length + 1;
      }
    }
    return out.sort((x, y) => x[0] - y[0]);
  }

  // Find references (Shift F12), Design Center's Go to References: the declaration, then every use, in every file.
  async function findReferences(path: string, state: EditorState, pos: number) {
    const w = wordAt(state, pos); const d = w.text ? findDecl(path, w.text) : null;
    if (!d) { fail('Put the cursor on a type, trait, resource type or security scheme name to find where it is used.'); return; }
    const refs = await refsOf(d);
    setDialog(<RefsDialog name={`${d.alias ? d.alias + '.' : ''}${d.name}`} refs={refs} onClose={() => setDialog(null)} onGo={(r) => { setDialog(null); reveal(r.file, r.from); }} />);
  }
  async function refsOf(d: Decl) {
    const refs: { file: string; from: number; line: number; text: string; decl?: boolean }[] = [];
    const at = (file: string, text: string, from: number, decl?: boolean) => { const before = text.slice(0, from); const line = before.split('\n').length; refs.push({ file, from, line, text: text.split('\n')[line - 1].trim(), decl }); };
    const declText = await readAny(d.file); at(d.file, declText, d.from, true);
    for (const f of project.files.map((x) => x.path).filter((p) => /\.(raml|ya?ml)$/i.test(p))) {
      const text = f === d.file ? declText : await readAny(f);
      for (const [from] of usesInText(f, text, d)) at(f, text, from);
    }
    return refs;
  }

  // Rename Symbol (F2), as Design Center's: the declaration and every use, never plain mentions in descriptions.
  async function renameSymbol(path: string, state: EditorState, pos: number) {
    const w = wordAt(state, pos); const d = w.text ? findDecl(path, w.text) : null;
    if (!d) { fail('Put the cursor on a type, trait, resource type or security scheme name to rename it.'); return; }
    if (isReadOnly(d.file)) { fail(viewerOnly ? 'This project is view only.' : `${d.name} comes from an Exchange dependency, so it can't be renamed here.`); return; }
    setDialog(<TextDialog title={`Rename ${d.alias ? d.alias + '.' : ''}${d.name}`} label="New name" value={d.name} okLabel="Rename"
      hint="Changes the declaration and every place it's used, in every file." onCancel={() => setDialog(null)}
      onOk={async (nu) => {
        setDialog(null);
        try { setNotice({ text: await doRename(d, nu), err: false }); } catch (e) { fail(String(e).replace(/^Error: /, '')); }
      }} />);
  }
  async function doRename(d: Decl, nu: string) {
        if (isReadOnly(d.file)) throw new Error(viewerOnly ? 'This project is view only.' : `${d.name} comes from an Exchange dependency, so it can't be renamed here.`);
        if (!/^[A-Za-z_][\w-]*$/.test(nu)) throw new Error(`${nu} isn't a valid name.`);
        const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        let uses = 0;
        for (const f of project.files.map((x) => x.path).filter((p) => /\.(raml|ya?ml)$/i.test(p))) {
          const before = await readAny(f);
          let text = before;
          for (const [from, to] of usesInText(f, before, d).reverse()) { text = text.slice(0, from) + nu + text.slice(to); uses++; }
          if (f === d.file) {
            // The declaration itself.
            const L = text.split('\n'), at = before.slice(0, d.from).split('\n').length - 1;
            L[at] = L[at].replace(new RegExp(`^(\\s*)${esc(d.name)}(\\s*:)`), `$1${nu}$2`);
            text = L.join('\n');
          }
          if (text !== before) await writeAny(f, text);
        }
        rebuildOutline(); runCheck('validate');
        return `Renamed ${d.name} to ${nu} and ${uses} ${uses === 1 ? 'use' : 'uses'}.`;
  }

  // Delete (Cascade), from ALS's list: the declaration and every use of it, in every file that can see it.
  async function deleteDecl(d: Decl) {
    const kind = d.kind === 'type' ? 'type' : d.kind === 'trait' ? 'trait' : 'rt';
    const sect = { type: 'types', trait: 'traits', rt: 'resourceTypes' }[kind];
    const files = [...new Set([project.main!, ...(outlineRef.current?.libraries ?? []).map((l) => l.path), d.file])].filter((f) => !isReadOnly(f));
    const plan: { f: string; after: string; uses: number }[] = [];
    for (const f of files) {
      let before: string; try { before = await readAny(f); } catch { continue; }
      // The name as this file writes it: bare in its own file, alias.Name through this file's uses:.
      const refs = [...(f === d.file ? [d.name] : []), ...libraryPaths(f, before).filter((l) => l.path === d.file).map((l) => `${l.alias}.${d.name}`)];
      let after = f === d.file ? removeNode(before, [sect, d.name]) : before;
      let uses = 0;
      for (const r of refs) { const res = dropRefs(after, r, kind); after = res.text; uses += res.uses; }
      if (after !== before) plan.push({ f, after, uses });
    }
    const uses = plan.reduce((a, p) => a + p.uses, 0);
    const what = { type: 'type', trait: 'trait', rt: 'resource type' }[kind];
    setDialog(<ConfirmDialog title={`Delete ${d.alias ? d.alias + '.' : ''}${d.name}?`} danger okLabel="Delete"
      body={<>Deletes the {what} {uses ? <>and removes it from the {uses === 1 ? 'one place that uses' : `${uses} places that use`} it, in {plan.map((p) => base(p.f)).join(', ')}.</> : 'Nothing uses it.'}
        {kind === 'type' && uses ? <> Where a property was only that type, it becomes <span className="font-mono">any</span>.</> : null} {K('Ctrl Z')} undoes it in each open file.</>}
      onCancel={() => setDialog(null)}
      onOk={async () => {
        setDialog(null);
        for (const p of plan) await writeAny(p.f, p.after);
        setNotice({ text: `Deleted ${d.name}${uses ? ` and ${uses} ${uses === 1 ? 'use' : 'uses'}` : ''}.`, err: false });
        rebuildOutline(); runCheck('validate');
      }} />);
  }

  // Move a type from the root file into a library (an existing one, or a new file), as alias.Name from then on.
  async function moveToLibrary(d: Decl, lib: { path: string; alias: string; isNew: boolean }) {
    const root = project.main!;
    let rt = await readAny(root);
    const lines = declLines(rt, ['types', d.name]);
    // A library can't see the root file's types, so the type can't take along a use of one.
    const local = (outlineRef.current?.types ?? []).filter((t) => t.file === root && t.name !== d.name).map((t) => t.name);
    const stuck = local.filter((n) => usesName(lines.slice(1), n));
    if (stuck.length) { fail(`${d.name} uses ${stuck.join(', ')}, which ${stuck.length === 1 ? 'is' : 'are'} declared in ${base(root)}. Move ${stuck.length === 1 ? 'that' : 'those'} first.`); return; }
    let lt = lib.isNew ? '#%RAML 1.0 Library\n' : await readAny(lib.path);
    if (find(entries(lt), ['types', d.name]) >= 0) { fail(`${base(lib.path)} already has a type called ${d.name}.`); return; }
    lt = addChild(lt, ['types'], lines);
    // Library types it uses come along as uses: in the target library, with paths from there.
    const have = libraryPaths(lib.path, lt).map((l) => l.alias);
    for (const l of libraryPaths(root, rt)) {
      if (l.path !== lib.path && !have.includes(l.alias) && lines.some((x) => x.includes(l.alias + '.'))) lt = addChild(lt, ['uses'], [`${l.alias}: ${relInclude(lib.path, l.path)}`]);
    }
    rt = qualify(removeNode(rt, ['types', d.name]), d.name, `${lib.alias}.${d.name}`);
    if (!libraryPaths(root, rt).some((l) => l.alias === lib.alias)) rt = addChild(rt, ['uses'], [`${lib.alias}: ${relInclude(root, lib.path)}`]);
    if (lib.isNew) await invoke('save_text_file', { root: project.root, path: lib.path, text: lt }); else await writeAny(lib.path, lt);
    await writeAny(root, rt);
    if (lib.isNew) await onRefresh();
    setNotice({ text: `Moved ${d.name} to ${lib.path}. Uses in ${base(root)} now say ${lib.alias}.${d.name}.`, err: false });
    rebuildOutline(); runCheck('validate');
  }
  function openMove(d: Decl) {
    const libs = (outlineRef.current?.libraries ?? []).filter((l) => !isReadOnly(l.path));
    setDialog(<MoveDialog name={d.name} libs={libs} exists={(p) => project.files.some((f) => f.path === p)} onCancel={() => setDialog(null)}
      onOk={async (lib) => { setDialog(null); try { await moveToLibrary(d, lib); } catch (e) { fail(e); } }} />);
  }

  // An editor's extensions are made once per file, so they call through this ref to this render's functions:
  // a file created since (an example made from its type) must be found, not reported missing.
  const latest = useRef({ completions, goToDefinition, renameSymbol, findReferences });
  latest.current = { completions, goToDefinition, renameSymbol, findReferences };
  const assist = (path: string): Extension[] => [
    autocompletion({ override: [(ctx) => latest.current.completions(path)(ctx)], icons: false }),
    hover(path),
    keymap.of([{ key: 'F12', run: (v) => { latest.current.goToDefinition(path, v.state, v.state.selection.main.head); return true; } },
      { key: 'F2', run: (v) => { latest.current.renameSymbol(path, v.state, v.state.selection.main.head); return true; } },
      { key: 'Shift-F12', run: (v) => { latest.current.findReferences(path, v.state, v.state.selection.main.head); return true; } }]),
    EditorView.domEventHandlers({ mousedown: (e, v) => {
      if (!(e.ctrlKey || e.metaKey)) return false;
      const pos = v.posAtCoords({ x: e.clientX, y: e.clientY }); if (pos == null) return false;
      e.preventDefault(); latest.current.goToDefinition(path, v.state, pos); return true;
    } }),
  ];

  // ---------- Design Center's file actions (M1 step 6) ----------
  const [menu, setMenu] = useState<{ path: string; x: number; y: number } | null>(null);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const isSpecFile = (p: string) => /\.(raml|ya?ml|json)$/i.test(p) && !p.startsWith('exchange_modules/') && p !== 'exchange.json' && !p.startsWith('examples/');

  // Text of any project file: the editor's when open, else the disk.
  async function readAny(path: string) {
    const t = textOf(path); if (t != null) return t;
    return (await invoke<string>('read_text_file', { root: project.root, path })).replace(/\r\n/g, '\n');
  }
  // Apply a whole-file edit: in the editor when the file is open (it becomes unsaved), else straight to disk.
  async function writeAny(path: string, text: string) {
    if (isReadOnly(path)) return; // View only, or an Exchange dependency: refactorings leave it alone
    const f = files.current.get(path);
    if (f) {
      const state = path === activeRef.current ? view.current!.state : f.state;
      const tr = state.update({ changes: diff(state.doc.toString(), text) });
      const hadEdits = state.doc.toString() !== f.disk;
      if (path === activeRef.current) view.current!.dispatch(tr); else { f.state = tr.state; setDirty((d) => new Set(d).add(path)); }
      if (!hadEdits) await save(path); // a file operation saves what it changes, unless you had unsaved work there
    } else await invoke('save_text_file', { root: project.root, path, text });
  }

  async function setRootFile(path: string) {
    let ex = project.files.some((f) => f.path === 'exchange.json') ? await readAny('exchange.json') : '';
    ex = /"main"\s*:\s*"[^"]*"/.test(ex) ? ex.replace(/"main"\s*:\s*"[^"]*"/, `"main": "${path}"`)
      : /^\s*\{\s*"/.test(ex) ? ex.replace(/^\s*\{/, `{\n  "main": "${path}",`) // keep its other fields
      : `{\n  "main": "${path}"\n}\n`;
    if (files.current.has('exchange.json')) { await writeAny('exchange.json', ex); await save('exchange.json'); }
    else await invoke('save_text_file', { root: project.root, path: 'exchange.json', text: ex });
    await onRefresh();
  }

  // Every !include and uses: path that points at `from`, rewritten to point at `to`, in its own style.
  async function retargetReferences(from: string, to: string) {
    let count = 0;
    for (const f of project.files.map((x) => x.path).filter((p) => /\.(raml|ya?ml)$/i.test(p) && p !== from)) {
      const text = await readAny(f);
      const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/') + 1) : '';
      const resolve = (ref: string) => (ref.startsWith('/') ? ref.slice(1) : normalizePath(dir + ref));
      const restyle = (ref: string) => (ref.startsWith('/') ? '/' + to : relInclude(f, to));
      let changed = false;
      const next = text.replace(/(!include\s+)(\S+)/g, (m, a, ref) => { if (resolve(ref) !== from) return m; changed = true; count++; return a + restyle(ref); })
        .replace(/^(\s+[\w-]+\s*:\s*)(\S+\.raml)\s*$/gm, (m, a, ref) => { if (resolve(ref) !== from) return m; changed = true; count++; return a + restyle(ref); });
      if (changed) await writeAny(f, next);
    }
    return count;
  }

  async function renameFile(from: string, toName: string, whole = false) {
    const dir = from.includes('/') ? from.slice(0, from.lastIndexOf('/') + 1) : '';
    const to = whole ? toName : dir + toName;
    if (to === from) return;
    await invoke('rename_file', { root: project.root, from, to });
    const n = await retargetReferences(from, to);
    // Carry an open editor over to the new name.
    const f = files.current.get(from);
    if (f) {
      files.current.delete(from); files.current.set(to, f); forget(from); setTabs((t) => t.map((x) => (x === from ? to : x)));
      setDirty((d) => { if (!d.has(from)) return d; const n = new Set(d); n.delete(from); n.add(to); return n; });
      if (activeRef.current === from) { activeRef.current = to; setActive(to); }
    }
    if (project.main === from) await setRootFile(to); else await onRefresh();
    setNotice({ text: `Renamed to ${to}${n ? `. Updated ${n} ${n === 1 ? 'reference' : 'references'}.` : '.'}`, err: false });
  }

  async function deleteFile(path: string) {
    const refs = [];
    for (const f of project.files.map((x) => x.path).filter((p) => /\.(raml|ya?ml)$/i.test(p) && p !== path)) {
      if ((await readAny(f)).includes(base(path))) refs.push(f);
    }
    setDialog(<ConfirmDialog title={`Delete ${base(path)}?`} danger okLabel={`Move to ${TRASH}`}
      body={<>It goes to the {TRASH}, so you can get it back.{refs.length ? <> These files mention it and may break: <span className="font-mono text-[11.5px]">{refs.join(', ')}</span></> : null}</>}
      onCancel={() => setDialog(null)}
      onOk={async () => {
        setDialog(null);
        try { await invoke('delete_file', { root: project.root, path }); } catch (e) { fail(e); return; }
        if (files.current.has(path)) { setDirty((d) => { const n = new Set(d); n.delete(path); return n; }); closeTabQuiet(path); }
        await onRefresh();
      }} />);
  }

  function closeTabQuiet(path: string) {
    const rest = tabs.filter((t) => t !== path), i = tabs.indexOf(path);
    files.current.delete(path); forget(path); setTabs(rest);
    if (activeRef.current === path) { activeRef.current = null; const next = rest[Math.min(i, rest.length - 1)]; if (next) show(next); else { setActive(null); view.current!.setState(EditorState.create({ doc: '' })); } }
  }

  function openDuplicate(path: string) {
    const canConvert = path === project.main && /\.raml$/i.test(path);
    setDialog(<DuplicateDialog path={path} canConvert={canConvert} exists={(p) => project.files.some((f) => f.path === p)}
      onCancel={() => setDialog(null)}
      onOk={async (target, fmt) => {
        let text: string;
        if (fmt === 'copy') text = await readAny(path);
        else {
          await syncOverlays();
          const r = await amf('convert', { path, to: fmt.startsWith('oas2') ? 'oas20' : fmt.startsWith('oas31') ? 'oas31' : 'oas30', syntax: fmt.endsWith('j') ? 'json' : 'yaml' });
          text = r.text;
        }
        await invoke('save_text_file', { root: project.root, path: target, text });
        setDialog(null);
        await onRefresh();
        openFile(target);
      }} />);
  }

  async function revealInFolder(path: string) {
    try { await revealItemInDir(project.root.replace(/[\\/]+$/, '') + '/' + path); } catch (e) { fail(e); }
  }

  function fileMenuItems(path: string): [string, (() => void) | null][] {
    // '' is the project's top (the + button), 'folder/' a folder: what can be made there.
    if (path === '' || path.endsWith('/')) {
      const folder = path.replace(/\/$/, '');
      return [
        ['New file…', () => setDialog(<NewFileDialog folder={folder} hasRoot={!!project.main} onClose={() => setDialog(null)} onMake={async (p, text) => {
          if (project.files.some((f) => f.path.toLowerCase() === p.toLowerCase())) throw new Error(`${p} already exists.`);
          await invoke('write_file_exact', { root: project.root, path: p, text });
          setDialog(null); await onRefresh();
          setOpenDirs((o) => { const n = new Set(o); const parts = p.split('/'); for (let i = 1; i < parts.length; i++) n.add(parts.slice(0, i).join('/')); return n; });
          openFile(p);
        }} />)],
        ['New folder…', () => setDialog(<TextDialog title="New folder" label="Name" value="" okLabel="Create" slashes hint={folder ? `Inside ${folder}. A / makes folders inside it.` : 'A / makes folders inside it.'}
          onCancel={() => setDialog(null)} onOk={async (v) => {
            setDialog(null);
            const parts = v.trim().replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
            try {
              for (let i = 1; i <= parts.length; i++) { const d = [folder, ...parts.slice(0, i)].filter(Boolean).join('/'); if (!(project.dirs ?? []).includes(d)) await invoke('create_dir', { root: project.root, path: d }).catch((e) => { if (i === parts.length) throw e; }); }
              await onRefresh();
              setOpenDirs((o) => { const n = new Set(o); for (let i = 1; i <= parts.length; i++) n.add([folder, ...parts.slice(0, i)].filter(Boolean).join('/')); if (folder) n.add(folder); return n; });
            } catch (e) { fail(e); }
          }} />)],
        ...(folder ? [['Show in folder', () => revealInFolder(folder)] as [string, () => void]] : []),
      ];
    }
    if (isReadOnly(path)) return [['Show in folder', () => revealInFolder(path)]];
    return [
      ...(isSpecFile(path) && path !== project.main ? [['Set as root file', () => setRootFile(path)] as [string, () => void]] : []),
      ['Rename…', () => setDialog(<TextDialog title={`Rename ${base(path)}`} label="New name" value={base(path)} okLabel="Rename"
        hint="Every !include and uses: that points at it is updated." onCancel={() => setDialog(null)}
        onOk={async (v) => { setDialog(null); try { await renameFile(path, v); } catch (e) { fail(e); } }} />)],
      ['Duplicate…', () => openDuplicate(path)],
      ['Show in folder', () => revealInFolder(path)],
      ['Delete…', path === project.main ? null : () => deleteFile(path)],
    ];
  }

  // ---------- Changes on disk, and the recovery journal (M1 step 7) ----------
  const fsTimer = useRef(0), fsPending = useRef(new Set<string>()), journaled = useRef(new Set<string>());

  async function onDiskChange(paths: string[]) {
    let listChanged = false, outlineChanged = false;
    const clashes: { path: string; keep: () => void; load: () => void }[] = []; // asked about together, not one over another
    for (const path of paths) {
      if (!project.files.some((f) => f.path === path)) { listChanged = true; continue; }
      let disk: string;
      try { disk = (await invoke<string>('read_text_file', { root: project.root, path })).replace(/\r\n/g, '\n'); }
      catch { listChanged = true; continue; } // gone: deleted or renamed outside the app
      const f = files.current.get(path);
      if (!f || disk === f.disk) continue; // not open, or our own save
      if (path === project.main || libraryFiles.current.has(path)) outlineChanged = true;
      const current = textOf(path) ?? f.disk;
      const load = () => {
        f.disk = disk;
        const state = path === activeRef.current ? view.current!.state : f.state;
        const tr = state.update({ changes: { from: 0, to: state.doc.length, insert: disk } });
        if (path === activeRef.current) view.current!.dispatch(tr); else f.state = tr.state;
        setDirty((d) => { const n = new Set(d); n.delete(path); return n; });
      };
      if (current === f.disk) load(); // no edits of yours: take the new version quietly
      else clashes.push({ path, keep: () => { f.disk = disk; }, load });
    }
    if (clashes.length) setNotice({ text: `${clashes.length === 1 ? base(clashes[0].path) + ' changed' : clashes.map((c) => base(c.path)).join(', ') + ' changed'} on disk, and you have unsaved edits in ${clashes.length === 1 ? 'it' : 'them'}.`, err: true, actions: [
      ['Keep mine', () => { clashes.forEach((c) => c.keep()); }],
      ['Load from disk', () => { clashes.forEach((c) => c.load()); }],
    ] });
    if (listChanged) await onRefresh();
    if (outlineChanged) rebuildOutline();
    if (listChanged || outlineChanged) scheduleRef.current();
  }

  useEffect(() => {
    if (!isTauri) return;
    invoke('watch_project', { root: project.root }).catch(() => {});
    const un = listen<{ paths: string[]; win?: string }>('fs-change', (e) => {
      if (e.payload.win && e.payload.win !== windowLabel) return;
      e.payload.paths.forEach((p) => fsPending.current.add(p));
      clearTimeout(fsTimer.current);
      fsTimer.current = window.setTimeout(() => { const ps = [...fsPending.current]; fsPending.current.clear(); live.current.onDiskChange(ps); }, 250);
    });
    // Unsaved text found from last time: offer it back.
    invoke<{ path: string; text: string }[]>('list_recovery', { root: project.root }).then(async (list) => {
      const real: { path: string; text: string }[] = [];
      for (const r of list) {
        try { const disk = (await invoke<string>('read_text_file', { root: project.root, path: r.path })).replace(/\r\n/g, '\n'); if (disk !== r.text) real.push(r); else invoke('clear_recovery', { root: project.root, path: r.path }); }
        catch { invoke('clear_recovery', { root: project.root, path: r.path }); } // the file is gone: nothing to restore into
      }
      if (!real.length) return;
      setNotice({ text: `Unsaved changes from last time were kept for ${real.length === 1 ? base(real[0].path) : real.length + ' files'}.`, err: false, actions: [
        ['Restore', async () => {
          for (const r of real) {
            await openFile(r.path);
            if (activeRef.current !== r.path) continue; // it couldn't be opened, so don't write into another file
            const v = view.current!; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: r.text } });
          }
        }],
        ['Discard', () => { real.forEach((r) => invoke('clear_recovery', { root: project.root, path: r.path })); }],
      ] });
    });
    // Journal unsaved text, only what changed since the last write; clear it once a file is saved or reverted.
    // The desktop asks before closing with unsaved work, so every few seconds is enough. A VS Code tab can't refuse
    // to close: there it's every half second, and straight away when the tab is hidden or closed.
    const written = new Map<string, string>();
    const journal = () => {
      for (const [path, f] of files.current) {
        const text = textOf(path) ?? f.disk;
        if (text !== f.disk) { if (written.get(path) !== text) { invoke('write_recovery', { root: project.root, path, text }); written.set(path, text); journaled.current.add(path); } }
        else if (journaled.current.has(path)) { invoke('clear_recovery', { root: project.root, path }); journaled.current.delete(path); written.delete(path); }
      }
    };
    const t = window.setInterval(journal, isVsCode ? 500 : 4000);
    const hidden = () => { if (document.visibilityState === 'hidden') journal(); };
    document.addEventListener('visibilitychange', hidden); window.addEventListener('pagehide', journal);
    return () => { un.then((f) => f()); clearInterval(t); document.removeEventListener('visibilitychange', hidden); window.removeEventListener('pagehide', journal); };
  }, []);

  // ---------- Live errors from amf-server: a quick parse after edits, a full check when idle or on save ----------
  const amf = (op: string, args: Record<string, unknown>) => invoke<any>('amf', { op, args });
  const checkable = !!project.main && /\.(raml|ya?ml|json)$/i.test(project.main);
  live.current = { main: project.main, checkable, updateCursorViews, rebuildOutline, runCheck, onDiskChange };

  async function syncOverlays() {
    const changed: Record<string, string | null> = {};
    for (const [path, f] of files.current) {
      const text = textOf(path) ?? f.disk;
      if (text !== f.disk) { changed[path] = text; sentOverlay.current.add(path); }
      else if (sentOverlay.current.has(path)) { changed[path] = null; sentOverlay.current.delete(path); }
    }
    if (Object.keys(changed).length) await amf('overlay', { files: changed });
  }
  // ---------- Governance (the Governance tab): rulesets from Exchange, run in a worker after full checks ----------
  type Gov = { state: 'idle' | 'running' | 'done' | 'none' | 'failed'; progress?: number; detail?: string; seconds?: number; rulesets?: number; results: Finding[] };
  const [gov, setGov] = useState<Gov>({ state: 'idle', results: [] });
  const [govSettings, setGovSettings] = useState<GovSettings>({ off: {}, auto: true });
  const govWorker = useRef<Worker | null>(null), govBusy = useRef(false), govAgain = useRef(false), govAlive = useRef(true), govLast = useRef<unknown[] | undefined>(undefined);
  async function runGovernance() {
    if (!checkable) return;
    if (govBusy.current) { govAgain.current = true; return; }
    govBusy.current = true;
    try {
      const [rs, st] = await Promise.all([projectRulesets(project.root), readGovSettings(project.root)]);
      setGovSettings(st);
      if (!rs.length) { setGov({ state: 'none', results: [] }); return; }
      const t0 = performance.now();
      setGov((g) => ({ ...g, state: 'running', progress: 0, rulesets: rs.length }));
      await syncOverlays();
      const { graph } = await amf('governanceGraph', {});
      // A VS Code webview can't start a worker from its resource address (another origin): it runs from a blob there.
      const w = govWorker.current ??= isVsCode ? new Worker(URL.createObjectURL(new Blob([await (await fetch(govWorkerUrl)).text()], { type: 'text/javascript' }))) : new Worker(govWorkerUrl, { type: 'module' });
      if (!govAlive.current) { w.terminate(); govWorker.current = null; setGov((g) => ({ ...g, state: 'idle' })); return; } // the project closed meanwhile
      const found = await new Promise<Finding[]>((res, rej) => {
        // No word from the validator for three minutes: it's stuck (a failed start never answers).
        let quiet = 0; const wait = () => { clearTimeout(quiet); quiet = window.setTimeout(() => rej(new Error('The validator stopped answering.')), 180000); };
        wait();
        w.onmessage = (e) => { wait(); if (e.data.progress != null) setGov((g) => ({ ...g, progress: e.data.progress })); else { clearTimeout(quiet); if (e.data.error) rej(new Error(e.data.error)); else res(e.data.results); } };
        w.onerror = (e) => { clearTimeout(quiet); rej(new Error(e.message || 'The validator crashed.')); };
        w.postMessage({ profiles: rs.map((r) => ({ name: r.name, text: profileFor(r, st.off[r.key] ?? []) })), graph });
      });
      const at = (await amf('govLocate', { ids: [...new Set(found.map((f) => f.focus))] })).at as Record<string, At>;
      const results = found.map((f) => ({ ...f, file: at[f.focus]?.file, r: at[f.focus]?.r }));
      govLast.current = results;
      setGov({ state: 'done', rulesets: rs.length, seconds: Math.round((performance.now() - t0) / 1000), results });
      return results;
    } catch (e) {
      // A crashed WebAssembly engine stays broken: start a fresh worker next time.
      govWorker.current?.terminate(); govWorker.current = null;
      setGov((g) => ({ ...g, state: 'failed', detail: String(e).replace(/^Error: /, '') }));
    } finally {
      govBusy.current = false;
      if (govAgain.current) { govAgain.current = false; runGovernance(); }
    }
  }
  const govRef = useRef(runGovernance); govRef.current = runGovernance;
  const govSettingsRef = useRef(govSettings); govSettingsRef.current = govSettings;
  // The Dependencies panel says when rulesets or their rules change.
  useEffect(() => {
    // Settings turning Auto on or off ('auto') runs only when it's on; rulesets changing always run.
    const f = (e: Event) => { readGovSettings(project.root).then((s) => { setGovSettings(s); if ((e as CustomEvent).detail !== 'auto' || s.auto) govRef.current(); }); };
    window.addEventListener('ads-governance-changed', f);
    return () => window.removeEventListener('ads-governance-changed', f);
  }, [project.root]);
  useEffect(() => { govAlive.current = true; readGovSettings(project.root).then(setGovSettings, () => {}); return () => { govAlive.current = false; govWorker.current?.terminate(); }; }, []);

  async function runCheck(mode: 'parse' | 'validate') {
    if (!checkable) return;
    const g = ++gen.current;
    setEngine((e) => (e.state === 'failed' ? e : { ...e, state: 'checking' }));
    try {
      await syncOverlays();
      const r = await amf('check', { mode, model: mode === 'validate' });
      if (r.stale || g < applied.current) return;
      applied.current = g;
      setProblems((prev) => (mode === 'validate' ? r.problems : [...r.problems, ...prev.filter((x) => x.phase === 'validate')]));
      if (r.model) setAmfModel(r.model);
      setEngine({ state: 'ready', detail: '', ms: mode === 'validate' ? `Checked in ${((r.parseMs + r.validateMs) / 1000).toFixed(1)} s` : `Read in ${(r.parseMs / 1000).toFixed(2)} s` });
      // Auto-validation (Design Center's governance setting): after each full check, when on.
      if (mode === 'validate' && govSettingsRef.current.auto) govRef.current();
      return r.problems as Problem[];
    } catch (e) {
      // The checker answered but couldn't read the spec: that's a problem with the spec, not a dead
      // checker. (A dead or blocked checker is reported through the amf-status event instead.)
      const msg = String(e).replace(/^amf\.[\w.]+:\s*/, '');
      if (/didn't answer|isn't running|Couldn't start Java|didn't start/.test(msg)) { setEngine({ state: 'failed', detail: msg }); return; }
      // AMF itself failing (a Java exception, seen on some malformed specs) says nothing useful to a user.
      const internal = /Exception|Error:|None\.get/.test(msg);
      const shown: Problem[] = [{ severity: 'error', message: internal
        ? `The AMF engine couldn't read this spec: it hit an internal error instead of reporting the mistake (${msg.replace(/^.*?(\w+(Exception|Error))/, '$1').slice(0, 80)}). Look at the most recent change, often an annotation or a value with nothing after its colon.`
        : `Couldn't check the spec: ${msg}`, file: project.main ?? '', line: 1, col: 0, endLine: 1, endCol: 0, phase: 'parse', code: '' }];
      setProblems(shown);
      setEngine({ state: 'ready', detail: '' });
      return shown;
    }
  }
  scheduleRef.current = () => {
    checkTimers.current.forEach(clearTimeout);
    checkTimers.current = [window.setTimeout(() => runCheck('parse'), 300), window.setTimeout(() => runCheck('validate'), 1500)];
  };

  useEffect(() => {
    const un = listen<{ state: string; detail: string; win?: string }>('amf-status', (e) => {
      if (e.payload.win && e.payload.win !== windowLabel) return;
      const L = live.current;
      if (e.payload.state === 'ready') { setEngine({ state: 'ready', detail: '' }); if (L.checkable) amf('open', { root: project.root, main: L.main }).then(() => L.runCheck('validate')).catch(() => {}); }
      else if (e.payload.state !== 'starting') setEngine({ state: e.payload.state, detail: e.payload.detail });
    });
    return () => { un.then((f) => f()); checkTimers.current.forEach(clearTimeout); };
  }, []);

  useEffect(() => {
    if (project.main) openFile(project.main).then(rebuildOutline);
    if (checkable) amf('open', { root: project.root, main: project.main }).then(() => runCheck('validate')).catch((e) => setEngine({ state: 'failed', detail: String(e) }));
  }, [project.main]);

  // The type an example on line n (1-based) has to match: the type: beside it, or beside the examples: above a named one.
  function exampleTypeAt(doc: EditorState['doc'], n: number) {
    const l = doc.line(n);
    if (!/^\s*(- )?[\w.-]+\s*:/.test(l.text)) return '';
    let ind = l.text.match(/^\s*/)![0].length, at = n;
    if (!/^\s*(- )?examples?\s*:/.test(l.text)) { // a named example: its examples: is the line above at less indent
      for (let k = n - 1; k >= 1; k--) { const t = doc.line(k).text, ki = t.match(/^\s*/)![0].length; if (!t.trim()) continue; if (ki < ind) { if (!/^\s*examples\s*:/.test(t)) return ''; ind = ki; at = k; break; } }
      if (at === n) return '';
    }
    for (const dn of [-1, 1]) for (let k = at + dn; k >= 1 && k <= doc.lines; k += dn) {
      const t = doc.line(k).text, ki = t.match(/^\s*/)![0].length;
      if (t.trim() && ki < ind) break;
      const tm = ki === ind && t.match(/^\s*type\s*:\s*([^\s#]+)/); if (tm) return tm[1];
    }
    return '';
  }

  // A missing example file, made from the type it has to match. AMF renders the type as JSON Schema (libraries,
  // inheritance and unions resolved its way); the sample takes the type's own examples, defaults and enums first.
  async function createExample(from: string, target: string, type: string) {
    try {
      let text = '{}\n';
      const many = type.endsWith('[]'), name = type.replace(/\[\]$/, '');
      const d = name && !BUILTIN_TYPES.includes(name) ? findDecl(from, name) : null;
      if (name && !d && !BUILTIN_TYPES.includes(name)) throw new Error(`${name} isn't a declared type, so there's nothing to build the example from.`);
      if (d) {
        await syncOverlays();
        const root = JSON.parse((await amf('jsonSchema', { name: d.name, file: d.file })).text);
        // AMF's schema can point at a type it doesn't include (People: Person[] has only People): fetch each one.
        root.definitions ??= {};
        for (let round = 0; round < 30; round++) {
          const missing = [...JSON.stringify(root).matchAll(/"\$ref":"#\/definitions\/([^"]+)"/g)].map((m) => decodeURIComponent(m[1])).filter((n) => !root.definitions[n]);
          if (!missing.length) break;
          for (const n of new Set(missing)) {
            const r = await amf('jsonSchema', { name: n.includes('.') ? n.split('.').pop() : n, file: '' }).catch(() => null);
            const got = r ? JSON.parse(r.text) : null;
            root.definitions[n] = got?.definitions?.[n] ?? got?.definitions?.[n.split('.').pop()!] ?? {};
            Object.entries(got?.definitions ?? {}).forEach(([k, v]) => { root.definitions[k] ??= v; });
          }
        }
        const seen: string[] = [];
        const sample = (s: any): unknown => {
          if (!s || typeof s !== 'object') return null;
          if (s.$ref) {
            const ref = String(s.$ref);
            if (seen.filter((x) => x === ref).length > 1) return null; // a type that contains itself: stop after one level
            seen.push(ref);
            const t = ref.replace(/^#\//, '').split('/').reduce((o: any, k) => o?.[decodeURIComponent(k)], root);
            const v = sample(t); seen.pop(); return v;
          }
          if (s.example !== undefined) return s.example;
          if (Array.isArray(s.examples) && s.examples.length) return s.examples[0];
          if (s.default !== undefined) return s.default;
          if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
          if (s.const !== undefined) return s.const;
          for (const k of ['anyOf', 'oneOf']) if (Array.isArray(s[k]) && s[k].length) return sample(s[k][0]);
          if (Array.isArray(s.allOf)) return Object.assign({}, ...s.allOf.map((x: any) => sample(x)).filter((x: unknown) => x && typeof x === 'object'));
          const t = Array.isArray(s.type) ? s.type.find((x: string) => x !== 'null') : s.type;
          if (t === 'object' || s.properties) return Object.fromEntries(Object.entries(s.properties ?? {}).filter(([k]) => !/^\/.*\/$/.test(k)).map(([k, v]) => [k, sample(v)]));
          if (t === 'array') return [sample(s.items ?? {})];
          if (t === 'integer') return s.minimum ?? 0;
          if (t === 'number') return s.minimum ?? 0;
          if (t === 'boolean') return true;
          if (t === 'null') return null;
          if (t === 'string') return s.format === 'date-time' || s.format === 'date-time-only' ? '2026-01-01T10:00:00Z' : s.format === 'date' ? '2026-01-01' : s.format === 'time' ? '10:00:00' : s.format === 'email' ? 'name@example.com' : /uri|url/.test(s.format ?? '') ? 'https://example.com' : 'string';
          return s.definitions ? null : {};
        };
        const v = sample(root);
        text = JSON.stringify(many ? [v] : v, null, 2) + '\n';
      }
      await invoke('write_file_exact', { root: project.root, path: target, text });
      await onRefresh();
      runCheck('validate'); // AMF still has it as missing until it checks again
      setNotice({ text: `Created ${target}${d ? ` from ${type}` : ''}. Fill in real values; AMF checks it against the type.`, err: false, actions: [['Open', () => { openFile(target); }]] });
    } catch (e) { fail(e); }
  }

  // Wavy underlines in the editor for the open file's problems.
  useEffect(() => {
    const v = view.current; if (!v || !active) return;
    const doc = v.state.doc;
    const diags: Diagnostic[] = problems.filter((p) => p.file === active).map((p) => {
      const l = doc.line(Math.min(Math.max(p.line, 1), doc.lines));
      const from = Math.min(l.from + p.col, l.to);
      const el = doc.line(Math.min(Math.max(p.endLine, p.line, 1), doc.lines)); // AMF reports some problems at line 0
      const to = Math.max(from, Math.min(el.from + p.endCol, el.to));
      return { from, to: to > from ? to : Math.min(from + 1, doc.length), severity: p.severity, message: short(p.message) };
    });
    // AMF reports a bad example (or any included file) at its own location, where the fix goes. The
    // !include line that pulls it in gets marked too, so the problem shows where you wrote it.
    const dir = active.includes('/') ? active.slice(0, active.lastIndexOf('/') + 1) : '';
    for (let n = 1; n <= doc.lines; n++) {
      const l = doc.line(n), m = l.text.match(/!include\s+(\S+)/); if (!m) continue;
      const target = m[1].startsWith('/') ? m[1].slice(1) : normalizePath(dir + m[1]);
      const from = l.from + l.text.indexOf(m[1]);
      // For an example, the type it has to match.
      const type = exampleTypeAt(doc, n);
      // A JSON file that isn't there yet: offer to make it, from the type when there is one.
      if (/\.json$/i.test(target) && !project.files.some((f) => f.path === target) && !isReadOnly(active)) {
        const src = active;
        diags.push({ from, to: from + m[1].length, severity: 'error', message: `${target} doesn't exist yet.`,
          actions: [{ name: type ? `Create it from ${type}` : 'Create it', apply: () => { createExample(src, target, type); } }] });
        continue;
      }
      const here = problems.filter((p) => p.file === target && p.file !== active);
      if (!here.length) continue;
      const worst = here.some((p) => p.severity === 'error') ? 'error' : here.some((p) => p.severity === 'warning') ? 'warning' : 'info';
      const head = type ? `This example doesn't match ${type}.` : `Problems in ${base(target)}.`;
      diags.push({ from, to: from + m[1].length, severity: worst, message: head + '\n' + here.map((p) => `${base(target)}, line ${p.line}: ${p.message}`).join('\n') });
    }
    v.dispatch(setDiagnostics(v.state, diags));
  }, [problems, active, project.files]);

  async function goToProblem(p: Problem) {
    await openFile(p.file);
    const v = view.current!, doc = v.state.doc, l = doc.line(Math.min(Math.max(p.line, 1), doc.lines));
    const pos = Math.min(l.from + p.col, l.to);
    v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) }); v.focus();
  }

  async function save(path: string) {
    const f = files.current.get(path); if (!f) return true;
    const state = path === activeRef.current ? view.current!.state : f.state;
    const text = state.doc.toString();
    try {
      await invoke('save_text_file', { root: project.root, path, text });
      f.disk = text;
      setDirty((d) => { const n = new Set(d); n.delete(path); return n; });
      runCheck('validate');
      invoke('clear_recovery', { root: project.root, path }).catch(() => {});
      return true;
    } catch (e) { fail(e); return false; }
  }
  // An editor is dropped (closed, deleted, renamed): forget its journal and its overlay in AMF too.
  function forget(path: string) {
    invoke('clear_recovery', { root: project.root, path }).catch(() => {}); journaled.current.delete(path);
    if (sentOverlay.current.delete(path)) amf('overlay', { files: { [path]: null } }).catch(() => {});
  }

  async function closeTab(path: string) {
    if (dirty.has(path)) { const a = await choose(`${base(path)} has unsaved changes.`, 'Save and close', 'Close without saving'); if (!a || (a === 'ok' && !(await save(path)))) return; }
    const i = tabs.indexOf(path), rest = tabs.filter((t) => t !== path);
    files.current.delete(path); forget(path);
    setDirty((d) => { const n = new Set(d); n.delete(path); return n; });
    setTabs(rest);
    if (activeRef.current === path) {
      activeRef.current = null;
      const next = rest[Math.min(i, rest.length - 1)];
      if (next) show(next); else { setActive(null); view.current!.setState(EditorState.create({ doc: '' })); }
    }
  }

  // Several tabs at once (the tab menu): one question for the unsaved ones among them.
  async function closeTabs(paths: string[]) {
    const unsaved = paths.filter((p) => dirty.has(p));
    if (unsaved.length) {
      const a = await choose(`${unsaved.length === 1 ? base(unsaved[0]) + ' has' : unsaved.length + ' of them have'} unsaved changes.`, 'Save and close', 'Close without saving');
      if (!a) return;
      if (a === 'ok') for (const p of unsaved) if (!(await save(p))) return;
    }
    const gone = new Set(paths), rest = tabs.filter((t) => !gone.has(t));
    for (const p of paths) { files.current.delete(p); forget(p); }
    setDirty((d) => { const n = new Set(d); paths.forEach((p) => n.delete(p)); return n; });
    setTabs(rest);
    if (activeRef.current && gone.has(activeRef.current)) {
      activeRef.current = null;
      if (rest[0]) show(rest[0]); else { setActive(null); view.current!.setState(EditorState.create({ doc: '' })); }
    }
  }
  const [tabMenu, setTabMenu] = useState<{ path: string; x: number; y: number } | null>(null);

  // Ctrl S saves this file, Ctrl Shift S saves them all. Ctrl W closes the tab. Ctrl Tab and Ctrl Shift Tab
  // go to the next and previous tab (Design Center's Alt Tab, which Windows keeps for itself).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
      if (mod && k === 's') { e.preventDefault(); if (e.shiftKey) [...dirty].forEach(save); else if (activeRef.current) save(activeRef.current); }
      else if (mod && k === 'w' && activeRef.current) { e.preventDefault(); closeTab(activeRef.current); }
      else if (e.ctrlKey && e.key === 'Tab' && tabs.length > 1) { e.preventDefault(); const i = tabs.indexOf(activeRef.current ?? ''); show(tabs[(i + (e.shiftKey ? tabs.length - 1 : 1)) % tabs.length]); }
      else if (mod && k === 'j') { e.preventDefault(); setProblemsOpen((o) => !o); }
      // Undo and redo from the forms: a text field first undoes its own typing; when that changes nothing (or the
      // focus is on a checkbox or a button), it's the document's undo, the same one the code editor has.
      else if (mod && (k === 'z' || k === 'y') && view.current && (e.target as HTMLElement).closest?.('[data-forms]')) {
        const t = e.target as HTMLInputElement, was = typeof t.value === 'string' ? t.value : null, again = k === 'y' || e.shiftKey;
        setTimeout(() => { if (view.current && (was == null || t.value === was)) (again ? redo : undo)(view.current); }, 0);
      }
      else if (mod && e.altKey && k === 'b') { e.preventDefault(); setInspOpen((o) => !o); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  async function reveal(path: string, from: number) {
    await openFile(path);
    const v = view.current!; v.dispatch({ selection: { anchor: Math.min(from, v.state.doc.length) }, effects: EditorView.scrollIntoView(Math.min(from, v.state.doc.length), { y: 'center' }) }); v.focus();
  }
  // A place AMF reported (line from 1, column from 0), in whichever file it is.
  async function revealAt(at: At) {
    await openFile(at.file);
    const v = view.current!, d = v.state.doc, l = d.line(Math.min(Math.max(at.r[0], 1), d.lines));
    const pos = Math.min(l.from + at.r[1], l.to);
    v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) }); v.focus();
  }
  // AMF's JSON Schema for a declared type, onto the clipboard.
  // AMF renders one type: as JSON Schema, or (an OAS schema) as a RAML data type.
  async function copyType(name: string, file: string, as: 'jsonSchema' | 'ramlType') {
    try {
      await syncOverlays();
      const r = await amf(as, { name, file });
      await navigator.clipboard.writeText(r.text);
      setNotice({ text: `Copied ${name} as ${as === 'jsonSchema' ? 'JSON Schema' : 'a RAML data type'}.`, err: false });
    } catch (e) { fail(e); }
  }
  // A sample body against a type, by AMF's payload validator, unsaved edits included.
  async function checkSample(name: string, file: string, payload: string) {
    await syncOverlays();
    return await amf('validatePayload', { name, file, payload }) as SampleResult;
  }
  function jumpTo(from: number) {
    const v = view.current!; v.dispatch({ selection: { anchor: from }, scrollIntoView: true }); v.focus();
  }

  // A stable handler, so the API tree (hundreds of rows) isn't redrawn on every keystroke.
  const pickRef = useRef((_f: string, _from: number, _id: string) => {});
  pickRef.current = (file, from, id) => { setSelId(id); reveal(file, from); };
  const treePick = useMemo(() => (file: string, from: number, id: string) => {
    pickRef.current(file, from, id);
    if ((workspace.current?.clientWidth ?? window.innerWidth) < 760) setNavOpen(false);
  }, []);
  const addRef = useRef(addToApi); addRef.current = addToApi;
  const treeAdd = useMemo(() => (sec: string) => { addRef.current(sec).catch(fail); }, []);
  // The + buttons need a RAML 1.0 API (not a fragment, not 0.8) or an OAS 3.0 spec as the root file, that this person may edit.
  const rootHead = (project.main && textOf(project.main)) || '';
  const canAdd = !!project.main && !viewOnly && !isReadOnly(project.main)
    && ((/\.raml$/i.test(project.main) && !/^(\uFEFF)?#%RAML (0\.8|1\.0 \w)/.test(rootHead)) || isOasYaml(project.main, rootHead) || isOasJson(project.main, rootHead) || isAsync(project.main, rootHead));

  // Folders first, then files; a filter shows matching files with their folders open.
  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = project.files.filter((f) => !q || f.path.toLowerCase().includes(q));
    const dirs = new Set<string>();
    list.forEach((f) => { const parts = f.path.split('/'); for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/')); });
    if (!q) for (const d of project.dirs ?? []) if (!/^(exchange_modules|\.)/.test(d)) dirs.add(d); // empty folders too
    const out: { kind: 'dir' | 'file'; path: string; depth: number }[] = [];
    const walk = (prefix: string, depth: number) => {
      const here = (p: string) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/');
      [...dirs].filter(here).sort().forEach((d) => { out.push({ kind: 'dir', path: d, depth }); if (q || openDirs.has(d)) walk(d + '/', depth + 1); });
      list.map((f) => f.path).filter(here).sort().forEach((p) => out.push({ kind: 'file', path: p, depth }));
    };
    walk('', 0);
    return out;
  }, [project, filter, openDirs]);

  // Files the forms can edit: RAML 1.0 and OAS 3.0 (YAML or JSON).
  const formable = !!doc && active === doc.path && ((/\.raml$/i.test(doc.path) && !doc.text.startsWith('#%RAML 0.8')) || isOasYaml(doc.path, doc.text) || isOasJson(doc.path, doc.text) || isAsync(doc.path, doc.text));
  const front = guided && formable;
  const leftWidth = Math.min(panes.left, Math.max(220, workspaceWidth - 448));
  const rightWidth = Math.min(panes.right, Math.max(260, workspaceWidth - 448 - (navOpen && rail !== 'map' ? leftWidth : 0)));
  const rightVisible = inspOpen && (workspaceWidth < 760 || workspaceWidth >= 648 + (navOpen && rail !== 'map' ? leftWidth : 0));
  const mainWidth = workspaceWidth - 104 - (navOpen && rail !== 'map' && workspaceWidth >= 760 ? leftWidth : 0) - (rightVisible && (rpanel === 'docs' || !front) && workspaceWidth >= 760 ? rightWidth : 0);
  // The forms for the open file: in the right panel, or in the middle when the forms are in front.
  const inspector = (
            <div data-forms className="contents">
            <Boundary resetKey={doc ? doc.path + ":" + doc.line : ""} fallback={(e) => <div className="p-4 text-[12.5px] text-err select-text">The form hit a problem: {e}. The code editor still works; move the cursor to try again.</div>}>
            {doc && active === doc.path && /\.raml$/i.test(doc.path) && !doc.text.startsWith('#%RAML 0.8') ? (
              <Inspector file={doc.path} text={doc.text} line={doc.line} isMain={doc.path === project.main} readOnly={viewOnly ? 'View only: your Design Center role' : isReadOnly(doc.path)} outline={outline} model={amfModel}
                onEdit={applyForm} onGoLine={goLine} onOpen={(f, from) => reveal(f, from)} onOpenAt={revealAt} onCopyType={copyType} onCheckSample={checkSample}
                onRename={(from) => { const v = view.current; if (v) renameSymbol(doc.path, v.state, from); }}
                onMove={openMove} onDelete={deleteDecl} />
            ) : doc && active === doc.path && isOasYaml(doc.path, doc.text) ? (
              <OasInspector file={doc.path} text={doc.text} line={doc.line} readOnly={viewOnly ? 'View only: your Design Center role' : isReadOnly(doc.path)} model={amfModel} onEdit={applyForm} onGoLine={goLine} onOpenAt={revealAt} onCopyType={copyType} onCheckSample={checkSample} />
            ) : doc && active === doc.path && isOasJson(doc.path, doc.text) ? (
              <OasJsonInspector file={doc.path} text={doc.text} line={doc.line} readOnly={viewOnly ? 'View only: your Design Center role' : isReadOnly(doc.path)} model={amfModel} onEdit={applyForm} onGoOffset={goOffset} onOpenAt={revealAt} onCopyType={copyType} onCheckSample={checkSample} />
            ) : doc && active === doc.path && isAsync(doc.path, doc.text) ? (
              // AsyncAPI: a schema uses the OAS schema form (same JSON Schema, same components.schemas); the rest its own.
              (() => {
                const ro = viewOnly ? 'View only: your Design Center role' : isReadOnly(doc.path), json = /\.json$/i.test(doc.path);
                const k = keyPathAt(doc.text, doc.line).map((e) => e.key.replace(/^["']|["']$/g, ''));
                if (k[0] === 'components' && k[1] === 'schemas' && k[2]) return json
                  ? <OasJsonInspector file={doc.path} text={doc.text} line={doc.line} readOnly={ro} model={amfModel} onEdit={applyForm} onGoOffset={goOffset} onOpenAt={revealAt} onCopyType={copyType} onCheckSample={checkSample} />
                  : <OasInspector file={doc.path} text={doc.text} line={doc.line} readOnly={ro} model={amfModel} onEdit={applyForm} onGoLine={goLine} onOpenAt={revealAt} onCopyType={copyType} onCheckSample={checkSample} />;
                return <AsyncForms file={doc.path} text={doc.text} line={doc.line} json={json} readOnly={ro} onEdit={applyForm} onGoLine={goLine} onCopyType={copyType} onCheckSample={checkSample} />;
              })()
            ) : (
              <div className="p-4 text-[12.5px] text-content-faint">{!active ? 'Open a file to see it here.' : 'Forms are for RAML 1.0, OAS 3 and AsyncAPI 2 specs.'}</div>
            )}
            </Boundary>
            </div>
  );
  return (
    <>
      <div ref={workspace} className="relative flex-1 min-h-0 flex">
        <nav aria-label="Project panels" className="w-[52px] shrink-0 bg-rail border-r border-line flex flex-col py-2">
          {([['files', 'Files', 'Files', <Icons.File size={17} />], ['api', 'API', 'API', <Icons.ApiSpec size={17} />], ['deps', 'Dependencies', 'Deps', <Icons.Deps size={17} />], ['exchange', 'Exchange', 'Exchange', <Icons.Exchange size={17} />], ['map', 'API map', 'Map', <Icons.Map size={17} />]] as const).map(([id, title, word, icon]) => (
            <button key={id} title={title} aria-label={title} aria-pressed={rail === id && (id === 'map' || navOpen)} onClick={() => { if (id !== 'map') { setNavOpen(rail !== id || !navOpen); if (workspaceWidth < 760) setInspOpen(false); } setRail(id); }}
              className={`relative h-[42px] mx-1 my-0.5 rounded-md flex flex-col items-center justify-center gap-0.5 ${rail === id && (id === 'map' || navOpen) ? 'bg-surface-2 text-content' : 'text-content-faint hover:text-content-secondary'}`}>
              {rail === id && (id === 'map' || navOpen) && <span className="absolute -left-1 top-2 bottom-2 w-0.5 bg-accent rounded-sm" />}
              {icon}<span className="text-[9px] leading-none">{word}</span>
            </button>
          ))}
        </nav>

        {rail !== 'map' && navOpen && <><aside aria-label={`${{ files: 'Files', api: 'API', deps: 'Dependencies', exchange: 'Exchange' }[rail]} panel`} style={{ width: leftWidth }} className={`shrink-0 bg-surface border-r border-line flex flex-col min-h-0 ${workspaceWidth < 760 ? 'absolute left-[52px] inset-y-0 z-30 shadow-[var(--shadow)]' : ''}`}>
          <div className="h-9 shrink-0 flex items-center px-3 border-b border-line-subtle text-[12.5px] font-semibold"><span className="flex-1">{{ files: 'Files', api: 'API', deps: 'Dependencies', exchange: 'Exchange' }[rail]}</span>
            {rail === 'files' && <button title="New file or folder" onClick={(e) => { const b = e.currentTarget.getBoundingClientRect(); setMenu({ path: '', x: b.left, y: b.bottom + 2 }); }}
              className="w-6 h-6 rounded flex items-center justify-center text-content-faint hover:bg-surface-3 hover:text-content"><Icons.Plus size={14} /></button>}</div>
          {rail === 'deps' ? (
            <DepsPanel root={project.root} paths={listPaths} onChanged={async () => { await syncRef.current?.reload(); }}
              onNotice={(text, err) => setNotice({ text, err })} onOpenFile={(p) => openFile(p)} />
          ) : rail === 'exchange' ? (
            <ExchangePanel key={published} root={project.root} model={amfModel} onPublish={(v) => setPublishing(v)}
              modelOf={async (dir, main) => (await amf('modelOf', { dir, main })).model} />
          ) : <>
          <label className="m-2 mb-1 flex items-center gap-1.5 h-[26px] px-2 rounded-md bg-surface-2 border border-line text-content-faint focus-within:border-accent-border">
            <Icons.Search size={12} />
            <input aria-label={rail === 'files' ? 'Filter files' : 'Filter resources and types'} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={rail === 'files' ? 'Filter' : 'Filter resources and types'} spellCheck={false} className="flex-1 min-w-0 bg-transparent outline-none text-[12px] text-content" />
            {filter && <button aria-label="Clear filter" title="Clear filter" onClick={() => setFilter('')} className="flex h-5 w-5 items-center justify-center rounded hover:bg-surface-3"><Icons.X size={12} /></button>}
          </label>
          {rail === 'api' ? (
            <ApiTree outline={outline} rootFile={project.main ?? ''} filter={filter} selId={selId} closed={closedSecs} setClosed={setClosedSecs} noRoot={!project.main}
              onPick={treePick} onAdd={canAdd ? treeAdd : null} />
          ) : (
          <NavigationTree label="Project files" className="flex-1 overflow-auto pb-3">
            {rows.map((r) => r.kind === 'dir' ? (
              <div key={'d' + r.path} role="treeitem" tabIndex={-1} aria-label={base(r.path)} aria-level={r.depth + 1} aria-expanded={!!filter || openDirs.has(r.path)} style={{ paddingLeft: 8 + r.depth * 14 }}
                onClick={() => { const n = new Set(openDirs); n.has(r.path) ? n.delete(r.path) : n.add(r.path); setOpenDirs(n); }}
                onContextMenu={(e) => { e.preventDefault(); setMenu({ path: r.path + '/', x: e.clientX, y: e.clientY }); }}
                className="flex items-center gap-1.5 h-6 pr-2 text-[12.5px] text-content-secondary cursor-pointer hover:bg-[var(--hover-overlay)]">
                <span className="w-3.5 flex justify-center text-content-ghost">{filter || openDirs.has(r.path) ? <Icons.ChevronDown size={11} /> : <Icons.ChevronRight size={11} />}</span>
                <span className="text-content-faint flex"><Icons.Folder size={13} /></span>
                <span className="truncate">{base(r.path)}</span>
              </div>
            ) : (
              <div key={'f' + r.path} role="treeitem" tabIndex={-1} aria-level={r.depth + 1} aria-selected={active === r.path} aria-label={`${r.path}${r.path === project.main ? ', Root file' : ''}${dirty.has(r.path) ? ', unsaved changes' : ''}`} onClick={() => { openFile(r.path); if (workspaceWidth < 760) setNavOpen(false); }} title={r.path} style={{ paddingLeft: 8 + r.depth * 14 + 20 }}
                onContextMenu={(e) => { e.preventDefault(); setMenu({ path: r.path, x: e.clientX, y: e.clientY }); }}
                className={`group/row relative flex items-center gap-1.5 h-6 pr-2 text-[12.5px] cursor-pointer ${active === r.path ? 'bg-accent-dim text-content' : 'text-content-secondary hover:bg-[var(--hover-overlay)]'}`}>
                {active === r.path && <span className="absolute left-0 top-0 bottom-0 w-0.5 bg-accent" />}
                <span className="truncate min-w-0" style={r.path === project.main ? { fontWeight: 600, color: 'var(--content)' } : undefined}>{dirty.has(r.path) ? '* ' : ''}{base(r.path)}</span>
                <span className="ml-auto shrink-0 flex items-center gap-1.5">
                  {r.path === project.main && <span className="text-[9.5px] font-semibold px-1.5 rounded border border-accent-border text-accent whitespace-nowrap">Root file</span>}
                  {isReadOnly(r.path) && <span className="text-content-faint flex" title="Read-only"><Icons.Lock size={12} /></span>}
                  <button title="More actions" onClick={(e) => { e.stopPropagation(); const b = e.currentTarget.getBoundingClientRect(); setMenu({ path: r.path, x: b.left, y: b.bottom + 2 }); }}
                    aria-label={`More actions for ${base(r.path)}`} className="w-[18px] h-[18px] rounded flex items-center justify-center text-content-faint opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 hover:bg-surface-3 hover:text-content"><Icons.More size={13} /></button>
                </span>
              </div>
            ))}
            {rows.length === 0 && <div className="p-3 text-[12px] text-content-faint">{filter ? 'No files match. Clear the filter to see all files.' : 'No files yet. Use + to add a file or folder.'}</div>}
          </NavigationTree>
          )}
          </>}
        </aside>{workspaceWidth >= 760 && <PaneDivider label="Files and API panel width" value={leftWidth} min={220} max={Math.max(220, Math.min(480, workspaceWidth - 448))} onChange={(left) => setPanes((p) => ({ ...p, left }))} />}</>}

        <main className="relative flex-1 min-w-0 flex flex-col bg-surface">
          {/* The map covers the editor, which stays as it was underneath. */}
          {rail === 'map' && <div className="absolute inset-0 z-20 flex flex-col bg-surface">
            <Boundary resetKey={project.root} fallback={(e) => <div className="p-4 text-[12.5px] text-err select-text">The map hit a problem: {e}.</div>}>
              <ApiMap model={amfModel} outline={outline} rootFile={project.main ?? ''} rootText={mapRoot}
                onOpenAt={(at) => { setRail('api'); revealAt(at); }} onReveal={(f, from) => { setRail('api'); reveal(f, from); }} />
            </Boundary>
          </div>}
          <div role="tablist" aria-label="Open files" className="h-9 shrink-0 flex items-stretch bg-bg border-b border-line overflow-x-auto">
            {tabs.map((p) => (
              <div key={p} role="tab" aria-selected={active === p} tabIndex={active === p ? 0 : -1}
                onKeyDown={(e) => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); show(p); } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); const i = (tabs.indexOf(p) + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length; show(tabs[i]); e.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]')[i]?.focus(); } }}
                onClick={() => show(p)} onAuxClick={(e) => { if (e.button === 1) closeTab(p); }} title={p}
                onContextMenu={(e) => { e.preventDefault(); setTabMenu({ path: p, x: e.clientX, y: e.clientY }); }}
                className={`group relative flex items-center gap-2 pl-3 pr-2 text-[12.5px] border-r border-line-secondary cursor-pointer shrink-0 ${p === active ? 'bg-surface text-content' : 'text-content-faint hover:text-content-secondary'}`}>
                {p === active && <span className="absolute left-0 right-0 top-0 h-0.5 bg-accent" />}
                <span>{base(p)}</span>
                <button onClick={(e) => { e.stopPropagation(); closeTab(p); }} title={dirty.has(p) ? 'Unsaved changes. Close' : K('Close (Ctrl W)')}
                  className="w-4 h-4 rounded flex items-center justify-center text-content-faint hover:bg-surface-3 hover:text-content">
                  {dirty.has(p) ? <span className="w-[7px] h-[7px] rounded-full bg-content-muted group-hover:hidden" /> : null}
                  <span className={dirty.has(p) ? 'hidden group-hover:flex' : 'flex'}><Icons.X size={12} /></span>
                </button>
              </div>
            ))}
          </div>
          <div className="h-7 shrink-0 flex items-center gap-1 px-3 border-b border-line-subtle text-[12px] text-content-faint whitespace-nowrap overflow-hidden">
            <span className="min-w-0 flex items-center gap-1 overflow-hidden">
            {active && <span>{active}</span>}
            {crumb.map((c, i) => (
              <span key={i} className="flex items-center gap-1">
                <Icons.ChevronRight size={11} />
                <button onClick={() => jumpTo(c.from)} className={`px-1 rounded hover:bg-surface-2 hover:text-content ${c.key.startsWith('/') ? 'font-mono text-[11.5px]' : ''} ${i === crumb.length - 1 ? 'text-content-secondary' : ''}`}>
                  {METHODS.includes(c.key) ? <span className="font-mono text-[10px] font-bold uppercase">{c.key}</span> : c.key}
                </button>
              </span>
            ))}
            </span>
            {active && !viewOnly && isExchangeFile(active) && <span className="ml-auto shrink-0 flex items-center gap-1"><Icons.Lock size={11} />Read-only: managed by Exchange</span>}
            {/* Forms or code in front: Design Center's visual editor and its RAML editor, but you can always switch back. */}
            {/* With the forms in front, undo and redo are buttons too: the forms change the document, and it has one history. */}
            {front && <span className={`${active && !viewOnly && isExchangeFile(active) ? 'ml-3' : 'ml-auto'} shrink-0 flex items-center gap-0.5`}>
              {([['Undo', undo, undoDepth], ['Redo', redo, redoDepth]] as const).map(([label, run, depth]) => (
                <button key={label} title={`${label} the last change`} disabled={!view.current || !depth(view.current.state)} onClick={() => view.current && run(view.current)}
                  className="h-5 px-1.5 rounded text-[12px] text-content-secondary hover:bg-surface-2 hover:text-content disabled:text-content-ghost disabled:hover:bg-transparent">{label}</button>
              ))}
            </span>}
            {formable && <span className={`${front ? 'ml-2' : active && !viewOnly && isExchangeFile(active) ? 'ml-3' : 'ml-auto'} shrink-0 flex items-center h-5 p-px rounded-md border border-line bg-bg`}>
              {([[false, 'Code', 'The code in front, the forms in the Inspector'], [true, 'Forms', 'Guide me through it: the forms in front, the code beside them']] as const).map(([on, label, tip]) => (
                <button key={label} title={on && mainWidth < 600 ? 'Edit the forms. Switch to Code to see the specification.' : tip} aria-pressed={guided === on} onClick={() => setGuided(on)}
                  className={`h-full px-2.5 rounded-[5px] text-[12px] ${guided === on ? 'bg-surface-3 text-content font-semibold' : 'text-content-faint hover:text-content-secondary'}`}>{label}</button>
              ))}
            </span>}
          </div>
          {viewOnly && <div className="shrink-0 flex items-center gap-2 px-3 py-1.5 border-b border-[color-mix(in_oklch,var(--warn)_40%,transparent)] bg-[color-mix(in_oklch,var(--warn)_10%,transparent)] text-[12px]">
            <Icons.Lock size={13} /><span><b>View only.</b> Your Design Center role on this project lets you look, not edit. Ask an owner for Editor access to change it.</span></div>}
          <div className="flex-1 min-h-0 flex">
            {front && <div className="flex-1 min-w-0 flex flex-col bg-surface"><div className="flex-1 min-h-0 flex flex-col w-full max-w-[760px] mx-auto">{inspector}</div></div>}
            {front && mainWidth >= 600 && <PaneDivider label="Code preview width (percent)" value={panes.code} min={25} max={60} reverse scale={100 / Math.max(1, mainWidth)} onChange={(code) => setPanes((p) => ({ ...p, code }))} />}
            <div ref={host} className={`min-h-0 min-w-0 select-text ${front ? 'shrink-0 border-l border-line' : 'flex-1'}`} style={{ display: active && (!front || mainWidth >= 600) ? 'block' : 'none', width: front ? `${panes.code}%` : undefined }} />
          </div>
          {active === project.main && shelf && !front && (
            <Shelf ctx={shelf} open={shelfOpen} setOpen={setShelfOpen} onPick={shelfInsert}
              types={(outline?.types ?? []).map((t) => (t.alias ? `${t.alias}.${t.name}` : t.name))} traits={(outline?.traits ?? []).map((t) => (t.alias ? `${t.alias}.${t.name}` : t.name))} />
          )}
          {checkable && <ProblemsPanel problems={problems} open={problemsOpen} setOpen={setProblemsOpen} engine={engine} onGo={goToProblem}
            gov={gov} onGovRun={() => runGovernance()} onGovGo={(f) => f.file && f.r && revealAt({ file: f.file, r: f.r })}
            onAddRuleset={() => setRail('deps')} />}
          {publishing != null && <PublishDialog root={project.root} main={project.main} paths={listPaths} model={amfModel} version={publishing || undefined}
            unsaved={dirty.size} saveAll={async () => { await syncRef.current?.saveAll(); }} check={checkNow}
            errors={problems.filter((x) => x.severity === 'error').length}
            onClose={() => setPublishing(null)} onShowErrors={() => { setPublishing(null); setProblemsOpen(true); }}
            onDone={async (text) => { setPublishing(null); await syncRef.current?.reload(); setPublished((n) => n + 1); setNotice({ text, err: false, ok: true }); }} />}
          {!active && <div className="flex-1 flex items-center justify-center p-6 text-content-faint text-[12.5px]">{project.main ? <span className="flex items-center gap-2"><Spinner />Opening…</span> : 'Open a specification from Files, then choose Set as root file from its menu.'}</div>}
          {(notice || questions.length > 0) && <div className="fixed bottom-10 right-4 z-50 flex flex-col items-end gap-2">
            {questions.map((q) => {
              const done = () => setQuestions((l) => l.filter((x) => x !== q));
              return <Toast key={q.text} {...q} actions={q.actions!.map(([label, run]) => [label, () => { done(); run(); }] as [string, () => void])} onClose={done} />;
            })}
            {notice && <Toast key={notice.text} {...notice} onClose={() => setPlain(null)} />}
          </div>}
        </main>
        {rightVisible && (rpanel === 'docs' || !front) && workspaceWidth >= 760 && <PaneDivider label={rpanel === 'docs' ? 'Documentation panel width' : 'Inspector panel width'} value={rightWidth} min={260} max={Math.max(260, Math.min(700, workspaceWidth - 448 - (navOpen && rail !== 'map' ? leftWidth : 0)))} reverse onChange={(right) => setPanes((p) => ({ ...p, right }))} />}
        {rightVisible && rpanel === 'docs' && (
          <aside aria-label="Documentation panel" style={{ width: rightWidth }} className={`shrink-0 bg-surface border-l border-line flex flex-col min-h-0 ${workspaceWidth < 760 ? 'absolute right-[52px] inset-y-0 z-30 shadow-[var(--shadow)]' : ''}`}>
            <div className="h-9 shrink-0 flex items-center gap-2 px-3.5 border-b border-line-subtle text-[12.5px] font-semibold">Documentation<span className="ml-auto flex items-center gap-1 text-[11px] font-normal text-content-faint"><Icons.Play size={8} />Try it calls a local mock</span></div>
            <Boundary resetKey={project.root} fallback={(e) => <div className="p-4 text-[12.5px] text-err select-text">The documentation hit a problem: {e}.</div>}>
              <DocsPanel model={amfModel} resolve={async () => (await amf('resolvedModel', {})).model} onOpenAt={revealAt} startMock={async () => ({ port: (await amf('mock', { on: true })).port })} />
            </Boundary>
          </aside>
        )}
        {rightVisible && rpanel === 'insp' && !front && (
          <aside aria-label="Inspector panel" style={{ width: rightWidth }} className={`shrink-0 bg-surface border-l border-line flex flex-col min-h-0 ${workspaceWidth < 760 ? 'absolute right-[52px] inset-y-0 z-30 shadow-[var(--shadow)]' : ''}`}>
            <div className="h-9 shrink-0 flex items-center px-3.5 border-b border-line-subtle text-[12.5px] font-semibold">Inspector</div>
            {inspector}
          </aside>
        )}
        <nav aria-label="Editor panels" className="w-[52px] shrink-0 bg-rail border-l border-line flex flex-col items-center py-2">
          {([['insp', K('Inspector (Ctrl Alt B)'), 'Inspect', <Icons.Target size={17} />], ['docs', 'Documentation, and Try it against a local mock', 'Docs', <Icons.Book size={17} />]] as const).map(([id, title, word, icon]) => {
            // With the forms in front, the Inspector is the middle panel: its button puts the code back in front.
            const on = id === 'insp' && front ? true : rightVisible && rpanel === id;
            return (
              <button key={id} title={id === 'insp' && front ? 'Inspector (in front): put the code back in front' : title} aria-label={title} aria-pressed={on}
                onClick={() => { if (id === 'insp' && front) { setGuided(false); setRpanel('insp'); setInspOpen(true); } else if (on) setInspOpen(false); else { if (workspaceWidth < leftWidth + 648) setNavOpen(false); setRpanel(id); setInspOpen(true); } }}
                className={`relative w-11 h-[42px] my-0.5 rounded-md flex flex-col items-center justify-center gap-0.5 ${on ? 'bg-surface-2 text-content' : 'text-content-faint hover:text-content-secondary'}`}>
                {on && <span className="absolute -right-1 top-2 bottom-2 w-0.5 bg-accent rounded-sm" />}
                {icon}<span className="text-[9px] leading-none">{word}</span>
              </button>
            );
          })}
        </nav>
      </div>
      {tabMenu && (
        <div className="fixed inset-0 z-40" onMouseDown={() => setTabMenu(null)} onContextMenu={(e) => { e.preventDefault(); setTabMenu(null); }}>
          <div className="fixed min-w-[190px] p-1 rounded-lg bg-surface-2 border border-line shadow-[var(--shadow)]" style={{ left: Math.min(tabMenu.x, window.innerWidth - 210), top: tabMenu.y }} onMouseDown={(e) => e.stopPropagation()}>
            {([
              ['Close', K('Ctrl W'), () => closeTab(tabMenu.path)],
              ['Close others', '', tabs.length > 1 ? () => closeTabs(tabs.filter((t) => t !== tabMenu.path)) : null],
              ['Close saved', '', tabs.some((t) => !dirty.has(t)) ? () => closeTabs(tabs.filter((t) => !dirty.has(t))) : null],
              ['Close all', '', () => closeTabs(tabs)],
              null,
              ['Copy path', '', () => navigator.clipboard.writeText(tabMenu.path)],
              ['Reveal in Files', '', () => { setRail('files'); setOpenDirs((o) => { const n = new Set(o); const parts = tabMenu.path.split('/'); for (let i = 1; i < parts.length; i++) n.add(parts.slice(0, i).join('/')); return n; }); }],
            ] as ([string, string, (() => void) | null] | null)[]).map((it, i) => it === null ? <div key={i} className="my-1 border-t border-line-subtle" /> : (
              <button key={it[0]} disabled={!it[2]} onClick={() => { setTabMenu(null); it[2]?.(); }}
                className="w-full h-7 px-2 rounded flex items-center text-left text-[12.5px] text-content-secondary hover:bg-surface-3 hover:text-content disabled:text-content-ghost disabled:hover:bg-transparent">
                {it[0]}<span className="ml-auto text-[11px] text-content-faint">{it[1]}</span></button>
            ))}
          </div>
        </div>
      )}
      {menu && (
        <div className="fixed inset-0 z-40" onMouseDown={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }}>
          <div className="fixed min-w-[190px] p-1 rounded-lg bg-surface-2 border border-line shadow-[var(--shadow)]" style={{ left: Math.min(menu.x, window.innerWidth - 210), top: Math.min(menu.y, window.innerHeight - 200) }} onMouseDown={(e) => e.stopPropagation()}>
            {fileMenuItems(menu.path).map(([label, run]) => (
              <button key={label} disabled={!run} onClick={() => { setMenu(null); run?.(); }}
                className="w-full h-7 px-2 rounded text-left text-[12.5px] text-content-secondary hover:bg-surface-3 hover:text-content disabled:text-content-ghost disabled:hover:bg-transparent">{label}</button>
            ))}
          </div>
        </div>
      )}
      {dialog}
      <footer className="h-[26px] shrink-0 flex items-center gap-3.5 px-3 bg-rail border-t border-line font-mono text-[11px] text-content-faint">
        <span className="text-content-secondary">{active ? base(active) : project.name}</span>
        {active && <span>{cursor.line}:{cursor.col}</span>}
        {active && active === project.main && <span>Root file</span>}
        <span className="flex-1" />
        {/* As Design Center's status bar: the file's language, and the kind of project. */}
        {active && doc?.path === active && <span>{(() => {
          const t = doc.text, f = /^(\uFEFF)?#%RAML (\d\.\d)[ \t]*(\w*)/.exec(t);
          if (f) return f[3] ? `RAML ${f[2]} ${f[3]}` : `RAML ${f[2]}`;
          const o = /^\s*["']?(openapi|swagger)["']?\s*:\s*["']?(\d(\.\d)?)/m.exec(t);
          if (o) return `OAS ${o[2].startsWith('2') ? '2.0' : o[2]}`;
          const a = /^\s*["']?asyncapi["']?\s*:\s*["']?(\d\.\d)/m.exec(t);
          if (a) return `AsyncAPI ${a[1]}`;
          return /\.json$/i.test(active) ? 'JSON' : /\.ya?ml$/i.test(active) ? 'YAML' : /\.md$/i.test(active) ? 'Markdown' : 'Text';
        })()}</span>}
        {project.main && <span>{/^(\uFEFF)?#%RAML 1\.0 \w/.test(textOf(project.main) ?? '') ? 'API fragment' : 'API specification'}</span>}
        <span>{project.files.length} files</span>
      </footer>
    </>
  );
}

// A bug in a form shows up in the Inspector, not as a blank window; moving the cursor tries again.
// Used twice: around the Inspector (a form bug leaves the editor working) and around the whole project
// view (a bug anywhere shows a message and a way back, never a blank window; unsaved text is in the
// recovery journal).
class Boundary extends Component<{ children: ReactNode; resetKey: string; fallback: (error: string) => ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) { return { error: e instanceof Error ? e.message : String(e) }; }
  componentDidUpdate(prev: { resetKey: string }) { if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null }); }
  render() { return this.state.error ? this.props.fallback(this.state.error) : this.props.children; }
}

// AsyncAPI's publish and subscribe, shortened to fit the method column.
const METHOD_LABEL: Record<string, string> = { publish: 'PUB', subscribe: 'SUB' };
const METHOD_STYLE: Record<string, string> = {
  publish: 'text-[var(--ok)] bg-[color-mix(in_oklch,var(--ok)_14%,transparent)]', subscribe: 'text-cyan bg-cyan-tint',
  get: 'text-cyan bg-cyan-tint', post: 'text-[var(--ok)] bg-[color-mix(in_oklch,var(--ok)_14%,transparent)]', put: 'text-warn bg-warn-tint',
  patch: 'text-violet bg-violet-tint', delete: 'text-err bg-err-tint', head: 'text-content-muted bg-surface-3', options: 'text-content-muted bg-surface-3',
};
function MethodBadge({ m }: { m: string }) {
  return <span className={`font-mono text-[9.5px] font-bold w-[38px] h-4 rounded-[3px] shrink-0 inline-flex items-center justify-center ${METHOD_STYLE[m] ?? ''}`}>{METHOD_LABEL[m] ?? m.toUpperCase()}</span>;
}

const ApiTree = memo(function ApiTree({ outline, rootFile, filter, selId, closed, setClosed, noRoot, onPick, onAdd }: {
  outline: Outline | null; rootFile: string; filter: string; selId: string | null; closed: Set<string>; setClosed: (s: Set<string>) => void; noRoot: boolean;
  onPick: (file: string, from: number, id: string) => void;
  // Design Center's + on each section: adds one to the root file and opens its form. Null when the root can't take it.
  onAdd: ((sec: string) => void) | null;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  if (!outline) return <div className="p-3 text-[12px] text-content-faint">{noRoot ? 'Open a specification from Files, then choose Set as root file from its menu to see the API here.' : 'Reading the API…'}</div>;
  const q = filter.trim().toLowerCase();
  const match = (s: string) => !q || s.toLowerCase().includes(q);
  const resMatch = (r: Resource): boolean => match(r.path) || r.methods.some((m) => match(m.m + ' ' + m.name)) || r.children.some(resMatch);
  const row = (id: string, depth: number, inner: ReactNode, onClick: () => void, tail?: ReactNode, expanded?: boolean) => (
    <div key={id} role="treeitem" tabIndex={-1} aria-level={id === 'root' ? 1 : depth + 2} aria-selected={selId === id} aria-expanded={expanded} onClick={onClick} style={{ paddingLeft: 8 + depth * 14 }}
      className={`relative flex items-center gap-1.5 h-6 pr-2 text-[12.5px] whitespace-nowrap cursor-pointer ${selId === id ? 'bg-accent-dim text-content' : 'text-content-secondary hover:bg-[var(--hover-overlay)]'}`}>
      {selId === id && <span className="absolute left-0 top-0 bottom-0 w-0.5 bg-accent" />}
      {inner}
      {tail && <span className="ml-auto flex items-center gap-1">{tail}</span>}
    </div>
  );
  const sec = (name: string, count: ReactNode, body: ReactNode[], add?: string) => {
    const isClosed = closed.has(name) && !q;
    return (
      <div key={name}>
        <div role="treeitem" tabIndex={-1} aria-label={name} aria-level={1} aria-expanded={!isClosed} onClick={() => { const n = new Set(closed); n.has(name) ? n.delete(name) : n.add(name); setClosed(n); }}
          className="group/sec flex items-center gap-1 h-[28px] mt-2 pl-1.5 pr-1.5 text-[11px] font-semibold uppercase tracking-[0.4px] text-content-muted cursor-pointer hover:text-content">
          {isClosed ? <Icons.ChevronRight size={11} /> : <Icons.ChevronDown size={11} />}{name}
          <span className="ml-auto normal-case tracking-normal font-medium text-[11px] text-content-ghost">{count}</span>
          {add && onAdd && <button title={add} onClick={(e) => { e.stopPropagation(); if (isClosed) { const n = new Set(closed); n.delete(name); setClosed(n); } onAdd(name); }}
            className="w-5 h-5 rounded flex items-center justify-center text-content-faint hover:bg-surface-3 hover:text-content"><Icons.Plus size={12} /></button>}
        </div>
        {!isClosed && body}
      </div>
    );
  };
  const resRows: ReactNode[] = [];
  const walk = (r: Resource, depth: number) => {
    if (!resMatch(r)) return;
    const open = !collapsed.has(r.id) || !!q;
    resRows.push(row(r.id, depth, <>
      <button type="button" tabIndex={-1} data-tree-toggle aria-label={`${open ? 'Collapse' : 'Expand'} ${r.path}`} className="w-3.5 flex justify-center text-content-ghost" onClick={(e) => { e.stopPropagation(); const n = new Set(collapsed); n.has(r.id) ? n.delete(r.id) : n.add(r.id); setCollapsed(n); }}>
        {open ? <Icons.ChevronDown size={11} /> : <Icons.ChevronRight size={11} />}
      </button>
      <span className="font-mono text-[12px] text-content truncate">{r.key}</span>
    </>, () => onPick(rootFile, r.from, r.id), undefined, open));
    if (!open) return;
    r.methods.forEach((m) => { if (match(r.path) || match(m.m + ' ' + m.name)) resRows.push(row(m.id, depth + 1, <><span className="w-3.5" /><MethodBadge m={m.m} /><span className="text-[11.5px] text-content-faint truncate">{m.name}</span></>, () => onPick(rootFile, m.from, m.id))); });
    r.children.forEach((c) => walk(c, depth + 1));
  };
  outline.resources.forEach((r) => walk(r, 0));
  const all: Resource[] = []; const flat = (r: Resource) => { all.push(r); r.children.forEach(flat); }; outline.resources.forEach(flat);
  const nMethods = all.reduce((a, r) => a + r.methods.length, 0);
  const declRows = (list: Decl[], letter: string, color: string) => list.filter((d) => match((d.alias ? d.alias + '.' : '') + d.name)).map((d) =>
    row(d.id, 0, <><span className="w-3.5" /><span className={`font-mono text-[9.5px] font-bold w-4 h-4 rounded-[3px] inline-flex items-center justify-center ${color}`}>{letter}</span><span className="truncate">{d.name}</span></>,
      () => onPick(d.file, d.from, d.id), d.alias ? <span className="text-[11px] text-content-ghost">{d.alias}</span> : null));
  const oas = !/\.raml$/i.test(rootFile), async = !!outline.messages;
  return (
    <NavigationTree label="API structure" className="flex-1 overflow-auto pb-3">
      {/* OAS uses its own words: paths and schemas, and has no traits, resource types or libraries. */}
      {/* Design Center's API Summary: the API's own form (title, version, base URI, protocols, docs). */}
      {!q && <div className="mt-1.5">{row('root', 0, <><span className="w-3.5" /><span className="text-content-faint flex"><Icons.ApiSpec size={13} /></span><span className="font-medium">API Summary</span></>, () => onPick(rootFile, 0, 'root'))}</div>}
      {sec(async ? 'Channels' : oas ? 'Paths' : 'Resources', `${all.length} · ${nMethods} ${oas ? 'operations' : 'methods'}`, resRows, async ? 'Add a channel' : oas ? 'Add a path' : 'Add a resource')}
      {async && sec('Messages', outline.messages!.length, declRows(outline.messages!, 'M', 'text-cyan bg-cyan-tint'), 'Add a message')}
      {sec(oas ? 'Schemas' : 'Types', outline.types.length, declRows(outline.types, oas ? 'S' : 'T', 'text-[var(--syn-number)] bg-[color-mix(in_oklch,var(--syn-number)_16%,transparent)]'), oas ? 'Add a schema' : 'Add a data type')}
      {!oas && sec('Traits', outline.traits.length, declRows(outline.traits, 'Tr', 'text-violet bg-violet-tint'), 'Add a trait')}
      {!oas && sec('Resource types', outline.resourceTypes.length, declRows(outline.resourceTypes, 'RT', 'text-cyan bg-cyan-tint'), 'Add a resource type')}
      {sec('Security schemes', outline.securitySchemes.length, declRows(outline.securitySchemes, 'S', 'text-warn bg-warn-tint'), 'Add a security scheme')}
      {!oas && sec('Libraries', outline.libraries.length, outline.libraries.filter((l) => match(l.alias)).map((l) =>
        row('lib:' + l.alias, 0, <><span className="w-3.5" /><span className="font-mono text-[9.5px] font-bold w-4 h-4 rounded-[3px] inline-flex items-center justify-center text-accent bg-accent-dim">L</span><span className="truncate">{l.alias}</span></>,
          () => onPick(l.path, 0, 'lib:' + l.alias), l.path.startsWith('exchange_modules/') ? <span className="text-[9.5px] font-semibold px-1 rounded border border-cyan-border text-cyan">Exchange</span> : null)))}
    </NavigationTree>
  );
});

const SHELF_BAR: Record<string, string> = {
  Methods: 'var(--content-muted)', Docs: 'var(--cyan)', 'Types and Traits': 'var(--violet)', Security: 'var(--err)', Parameters: 'var(--cyan)', Body: 'var(--ok)',
  Responses: 'var(--warn)', Success: 'var(--ok)', 'Client errors': 'var(--warn)', 'Server errors': 'var(--err)', 'Media types': 'var(--cyan)',
  'Types and Examples': 'var(--violet)', Root: 'var(--warn)', Declarations: 'var(--violet)', Template: 'var(--content-muted)', Others: 'var(--content-faint)', Protocols: 'var(--content-muted)', Headers: 'var(--cyan)', Traits: 'var(--violet)',
};
// Design Center's shelf: what can go at the cursor, one click to insert.
function Shelf({ ctx, open, setOpen, onPick, types, traits }: {
  ctx: ShelfCtx; open: boolean; setOpen: (b: boolean) => void; onPick: (item: string) => void; types: string[]; traits: string[];
}) {
  let cols: { title: string; items: string[] }[] = [];
  if (ctx.kind === 'keys') cols = ctx.cols;
  else if (ctx.kind === 'type') {
    const groups = new Map<string, string[]>();
    types.forEach((t) => { const g = t.includes('.') ? t.split('.')[0] : 'This file'; groups.set(g, [...(groups.get(g) ?? []), t]); });
    cols = [...[...groups].map(([title, items]) => ({ title, items })), { title: 'Built-in', items: BUILTIN_TYPES.slice(0, 10) }];
  } else if (ctx.kind === 'is') cols = [{ title: 'Traits', items: traits }];
  // What's already there is highlighted: the current type, or the traits already applied.
  const current = ctx.kind === 'type' ? [ctx.value.replace(/\[\]$/, '')] : ctx.kind === 'is' ? ctx.value.replace(/[[\]]/g, '').split(',').map((s) => s.trim()) : [];
  const available = cols.some((c) => c.items.length > 0);
  return (
    <section aria-label="Contextual suggestions" className="shrink-0 flex flex-col bg-bg border-t border-line-subtle" style={{ height: open && available ? 136 : 28 }}>
      <div className="h-[26px] shrink-0 flex items-center gap-2 pl-3.5 pr-2 text-[11px] text-content-faint">
        <span>Shelf</span><span className="font-mono text-content-muted truncate">{ctx.label}</span>
        <span className="flex-1" />{!available && <span className="truncate">No suggestions here</span>}
        <button aria-label={open ? 'Hide the shelf' : 'Show the shelf'} aria-expanded={open && available} disabled={!available} onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen(!open)} title={available ? open ? 'Hide the shelf' : 'Show the shelf' : 'Select a resource, method, type or response for suggestions'}
          className="w-[22px] h-[22px] rounded flex items-center justify-center hover:bg-surface-2 hover:text-content">
          {open ? <Icons.ChevronDown size={12} /> : <span className="rotate-180 flex"><Icons.ChevronDown size={12} /></span>}
        </button>
      </div>
      {open && available && (
        <div className="flex-1 overflow-auto flex gap-6 px-3.5 pb-2.5 items-start">
          {cols.map((c) => (
            // Columns never shrink below their longest name, so long type names can't run into the next column.
            <div key={c.title} className="min-w-[96px] shrink-0">
              <div className="text-[11.5px] font-semibold text-content-secondary mb-1">{c.title}</div>
              {c.items.map((it) => (
                <button key={it} onMouseDown={(e) => e.preventDefault()} onClick={() => onPick(it)} title={it}
                  style={{ borderLeftColor: SHELF_BAR[c.title] ?? 'var(--syn-number)' }}
                  className={`block text-left h-[22px] px-2 mb-px font-mono text-[12px] border-l-2 rounded-r hover:bg-surface-2 hover:text-content whitespace-nowrap ${current.includes(it) ? 'bg-accent-dim text-content' : 'text-content-secondary'}`}>
                  {/* Under a library's own column the alias is already the heading: show Name, insert alias.Name. */}
                  {it.startsWith(c.title + '.') ? it.slice(c.title.length + 1) : it}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

type Problem = { severity: 'error' | 'warning' | 'info'; message: string; file: string; line: number; col: number; endLine: number; endCol: number; phase: string; code: string };

// Design Center's Project Errors: a bar with counts that opens into the list. Click a row to go there.
function ProblemsPanel({ problems, open, setOpen, engine, onGo, gov, onGovRun, onGovGo, onAddRuleset }: {
  problems: Problem[]; open: boolean; setOpen: (b: boolean) => void; engine: { state: string; detail: string; ms?: string }; onGo: (p: Problem) => void;
  gov: { state: string; progress?: number; detail?: string; seconds?: number; rulesets?: number; results: Finding[] };
  onGovRun: () => void; onGovGo: (f: Finding) => void; onAddRuleset: () => void;
}) {
  const [tab, setTab] = useState<'problems' | 'gov'>('problems');
  const [levels, setLevels] = useState({ violation: true, warning: true, info: true });
  const nE = problems.filter((p) => p.severity === 'error').length, nW = problems.length - nE;
  const files = [...new Set(problems.map((p) => p.file))];
  const counts = (
    <span className="flex items-center gap-2 text-[12px]">
      <span className={`flex items-center gap-1 ${nE ? 'text-err' : 'text-content-faint'}`}><span className="w-2 h-2 rounded-full bg-current" />{nE}</span>
      <span className={`flex items-center gap-1 ${nW ? 'text-warn' : 'text-content-faint'}`}><span className="w-2 h-2 rotate-45 bg-current" />{nW}</span>
    </span>
  );
  return (
    <section className="shrink-0 flex flex-col bg-surface border-t border-line" style={{ height: open ? 190 : 28 }}>
      <div className="h-7 shrink-0 flex items-center gap-3 px-3 border-b border-line-subtle">
        <button onClick={() => { setTab('problems'); setOpen(tab === 'problems' ? !open : true); }} className={`flex items-center gap-2.5 text-[12px] font-semibold hover:text-content ${tab === 'problems' ? 'text-content' : 'text-content-faint'}`}>
          Project errors {counts}
        </button>
        <button onClick={() => { setTab('gov'); setOpen(tab === 'gov' ? !open : true); }} className={`flex items-center gap-1.5 text-[12px] font-semibold hover:text-content ${tab === 'gov' ? 'text-content' : 'text-content-faint'}`}>
          Governance
          {gov.state === 'running' ? <span className="w-2.5 h-2.5 rounded-full border-2 border-accent border-t-transparent animate-spin" />
            : gov.state === 'done' ? <span className={`text-[11px] font-normal ${gov.results.some((f) => f.level === 'violation') ? 'text-err' : 'text-content-faint'}`}>{gov.results.length}</span> : null}
        </button>
        <span className="flex-1" />
        <span className="text-[11px] text-content-faint flex items-center gap-1.5">
          {engine.state === 'checking' && <span className="w-2.5 h-2.5 rounded-full border-2 border-warn border-t-transparent animate-spin" />}
          {engine.state === 'checking' ? 'Checking' : engine.state === 'ready' ? (engine.ms ?? '') : engine.state === 'starting' ? 'Starting the checker' : ''}
        </span>
        <button onClick={() => setOpen(!open)} title={open ? K('Hide (Ctrl J)') : K('Show (Ctrl J)')} className="w-[22px] h-[22px] rounded flex items-center justify-center text-content-faint hover:bg-surface-2 hover:text-content">
          {open ? <Icons.ChevronDown size={12} /> : <span className="rotate-180 flex"><Icons.ChevronDown size={12} /></span>}
        </button>
      </div>
      {open && tab === 'gov' && (() => {
        const shown = gov.results.filter((f) => levels[f.level]);
        const files = [...new Set(shown.map((f) => f.file ?? ''))];
        const n = (l: string) => gov.results.filter((f) => f.level === l).length;
        let left = 600;
        return (
          <div className="flex-1 min-h-0 flex flex-col">
            <div className="h-8 shrink-0 flex items-center gap-2 px-3 text-[12px] text-content-faint border-b border-line-subtle">
              <button disabled={gov.state === 'running' || gov.state === 'none'} onClick={onGovRun} className="h-[22px] px-2.5 rounded-md border border-line bg-surface-2 text-content-secondary hover:text-content disabled:opacity-50">Validate</button>
              {gov.state === 'done' && (['violation', 'warning', 'info'] as const).map((l) => (
                <button key={l} onClick={() => setLevels({ ...levels, [l]: !levels[l] })} className={`h-[22px] px-2 rounded-md border ${levels[l] ? 'border-line bg-surface-2 text-content-secondary' : 'border-transparent opacity-50'}`}>
                  {n(l)} {l === 'violation' ? 'violations' : l === 'warning' ? 'warnings' : 'info'}</button>
              ))}
              <span className="flex-1" />
              <span>{gov.state === 'running' ? `Validating${gov.progress ? ` ${Math.round(gov.progress * 100)}%` : ''}…` : gov.state === 'done' ? `${gov.rulesets} ${gov.rulesets === 1 ? 'ruleset' : 'rulesets'} in ${gov.seconds} s` : ''}</span>
            </div>
            <div className="flex-1 overflow-auto py-1 select-text">
              {gov.state === 'none' && <div className="px-3 py-3 text-[12.5px] text-content-faint">No rulesets yet. <button className="underline hover:text-content" onClick={onAddRuleset}>Add one under Dependencies</button> to check this API against your organization's rules.</div>}
              {gov.state === 'idle' && <div className="px-3 py-3 text-[12.5px] text-content-faint">Press Validate to check the API against its rulesets.</div>}
              {gov.state === 'failed' && <div className="px-3 py-3 text-[12.5px] text-err">Governance couldn't run: {gov.detail}</div>}
              {gov.state === 'done' && gov.results.length === 0 && <div className="px-3 py-3 text-[12.5px] text-content-faint">The API meets every rule in its rulesets.</div>}
              {files.map((file) => {
                const rows = shown.filter((f) => (f.file ?? '') === file).sort((a, b) => (a.r?.[0] ?? 0) - (b.r?.[0] ?? 0));
                if (left <= 0) return null;
                const take = rows.slice(0, left); left -= take.length;
                return (
                  <div key={file}>
                    <div className="h-6 flex items-center px-3 text-[12px] font-medium text-content-secondary">{file ? base(file) : 'The API'} <span className="ml-2 text-[11px] font-normal text-content-faint">{file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : ''}</span></div>
                    {take.map((f, i) => (
                      <div key={i} onClick={() => onGovGo(f)} className="group/p flex items-center gap-2 min-h-[26px] pl-7 pr-3 text-[12.5px] cursor-pointer hover:bg-[var(--hover-overlay)]">
                        <span className={`w-2 h-2 shrink-0 ${f.level === 'violation' ? 'rounded-full bg-err' : f.level === 'warning' ? 'rotate-45 bg-warn' : 'rounded-full bg-content-faint'}`} />
                        <span className="text-content">{f.message}</span>
                        <span className="text-[11px] text-content-faint whitespace-nowrap" title={f.ruleset}>{f.rule}</span>
                        <button title="Copy" onClick={(e) => { e.stopPropagation(); navigator.clipboard.writeText(`${f.file ?? ''}:${f.r?.[0] ?? ''} ${f.level}: ${f.message} (${f.rule}, ${f.ruleset})`); }}
                          className="ml-auto opacity-0 group-hover/p:opacity-100 w-5 h-5 rounded flex items-center justify-center text-content-faint hover:bg-surface-3 hover:text-content"><Icons.Copy size={12} /></button>
                        <span className="font-mono text-[11px] text-content-faint whitespace-nowrap">{f.r ? f.r[0] : ''}</span>
                      </div>
                    ))}
                  </div>
                );
              })}
              {left <= 0 && <div className="px-3 py-2 text-[11.5px] text-content-faint">Showing the first 600. Turn a severity off above to see the rest.</div>}
            </div>
          </div>
        );
      })()}
      {open && tab === 'problems' && (
        <div className="flex-1 overflow-auto py-1 select-text">
          {(engine.state === 'failed' || engine.state === 'stopped') && (
            <div className="mx-3 my-1.5 p-2.5 rounded-md border border-err-border bg-err-tint text-[12px]">
              <div className="font-semibold text-err">The checker isn't running, so errors aren't up to date. Editing still works.</div>
              {engine.detail && <pre className="mt-1.5 text-[11px] text-content-secondary whitespace-pre-wrap max-h-24 overflow-auto">{engine.detail}</pre>}
            </div>
          )}
          {problems.length === 0 && engine.state !== 'failed' && <div className="px-3 py-3 text-[12.5px] text-content-faint">No errors to show.</div>}
          {files.map((f) => (
            <div key={f}>
              <div className="h-6 flex items-center px-3 text-[12px] font-medium text-content-secondary">{base(f)} <span className="ml-2 text-[11px] font-normal text-content-faint">{f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : ''}</span></div>
              {problems.filter((p) => p.file === f).map((p, i) => (
                <div key={i} onClick={() => onGo(p)} className="group/p flex items-center gap-2 min-h-[26px] pl-7 pr-3 text-[12.5px] cursor-pointer hover:bg-[var(--hover-overlay)]">
                  <span className={`w-2 h-2 shrink-0 ${p.severity === 'error' ? 'rounded-full bg-err' : 'rotate-45 bg-warn'}`} />
                  <span className="text-content select-text" title={p.message.length > 280 ? p.message.slice(0, 1200) : undefined}>{short(p.message)}</span>
                  <button title="Copy the error" onClick={(e) => { e.stopPropagation(); navigator.clipboard.writeText(`${p.file}:${p.line}:${p.col + 1} ${p.severity}: ${p.message}`); }}
                    className="ml-auto opacity-0 group-hover/p:opacity-100 w-5 h-5 rounded flex items-center justify-center text-content-faint hover:bg-surface-3 hover:text-content"><Icons.Copy size={12} /></button>
                  <span className="font-mono text-[11px] text-content-faint whitespace-nowrap">{p.line}:{p.col + 1}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ---------- Small dialogs: one look for all of them ----------
export function Modal({ title, sub, children, footer, onCancel, width = 460 }: { title: string; sub?: ReactNode; children: ReactNode; footer: ReactNode; onCancel: () => void; width?: number }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const cancel = useRef(onCancel); cancel.current = onCancel;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = ref.current!;
    dialog.showModal();
    (dialog.querySelector<HTMLElement>('input:not([type="hidden"]), textarea, select') ?? dialog.querySelector<HTMLElement>('[role="combobox"]'))?.focus();
    return () => { dialog.close(); if (previous?.isConnected) previous.focus(); };
  }, []);
  return createPortal(
    <dialog ref={ref} aria-labelledby={titleId} aria-modal="true" className="ads-dialog m-auto p-0 rounded-[10px] bg-surface border border-line shadow-[var(--shadow)] overflow-visible" style={{ width }}
      onCancel={(e) => { e.preventDefault(); cancel.current(); }}
      onKeyDown={(e) => {
        if (e.key !== 'Tab') return;
        const controls = [...e.currentTarget.querySelectorAll<HTMLElement>('button, a[href], input, textarea, select, [tabindex]')].filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0);
        const first = controls[0], last = controls[controls.length - 1];
        if (!first) { e.preventDefault(); e.currentTarget.focus(); }
        else if (e.shiftKey && (document.activeElement === first || document.activeElement === e.currentTarget)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }}
      onMouseDown={(e) => { if (e.target !== e.currentTarget) return; const r = e.currentTarget.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) cancel.current(); }}>
      <div className="max-h-[calc(100dvh-32px)] flex flex-col overflow-hidden rounded-[9px]">
        <div className="shrink-0 flex items-start gap-2.5 px-4 pt-3.5 pb-3 border-b border-line bg-surface-2">
          <div className="flex-1"><h2 id={titleId} className="m-0 text-[14px] font-semibold">{title}</h2>{sub && <div className="mt-0.5 text-[12px] text-content-muted">{sub}</div>}</div>
          <button type="button" aria-label={`Close ${title}`} onClick={onCancel} className="w-[26px] h-[26px] rounded flex items-center justify-center text-content-faint hover:bg-surface-3 hover:text-content"><Icons.X size={13} /></button>
        </div>
        <div className="min-h-0 overflow-auto p-4">{children}</div>
        <div className="shrink-0 flex flex-wrap items-center justify-end gap-2 px-4 py-2.5 border-t border-line bg-surface-2">{footer}</div>
      </div>
    </dialog>, document.body,
  );
}
// The one spinner: anything waiting on Anypoint, AMF or the disk shows it beside its text.
export const Spinner = ({ size = 12 }: { size?: number }) => <span style={{ width: size, height: size }} className="inline-block shrink-0 rounded-full border-2 border-accent border-t-transparent animate-spin" />;
export const btn = 'h-[28px] px-3 rounded-md text-[12.5px] font-medium border border-line bg-surface-2 text-content-secondary hover:text-content hover:border-content-ghost disabled:opacity-45 disabled:cursor-not-allowed';
export const btnPrimary = 'h-[28px] px-3 rounded-md text-[12.5px] font-semibold bg-accent text-accent-ink hover:bg-accent-hover disabled:opacity-45 disabled:cursor-not-allowed';
const inputCls = 'w-full h-[30px] px-2.5 rounded-md border border-line bg-surface-input text-content outline-none text-[12.5px] focus:border-accent';

function RefsDialog({ name, refs, onClose, onGo }: { name: string; refs: { file: string; from: number; line: number; text: string; decl?: boolean }[]; onClose: () => void; onGo: (r: { file: string; from: number }) => void }) {
  const [i, setI] = useState(0);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'ArrowDown') { e.preventDefault(); setI((x) => Math.min(x + 1, refs.length - 1)); } else if (e.key === 'ArrowUp') { e.preventDefault(); setI((x) => Math.max(x - 1, 0)); } else if (e.key === 'Enter') onGo(refs[i]); };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  });
  return (
    <Modal title={`References to ${name}`} sub={`${refs.length - 1} ${refs.length === 2 ? 'use' : 'uses'}`} onCancel={onClose} width={640} footer={<button className={btn} onClick={onClose}>Close</button>}>
      <div className="max-h-[360px] overflow-auto -mx-1">
        {refs.map((r, j) => (
          <button key={j} onClick={() => onGo(r)} onMouseEnter={() => setI(j)} className={`w-full flex items-baseline gap-2 px-2 py-1 rounded text-left ${i === j ? 'bg-accent-dim' : ''}`}>
            <span className="shrink-0 w-[190px] truncate font-mono text-[11px] text-content-faint" title={r.file}>{r.file}:{r.line}</span>
            <span className="min-w-0 truncate font-mono text-[12px]">{r.text}</span>
            {r.decl && <span className="ml-auto shrink-0 text-[10.5px] text-content-faint">declaration</span>}
          </button>
        ))}
        {refs.length === 1 && <div className="px-2 py-2 text-[12px] text-content-faint">Nothing uses it.</div>}
      </div>
    </Modal>
  );
}

export function TextDialog({ title, label, value, okLabel, hint, slashes, onOk, onCancel }: { title: string; label: string; value: string; okLabel: string; hint?: string; slashes?: boolean; onOk: (v: string) => void; onCancel: () => void }) {
  const [v, setV] = useState(value);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { const i = ref.current!; i.focus(); const dot = value.lastIndexOf('.'); i.setSelectionRange(0, dot > 0 ? dot : value.length); }, [value]);
  // slashes: a path is fine (New folder makes the folders in between).
  const ok = v.trim() && v.trim() !== value && !(slashes ? /[\\:*?"<>|]/ : /[\\/:*?"<>|]/).test(v);
  return (
    <Modal title={title} onCancel={onCancel} footer={<><button className={btn} onClick={onCancel}>Cancel</button><button className={btnPrimary} disabled={!ok} onClick={() => onOk(v.trim())}>{okLabel}</button></>}>
      <label className="block mb-1.5 text-[11.5px] font-semibold text-content-secondary">{label}</label>
      <input ref={ref} className={inputCls + ' font-mono'} value={v} spellCheck={false} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && ok) onOk(v.trim()); }} />
      {hint && <div className="mt-1.5 text-[11.5px] text-content-faint">{hint}</div>}
    </Modal>
  );
}

function ConfirmDialog({ title, body, okLabel, danger, onOk, onCancel }: { title: string; body: ReactNode; okLabel: string; danger?: boolean; onOk: () => void; onCancel: () => void }) {
  return (
    <Modal title={title} onCancel={onCancel} footer={<><button className={btn} onClick={onCancel}>Cancel</button>
      <button className={danger ? 'h-[28px] px-3 rounded-md text-[12.5px] font-semibold bg-err text-white hover:opacity-90' : btnPrimary} onClick={onOk} autoFocus>{okLabel}</button></>}>
      <div className="text-[12.5px] text-content-secondary leading-relaxed">{body}</div>
    </Modal>
  );
}

// Design Center's "Duplicate As": a copy, or the root spec converted between RAML and OAS.
// Move to library: pick one of the project's libraries, or name a new file and its alias.
function MoveDialog({ name, libs, exists, onOk, onCancel }: { name: string; libs: { alias: string; path: string }[]; exists: (p: string) => boolean; onOk: (lib: { path: string; alias: string; isNew: boolean }) => void; onCancel: () => void }) {
  const [pick, setPick] = useState(libs[0]?.alias ?? '');
  const stem = name.replace(/[^\w]+/g, '-').toLowerCase();
  const [path, setPath] = useState(`data-types/${stem}-lib.raml`);
  const [alias, setAlias] = useState(`${name.charAt(0).toLowerCase()}${name.slice(1)}Lib`.replace(/[^\w]/g, ''));
  const isNew = pick === '';
  const bad = isNew && (!/\.raml$/i.test(path) || exists(path) || !/^[A-Za-z_]\w*$/.test(alias) || libs.some((l) => l.alias === alias));
  const input = 'w-full h-[28px] px-2 rounded-md border border-line bg-surface-input text-[12.5px] font-mono text-content outline-none focus:border-accent';
  return (
    <Modal title={`Move ${name} to a library`} onCancel={onCancel}
      footer={<><button className={btn} onClick={onCancel}>Cancel</button>
        <button className={btnPrimary} disabled={bad} onClick={() => onOk(isNew ? { path, alias, isNew } : { ...libs.find((l) => l.alias === pick)!, isNew })}>Move</button></>}>
      <div className="flex flex-col gap-2 text-[12.5px] text-content-secondary">
        <label className="flex flex-col gap-1">Library
          <Select value={pick} onChange={setPick} className="w-full h-[30px]" options={[...libs.map((l) => ({ value: l.alias, hint: l.path })), { value: '', label: 'New library…' }]} />
        </label>
        {isNew && <>
          <label className="flex flex-col gap-1">File<input value={path} onChange={(e) => setPath(e.target.value)} spellCheck={false} className={input} /></label>
          <label className="flex flex-col gap-1">Alias in uses:<input value={alias} onChange={(e) => setAlias(e.target.value)} spellCheck={false} className={input} /></label>
          {exists(path) && <span className="text-err text-[12px]">That file already exists. Pick it from the list instead.</span>}
        </>}
        <span className="text-[12px] text-content-faint">Uses of {name} in the root file become alias.{name}.</span>
      </div>
    </Modal>
  );
}

function DuplicateDialog({ path, canConvert, exists, onOk, onCancel }: { path: string; canConvert: boolean; exists: (p: string) => boolean; onOk: (target: string, fmt: string) => Promise<void>; onCancel: () => void }) {
  const name = base(path), dir = path.slice(0, path.length - name.length), ext = (name.match(/\.[^.]+$/) || [''])[0], stem = name.slice(0, name.length - ext.length);
  const formats: [string, string, string][] = canConvert
    ? [['copy', 'RAML 1.0 (exact copy)', ext], ['oas31y', 'OAS 3.1 (YAML)', '.yaml'], ['oas31j', 'OAS 3.1 (JSON)', '.json'], ['oas3y', 'OAS 3.0 (YAML)', '.yaml'], ['oas3j', 'OAS 3.0 (JSON)', '.json'], ['oas2y', 'OAS 2.0 (YAML)', '.yaml'], ['oas2j', 'OAS 2.0 (JSON)', '.json']]
    : [['copy', 'Same format', ext]];
  const [fmt, setFmt] = useState('copy');
  const [n, setN] = useState(stem + '-copy');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fext = formats.find((f) => f[0] === fmt)![2];
  const target = dir + n.trim() + fext;
  const clash = !n.trim() || exists(target);
  const go = async () => { if (clash || busy) return; setBusy(true); setErr(null); try { await onOk(target, fmt); } catch (e) { setErr(String(e)); setBusy(false); } };
  return (
    <Modal title="Duplicate As" sub={<>Makes a new file from <span className="font-mono text-content">{name}</span>{canConvert ? ', in the same format or converted' : ''}.</>} onCancel={onCancel}
      footer={<><button className={btn} onClick={onCancel}>Cancel</button><button className={btnPrimary} disabled={clash || busy} onClick={go}>{busy ? <span className="flex items-center gap-2"><Spinner />Converting…</span> : 'Duplicate'}</button></>}>
      {canConvert && (
        <div className="mb-3.5">
          <div className="mb-1.5 text-[11.5px] font-semibold text-content-secondary">Format</div>
          {formats.map(([id, label]) => (
            <label key={id} className="flex items-center gap-2 h-[26px] text-[12.5px] cursor-pointer">
              <input type="radio" name="fmt" checked={fmt === id} style={{ accentColor: 'var(--accent)' }}
                onChange={() => { setFmt(id); if (!touched) setN(id === 'copy' ? stem + '-copy' : stem + (id.startsWith('oas2') ? '-oas2' : id.startsWith('oas31') ? '-oas31' : '')); }} />{label}
            </label>
          ))}
        </div>
      )}
      <label className="block mb-1.5 text-[11.5px] font-semibold text-content-secondary">File name</label>
      <div className="flex items-center gap-1.5">
        <input autoFocus className={inputCls + ' font-mono ' + (clash ? '!border-err' : '')} value={n} spellCheck={false}
          onChange={(e) => { setN(e.target.value); setTouched(true); }} onKeyDown={(e) => { if (e.key === 'Enter') go(); }} />
        <span className="font-mono text-content-faint">{fext}</span>
      </div>
      <div className={`mt-1.5 text-[11.5px] ${clash ? 'text-err' : 'text-content-faint'}`}>{clash ? (n.trim() ? `${base(target)} already exists.` : 'Give it a name.') : `Saved as ${target}`}</div>
      {fmt !== 'copy' && <div className="mt-3 text-[11.5px] text-content-faint">Converted by AMF, the same engine Design Center uses. Check the result: a converted spec isn't always valid.</div>}
      {err && <div className="mt-3 text-[12px] text-err select-text">{err}</div>}
    </Modal>
  );
}


function ZipDialog({ zip, dest, onOk, onCancel }: { zip: string; dest: string; onOk: (zip: string, dest: string) => Promise<void>; onCancel: () => void }) {
  const [d, setD] = useState(dest);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => { setBusy(true); setErr(null); try { await onOk(zip, d.trim()); } catch (e) { setErr(String(e)); setBusy(false); } };
  return (
    <Modal title={`Open ${base(zip.replace(/\\/g, '/'))}`} sub="The zip is unpacked into a folder, and you work on the folder from then on." onCancel={onCancel} width={560}
      footer={<><button className={btn} onClick={onCancel}>Cancel</button><button className={btnPrimary} disabled={busy || !d.trim()} onClick={go}>{busy ? <span className="flex items-center gap-2"><Spinner />Unpacking…</span> : 'Unpack and open'}</button></>}>
      <label className="block mb-1.5 text-[11.5px] font-semibold text-content-secondary">Unpack into</label>
      <div className="flex gap-2">
        <input className={inputCls + ' font-mono'} value={d} spellCheck={false} onChange={(e) => setD(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') go(); }} />
        <button className={btn} onClick={async () => { const p = await openDialog({ directory: true, title: 'Pick where the project folder goes' }); if (typeof p === 'string') setD(p.replace(/\\/g, '/') + d.slice(d.lastIndexOf('/'))); }}>Browse…</button>
      </div>
      <div className="mt-1.5 text-[11.5px] text-content-faint">A new folder. Nothing is overwritten.</div>
      {err && <div className="mt-3 text-[12px] text-err select-text">{err}</div>}
    </Modal>
  );
}
// Editor text size and wrapping: a CSS variable and a class on <html>, so every open editor follows at once.
// font: the editor's (also code names and paths everywhere); ui: the interface's. Either can be any installed font.
type EditorPrefs = { size: number; wrap: boolean; colors: 'dc' | 'studio'; font: string; ui: string; line: number };
const EDITOR_DEFAULTS: EditorPrefs = { size: 12.5, wrap: false, colors: 'dc', font: 'JetBrains Mono', ui: 'Inter', line: 1.6 };
export const editorPrefs = (): EditorPrefs => { try { return { ...EDITOR_DEFAULTS, ...JSON.parse(localStorage.getItem('ads.editor') ?? '{}') }; } catch { return { ...EDITOR_DEFAULTS }; } };
export const SYSTEM_FONT = 'System font';
export function applyEditorPrefs(p = editorPrefs()) {
  const s = document.documentElement.style, sans = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
  s.setProperty('--font-mono', `"${p.font.replace(/"/g, '')}", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`);
  s.setProperty('--font-sans', p.ui === SYSTEM_FONT ? sans : `"${p.ui.replace(/"/g, '')}", "Inter", ${sans}`);
  s.setProperty('--editor-line', String(p.line));
  s.setProperty('--editor-size', `${p.size}px`);
  document.documentElement.classList.toggle('ads-wrap', p.wrap);
  document.documentElement.classList.toggle('ads-dc', p.colors === 'dc');
  window.dispatchEvent(new Event('ads-editor-prefs'));
}
applyEditorPrefs();
// A font that finishes loading after the editor measured its characters (a bundled one picked, or an installed one
// on a slow disk) would leave the cursor off the text: the editor measures again.
document.fonts?.addEventListener('loadingdone', () => window.dispatchEvent(new Event('ads-editor-prefs')));
// Interface size: the window's own zoom (as Ctrl Plus in a browser), so icons, panels and text all scale and
// positions stay right. Settings and Ctrl Plus, Ctrl Minus, Ctrl 0 set it.
export const ZOOMS = [0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6];
export const savedZoom = () => { try { const z = Number(localStorage.getItem('ads.zoom')); return ZOOMS.includes(z) ? z : 1; } catch { return 1; } };
export function setZoom(z: number) {
  try { localStorage.setItem('ads.zoom', String(z)); } catch { /* ignore */ }
  if (isTauri) getCurrentWebview().setZoom(z).catch(() => {});
  window.dispatchEvent(new Event('ads-zoom'));
}
if (isTauri && !isVsCode && savedZoom() !== 1) getCurrentWebview().setZoom(savedZoom()).catch(() => {});
function Palette({ project, recent, start, lent, onClose, onOpenFile, onOpenFolder, onTheme }: {
  project: Project | null; recent: Recent[]; start: '' | '@' | '>' | '#'; lent: PaletteLent | null; onClose: () => void;
  onOpenFile: (p: string) => void; onOpenFolder: (root?: string) => void; onTheme: (p: ThemePref) => void;
}) {
  const [q, setQ] = useState<string>(start);
  const [idx, setIdx] = useState(0);
  // Find in files (#): the texts are read once, when the # is first typed.
  const finding = q.startsWith('#') && !!lent;
  const [texts, setTexts] = useState<[string, string][] | null>(null);
  useEffect(() => { if (finding && !texts) lent!.texts().then(setTexts, () => setTexts([])); }, [finding]);
  const items = useMemo(() => {
    if (finding) {
      const needle = q.slice(1).trim().toLowerCase(), found: PaletteItem[] = [];
      if (needle.length < 2 || !texts) return found;
      for (const [path, text] of texts) {
        const low = text.toLowerCase();
        for (let at = low.indexOf(needle); at >= 0 && found.length < 200; at = low.indexOf(needle, at + needle.length)) {
          const from = text.lastIndexOf('\n', at - 1) + 1, end = text.indexOf('\n', at);
          const line = text.slice(0, at).split('\n').length;
          found.push({ group: 'In files', label: text.slice(from, end < 0 ? text.length : end).trim().slice(0, 120), detail: `${path}:${line}`, run: () => lent!.goTo(path, at) });
        }
      }
      return found;
    }
    const all: { group: string; label: string; detail?: string; run: () => void }[] = [
      ...(project ? project.files.map((f) => ({ group: 'Files', label: f.path, run: () => onOpenFile(f.path) })) : []),
      ...recent.map((r) => ({ group: 'Recent projects', label: r.name, detail: r.root, run: () => onOpenFolder(r.root) })),
      ...(isTauri ? [{ group: 'Commands', label: 'Open folder…', detail: K('Ctrl O'), run: () => onOpenFolder() }] : []),
      ...(multiWindow ? [{ group: 'Commands', label: `New ${WINDOW}`, detail: isVsCode ? undefined : K('Ctrl Shift N'), run: () => { invoke('open_window', { root: null }).catch(() => {}); } }] : []),
      ...(multiWindow ? recent.map((r) => ({ group: 'Commands', label: `Open ${r.name} in a new ${WINDOW}`, detail: r.root, run: () => { invoke('open_window', { root: r.root }).catch(() => {}); } })) : []),
      ...(isTauri ? [{ group: 'Commands', label: 'Dashboard', detail: "the organization's APIs and governance", run: () => window.dispatchEvent(new Event('ads-dashboard')) }] : []),
      { group: 'Commands', label: 'Switch to Dusk', detail: 'theme', run: () => onTheme('dark') },
      { group: 'Commands', label: 'Switch to Paper', detail: 'theme', run: () => onTheme('light') },
      ...(lent ? lent.commands() : []),
      ...(lent ? lent.symbols() : []),
    ];
    // @ for symbols only, > for commands only, as in Design Center's Go to Symbol and command list.
    const only = q.startsWith('@') ? 'Symbols' : q.startsWith('>') ? 'Commands' : null;
    const words = q.replace(/^[@>]/, '').toLowerCase().split(/\s+/).filter(Boolean);
    return all.filter((it) => !only || it.group === only).filter((it) => words.every((w) => (it.label + ' ' + (it.detail || '') + ' ' + it.group).toLowerCase().includes(w))).slice(0, 40);
  }, [q, project, recent, lent, onOpenFile, onOpenFolder, onTheme, finding, texts]);
  const go = (i: number) => { const it = items[i]; onClose(); if (it) it.run(); };
  let lastGroup = '';
  return (
    <div className="fixed inset-0 z-50 flex justify-center items-start pt-[90px] bg-black/35" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-[600px] max-w-[calc(100vw-32px)] rounded-[10px] bg-surface border border-line shadow-[var(--shadow)] overflow-hidden">
        <div className="flex items-center gap-2.5 h-11 px-3.5 border-b border-line text-content-faint">
          <Icons.Search size={16} />
          <input autoFocus value={q} placeholder="Type a file, a project or a command. @ symbols, > commands, # find in files" spellCheck={false}
            onChange={(e) => { setQ(e.target.value); setIdx(0); }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setIdx((i) => Math.min(i + 1, items.length - 1)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setIdx((i) => Math.max(i - 1, 0)); }
              else if (e.key === 'Enter') { e.preventDefault(); go(idx); }
            }}
            className="flex-1 bg-transparent outline-none text-[14px] text-content" />
        </div>
        <div className="max-h-[420px] overflow-auto px-1.5 pt-1 pb-2">
          {items.map((it, i) => {
            const head = it.group !== lastGroup ? (lastGroup = it.group) : null;
            return (
              <div key={it.group === 'In files' ? i : it.group + it.label}>
                {head && <div className="px-2 pt-2 pb-0.5 text-[10px] font-semibold uppercase tracking-[0.5px] text-content-faint">{head}</div>}
                <div onMouseEnter={() => setIdx(i)} onClick={() => go(i)}
                  className={`flex items-center gap-2 h-[30px] px-2 rounded-md cursor-pointer text-[13px] ${i === idx ? 'bg-accent-dim text-content' : 'text-content-secondary'}`}>
                  <span className={`truncate ${it.group === 'Files' || it.group === 'In files' ? 'font-mono text-[12.5px]' : ''}`}>{it.label}</span>
                  {it.detail && <span className="ml-auto font-mono text-[11.5px] text-content-faint truncate max-w-[300px]">{it.detail}</span>}
                </div>
              </div>
            );
          })}
          {items.length === 0 && <div className="p-4 text-content-faint text-[12.5px]">{!finding ? 'No matches.' : q.trim().length < 3 ? 'Type what to find in the project\'s files.' : !texts ? 'Reading the files…' : 'Nothing found in the project\'s files.'}</div>}
          {finding && items.length === 200 && <div className="px-2 pt-2 text-[11.5px] text-content-faint">The first 200 are shown. Type more to narrow it.</div>}
        </div>
      </div>
    </div>
  );
}

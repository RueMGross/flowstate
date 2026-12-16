// Templates kept in this browser: saving the open analysis as a template, listing and applying them, and the one
// that is applied to new files automatically. The templates themselves (what they hold, how channels are matched)
// are in core/template.ts; nothing is uploaded.
import { applyTemplateInto, isTemplateDoc, makeTemplateDoc, planChannelMap, TEMPLATE_KIND, templateChannels, type ApplyOptions, type ApplyResult, type AvailableChannel, type TemplateDoc, type TemplateMeta } from '../core/template';
import { uid, type Workspace } from '../core/model';
import { useStore } from '../state/store';
import { parseWorkspace, safeName, saveFile, serializeWorkspace, templateWorkspace, workspaceChannels } from './files';

const DB = 'flowstate-templates';
const VER = 1;
const STORE = 'templates';

let dbp: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
  if (dbp) return dbp;
  dbp = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, VER);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbp;
}

function tx<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  return db().then(
    (d) =>
      new Promise((resolve) => {
        if (!d) return resolve(undefined);
        try {
          const t = d.transaction(STORE, mode);
          const r = f(t.objectStore(STORE));
          t.oncomplete = () => resolve(r ? (r as IDBRequest<T>).result : undefined);
          t.onerror = () => resolve(undefined);
          t.onabort = () => resolve(undefined);
        } catch {
          resolve(undefined);
        }
      }),
  );
}

/** A stored template: its metadata, with the workspace as the text it is saved as (non-finite gate bounds and all). */
interface StoredTemplate extends TemplateMeta {
  workspace: string;
}

function toStored(doc: TemplateDoc): StoredTemplate {
  const { workspace, app: _a, kind: _k, version: _v, ...meta } = doc;
  return { ...meta, workspace: serializeWorkspace(workspace) };
}

function fromStored(e: StoredTemplate): TemplateDoc | null {
  try {
    return { app: 'FlowState', kind: TEMPLATE_KIND, version: 1, ...e, workspace: parseWorkspace(e.workspace) };
  } catch {
    return null;
  }
}

const valid = (e: unknown): e is StoredTemplate => !!e && typeof e === 'object' && typeof (e as StoredTemplate).id === 'string' && typeof (e as StoredTemplate).workspace === 'string';

/** Templates in this browser, newest first (without their workspaces). */
export async function listTemplates(): Promise<TemplateMeta[]> {
  const all = ((await tx<StoredTemplate[]>('readonly', (s) => s.getAll())) ?? []).filter(valid);
  return all.map(({ workspace: _w, ...m }) => m).sort((a, b) => b.savedAt - a.savedAt);
}

export async function getTemplate(id: string): Promise<TemplateDoc | null> {
  const e = await tx<StoredTemplate>('readonly', (s) => s.get(id));
  return valid(e) ? fromStored(e) : null;
}

/** Store a template (a template with the same id is replaced). Returns false when the browser refused to store it. */
export async function putTemplate(doc: TemplateDoc): Promise<boolean> {
  const d = await db();
  if (!d) return false;
  const entry = toStored(doc);
  return new Promise<boolean>((resolve) => {
    try {
      const t = d.transaction(STORE, 'readwrite');
      t.oncomplete = () => resolve(true);
      t.onerror = () => resolve(false);
      t.onabort = () => resolve(false);
      t.objectStore(STORE).put(entry, doc.id);
    } catch {
      resolve(false);
    }
  });
}

export async function deleteTemplate(id: string): Promise<void> {
  await tx('readwrite', (s) => s.delete(id));
  if (autoTemplateId() === id) setAutoTemplate(null);
}

export async function renameTemplate(id: string, name: string, note?: string): Promise<boolean> {
  const e = await tx<StoredTemplate>('readonly', (s) => s.get(id));
  if (!valid(e)) return false;
  const next: StoredTemplate = { ...e, name: name.trim() || e.name };
  if (note !== undefined) {
    if (note.trim()) next.note = note.trim();
    else delete next.note;
  }
  const d = await db();
  if (!d) return false;
  return new Promise<boolean>((resolve) => {
    try {
      const t = d.transaction(STORE, 'readwrite');
      t.oncomplete = () => resolve(true);
      t.onerror = () => resolve(false);
      t.onabort = () => resolve(false);
      t.objectStore(STORE).put(next, id);
    } catch {
      resolve(false);
    }
  });
}

// ---------------------------------------------------------------- the template used for new files

const AUTO_KEY = 'fs.template.auto';

/** Id of the template applied to new files in an empty analysis, or null. */
export function autoTemplateId(): string | null {
  try {
    return localStorage.getItem(AUTO_KEY) || null;
  } catch {
    return null;
  }
}

/**
 * Set (or clear) the template new files are analysed with. Pass `doc` when it is at hand: it is then ready at once,
 * also for files opened in the same moment; otherwise it is read from storage in the background.
 */
export function setAutoTemplate(id: string | null, doc?: TemplateDoc | null) {
  try {
    if (id) localStorage.setItem(AUTO_KEY, id);
    else localStorage.removeItem(AUTO_KEY);
  } catch {
    /* storage unavailable: it is not remembered */
  }
  // an explicit choice: it replaces a template picked for the next analysis only
  pendingOnce = false;
  pending = null;
  if (!id) return;
  if (doc && doc.id === id) {
    pending = doc;
    return;
  }
  void getTemplate(id).then((d) => {
    if (d && autoTemplateId() === id && !pendingOnce) pending = d;
  });
}

/**
 * The template waiting for the next files: the one set up for new analyses, or one chosen on the start screen
 * (`once`, used for that one analysis only). Held in memory so it can be applied the moment files arrive.
 */
let pending: TemplateDoc | null = null;
let pendingOnce = false;

/**
 * Use `doc` for the next files loaded into an empty analysis (start screen: the template of a new analysis); null
 * means this one analysis gets no template. Afterwards the template set up for new files applies again.
 */
export function useTemplateForNext(doc: TemplateDoc | null) {
  pending = doc;
  pendingOnce = true;
}

/** Load the template set up for new analyses into memory (called once at start). */
export async function primeAutoTemplate(): Promise<void> {
  const id = autoTemplateId();
  if (!id || pendingOnce) return;
  const d = await getTemplate(id);
  if (d && autoTemplateId() === id && !pendingOnce) pending = d;
}

/** The template that would be applied to new files now (start screen and ribbon show it). */
export const pendingTemplate = () => pending;

// ---------------------------------------------------------------- making and applying

/** Channels the loaded samples have, with their labels (what a template's channels are matched to). */
export function availableChannels(ws: Workspace = useStore.getState().ws): AvailableChannel[] {
  const out: AvailableChannel[] = workspaceChannels(ws).map((c) => ({ name: c.name, label: c.label }));
  const seen = new Set(out.map((c) => c.name));
  for (const d of ws.derived ?? []) for (const o of d.outputs) if (!seen.has(o.name)) (seen.add(o.name), out.push({ name: o.name, label: o.label }));
  return out;
}

/** The open analysis as a template document (not stored yet). */
export function templateOfCurrent(name: string, opts: { note?: string; calibrations?: boolean } = {}): TemplateDoc {
  const ws = useStore.getState().ws;
  const channels = availableChannels(ws);
  const t = templateWorkspace(ws);
  t.name = name.trim() || ws.name;
  if (!opts.calibrations) delete t.derived;
  // plates and their layouts belong to the experiment, not to the way it is analysed
  delete t.plates;
  delete t.flowjoCounts;
  return makeTemplateDoc(t, t.name, channels, { source: ws.name, note: opts.note });
}

/** Save the open analysis as a template in this browser. */
export async function saveCurrentAsTemplate(name: string, opts: { note?: string; calibrations?: boolean } = {}): Promise<TemplateDoc | null> {
  const doc = templateOfCurrent(name, opts);
  const ok = await putTemplate(doc);
  if (!ok) {
    useStore.getState().toast('The template could not be stored in this browser (storage full or blocked). "Save as file" keeps it as a file.', 'error');
    return null;
  }
  if (autoTemplateId() === doc.id && !pendingOnce) pending = doc;
  return doc;
}

export interface ApplyNowOptions extends ApplyOptions {
  /** one undo step together with the file load */
  undoKey?: string;
  /** no toast (the caller writes its own) */
  quiet?: boolean;
}

/**
 * Apply a template to the open analysis: the gates, plots and tables arrive at once and are evaluated on the loaded
 * samples. One undo step. Returns what was added.
 */
export function applyTemplateNow(doc: TemplateDoc, opts: ApplyNowOptions = {}): ApplyResult {
  const st = useStore.getState();
  const map = opts.map ?? planChannelMap(doc.channels, availableChannels());
  let res: ApplyResult | null = null;
  st.update((ws) => {
    res = applyTemplateInto(ws, doc, { ...opts, map });
  }, opts.undoKey ?? 'template:' + uid('a'));
  const out = res ?? { populations: 0, plots: 0, tables: 0, sheets: 0, mapped: [], notes: [], firstSheetId: null };
  // show the template's first worksheet
  if (out.firstSheetId) useStore.getState().setUI({ activeSheetId: out.firstSheetId, selectedItemIds: [], selectedPopId: null, view: 'sheet' });
  if (!opts.quiet) {
    const parts = [`${out.populations} gate${out.populations === 1 ? '' : 's'}`, `${out.plots} plot${out.plots === 1 ? '' : 's'}`];
    if (out.tables) parts.push(`${out.tables} table${out.tables === 1 ? '' : 's'}`);
    useStore.getState().toast(`Template "${doc.name}" applied: ${parts.join(', ')}. Undo (Ctrl+Z) takes it back.`, 'success', { duration: 8000 });
  }
  for (const n of out.notes) useStore.getState().toast(n, 'info', { duration: 12000 });
  return out;
}

/**
 * Files have just been loaded into an empty analysis: apply the template waiting for them, if any. Returns true when
 * one was applied (the app then adds no starter plots). Set up in ui/App.tsx.
 */
export function applyPendingTemplate(undoKey: string): boolean {
  const doc = pending;
  if (pendingOnce) {
    pending = null;
    pendingOnce = false;
    // back to the template set up for new files (the choice on the start screen was for this analysis)
    void primeAutoTemplate();
  }
  if (!doc) return false;
  const have = availableChannels();
  const map = planChannelMap(doc.channels, have);
  const res = applyTemplateNow(doc, { map, mode: 'replace', undoKey, quiet: true });
  const missing = doc.channels.filter((c) => !have.some((h) => h.name === (map[c.name] ?? c.name))).map((c) => c.name);
  const renamed = res.mapped.length;
  useStore
    .getState()
    .toast(
      `Template "${doc.name}" applied to the new files: ${res.populations} gate${res.populations === 1 ? '' : 's'}, ${res.plots} plot${res.plots === 1 ? '' : 's'}${res.tables ? `, ${res.tables} table${res.tables === 1 ? '' : 's'}` : ''}` +
        (renamed ? `; ${renamed} parameter${renamed === 1 ? '' : 's'} matched to the channels of these files` : '') +
        '. Undo (Ctrl+Z) takes it back.',
      'success',
      { duration: 9000 },
    );
  if (missing.length)
    useStore
      .getState()
      .toast(
        `The template uses ${missing.length === 1 ? 'a parameter these files do not have' : 'parameters these files do not have'}: ${missing.slice(0, 4).join(', ')}${missing.length > 4 ? ` and ${missing.length - 4} more` : ''}. Match them by hand under Home > Templates.`,
        'error',
        { duration: 20000 },
      );
  return true;
}

// ---------------------------------------------------------------- files

/** Save a template as a file (to share it or keep a copy). */
export async function exportTemplateFile(doc: TemplateDoc): Promise<boolean> {
  const text = JSON.stringify({ ...doc, workspace: JSON.parse(serializeWorkspace(doc.workspace)) as unknown });
  return saveFile(`${safeName(doc.name)}.template.flowstate.json`, text);
}

/**
 * Read a template file: a template document saved by "Save as file", or a plain template workspace (the older
 * "Export > Template" file, and any FlowState workspace: its gates and layouts become a template).
 */
export function parseTemplateFile(text: string, fileName = 'Template'): TemplateDoc {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new Error('This file is not valid JSON.');
  }
  const base = fileName.replace(/\.(template\.)?flowstate\.json$/i, '').replace(/\.json$/i, '') || 'Template';
  if (isTemplateDoc(obj)) {
    const o = obj as TemplateDoc & { workspace: unknown };
    const ws = parseWorkspace(typeof o.workspace === 'string' ? o.workspace : JSON.stringify(o.workspace));
    return { ...o, id: uid('tpl'), savedAt: Date.now(), workspace: ws, channels: Array.isArray(o.channels) ? o.channels : [] };
  }
  // a workspace file: make a template of it (its samples are dropped)
  const ws = parseWorkspace(text);
  const channels = workspaceChannels(ws).map((c) => ({ name: c.name, label: c.label }));
  const t = templateWorkspace(ws);
  const used = new Set(templateChannels(t));
  return makeTemplateDoc(t, ws.name && ws.name !== 'Untitled workspace' ? ws.name : base, channels.filter((c) => used.has(c.name)), { source: ws.name });
}

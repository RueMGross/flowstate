// Analysis templates: a gating strategy with its plots, tables and axis scales, kept without data, so the same
// analysis can be started again on new files (io/templates.ts stores them in the browser; ui/TemplatesDialog.tsx is
// the user interface).
//
// A template is a workspace without samples (io/files.ts templateWorkspace) plus the channels it was made with. It is
// applied to a workspace that has the new files: every population, worksheet item and table column is copied with a
// new id, and its channel names are translated to the channels of the new files (`map`), so plots and gates land on
// the right parameters even when the detectors are named differently.
import { uid, type ChartItem, type CompDef, type GateGeom, type PlateViewSettings, type PlotItem, type Population, type StatColumn, type StatsBoxItem, type TableDef, type Workspace, type Worksheet } from './model';
import type { DerivedDef } from './derived';

export const TEMPLATE_VERSION = 1;
export const TEMPLATE_KIND = 'flowstate-template';

/** A channel of the files the template was made from (its label helps match it to a new file's channels). */
export interface TemplateChannel {
  name: string;
  label?: string;
}

/** What a stored template holds besides its workspace (the list in the dialog shows these). */
export interface TemplateMeta {
  id: string;
  name: string;
  /** when it was saved (ms) */
  savedAt: number;
  note?: string;
  /** counts for the list */
  populations: number;
  plots: number;
  tables: number;
  sheets: number;
  /** channels the template uses, with the labels they had when it was made */
  channels: TemplateChannel[];
  /** kind of experiment the template was made in ('nanoscale' shows the calibration tools) */
  setup?: Workspace['setup'];
  /** it carries calibrations / computed channels (MESF, size, unmixing) */
  calibrations?: boolean;
  /** name of the analysis it was made from */
  source?: string;
}

export interface TemplateDoc extends TemplateMeta {
  app: 'FlowState';
  kind: typeof TEMPLATE_KIND;
  version: number;
  /** the workspace without samples */
  workspace: Workspace;
}

// ---------------------------------------------------------------- channels a template needs

const addCh = (out: Set<string>, v: unknown) => {
  if (typeof v === 'string' && v.trim()) out.add(v);
};

function statChannels(out: Set<string>, cols: StatColumn[] | undefined) {
  for (const c of cols ?? []) addCh(out, c.channel);
}

/**
 * Every channel the workspace refers to: gate dimensions, plot axes and colour parameters, statistics columns and the
 * axis scales. Channels computed by the workspace itself (derived outputs, e.g. "FITC-A (MESF)") are left out: they
 * are made again in the new analysis, they are not parameters of a file.
 */
export function templateChannels(ws: Workspace): string[] {
  const out = new Set<string>();
  for (const p of ws.populations) {
    for (const g of [p.gate, ...Object.values(p.overrides ?? {})]) {
      if (g.type === 'bool') continue;
      addCh(out, (g as { x?: string }).x);
      addCh(out, (g as { y?: string }).y);
    }
  }
  for (const sh of ws.worksheets)
    for (const it of sh.items) {
      if (it.kind === 'plot') {
        addCh(out, it.xParam);
        addCh(out, it.yParam);
        addCh(out, it.options.colorParam);
      } else if (it.kind === 'stats') statChannels(out, it.rows);
      else if (it.kind === 'chart') statChannels(out, [it.stat]);
    }
  for (const t of ws.tables) statChannels(out, t.columns);
  if (ws.plateView) statChannels(out, [ws.plateView.stat]);
  for (const ch of Object.keys(ws.scales)) out.add(ch);
  for (const d of ws.derived ?? []) {
    if (d.kind === 'unmix') for (const ch of d.unmix.detectors) addCh(out, ch);
    else addCh(out, d.channel);
  }
  // outputs of computed channels are made by the workspace, not read from a file
  for (const d of ws.derived ?? []) for (const o of d.outputs) out.delete(o.name);
  return [...out];
}

// ---------------------------------------------------------------- matching channels to new files

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** A channel of the files the template is applied to. */
export interface AvailableChannel {
  name: string;
  label?: string;
}

/**
 * Which channel of the new files each channel of the template means. Matched by name (exactly, then ignoring case and
 * punctuation), then by the label the channel had when the template was made (CytExpert names a detector "SSC_1-A"
 * and labels it "VSSC2-A"; another export may use the label as the name). Channels with no match are left out: the
 * user maps them in the dialog, or the gates that use them stay as they are.
 */
export function planChannelMap(need: TemplateChannel[], have: AvailableChannel[]): Record<string, string> {
  const byName = new Map<string, string>();
  const byNorm = new Map<string, string>();
  const byLabel = new Map<string, string>();
  for (const c of have) {
    if (!byName.has(c.name)) byName.set(c.name, c.name);
    const n = norm(c.name);
    if (n && !byNorm.has(n)) byNorm.set(n, c.name);
    const l = norm(c.label ?? '');
    if (l && !byLabel.has(l)) byLabel.set(l, c.name);
  }
  const out: Record<string, string> = {};
  for (const c of need) {
    const hit =
      byName.get(c.name) ??
      byNorm.get(norm(c.name)) ??
      // the template's label is the new file's name or label ("VSSC2-A"), or the template's name is the new label
      (c.label ? (byName.get(c.label) ?? byNorm.get(norm(c.label)) ?? byLabel.get(norm(c.label))) : undefined) ??
      byLabel.get(norm(c.name));
    if (hit) out[c.name] = hit;
  }
  return out;
}

/** Channels of the template that the new files do not have (after mapping): they would gate on nothing. */
export function unmatchedChannels(need: TemplateChannel[], map: Record<string, string>, have: AvailableChannel[]): string[] {
  const known = new Set(have.map((c) => c.name));
  return need.filter((c) => !known.has(map[c.name] ?? c.name)).map((c) => c.name);
}

// ---------------------------------------------------------------- building a template

/**
 * A template of a workspace that has no samples any more (io/files.ts templateWorkspace); `channels` are the channels
 * of the samples it was made from, so they can be matched to new files later.
 */
export function makeTemplateDoc(tplWs: Workspace, name: string, channels: AvailableChannel[], opts: { note?: string; source?: string; id?: string; savedAt?: number } = {}): TemplateDoc {
  const used = new Set(templateChannels(tplWs));
  const known = new Map(channels.map((c) => [c.name, c.label]));
  const list: TemplateChannel[] = [...used].map((n) => {
    const label = known.get(n);
    return label ? { name: n, label } : { name: n };
  });
  return {
    app: 'FlowState',
    kind: TEMPLATE_KIND,
    version: TEMPLATE_VERSION,
    id: opts.id ?? uid('tpl'),
    name: name.trim() || 'Template',
    savedAt: opts.savedAt ?? Date.now(),
    ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
    ...(opts.source ? { source: opts.source } : {}),
    populations: tplWs.populations.length,
    plots: tplWs.worksheets.reduce((a, s) => a + s.items.filter((i) => i.kind === 'plot').length, 0),
    tables: tplWs.tables.length,
    sheets: tplWs.worksheets.length,
    channels: list,
    ...(tplWs.setup ? { setup: tplWs.setup } : {}),
    ...(tplWs.derived?.length ? { calibrations: true } : {}),
    workspace: tplWs,
  };
}

/** Whether a parsed object is a template document (file import). */
export function isTemplateDoc(v: unknown): v is TemplateDoc {
  const d = v as TemplateDoc | null;
  return !!d && typeof d === 'object' && d.kind === TEMPLATE_KIND && !!d.workspace && Array.isArray(d.workspace.populations) && Array.isArray(d.workspace.worksheets);
}

// ---------------------------------------------------------------- applying a template

export interface ApplyOptions {
  /** template channel -> channel of the new files */
  map?: Record<string, string>;
  /**
   * 'replace' (default): the template's gates, worksheets and tables take the place of those in the workspace;
   * 'add': they are added to what is there.
   */
  mode?: 'replace' | 'add';
  /** take over the template's axis scales (default true) */
  scales?: boolean;
  /** take over the template's figure style and page size (default true) */
  style?: boolean;
  /** take over calibrations and computed channels the template carries (default: take them when it has any) */
  calibrations?: boolean;
}

export interface ApplyResult {
  populations: number;
  plots: number;
  tables: number;
  sheets: number;
  /** channels of the template that were translated (template name -> name used) */
  mapped: [string, string][];
  /** what the user should know afterwards */
  notes: string[];
  /** id of the first worksheet that came from the template (to show it) */
  firstSheetId: string | null;
}

/** Deep copy that keeps non-finite numbers (gate bounds can be ±Infinity, which structuredClone handles). */
function clone<T>(v: T): T {
  return typeof structuredClone === 'function' ? structuredClone(v) : (JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'number' && !Number.isFinite(x) ? { $inf: String(x) } : x)), (_k, x) => (x && typeof x === 'object' && typeof (x as { $inf?: string }).$inf === 'string' ? Number((x as { $inf: string }).$inf) : x)) as T);
}

function uniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  let k = 2;
  while (taken.has(`${base} ${k}`)) k++;
  const out = `${base} ${k}`;
  taken.add(out);
  return out;
}

/** Translate the channel names of a gate. */
function mapGate(g: GateGeom, ch: (n: string) => string) {
  if (g.type === 'bool') return;
  const any = g as { x?: string; y?: string };
  if (any.x) any.x = ch(any.x);
  if (any.y) any.y = ch(any.y);
}

function mapStat(c: StatColumn, ch: (n: string) => string, pop: (id: string) => string) {
  c.population = pop(c.population);
  if (c.ofPopulation) c.ofPopulation = pop(c.ofPopulation);
  if (c.channel) c.channel = ch(c.channel);
}

/**
 * Put the template's gating strategy, worksheets, tables and scales into `ws` (mutated in place; call it inside
 * store.update). Everything gets new ids, so a template can also be applied twice. Returns what was added and notes
 * for the user.
 */
export function applyTemplateInto(ws: Workspace, doc: TemplateDoc, opts: ApplyOptions = {}): ApplyResult {
  const mode = opts.mode ?? 'replace';
  const map = opts.map ?? {};
  const t = clone(doc.workspace);
  const ch = (n: string) => map[n] ?? n;
  const notes: string[] = [];

  // --- ids: populations, groups, quadrant / split groups
  const popIds = new Map<string, string>();
  for (const p of t.populations) popIds.set(p.id, uid('pop'));
  const pop = (id: string) => (id === 'root' || !id ? id : (popIds.get(id) ?? id));
  const regionIds = new Map<string, string>();
  const region = (id: string) => {
    let v = regionIds.get(id);
    if (!v) regionIds.set(id, (v = uid('q')));
    return v;
  };

  // groups of the template are matched to the workspace's groups by name; missing ones are added (without samples)
  const groupIds = new Map<string, string>();
  const addedGroups: string[] = [];
  for (const g of t.groups) {
    const same = ws.groups.find((x) => x.name.trim().toLowerCase() === g.name.trim().toLowerCase());
    if (same) groupIds.set(g.id, same.id);
    else {
      const id = uid('grp');
      groupIds.set(g.id, id);
      ws.groups.push({ ...g, id, sampleIds: [] });
      addedGroups.push(g.name);
    }
  }
  const group = (id: string) => groupIds.get(id) ?? id;

  // --- populations
  const popNames = new Set(mode === 'add' ? ws.populations.filter((p) => p.parentId === null).map((p) => p.name) : []);
  const newPops: Population[] = t.populations.map((p) => {
    const q: Population = { ...p, id: popIds.get(p.id)!, parentId: p.parentId === null ? null : pop(p.parentId) };
    delete q.overrides; // sample-specific geometry belongs to the samples of the old analysis
    mapGate(q.gate, ch);
    if (q.gate.type === 'bool') q.gate = { ...q.gate, operands: q.gate.operands.map((o) => (o.startsWith('!') ? '!' + pop(o.slice(1)) : pop(o))) };
    if (q.gate.type === 'quadrant' || q.gate.type === 'split') q.gate = { ...q.gate, groupId: region(q.gate.groupId) };
    if (q.scope) {
      const groups = (q.scope.groups ?? []).map(group);
      q.scope = groups.length ? { groups } : undefined;
      if (!q.scope) delete q.scope;
    }
    // a top-level population whose name is taken (mode 'add') gets a free one
    if (q.parentId === null && mode === 'add') q.name = uniqueName(q.name, popNames);
    return q;
  });

  // --- worksheets
  const sheetNames = new Set(mode === 'add' ? ws.worksheets.map((s) => s.name) : []);
  const newSheets: Worksheet[] = t.worksheets.map((sh) => {
    const items = sh.items.map((it) => {
      const copy = { ...it, id: uid('it') } as typeof it;
      if (copy.kind === 'plot') {
        const p = copy as PlotItem;
        p.xParam = ch(p.xParam);
        p.yParam = ch(p.yParam);
        p.layers = p.layers.map((l) => ({ ...l, id: uid('ly'), sample: 'active', population: pop(l.population) }));
        if (p.keepGates) p.keepGates = p.keepGates.map(pop);
        const o = (p.options = { ...p.options });
        if (o.colorParam) o.colorParam = ch(o.colorParam);
        // gate label offsets are keyed by population id
        if (o.labelOff) o.labelOff = Object.fromEntries(Object.entries(o.labelOff).map(([k, v]) => [pop(k), v]));
        if (o.labelPos) o.labelPos = Object.fromEntries(Object.entries(o.labelPos).map(([k, v]) => [pop(k), v]));
      } else if (copy.kind === 'stats') {
        const s = copy as StatsBoxItem;
        s.sample = 'active';
        s.rows = s.rows.map((r) => {
          const c = { ...r, id: uid('col') };
          mapStat(c, ch, pop);
          return c;
        });
      } else if (copy.kind === 'chart') {
        const c = copy as ChartItem;
        c.stat = { ...c.stat, id: uid('col') };
        mapStat(c.stat, ch, pop);
        if (c.groups) c.groups = c.groups.map(group);
        if (c.sampleSet !== 'all') c.sampleSet = group(c.sampleSet);
        delete c.samples; // fixed sample lists of the old analysis
        delete c.plate; // plate heatmaps belong to a plate of that analysis
      } else if (copy.kind === 'text') {
        delete copy.sampleHeader; // headers made by "Repeat for samples" named the old samples
      }
      return copy;
    });
    return { ...sh, id: uid('sh'), name: mode === 'add' ? uniqueName(sh.name, sheetNames) : sh.name, items };
  });

  // --- tables
  const tableNames = new Set(mode === 'add' ? ws.tables.map((x) => x.name) : []);
  const newTables: TableDef[] = t.tables.map((tb) => ({
    ...tb,
    id: uid('tb'),
    name: mode === 'add' ? uniqueName(tb.name, tableNames) : tb.name,
    sampleSet: tb.sampleSet === 'all' ? 'all' : group(tb.sampleSet),
    columns: tb.columns.map((c) => {
      const q = { ...c, id: uid('col') };
      mapStat(q, ch, pop);
      return q;
    }),
    hiddenSamples: undefined,
  }));
  for (const tb of newTables) delete tb.hiddenSamples;

  // --- compensation matrices (not assigned to any sample: the new files bring their own)
  const newComps: CompDef[] = t.compensations.map((c) => ({ ...c, id: uid('comp'), channels: c.channels.map(ch) }));

  // --- calibrations and computed channels
  const takeCalib = opts.calibrations ?? !!t.derived?.length;
  const newDerived: DerivedDef[] = takeCalib
    ? (t.derived ?? []).map((d) => {
        const q = { ...d, id: uid('der') } as DerivedDef;
        delete q.samples; // it applied to the samples of the old analysis
        if (q.kind === 'unmix') q.unmix = { ...q.unmix, detectors: q.unmix.detectors.map(ch) };
        else q.channel = ch(q.channel);
        return q;
      })
    : [];
  if (addedGroups.length)
    notes.push(
      `The template's group${addedGroups.length === 1 ? '' : 's'} ${addedGroups.slice(0, 4).map((n) => `"${n}"`).join(', ')} ${addedGroups.length === 1 ? 'is' : 'are'} empty: put the samples of this run into ${addedGroups.length === 1 ? 'it' : 'them'} (sample list > Group) so group charts and tables fill in.`,
    );
  if (!takeCalib && t.derived?.length) notes.push(`${t.derived.length} calibration${t.derived.length === 1 ? '' : 's'} of the template ${t.derived.length === 1 ? 'was' : 'were'} left out: calibrate this run's beads instead. Plots on calibrated axes stay empty until you do.`);

  // --- write into the workspace
  if (mode === 'replace') {
    ws.populations = newPops;
    ws.worksheets = newSheets.length ? newSheets : ws.worksheets;
    ws.tables = newTables;
    ws.compensations = [...ws.compensations.filter((c) => ws.samples.some((s) => s.compId === c.id)), ...newComps];
    if (newDerived.length || !takeCalib) ws.derived = newDerived.length ? newDerived : undefined;
    if (!ws.derived) delete ws.derived;
  } else {
    ws.populations = [...ws.populations, ...newPops];
    ws.worksheets = [...ws.worksheets, ...newSheets];
    ws.tables = [...ws.tables, ...newTables];
    ws.compensations = [...ws.compensations, ...newComps];
    if (newDerived.length) ws.derived = [...(ws.derived ?? []), ...newDerived];
  }

  // channel labels, axis scales, figure style, kind of experiment
  ws.channelLabels = { ...ws.channelLabels, ...Object.fromEntries(Object.entries(t.channelLabels).map(([k, v]) => [ch(k), v])) };
  if (opts.scales !== false) {
    ws.scales = { ...ws.scales, ...Object.fromEntries(Object.entries(t.scales).map(([k, v]) => [ch(k), v])) };
    if (t.instrumentScales)
      ws.instrumentScales = {
        ...ws.instrumentScales,
        ...Object.fromEntries(Object.entries(t.instrumentScales).map(([inst, m]) => [inst, { ...(ws.instrumentScales?.[inst] ?? {}), ...Object.fromEntries(Object.entries(m).map(([k, v]) => [ch(k), v])) }])),
      };
  }
  if (opts.style !== false) ws.style = { ...ws.style, ...t.style };
  if (t.setup) ws.setup = { ...t.setup };
  if (t.plateView) {
    const pv: PlateViewSettings = { ...t.plateView, stat: { ...t.plateView.stat, id: uid('col') } };
    mapStat(pv.stat, ch, pop);
    ws.plateView = pv;
  }

  const mapped = Object.entries(map).filter(([from, to]) => from !== to);
  return {
    populations: newPops.length,
    plots: newSheets.reduce((a, s) => a + s.items.filter((i) => i.kind === 'plot').length, 0),
    tables: newTables.length,
    sheets: newSheets.length,
    mapped,
    notes,
    firstSheetId: newSheets[0]?.id ?? null,
  };
}

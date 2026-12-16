// Analysis templates: what a template holds, how its parameters are matched to the channels of new files, and that
// applying one to freshly loaded files gives the same gates with the same event counts. IndexedDB: fake-indexeddb.
import 'fake-indexeddb/auto';
import { engine } from '../src/core/engine';
import { writeFcs } from '../src/core/fcs';
import { defaultPlotOptions, emptyWorkspace, popById, uid, type GateGeom, type PlotItem, type Population, type StatColumn, type TableDef, type Workspace } from '../src/core/model';
import { applyTemplateInto, makeTemplateDoc, planChannelMap, templateChannels, unmatchedChannels, type TemplateDoc } from '../src/core/template';
import { newBlankWorkspace, serializeWorkspace, templateWorkspace, parseWorkspace } from '../src/io/files';
import { applyPendingTemplate, autoTemplateId, deleteTemplate, exportTemplateFile, getTemplate, listTemplates, parseTemplateFile, putTemplate, saveCurrentAsTemplate, setAutoTemplate, templateOfCurrent, useTemplateForNext } from '../src/io/templates';
import { loadFcsFiles, setStarterHook, useStore } from '../src/state/store';
import { produce } from 'immer';

const G = globalThis as unknown as Record<string, unknown>;
const st = () => useStore.getState();
const w = () => useStore.getState().ws;

const pop = (id: string, name: string, parentId: string | null, gate: GateGeom, extra: Partial<Population> = {}): Population => ({ id, name, parentId, gate, color: '#123456', ...extra });

const plot = (id: string, x: string, y: string, population = 'root'): PlotItem => ({
  id,
  kind: 'plot',
  plotType: 'pseudo',
  xParam: x,
  yParam: y,
  layers: [{ id: 'ly_' + id, sample: 's1', population }],
  options: defaultPlotOptions(),
  x: 10,
  y: 10,
  w: 200,
  h: 180,
});

const col = (id: string, population: string, stat: StatColumn['stat'], channel?: string): StatColumn => ({ id, population, stat, ...(channel ? { channel } : {}) });

/** A workspace with a small gating tree, a plot, a statistics table and axis scales. */
function source(): Workspace {
  const ws = emptyWorkspace();
  ws.name = 'EV panel';
  ws.samples = [
    {
      id: 's1',
      name: 's1',
      fileName: 's1.fcs',
      fileSize: 0,
      eventCount: 10,
      channels: [
        { name: 'VSSC-A', label: 'violet SSC', range: 262144 },
        { name: 'FITC-A', label: 'CD9', range: 262144 },
      ],
      compId: null,
    },
  ];
  ws.populations = [
    pop('p1', 'EVs', null, { type: 'range', x: 'VSSC-A', min: 25, max: Infinity }),
    pop('p2', 'CD9+', 'p1', { type: 'rect', x: 'VSSC-A', y: 'FITC-A', xmin: 25, xmax: Infinity, ymin: 6, ymax: Infinity }),
    pop('p3', 'not CD9', null, { type: 'bool', op: 'and', operands: ['p1', '!p2'] }),
  ];
  ws.worksheets[0].items = [plot('i1', 'VSSC-A', 'FITC-A', 'p1')];
  ws.tables = [{ id: 't1', name: 'Summary', sampleSet: 'all', columns: [col('c1', 'p2', 'count'), col('c2', 'p2', 'median', 'FITC-A'), col('c3', 'p2', 'freqOf', undefined)] } satisfies TableDef];
  ws.tables[0].columns[2].ofPopulation = 'p1';
  ws.scales = { 'VSSC-A': { type: 'log', min: 1, max: 1e6 }, 'FITC-A': { type: 'log', min: 1, max: 1e6 } };
  ws.channelLabels = { 'FITC-A': 'CD9' };
  return ws;
}

function docOf(ws: Workspace, name = 'EV panel'): TemplateDoc {
  const channels = ws.samples.flatMap((s) => s.channels.map((c) => ({ name: c.name, label: c.label })));
  return makeTemplateDoc(templateWorkspace(ws), name, channels, { source: ws.name });
}

const apply = (target: Workspace, doc: TemplateDoc, opts: Parameters<typeof applyTemplateInto>[2] = {}) => {
  let res!: ReturnType<typeof applyTemplateInto>;
  const next = produce(target, (d) => {
    res = applyTemplateInto(d, doc, opts);
  });
  return { ws: next, res };
};

describe('what a template holds', () => {
  it('lists the channels of gates, plots, tables and scales, but not channels the workspace computes itself', () => {
    const ws = source();
    ws.derived = [
      {
        kind: 'size',
        id: 'd1',
        name: 'Size',
        channel: 'VSSC-A',
        nm2PerAu: 1,
        setup: {} as never,
        model: {} as never,
        outputs: [{ name: 'Diameter (nm)', range: 1000, unit: 'nm' }],
      },
    ];
    ws.worksheets[0].items.push(plot('i2', 'Diameter (nm)', 'FITC-A'));
    const chans = templateChannels(ws).sort();
    expect(chans).toEqual(['FITC-A', 'VSSC-A']);
  });

  it('keeps gates, plots, tables and scales, and drops the samples', () => {
    const doc = docOf(source());
    expect(doc.workspace.samples).toHaveLength(0);
    expect(doc.populations).toBe(3);
    expect(doc.plots).toBe(1);
    expect(doc.tables).toBe(1);
    expect(doc.channels.map((c) => c.name).sort()).toEqual(['FITC-A', 'VSSC-A']);
    // the label the channel had is kept, so other exports of the same panel can be matched by it
    expect(doc.channels.find((c) => c.name === 'FITC-A')?.label).toBe('CD9');
  });
});

describe('matching the parameters of a template to the channels of new files', () => {
  const need = [{ name: 'VSSC-A', label: 'violet SSC' }, { name: 'FITC-A', label: 'CD9' }];

  it('matches by name, ignoring case and punctuation', () => {
    expect(planChannelMap(need, [{ name: 'VSSC-A' }, { name: 'FITC-A' }])).toEqual({ 'VSSC-A': 'VSSC-A', 'FITC-A': 'FITC-A' });
    expect(planChannelMap(need, [{ name: 'vssc_a' }, { name: 'fitc a' }])).toEqual({ 'VSSC-A': 'vssc_a', 'FITC-A': 'fitc a' });
  });

  it('matches by the label the channel had when the template was saved', () => {
    // an export that names the detector differently but labels it as the template's channel
    const map = planChannelMap(need, [{ name: 'SSC_1-A', label: 'VSSC-A' }, { name: 'FL1-A', label: 'FITC-A' }]);
    expect(map).toEqual({ 'VSSC-A': 'SSC_1-A', 'FITC-A': 'FL1-A' });
  });

  it('leaves out what it cannot match, and names it', () => {
    const have = [{ name: 'VSSC-A' }];
    const map = planChannelMap(need, have);
    expect(map).toEqual({ 'VSSC-A': 'VSSC-A' });
    expect(unmatchedChannels(need, map, have)).toEqual(['FITC-A']);
  });
});

describe('applying a template', () => {
  it('copies gates, plots and tables with new ids and keeps every reference', () => {
    const doc = docOf(source());
    const { ws, res } = apply(emptyWorkspace(), doc);
    expect(res.populations).toBe(3);
    expect(ws.populations.map((p) => p.name)).toEqual(['EVs', 'CD9+', 'not CD9']);
    // ids are new
    expect(ws.populations.some((p) => ['p1', 'p2', 'p3'].includes(p.id))).toBe(false);
    const evs = ws.populations[0];
    const cd9 = ws.populations[1];
    const not = ws.populations[2];
    expect(cd9.parentId).toBe(evs.id);
    // Boolean operands follow the new ids, the "!" stays
    expect(not.gate).toEqual({ type: 'bool', op: 'and', operands: [evs.id, '!' + cd9.id] });
    // the plot shows the copied population, not the old id
    const item = ws.worksheets[0].items[0] as PlotItem;
    expect(item.layers[0].population).toBe(evs.id);
    expect(item.layers[0].sample).toBe('active');
    // table columns too
    expect(ws.tables[0].columns.map((c) => c.population)).toEqual([cd9.id, cd9.id, cd9.id]);
    expect(ws.tables[0].columns[2].ofPopulation).toBe(evs.id);
    // axis scales and labels come along
    expect(ws.scales['VSSC-A']).toEqual({ type: 'log', min: 1, max: 1e6 });
    expect(ws.channelLabels['FITC-A']).toBe('CD9');
  });

  it('keeps infinite gate bounds', () => {
    const doc = docOf(source());
    const { ws } = apply(emptyWorkspace(), doc);
    const g = ws.populations[0].gate as Extract<GateGeom, { type: 'range' }>;
    expect(g.max).toBe(Infinity);
  });

  it('renames the parameters to the channels of the new files', () => {
    const doc = docOf(source());
    const { ws } = apply(emptyWorkspace(), doc, { map: { 'VSSC-A': 'SSC_1-A', 'FITC-A': 'FL1-A' } });
    expect((ws.populations[0].gate as { x: string }).x).toBe('SSC_1-A');
    const rect = ws.populations[1].gate as Extract<GateGeom, { type: 'rect' }>;
    expect([rect.x, rect.y]).toEqual(['SSC_1-A', 'FL1-A']);
    const item = ws.worksheets[0].items[0] as PlotItem;
    expect([item.xParam, item.yParam]).toEqual(['SSC_1-A', 'FL1-A']);
    expect(ws.tables[0].columns[1].channel).toBe('FL1-A');
    expect(Object.keys(ws.scales).sort()).toEqual(['FL1-A', 'SSC_1-A']);
  });

  it('replaces what is there, or adds to it without name clashes', () => {
    const doc = docOf(source());
    const before = produce(emptyWorkspace(), (d) => {
      d.populations = [pop('x1', 'EVs', null, { type: 'range', x: 'VSSC-A', min: 0, max: 1 })];
      d.worksheets[0].items = [plot('old', 'a', 'b')];
      d.worksheets[0].name = 'Worksheet 1';
    });
    const rep = apply(before, doc, { mode: 'replace' }).ws;
    expect(rep.populations).toHaveLength(3);
    expect(rep.worksheets).toHaveLength(1);
    expect(rep.worksheets[0].items).toHaveLength(1);

    const add = apply(before, doc, { mode: 'add' }).ws;
    expect(add.populations).toHaveLength(4);
    // the top-level population of the template gets a free name
    expect(add.populations.map((p) => p.name)).toEqual(['EVs', 'EVs 2', 'CD9+', 'not CD9']);
    expect(add.worksheets).toHaveLength(2);
    expect(add.worksheets[1].name).not.toBe(add.worksheets[0].name);
    // the old sheet keeps its item
    expect(add.worksheets[0].items[0].id).toBe('old');
  });

  it('applies twice without the two copies sharing ids', () => {
    const doc = docOf(source());
    const once = apply(emptyWorkspace(), doc, { mode: 'add' }).ws;
    const twice = apply(once, doc, { mode: 'add' }).ws;
    const ids = twice.populations.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(twice.populations).toHaveLength(6);
  });

  it('leaves the calibrations of the run the template comes from out unless they are asked for', () => {
    const ws = source();
    ws.derived = [{ kind: 'mesf', id: 'd1', name: 'MESF', channel: 'FITC-A', unit: 'MESF', fit: { method: 'log', slope: 1, intercept: 0, r2: 1 }, outputs: [{ name: 'FITC-A (MESF)', range: 1e6 }] }];
    const doc = docOf(ws);
    const off = apply(emptyWorkspace(), doc, { calibrations: false }).ws;
    expect(off.derived ?? []).toHaveLength(0);
    const on = apply(emptyWorkspace(), doc, { calibrations: true }).ws;
    expect(on.derived).toHaveLength(1);
    expect(on.derived![0].id).not.toBe('d1');
  });

  it('survives being saved and read again (file or browser storage)', () => {
    const doc = docOf(source());
    const text = JSON.stringify({ ...doc, workspace: JSON.parse(serializeWorkspace(doc.workspace)) as unknown });
    const back = parseTemplateFile(text, 'EV panel.template.flowstate.json');
    const { ws } = apply(emptyWorkspace(), back);
    expect(ws.populations.map((p) => p.name)).toEqual(['EVs', 'CD9+', 'not CD9']);
    expect((ws.populations[0].gate as { max: number }).max).toBe(Infinity);
  });

  it('reads a plain workspace file as a template', () => {
    const text = serializeWorkspace(source());
    const doc = parseTemplateFile(text, 'analysis.flowstate.json');
    expect(doc.workspace.samples).toHaveLength(0);
    expect(doc.populations).toBe(3);
    expect(parseWorkspace(serializeWorkspace(doc.workspace)).populations).toHaveLength(3);
  });
});

// ---------------------------------------------------------------- end to end, with data

function fcs(name: string, channels: { name: string; label?: string }[], cols: number[][]): File {
  return new File(
    [
      writeFcs({
        channels: channels.map((c) => ({ name: c.name, label: c.label, range: 262144 })),
        data: cols.map((c) => Float32Array.from(c)),
        keywords: { $CYT: 'CytoFLEX' },
      }) as BlobPart,
    ],
    name,
  );
}

/** 10 events: VSSC-A 10..100, FITC-A 1..10. */
const ramp = (k: number) => Array.from({ length: 10 }, (_, i) => (i + 1) * k);

describe('a template on newly opened files', () => {
  const ls = new Map<string, string>();
  beforeAll(() => {
    G.localStorage = { getItem: (k: string) => ls.get(k) ?? null, setItem: (k: string, v: string) => void ls.set(k, String(v)), removeItem: (k: string) => void ls.delete(k) };
  });
  afterAll(() => {
    delete G.localStorage;
    setStarterHook(null);
  });
  beforeEach(() => {
    for (const id of [...engine.samples.keys()]) engine.removeSample(id);
    st().replaceWorkspace(emptyWorkspace());
    useTemplateForNext(null);
    setStarterHook(null);
  });

  it('is saved from the open analysis and applied to the next files, with the gates counting events', async () => {
    // an analysis to learn from
    await loadFcsFiles([fcs('run1.fcs', [{ name: 'VSSC-A' }, { name: 'FITC-A', label: 'CD9' }], [ramp(10), ramp(1)])], undefined, { noPrompt: true });
    const s1 = w().samples[0].id;
    st().update((ws) => {
      ws.name = 'Run 1';
      ws.populations = [
        pop('p1', 'EVs', null, { type: 'range', x: 'VSSC-A', min: 25, max: Infinity }),
        pop('p2', 'CD9+', 'p1', { type: 'range', x: 'FITC-A', min: 6, max: Infinity }),
      ];
      ws.worksheets[0].items = [plot('i1', 'VSSC-A', 'FITC-A', 'p1')];
    });
    expect(engine.count(w(), s1, 'p1')).toBe(8); // VSSC-A 30..100
    expect(engine.count(w(), s1, 'p2')).toBe(5); // and FITC-A 6..10

    const doc = await saveCurrentAsTemplate('EV standard', { note: 'CytoFLEX nano' });
    expect(doc).not.toBeNull();
    expect((await listTemplates()).map((m) => m.name)).toContain('EV standard');

    // a new analysis started with that template: the files bring their own channel names
    newBlankWorkspace();
    setStarterHook((key) => applyPendingTemplate(key));
    useTemplateForNext(doc);
    await loadFcsFiles([fcs('run2.fcs', [{ name: 'SSC_1-A', label: 'VSSC-A' }, { name: 'FL1-A', label: 'CD9' }], [ramp(10), ramp(1)])], undefined, { noPrompt: true });

    const s2 = w().samples[0].id;
    expect(w().populations.map((p) => p.name)).toEqual(['EVs', 'CD9+']);
    // the gates were matched to the channels of the new file and count the same events
    expect((w().populations[0].gate as { x: string }).x).toBe('SSC_1-A');
    expect(engine.count(w(), s2, w().populations[0].id)).toBe(8);
    expect(engine.count(w(), s2, w().populations[1].id)).toBe(5);
    // the plot came along, on the new channels, and no starter plots were made
    const items = w().worksheets[w().worksheets.length - 1].items;
    expect(items).toHaveLength(1);
    expect((items[0] as PlotItem).xParam).toBe('SSC_1-A');

    // one undo takes the files and the template back together
    st().undo();
    expect(w().samples).toHaveLength(0);
    expect(w().populations).toHaveLength(0);
  });

  it('is used for every new analysis once it is set as the template for new files, and only while it is', async () => {
    await loadFcsFiles([fcs('a.fcs', [{ name: 'VSSC-A' }, { name: 'FITC-A' }], [ramp(10), ramp(1)])], undefined, { noPrompt: true });
    st().update((ws) => {
      ws.populations = [pop('p1', 'EVs', null, { type: 'range', x: 'VSSC-A', min: 25, max: Infinity })];
      ws.worksheets[0].items = [plot('i1', 'VSSC-A', 'FITC-A', 'p1')];
    });
    const doc = (await saveCurrentAsTemplate('Routine'))!;
    setAutoTemplate(doc.id, doc);
    expect(autoTemplateId()).toBe(doc.id);

    newBlankWorkspace();
    setStarterHook((key) => applyPendingTemplate(key));
    await loadFcsFiles([fcs('b.fcs', [{ name: 'VSSC-A' }, { name: 'FITC-A' }], [ramp(10), ramp(1)])], undefined, { noPrompt: true });
    expect(w().populations.map((p) => p.name)).toEqual(['EVs']);

    // switched off again: the next analysis gets the usual starter plots and no gates
    setAutoTemplate(null);
    newBlankWorkspace();
    await loadFcsFiles([fcs('c.fcs', [{ name: 'VSSC-A' }, { name: 'FITC-A' }], [ramp(10), ramp(1)])], undefined, { noPrompt: true });
    expect(w().populations).toHaveLength(0);
    expect(w().worksheets[0].items.length).toBeGreaterThan(0);

    await deleteTemplate(doc.id);
    expect((await listTemplates()).some((m) => m.id === doc.id)).toBe(false);
  });

  it('does not touch an analysis that already has gates', async () => {
    const doc = docOf(source(), 'Other');
    await putTemplate(doc);
    newBlankWorkspace();
    st().update((ws) => {
      ws.populations = [pop('own', 'My gate', null, { type: 'range', x: 'VSSC-A', min: 0, max: 1 })];
    });
    setStarterHook((key) => applyPendingTemplate(key));
    useTemplateForNext(doc);
    await loadFcsFiles([fcs('d.fcs', [{ name: 'VSSC-A' }, { name: 'FITC-A' }], [ramp(10), ramp(1)])], undefined, { noPrompt: true });
    expect(w().populations.map((p) => p.name)).toEqual(['My gate']);
  });

  it('keeps a template in this browser and reads it back whole', async () => {
    await loadFcsFiles([fcs('e.fcs', [{ name: 'VSSC-A' }, { name: 'FITC-A' }], [ramp(10), ramp(1)])], undefined, { noPrompt: true });
    st().update((ws) => {
      ws.populations = [pop('p1', 'EVs', null, { type: 'range', x: 'VSSC-A', min: 25, max: Infinity })];
    });
    const saved = (await saveCurrentAsTemplate('Stored'))!;
    const back = await getTemplate(saved.id);
    expect(back).not.toBeNull();
    expect(back!.workspace.populations[0].name).toBe('EVs');
    expect((back!.workspace.populations[0].gate as { max: number }).max).toBe(Infinity);
    await deleteTemplate(saved.id);
  });

  it('offers the open analysis as a template without its samples or plate layouts', async () => {
    await loadFcsFiles([fcs('f.fcs', [{ name: 'VSSC-A' }, { name: 'FITC-A' }], [ramp(10), ramp(1)])], undefined, { noPrompt: true });
    st().update((ws) => {
      ws.plates = [{ name: 'Plate 1', rows: 8, cols: 12 }];
      ws.populations = [pop('p1', 'EVs', null, { type: 'range', x: 'VSSC-A', min: 25, max: Infinity })];
    });
    const doc = templateOfCurrent('From open');
    expect(doc.workspace.samples).toHaveLength(0);
    expect(doc.workspace.plates).toBeUndefined();
    expect(doc.source).toBe(w().name);
  });
});

// the file export path is exercised for its JSON only (no download in Node)
describe('template files', () => {
  it('writes a document that can be read back', async () => {
    const doc = docOf(source());
    const text = JSON.stringify({ ...doc, workspace: JSON.parse(serializeWorkspace(doc.workspace)) as unknown });
    expect(parseTemplateFile(text).populations).toBe(3);
    expect(typeof exportTemplateFile).toBe('function');
    expect(uid('x')).toMatch(/^x_/);
    expect(popById(apply(emptyWorkspace(), doc).ws, 'nope')).toBeUndefined();
  });
});

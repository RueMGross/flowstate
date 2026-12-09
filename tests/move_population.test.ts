// Moving a population to another parent (drag-and-drop in the population tree, "Move under…" in the menus and the
// plot title menu): the gate is kept and re-evaluated on the new parent's events; cycles are refused.
import { engine, Engine } from '../src/core/engine';
import type { FcsDataset } from '../src/core/fcs';
import { emptyWorkspace, popById, type GateGeom, type Population, type Workspace } from '../src/core/model';
import { movePopulation, movePopulationReason, useStore } from '../src/state/store';

function ds(names: string[], cols: number[][]): FcsDataset {
  return { channels: names.map((name) => ({ name, label: '', range: 262144 })), data: cols.map((c) => Float32Array.from(c)), eventCount: cols[0].length, keywords: {}, warnings: [] } as unknown as FcsDataset;
}

const pop = (id: string, name: string, parentId: string | null, gate: GateGeom, extra: Partial<Population> = {}): Population => ({ id, name, parentId, gate, color: '#000', ...extra });

/**
 * One sample, 10 events, FSC-A and PE-A both 1..10 (×10 for FSC):
 * Cells = FSC-A > 25 (events 3..10), PE+ = PE-A >= 6 (events 6..10) under Cells, Small = FSC-A <= 75 (events 1..7).
 */
function fixture(): { ws: Workspace; eng: Engine } {
  const eng = new Engine();
  const ramp = (k: number) => Array.from({ length: 10 }, (_, i) => (i + 1) * k);
  eng.addSample('s1', ds(['FSC-A', 'PE-A'], [ramp(10), ramp(1)]));
  const ws = emptyWorkspace();
  ws.samples = [{ id: 's1', name: 's1', fileName: 's1.fcs', fileSize: 0, eventCount: 10, channels: [
    { name: 'FSC-A', label: '', range: 262144 },
    { name: 'PE-A', label: '', range: 262144 },
  ], compId: null }];
  ws.populations = [
    pop('cells', 'Cells', null, { type: 'range', x: 'FSC-A', min: 25, max: Infinity }),
    pop('pe', 'PE+', 'cells', { type: 'range', x: 'PE-A', min: 6, max: Infinity }),
    pop('small', 'Small', null, { type: 'range', x: 'FSC-A', min: -Infinity, max: 75 }),
  ];
  return { ws, eng };
}

function reset(ws: Workspace, eng: Engine) {
  for (const id of [...engine.samples.keys()]) engine.removeSample(id);
  for (const [id, sd] of eng.samples) engine.addSample(id, sd.ds);
  useStore.getState().replaceWorkspace(ws);
  useStore.setState({ ui: { ...useStore.getState().ui, toasts: [], dialog: null, selectedPopId: null, selectedItemIds: [], selectedSampleIds: [], activeSampleId: 's1', sampleFilter: 'all' } });
}
const w = () => useStore.getState().ws;
const toasts = () => useStore.getState().ui.toasts.map((t) => t.text);

describe('moving a population to another parent', () => {
  it('keeps the gate and counts the events of the new parent', () => {
    const { ws, eng } = fixture();
    reset(ws, eng);
    expect(engine.count(w(), 's1', 'pe')).toBe(5); // PE-A 6..10 within Cells (3..10)
    expect(movePopulation('pe', 'small')).toBe(true);
    expect(popById(w(), 'pe')!.parentId).toBe('small');
    expect(popById(w(), 'pe')!.gate).toEqual(ws.populations[1].gate);
    expect(engine.count(w(), 's1', 'pe')).toBe(2); // PE-A 6..10 within Small (1..7): events 6 and 7
    // and back to All Events
    expect(movePopulation('pe', null)).toBe(true);
    expect(popById(w(), 'pe')!.parentId).toBeNull();
    expect(engine.count(w(), 's1', 'pe')).toBe(5);
  });

  it("'root' and null both mean All Events, and a move to the parent it already has does nothing", () => {
    const { ws, eng } = fixture();
    reset(ws, eng);
    expect(movePopulation('pe', 'root')).toBe(true);
    expect(popById(w(), 'pe')!.parentId).toBeNull();
    expect(movePopulation('pe', null)).toBe(false);
    expect(movePopulation('cells', 'root')).toBe(false);
  });

  it('refuses a population as its own parent, a parent below it, and a Boolean gate that uses it', () => {
    const { ws, eng } = fixture();
    ws.populations.push(pop('deep', 'Deep', 'pe', { type: 'range', x: 'PE-A', min: 8, max: Infinity }));
    ws.populations.push(pop('and', 'Cells and Small', null, { type: 'bool', op: 'and', operands: ['cells', 'small'] }));
    reset(ws, eng);
    expect(movePopulationReason(w(), 'cells', 'cells')).toMatch(/own parent/);
    expect(movePopulationReason(w(), 'cells', 'pe')).toMatch(/lies below/);
    expect(movePopulationReason(w(), 'cells', 'deep')).toMatch(/lies below/);
    // 'and' is gated on 'cells': putting 'cells' under it would be a cycle
    expect(movePopulationReason(w(), 'cells', 'and')).toMatch(/gated on 'Cells'/);
    expect(movePopulation('cells', 'and')).toBe(false);
    expect(popById(w(), 'cells')!.parentId).toBeNull();
    expect(toasts().join(' ')).toMatch(/gated on 'Cells'/);
    // the Boolean gate itself may move under one of its operands (it needs them, they do not need it)
    expect(movePopulationReason(w(), 'and', 'cells')).toBeNull();
  });

  it('moves the regions of a quadrant gate together', () => {
    const { ws, eng } = fixture();
    const q = (id: string, quadrant: 'UR' | 'UL' | 'LL' | 'LR'): Population =>
      pop(id, id, 'cells', { type: 'quadrant', x: 'FSC-A', y: 'PE-A', cx: 55, cy: 5.5, quadrant, groupId: 'q1' });
    ws.populations.push(q('q_ur', 'UR'), q('q_ul', 'UL'), q('q_ll', 'LL'), q('q_lr', 'LR'));
    reset(ws, eng);
    expect(movePopulation('q_ur', 'small')).toBe(true);
    for (const id of ['q_ur', 'q_ul', 'q_ll', 'q_lr']) expect(popById(w(), id)!.parentId).toBe('small');
  });

  it('gives a name a new sibling already has a number, and Undo puts everything back', () => {
    const { ws, eng } = fixture();
    ws.populations.push(pop('pe2', 'PE+', 'small', { type: 'range', x: 'PE-A', min: 9, max: Infinity }));
    reset(ws, eng);
    expect(movePopulation('pe', 'small')).toBe(true);
    expect(popById(w(), 'pe')!.name).toBe('PE+ 2');
    expect(popById(w(), 'pe2')!.name).toBe('PE+');
    expect(toasts().join(' ')).toMatch(/Moved 'PE\+' under 'Small'/);
    useStore.getState().undo();
    expect(popById(w(), 'pe')!.name).toBe('PE+');
    expect(popById(w(), 'pe')!.parentId).toBe('cells');
  });

  it('says so when the moved population no longer applies to the active sample', () => {
    const { ws, eng } = fixture();
    ws.groups = [{ id: 'g1', name: 'G1', sampleIds: [] }];
    ws.populations.push(pop('other', 'Other group', null, { type: 'range', x: 'FSC-A', min: 0, max: Infinity }, { scope: { groups: ['g1'] } }));
    reset(ws, eng);
    expect(movePopulation('pe', 'other')).toBe(true);
    expect(toasts().join(' ')).toMatch(/does not apply to the active sample/);
  });
});

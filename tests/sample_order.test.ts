// Sample order (feedback: tubes stayed in the order they were loaded): drag and drop, move up / down / to top / to
// bottom, sorting by name, acquisition time, well and file name; with a group shown only its samples change places.
import { emptyWorkspace, type SampleRef } from '../src/core/model';
import { engine } from '../src/core/engine';
import { useStore } from '../src/state/store';
import { acquisitionTime, dropSamples, fcsDate, fcsTime, insertWithin, moveSamples, moveWithin, placeSubset, sortedWithin, sortSamples } from '../src/state/sampleOrder';

const ref = (id: string, extra: Partial<SampleRef> = {}): SampleRef => ({ id, name: id, fileName: `${id}.fcs`, eventCount: 100, channels: [], ...extra }) as SampleRef;

function setup(samples: SampleRef[], groups: { id: string; name: string; sampleIds: string[] }[] = []) {
  for (const id of [...engine.samples.keys()]) engine.removeSample(id);
  const ws = emptyWorkspace();
  ws.samples = samples;
  ws.groups = groups as typeof ws.groups;
  useStore.getState().replaceWorkspace(ws);
}
const order = () => useStore.getState().ws.samples.map((s) => s.id);

describe('order helpers', () => {
  it('moves a sample or a block up and down, and to the top or bottom', () => {
    const s = ['a', 'b', 'c', 'd', 'e'];
    expect(moveWithin(s, ['c'], 'up')).toEqual(['a', 'c', 'b', 'd', 'e']);
    expect(moveWithin(s, ['c'], 'down')).toEqual(['a', 'b', 'd', 'c', 'e']);
    expect(moveWithin(s, ['b', 'c'], 'up')).toEqual(['b', 'c', 'a', 'd', 'e']);
    expect(moveWithin(s, ['a', 'c'], 'up')).toEqual(['a', 'c', 'b', 'd', 'e']); // the first stays, the other moves
    expect(moveWithin(s, ['b', 'd'], 'down')).toEqual(['a', 'c', 'b', 'e', 'd']);
    expect(moveWithin(s, ['d', 'b'], 'top')).toEqual(['b', 'd', 'a', 'c', 'e']); // in list order, not selection order
    expect(moveWithin(s, ['a'], 'bottom')).toEqual(['b', 'c', 'd', 'e', 'a']);
    expect(moveWithin(s, ['a'], 'up')).toEqual(s);
    expect(moveWithin(s, ['x'], 'up')).toEqual(s);
  });

  it('drops samples before or after another one', () => {
    const s = ['a', 'b', 'c', 'd', 'e'];
    expect(insertWithin(s, ['e'], 'b', false)).toEqual(['a', 'e', 'b', 'c', 'd']);
    expect(insertWithin(s, ['a'], 'c', true)).toEqual(['b', 'c', 'a', 'd', 'e']);
    expect(insertWithin(s, ['a', 'b'], 'e', true)).toEqual(['c', 'd', 'e', 'a', 'b']);
    expect(insertWithin(s, ['d', 'b'], 'a', false)).toEqual(['b', 'd', 'a', 'c', 'e']);
    // onto one of the dragged samples: they close ranks there
    expect(insertWithin(s, ['b', 'd'], 'd', false)).toEqual(['a', 'c', 'b', 'd', 'e']);
    expect(insertWithin(s, ['a', 'b'], 'a', false)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('puts a reordered subset back into its own places', () => {
    expect(placeSubset(['a', 'b', 'c', 'd', 'e'], ['d', 'b'])).toEqual(['a', 'd', 'c', 'b', 'e']);
  });

  it('reads FCS dates and start times', () => {
    expect(fcsDate('29-OCT-2026')).toBe(Date.UTC(2026, 9, 29));
    expect(fcsDate('2026-10-29')).toBe(Date.UTC(2026, 9, 29));
    expect(fcsDate('29.10.2026')).toBe(Date.UTC(2026, 9, 29));
    expect(fcsDate('10/29/2026')).toBe(Date.UTC(2026, 9, 29));
    expect(fcsDate('29-Oct-26')).toBe(Date.UTC(2026, 9, 29));
    expect(fcsDate('')).toBeNull();
    expect(fcsTime('14:32:05')).toBe(((14 * 60 + 32) * 60 + 5) * 1000);
    expect(fcsTime('14:32:05.50')).toBe(((14 * 60 + 32) * 60 + 5) * 1000 + 500);
    expect(fcsTime('14:32:05:30')).toBe(((14 * 60 + 32) * 60 + 5) * 1000 + 500); // 30/60 s (FCS 2.0 / 3.0)
    expect(fcsTime('x')).toBeNull();
    expect(acquisitionTime({ info: { Date: '30-OCT-2026', Start: '08:00:00' } })).toBeGreaterThan(acquisitionTime({ info: { Date: '29-OCT-2026', Start: '23:00:00' } })!);
  });

  it('sorts by name (naturally), time, well and file; samples without the value go last, ties keep their order', () => {
    const ss = [
      ref('t10', { name: 'Tube 10', fileName: 'c.fcs', info: { Date: '29-OCT-2026', Start: '10:05:00' } }),
      ref('t2', { name: 'Tube 2', fileName: 'a.fcs', info: { Date: '29-OCT-2026', Start: '10:20:00' } }),
      ref('ctl', { name: 'control', fileName: 'b.fcs', well: 'B01', plate: 'P1' }),
      ref('t1', { name: 'Tube 1', fileName: 'd.fcs', info: { Date: '29-OCT-2026', Start: '09:50:00' }, well: 'A02', plate: 'P1' }),
    ];
    const ids = ss.map((s) => s.id);
    expect(sortedWithin(ss, ids, 'name')).toEqual(['ctl', 't1', 't2', 't10']);
    expect(sortedWithin(ss, ids, 'nameDesc')).toEqual(['t10', 't2', 't1', 'ctl']);
    expect(sortedWithin(ss, ids, 'time')).toEqual(['t1', 't10', 't2', 'ctl']);
    expect(sortedWithin(ss, ids, 'well')).toEqual(['t1', 'ctl', 't10', 't2']);
    expect(sortedWithin(ss, ids, 'file')).toEqual(['t2', 'ctl', 't10', 't1']);
    expect(sortedWithin(ss, ids, 'reverse')).toEqual(['t1', 'ctl', 't2', 't10']);
  });
});

describe('in the workspace', () => {
  it('moves, drops and sorts samples as one undo step each', () => {
    setup(['a', 'b', 'c', 'd'].map((id) => ref(id)));
    moveSamples(['c'], 'top');
    expect(order()).toEqual(['c', 'a', 'b', 'd']);
    dropSamples(['a'], 'd', true);
    expect(order()).toEqual(['c', 'b', 'd', 'a']);
    useStore.getState().breakGroup();
    sortSamples('name');
    expect(order()).toEqual(['a', 'b', 'c', 'd']);
    useStore.getState().undo();
    expect(order()).toEqual(['c', 'b', 'd', 'a']);
    useStore.getState().undo();
    expect(order()).toEqual(['c', 'a', 'b', 'd']);
    useStore.getState().undo();
    expect(order()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('repeated Alt+Shift+arrow moves are one undo step', () => {
    setup(['a', 'b', 'c', 'd'].map((id) => ref(id)));
    moveSamples(['d'], 'up');
    moveSamples(['d'], 'up');
    moveSamples(['d'], 'up');
    expect(order()).toEqual(['d', 'a', 'b', 'c']);
    useStore.getState().undo();
    expect(order()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('with a group shown, only its samples change places', () => {
    setup(['a', 'x', 'b', 'y', 'c'].map((id) => ref(id)), [{ id: 'g', name: 'G', sampleIds: ['c', 'a', 'b'] }]);
    sortSamples('reverse', 'g');
    expect(order()).toEqual(['c', 'x', 'b', 'y', 'a']);
    moveSamples(['a'], 'top', 'g');
    expect(order()).toEqual(['a', 'x', 'c', 'y', 'b']);
    dropSamples(['b'], 'a', false, 'g');
    expect(order()).toEqual(['b', 'x', 'a', 'y', 'c']);
  });

  it('says so when the samples are already in that order', () => {
    setup(['a', 'b'].map((id) => ref(id)));
    useStore.setState({ ui: { ...useStore.getState().ui, toasts: [] } });
    expect(sortSamples('name')).toBe(false);
    expect(useStore.getState().ui.toasts.some((t) => /already in this order/.test(t.text))).toBe(true);
  });
});

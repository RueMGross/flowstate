// Order of the samples in the workspace (the sample list, statistics tables, charts and batch layouts follow it):
// drag and drop in the list, move up / down / to top / to bottom, and sorting by name, acquisition time, well or file.
// With a group shown, only that group's samples change places among the slots they hold; the others stay where they are.
import type { SampleRef } from '../core/model';
import { parseWell } from '../core/plate';
import { useStore } from './store';

const NATURAL = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export type SampleSortKey = 'name' | 'nameDesc' | 'time' | 'well' | 'file' | 'reverse';
export type SampleMove = 'up' | 'down' | 'top' | 'bottom';

export const SORT_LABELS: Record<SampleSortKey, string> = {
  name: 'Name (A to Z)',
  nameDesc: 'Name (Z to A)',
  time: 'Acquisition time',
  well: 'Plate and well',
  file: 'File name',
  reverse: 'Reverse order',
};

/**
 * The full order `all` with the samples of `scopeNewOrder` put, in that order, into the places the same samples hold
 * in `all` (everything else stays where it is).
 */
export function placeSubset(all: string[], scopeNewOrder: string[]): string[] {
  const inScope = new Set(scopeNewOrder);
  const out = [...all];
  let k = 0;
  for (let i = 0; i < out.length; i++) if (inScope.has(out[i])) out[i] = scopeNewOrder[k++];
  return out;
}

/** `scope` with the samples `ids` moved one place up / down (a block moves together), or to the top / bottom. */
export function moveWithin(scope: string[], ids: string[], to: SampleMove): string[] {
  const sel = new Set(ids.filter((id) => scope.includes(id)));
  if (!sel.size) return scope;
  if (to === 'top' || to === 'bottom') {
    const moved = scope.filter((id) => sel.has(id));
    const rest = scope.filter((id) => !sel.has(id));
    return to === 'top' ? [...moved, ...rest] : [...rest, ...moved];
  }
  const out = [...scope];
  if (to === 'up') {
    for (let i = 1; i < out.length; i++) if (sel.has(out[i]) && !sel.has(out[i - 1])) [out[i - 1], out[i]] = [out[i], out[i - 1]];
  } else {
    for (let i = out.length - 2; i >= 0; i--) if (sel.has(out[i]) && !sel.has(out[i + 1])) [out[i], out[i + 1]] = [out[i + 1], out[i]];
  }
  return out;
}

/** `scope` with the samples `ids` (in their current order) put before `target`, or after it with `after`. */
export function insertWithin(scope: string[], ids: string[], target: string, after: boolean): string[] {
  const sel = new Set(ids.filter((id) => scope.includes(id)));
  if (!sel.size || !scope.includes(target)) return scope;
  const moved = scope.filter((id) => sel.has(id));
  const rest = scope.filter((id) => !sel.has(id));
  if (sel.has(target)) {
    // dropped onto one of the moved samples: they close ranks there (around the first one that is not moved)
    const i = scope.indexOf(target);
    let j = after ? i + 1 : i - 1;
    while (j >= 0 && j < scope.length && sel.has(scope[j])) j += after ? 1 : -1;
    if (j < 0) return [...moved, ...rest];
    if (j >= scope.length) return [...rest, ...moved];
    return insertWithin(scope, ids, scope[j], !after);
  }
  const at = rest.indexOf(target) + (after ? 1 : 0);
  return [...rest.slice(0, at), ...moved, ...rest.slice(at)];
}

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/** Day of an FCS $DATE ("29-OCT-2026", "2026-10-29", "10/29/2026", "29.10.2026") as UTC milliseconds, or null. */
export function fcsDate(s: string | undefined): number | null {
  const t = (s ?? '').trim();
  if (!t) return null;
  let m = /^(\d{1,2})[-\s/.]([A-Za-z]{3})[A-Za-z]*[-\s/.](\d{2,4})$/.exec(t);
  if (m && MONTHS[m[2].toLowerCase()] !== undefined) return Date.UTC(year(m[3]), MONTHS[m[2].toLowerCase()], +m[1]);
  m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(t);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = /^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/.exec(t);
  if (m) return Date.UTC(year(m[3]), +m[2] - 1, +m[1]);
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(t);
  if (m) return Date.UTC(year(m[3]), +m[1] - 1, +m[2]);
  const p = Date.parse(t);
  return Number.isFinite(p) ? p : null;
}

function year(y: string): number {
  const n = +y;
  return y.length <= 2 ? (n < 70 ? 2000 + n : 1900 + n) : n;
}

/** Time of day of an FCS $BTIM ("14:32:05", "14:32:05.12", "14:32:05:30" with 1/60 s) in milliseconds, or null. */
export function fcsTime(s: string | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:([.:])(\d+))?/.exec((s ?? '').trim());
  if (!m) return null;
  let ms = ((+m[1] * 60 + +m[2]) * 60 + +(m[3] ?? 0)) * 1000;
  if (m[5]) ms += m[4] === ':' ? (+m[5] / 60) * 1000 : +`0.${m[5]}` * 1000;
  return ms;
}

/** When a sample was acquired (from its $DATE and $BTIM), as milliseconds, or null if its file does not say. */
export function acquisitionTime(s: Pick<SampleRef, 'info'>): number | null {
  const day = fcsDate(s.info?.Date);
  const time = fcsTime(s.info?.Start);
  if (day === null && time === null) return null;
  return (day ?? 0) + (time ?? 0);
}

/** `scope` (sample ids) sorted by `key`; ties and samples without the value keep their order (stable). */
export function sortedWithin(samples: SampleRef[], scope: string[], key: SampleSortKey): string[] {
  if (key === 'reverse') return [...scope].reverse();
  const by = new Map(samples.map((s) => [s.id, s]));
  const items = scope.map((id, i) => ({ id, i, s: by.get(id) }));
  const cmpNum = (a: number | null, b: number | null) => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : a - b);
  const wellKey = (s?: SampleRef) => {
    const w = s?.well ? parseWell(s.well) : null;
    return w ? w.row * 1000 + w.col : null;
  };
  items.sort((a, b) => {
    let c = 0;
    if (key === 'name') c = NATURAL.compare(a.s?.name ?? '', b.s?.name ?? '');
    else if (key === 'nameDesc') c = NATURAL.compare(b.s?.name ?? '', a.s?.name ?? '');
    else if (key === 'file') c = NATURAL.compare(a.s?.fileName ?? '', b.s?.fileName ?? '');
    else if (key === 'time') c = cmpNum(a.s ? acquisitionTime(a.s) : null, b.s ? acquisitionTime(b.s) : null);
    else if (key === 'well') {
      const pa = a.s?.well ? a.s.plate ?? '' : null;
      const pb = b.s?.well ? b.s.plate ?? '' : null;
      c = pa === null ? (pb === null ? 0 : 1) : pb === null ? -1 : NATURAL.compare(pa, pb) || cmpNum(wellKey(a.s), wellKey(b.s));
    }
    return c || a.i - b.i;
  });
  return items.map((x) => x.id);
}

/** How many of `scope` have what `key` sorts by (for the menu: "Acquisition time" needs $DATE / $BTIM). */
export function sortableCount(samples: SampleRef[], scope: string[], key: SampleSortKey): number {
  const set = new Set(scope);
  const ss = samples.filter((s) => set.has(s.id));
  if (key === 'time') return ss.filter((s) => acquisitionTime(s) !== null).length;
  if (key === 'well') return ss.filter((s) => !!s.well).length;
  return ss.length;
}

/** Put the workspace's samples into the order `ids` (all of them); one undo step per `key` gesture. */
function applyOrder(ids: string[], key?: string) {
  const st = useStore.getState();
  const cur = st.ws.samples.map((s) => s.id);
  if (ids.length !== cur.length || ids.every((id, i) => id === cur[i])) return false;
  st.update((w) => {
    const by = new Map(w.samples.map((s) => [s.id, s]));
    const next = ids.map((id) => by.get(id)).filter((s): s is NonNullable<typeof s> => !!s);
    if (next.length === w.samples.length) w.samples = next;
  }, key);
  return true;
}

/** The samples of the list as shown: all, or the group the list is filtered to. */
export function listScope(groupId?: string | null): string[] {
  const ws = useStore.getState().ws;
  const g = groupId ? ws.groups.find((x) => x.id === groupId) : undefined;
  return g ? ws.samples.filter((s) => g.sampleIds.includes(s.id)).map((s) => s.id) : ws.samples.map((s) => s.id);
}

/** Move samples up / down / to the top / to the bottom of the shown list (Alt+Shift+arrows, context menu). */
export function moveSamples(ids: string[], to: SampleMove, groupId?: string | null): boolean {
  const scope = listScope(groupId);
  const all = useStore.getState().ws.samples.map((s) => s.id);
  return applyOrder(placeSubset(all, moveWithin(scope, ids, to)), `sorder:${to}`);
}

/** Drop samples before (or after) another sample of the shown list. */
export function dropSamples(ids: string[], target: string, after: boolean, groupId?: string | null): boolean {
  const scope = listScope(groupId);
  const all = useStore.getState().ws.samples.map((s) => s.id);
  return applyOrder(placeSubset(all, insertWithin(scope, ids, target, after)));
}

/** Sort the shown list. */
export function sortSamples(key: SampleSortKey, groupId?: string | null): boolean {
  const st = useStore.getState();
  const scope = listScope(groupId);
  const all = st.ws.samples.map((s) => s.id);
  const changed = applyOrder(placeSubset(all, sortedWithin(st.ws.samples, scope, key)));
  if (!changed) st.toast(key === 'reverse' ? 'Nothing to reverse.' : `The samples are already in this order (${SORT_LABELS[key].toLowerCase()}).`, 'info');
  return changed;
}

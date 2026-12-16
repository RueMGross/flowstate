/**
 * Finding single-stained controls among the loaded files, and checking a spillover matrix against them.
 *
 * Everything here is computed from the data; nothing is asked of a model. The AI review (src/ai/comp.ts) only reads
 * the numbers this module produces.
 *
 * The check that decides whether a matrix is right is the residual one: compensate each single stain with the matrix,
 * then compare the positives with the negatives in every OTHER detector. Correctly compensated, the two medians
 * coincide; the residual is their difference in robust standard deviations of the negative population, which is what
 * over- and undercompensation look like on a plot. Positive = undercompensated, negative = overcompensated.
 */
import type { ControlDetail, ControlSpec } from './autocomp';
import { matchControlChannelByName } from './autocomp';
import { compensate, invertMatrix } from './compensation';
import type { Engine } from './engine';
import type { Workspace } from './model';

/** Residual above which a cell is called over- or undercompensated (in robust SD of the negatives). */
export const RESIDUAL_WARN = 0.5;
export const RESIDUAL_BAD = 1.5;
/** Condition number above which the inversion noticeably amplifies spread. */
export const CONDITION_WARN = 10;
/** Below this spillover there is no line to fit, so the R2 of the fit says nothing and is not reported. */
export const R2_MIN_SPILL = 0.01;

// ---------------------------------------------------------------- small statistics

function sortedValues(v: Float32Array, idx: ArrayLike<number>): Float32Array {
  const a = new Float32Array(idx.length);
  for (let i = 0; i < idx.length; i++) a[i] = v[idx[i]];
  a.sort();
  return a;
}

function quantileSorted(a: Float32Array, q: number): number {
  if (!a.length) return NaN;
  const pos = (a.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(a.length - 1, lo + 1);
  return a[lo] + (a[hi] - a[lo]) * (pos - lo);
}

const medianSorted = (a: Float32Array) => quantileSorted(a, 0.5);

/** Robust standard deviation: 1.4826 x median absolute deviation. */
function robustSd(a: Float32Array): number {
  if (a.length < 2) return NaN;
  const m = medianSorted(a);
  const d = Float32Array.from(a, (x) => Math.abs(x - m));
  d.sort();
  return 1.4826 * medianSorted(d);
}

/** Coefficient of determination of the straight line y = a + b x over the given events. */
function rSquared(x: Float32Array, y: Float32Array, idx: ArrayLike<number>, b: number): number {
  const n = idx.length;
  if (n < 3 || !Number.isFinite(b)) return NaN;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += x[idx[i]];
    sy += y[idx[i]];
  }
  const mx = sx / n;
  const my = sy / n;
  const a = my - b * mx;
  let ssRes = 0;
  let ssTot = 0;
  for (let i = 0; i < n; i++) {
    const e = idx[i];
    const r = y[e] - a - b * x[e];
    ssRes += r * r;
    ssTot += (y[e] - my) * (y[e] - my);
  }
  return ssTot > 0 ? Math.max(0, 1 - ssRes / ssTot) : NaN;
}

/**
 * Centre and spread of the negative population of one detector, estimated from the lower tail alone so that stained
 * events cannot influence it. For a normal distribution the 5th and 25th percentiles are 1.6449 and 0.6745 standard
 * deviations below the mean, which fixes both. Taking the median and MAD of the dimmest fraction instead would
 * underestimate the spread badly, because a truncated tail is narrower than the distribution it came from.
 * Valid while at least about a third of the events are negative, which holds for a control and for an unstained file.
 */
export function negativeLevel(sorted: Float32Array): { center: number; sd: number } {
  const q05 = quantileSorted(sorted, 0.05);
  const q25 = quantileSorted(sorted, 0.25);
  const sd = (q25 - q05) / 0.9704;
  return { center: q25 + 0.6745 * sd, sd };
}

/**
 * How well a detector separates stained from unstained events in one sample: (99.5th percentile - the negative level)
 * / (2 x the negative population's standard deviation), the usual stain index, with the sample's own lower tail as the
 * negative reference. A detector with nothing in it scores about 1.3, not 0, because the brightest events of a noise
 * distribution still sit above its centre.
 */
export function stainIndex(values: Float32Array, idx: ArrayLike<number>): number {
  if (idx.length < 50) return NaN;
  const all = sortedValues(values, idx);
  const { center, sd } = negativeLevel(all);
  if (!(sd > 0)) return NaN;
  return (quantileSorted(all, 0.995) - center) / (2 * sd);
}

/** Stain index above which a detector holds a separated population rather than noise (noise alone scores about 1.3). */
export const SEPARATED = 2.5;

// ---------------------------------------------------------------- finding the controls

export interface DetectedControl extends ControlSpec {
  /** how the detector was chosen: the file name named it, or it is simply the best separated one */
  from: 'name' | 'brightest';
  stainIndex: number;
  /** the next best detector, which is what a wrong assignment would most likely be */
  runnerUp: { channel: string; stainIndex: number } | null;
}

export interface Detection {
  unstainedId: string | null;
  unstainedFrom: 'name' | 'dimmest' | null;
  controls: DetectedControl[];
  /** loaded samples that look like neither a control nor the unstained reference */
  others: string[];
  /** two or more samples pointing at one detector: only the best separated one is kept as a control */
  conflicts: { channel: string; kept: string; dropped: string[] }[];
  notes: string[];
}

/** Words that name an unstained / blank tube. */
const UNSTAINED = /(^|[^a-z0-9])(unstained|unstain|ungef(ae|ä)rbt|blank|no\s*stain|nostain|unlabell?ed)([^a-z0-9]|$)/i;
/** Words that mark a file as a compensation control at all. */
const CONTROL_WORD = /(^|[^a-z0-9])(comp|compensation|single|singlestain|ss|stain|stained|bead|beads|control|ctrl|einzel)([^a-z0-9]|$)/i;

/**
 * Sort the loaded samples into an unstained reference, single-stain controls and everything else.
 * The detector of a control comes from its name where the name says one, otherwise from the best separated detector.
 */
export function detectControls(ws: Workspace, engine: Engine, channels: string[], population = 'root'): Detection {
  const loaded = ws.samples.filter((s) => engine.has(s.id));
  const notes: string[] = [];
  const si = new Map<string, Map<string, number>>(); // sample -> detector -> stain index
  for (const s of loaded) {
    const sd = engine.samples.get(s.id);
    const idx = engine.population(ws, s.id, population);
    const m = new Map<string, number>();
    for (const ch of channels) {
      const i = sd?.index.get(ch);
      if (sd && i !== undefined) m.set(ch, stainIndex(sd.ds.data[i], idx));
    }
    si.set(s.id, m);
  }
  const maxSi = (id: string) => Math.max(...[...(si.get(id)?.values() ?? [NaN])].map((v) => (Number.isFinite(v) ? v : -Infinity)));

  // unstained: named one first; otherwise a sample in which no detector separates anything
  let unstainedId = loaded.find((s) => UNSTAINED.test(s.name))?.id ?? null;
  let unstainedFrom: Detection['unstainedFrom'] = unstainedId ? 'name' : null;
  if (!unstainedId && loaded.length > 2) {
    const dim = loaded.map((s) => ({ id: s.id, v: maxSi(s.id) })).sort((a, b) => a.v - b.v)[0];
    if (dim && Number.isFinite(dim.v) && dim.v < SEPARATED) {
      unstainedId = dim.id;
      unstainedFrom = 'dimmest';
      notes.push('No file is named "unstained". The file with no separated population in any detector is used as the negative reference; check that this is right.');
    }
  }

  // one candidate detector per remaining sample
  const picked: DetectedControl[] = [];
  const others: string[] = [];
  const byNameOf = new Map<string, string | null>();
  for (const s of loaded) if (s.id !== unstainedId) byNameOf.set(s.id, matchControlChannelByName(ws, s.id, channels));
  /**
   * Whether the names say anything at all. When some files name a fluorochrome or call themselves a control, the
   * others are taken to be stained samples. When no name says anything, every separated file is a candidate, which is
   * only tenable while they could each be one stain of the panel (checked below).
   */
  const informative = loaded.some((s) => s.id !== unstainedId && (!!byNameOf.get(s.id) || CONTROL_WORD.test(s.name)));
  for (const s of loaded) {
    if (s.id === unstainedId) continue;
    const m = si.get(s.id) ?? new Map();
    const ranked = [...m.entries()].filter(([, v]) => Number.isFinite(v)).sort((a, b) => b[1] - a[1]);
    const byName = byNameOf.get(s.id) ?? null;
    const best = ranked[0];
    const ch = byName ?? best?.[0];
    if (!ch || !best || !(best[1] >= SEPARATED)) {
      others.push(s.id);
      continue;
    }
    if (informative && !byName && !CONTROL_WORD.test(s.name)) {
      // other files name their stain, this one does not: it is a stained sample, not a control
      others.push(s.id);
      continue;
    }
    picked.push({
      sampleId: s.id,
      channel: ch,
      from: byName ? 'name' : 'brightest',
      stainIndex: m.get(ch) ?? NaN,
      runnerUp: ranked.find(([c]) => c !== ch) ? { channel: ranked.find(([c]) => c !== ch)![0], stainIndex: ranked.find(([c]) => c !== ch)![1] } : null,
    });
  }

  if (!informative && picked.length) {
    if (picked.length > channels.length) {
      // more separated files than detectors: these cannot all be single stains
      notes.push(`No file name says which stain it carries, and ${picked.length} files have a separated population in only ${channels.length} detectors, so they cannot all be single-stained controls. Assign the controls yourself.`);
      others.push(...picked.map((c) => c.sampleId));
      picked.length = 0;
    } else {
      notes.push('No file name names a fluorochrome or calls itself a control. Each file was assigned to the detector it separates best; check the assignments before using the matrix.');
    }
  }

  // one control per detector: the best separated one wins
  const byChannel = new Map<string, DetectedControl[]>();
  for (const c of picked) byChannel.set(c.channel, [...(byChannel.get(c.channel) ?? []), c]);
  const conflicts: Detection['conflicts'] = [];
  const controls: DetectedControl[] = [];
  for (const [ch, list] of byChannel) {
    if (list.length === 1) {
      controls.push(list[0]);
      continue;
    }
    const sorted = [...list].sort((a, b) => (b.stainIndex || 0) - (a.stainIndex || 0));
    controls.push(sorted[0]);
    conflicts.push({ channel: ch, kept: sorted[0].sampleId, dropped: sorted.slice(1).map((c) => c.sampleId) });
    others.push(...sorted.slice(1).map((c) => c.sampleId));
  }
  // a control whose name points at one detector but whose signal is clearly elsewhere
  for (const c of controls) {
    if (c.from !== 'name' || !c.runnerUp) continue;
    if (Number.isFinite(c.runnerUp.stainIndex) && Number.isFinite(c.stainIndex) && c.runnerUp.stainIndex > 2 * c.stainIndex)
      notes.push(`The name of "${ws.samples.find((s) => s.id === c.sampleId)?.name}" points at ${c.channel}, but ${c.runnerUp.channel} separates much better. Check the assignment.`);
  }
  controls.sort((a, b) => channels.indexOf(a.channel) - channels.indexOf(b.channel));
  return { unstainedId, unstainedFrom, controls, others, conflicts, notes };
}

// ---------------------------------------------------------------- acquisition settings

export interface SettingIssue {
  severity: 'high' | 'medium' | 'low';
  title: string;
  detail: string;
}

const kw = (engine: Engine, id: string, k: string) => engine.samples.get(id)?.ds.keywords[k.toUpperCase()]?.trim() ?? '';

/** Detector voltages ($PnV) of a sample, by channel name. */
function voltages(engine: Engine, id: string): Map<string, number> {
  const sd = engine.samples.get(id);
  const out = new Map<string, number>();
  if (!sd) return out;
  sd.ds.channels.forEach((c, i) => {
    const v = parseFloat(sd.ds.keywords[`$P${i + 1}V`] ?? '');
    if (Number.isFinite(v)) out.set(c.name, v);
  });
  return out;
}

/** Amplification ($PnE) and gain ($PnG) of a sample, by channel name. */
function amplification(engine: Engine, id: string): Map<string, string> {
  const sd = engine.samples.get(id);
  const out = new Map<string, string>();
  if (!sd) return out;
  sd.ds.channels.forEach((c, i) => out.set(c.name, `${(sd.ds.keywords[`$P${i + 1}E`] ?? '').trim()}|${(sd.ds.keywords[`$P${i + 1}G`] ?? '').trim()}`));
  return out;
}

/**
 * Whether the controls were acquired the way the stained samples were. A matrix from controls recorded at other
 * detector voltages, on another cytometer or with another amplification does not apply to the samples; this is the
 * most common reason a correctly computed matrix is still wrong for the experiment.
 */
export function acquisitionIssues(ws: Workspace, engine: Engine, controlIds: string[], sampleIds: string[], channels: string[]): SettingIssue[] {
  const out: SettingIssue[] = [];
  const name = (id: string) => ws.samples.find((s) => s.id === id)?.name ?? id;
  const all = [...controlIds, ...sampleIds].filter((id) => engine.has(id));
  if (all.length < 2) return out;
  const ref = all[0];

  const cyts = new Map<string, string[]>();
  for (const id of all) {
    const c = [kw(engine, id, '$CYT'), kw(engine, id, '$CYTSN')].filter(Boolean).join(' ');
    if (c) cyts.set(c, [...(cyts.get(c) ?? []), id]);
  }
  if (cyts.size > 1)
    out.push({
      severity: 'high',
      title: 'Controls and samples come from different cytometers',
      detail: [...cyts.entries()].map(([c, ids]) => `${c}: ${ids.map(name).slice(0, 4).join(', ')}${ids.length > 4 ? ` and ${ids.length - 4} more` : ''}`).join(' · ') + '. A spillover matrix is only valid for the instrument and settings it was measured on.',
    });

  const refV = voltages(engine, ref);
  const diffs: string[] = [];
  for (const id of all.slice(1)) {
    const v = voltages(engine, id);
    for (const ch of channels) {
      const a = refV.get(ch);
      const b = v.get(ch);
      if (a === undefined || b === undefined) continue;
      // instruments report voltages as integers; anything above 1 % is a real change, not rounding
      if (Math.abs(a - b) > Math.max(1, 0.01 * Math.abs(a))) diffs.push(`${ch}: ${name(ref)} ${a} V vs ${name(id)} ${b} V`);
    }
  }
  if (diffs.length)
    out.push({
      severity: 'high',
      title: 'Detector voltages differ between the files',
      detail: `${diffs.slice(0, 6).join('; ')}${diffs.length > 6 ? ` and ${diffs.length - 6} more` : ''}. Spillover changes with the voltage, so the matrix does not transfer between these files.`,
    });

  const refA = amplification(engine, ref);
  const ampDiff: string[] = [];
  for (const id of all.slice(1)) {
    const a = amplification(engine, id);
    for (const ch of channels) {
      const x = refA.get(ch);
      const y = a.get(ch);
      if (x && y && x !== y) ampDiff.push(`${ch} (${name(id)})`);
    }
  }
  if (ampDiff.length)
    out.push({ severity: 'high', title: 'Amplification or gain differs between the files', detail: `$PnE / $PnG differ for ${[...new Set(ampDiff)].slice(0, 6).join(', ')}. Compensation assumes the same scale in every file.` });

  const missing: string[] = [];
  for (const id of all) {
    const sd = engine.samples.get(id);
    const have = new Set(sd?.ds.channels.map((c) => c.name) ?? []);
    const gone = channels.filter((c) => !have.has(c));
    if (gone.length) missing.push(`${name(id)}: ${gone.join(', ')}`);
  }
  if (missing.length) out.push({ severity: 'high', title: 'Detectors missing from some files', detail: missing.slice(0, 5).join(' · ') });

  const dates = new Set(all.map((id) => kw(engine, id, '$DATE')).filter(Boolean));
  if (dates.size > 1 && cyts.size <= 1)
    out.push({ severity: 'low', title: 'Controls and samples were acquired on different days', detail: `$DATE: ${[...dates].join(', ')}. Fine if the settings were unchanged; the voltages above are the check that matters.` });
  return out;
}

// ---------------------------------------------------------------- checking the matrix

export interface CellCheck {
  source: string; // the stain's own detector
  detector: string; // the detector it spills into
  spill: number;
  /** the value before negative slopes were clamped to 0 */
  raw: number;
  /** goodness of fit of the spillover line within the positives (regression method only) */
  r2: number;
  /** median(positive) - median(negative) after compensation, in robust SD of the negatives */
  residual: number;
}

export interface ControlCheck {
  channel: string;
  sampleId: string;
  nPos: number;
  nNeg: number;
  /** separation of the stain in its own detector */
  stainIndex: number;
  maxSpill: number;
  /** the detector it spills into most, which should never outshine its own */
  maxSpillDetector: string;
  worstResidual: { detector: string; residual: number } | null;
}

export interface MatrixQc {
  channels: string[];
  cells: CellCheck[];
  controls: ControlCheck[];
  /** how much the inversion amplifies noise: 1 = none, large = heavy spread */
  conditionNumber: number;
  singular: boolean;
  /** spillovers that came out negative and were clamped to 0 */
  clamped: { source: string; detector: string; raw: number }[];
  /** detectors of the matrix with no control of their own */
  uncontrolled: string[];
  warnings: string[];
}

/** max |row sum| of a matrix (infinity norm). */
function infNorm(m: number[][]): number {
  return Math.max(...m.map((r) => r.reduce((s, v) => s + Math.abs(v), 0)));
}

/** Compensated copies of the matrix channels of one sample, in matrix order; null where a channel is missing. */
function compensatedChannels(engine: Engine, sampleId: string, channels: string[], matrix: number[][]): (Float32Array | null)[] | null {
  const sd = engine.samples.get(sampleId);
  if (!sd) return null;
  const idx = channels.map((c) => sd.index.get(c));
  if (idx.some((i) => i === undefined)) return null;
  const out = compensate(sd.ds.data, idx as number[], matrix);
  return (idx as number[]).map((i) => out[i]);
}

/**
 * Check a spillover matrix against the controls it came from: compensate each control and look at how far the
 * positives still sit above (or below) the negatives in the other detectors.
 */
export function checkMatrix(
  ws: Workspace,
  engine: Engine,
  args: { channels: string[]; matrix: number[][]; details: ControlDetail[]; matrixChannels?: string[] },
): MatrixQc {
  const { channels, matrix, details } = args;
  const warnings: string[] = [];
  const cells: CellCheck[] = [];
  const controls: ControlCheck[] = [];
  const clamped: MatrixQc['clamped'] = [];

  let singular = false;
  let conditionNumber = NaN;
  try {
    conditionNumber = infNorm(matrix) * infNorm(invertMatrix(matrix));
  } catch {
    singular = true;
    warnings.push('The matrix cannot be inverted, so it cannot be applied. Two controls are probably assigned to detectors that cannot be told apart.');
  }

  // compensated data per sample, computed once (the negatives may come from a shared unstained file)
  const compCache = new Map<string, (Float32Array | null)[] | null>();
  const compOf = (id: string) => {
    if (!compCache.has(id)) compCache.set(id, singular ? null : compensatedChannels(engine, id, channels, matrix));
    return compCache.get(id) ?? null;
  };

  for (const d of details) {
    const k = channels.indexOf(d.channel);
    if (k < 0) continue;
    const sd = engine.samples.get(d.sampleId);
    const prim = sd ? sd.ds.data[sd.index.get(d.channel) ?? -1] : undefined;
    const cPos = compOf(d.sampleId);
    const cNeg = compOf(d.negSampleId);
    const si = prim ? stainIndex(prim, engine.population(ws, d.sampleId, 'root')) : NaN;
    let worst: ControlCheck['worstResidual'] = null;
    let maxSpill = 0;
    let maxSpillDetector = '';
    for (let j = 0; j < channels.length; j++) {
      if (j === k) continue;
      const spill = matrix[k][j];
      if (spill > maxSpill) {
        maxSpill = spill;
        maxSpillDetector = channels[j];
      }
      const raw = d.rawRow[j];
      if (raw < -0.005) clamped.push({ source: d.channel, detector: channels[j], raw });
      let residual = NaN;
      if (cPos && cNeg && cPos[j] && cNeg[j]) {
        const pos = sortedValues(cPos[j]!, d.posIdx);
        const neg = sortedValues(cNeg[j]!, d.negIdx);
        const sd2 = robustSd(neg);
        if (sd2 > 0) residual = (medianSorted(pos) - medianSorted(neg)) / sd2;
      }
      const yv = sd ? sd.ds.data[sd.index.get(channels[j]) ?? -1] : undefined;
      const r2 = prim && yv ? rSquared(prim, yv, d.posIdx, spill) : NaN;
      cells.push({ source: d.channel, detector: channels[j], spill, raw, r2, residual });
      if (Number.isFinite(residual) && (!worst || Math.abs(residual) > Math.abs(worst.residual))) worst = { detector: channels[j], residual };
    }
    controls.push({ channel: d.channel, sampleId: d.sampleId, nPos: d.nPos, nNeg: d.nNeg, stainIndex: si, maxSpill, maxSpillDetector, worstResidual: worst });
  }

  const uncontrolled = (args.matrixChannels ?? channels).filter((c) => !details.some((d) => d.channel === c));
  if (uncontrolled.length) warnings.push(`No control for ${uncontrolled.join(', ')}: those rows are not measured here.`);
  if (Number.isFinite(conditionNumber) && conditionNumber > CONDITION_WARN)
    warnings.push(`Condition number ${conditionNumber.toFixed(1)}: the inversion amplifies measurement noise, so compensated populations spread out. Dyes that overlap this strongly are better separated by unmixing or by a different panel.`);
  for (const c of controls) {
    if (c.nPos < 200) warnings.push(`${c.channel}: only ${c.nPos} positive events; the spillover values are noisy.`);
    if (Number.isFinite(c.stainIndex) && c.stainIndex < 3) warnings.push(`${c.channel}: the control separates poorly (stain index ${c.stainIndex.toFixed(1)}); a dim control gives an unreliable slope.`);
    if (c.maxSpill >= 1)
      warnings.push(
        `${c.channel}: this control is brighter in ${c.maxSpillDetector} than in ${c.channel} itself (spillover ${(100 * c.maxSpill).toFixed(0)} %). A dye's own detector is its brightest, so the control is assigned to the wrong detector.`,
      );
  }
  return { channels, cells, controls, conditionNumber, singular, clamped, uncontrolled, warnings };
}

export interface Verdict {
  level: 'ok' | 'caution' | 'bad';
  /** why, worst first; empty when nothing speaks against the matrix */
  reasons: string[];
  /** the cell with the largest residual, for the headline */
  worst: CellCheck | null;
}

/**
 * Verdict from the numbers alone, independent of any AI review.
 *
 * The residuals are necessary but NOT sufficient: they ask only whether the matrix flattens the controls as they were
 * assigned, so swapping two controls passes that test while producing a nonsensical matrix. The assignment itself is
 * therefore checked separately, through spillovers above 100 %, the condition number and how well each control
 * separates.
 */
export function matrixVerdict(qc: MatrixQc): Verdict {
  let worst: CellCheck | null = null;
  for (const c of qc.cells) if (Number.isFinite(c.residual) && (!worst || Math.abs(c.residual) > Math.abs(worst.residual))) worst = c;
  if (qc.singular) return { level: 'bad', reasons: ['The matrix is singular and cannot be applied.'], worst };

  const reasons: string[] = [];
  let level: Verdict['level'] = 'ok';
  const raise = (l: Verdict['level'], why: string) => {
    reasons.push(why);
    if (l === 'bad' || (l === 'caution' && level === 'ok')) level = l;
  };

  const misassigned = qc.controls.filter((c) => c.maxSpill >= 1);
  if (misassigned.length)
    raise('bad', `${misassigned.map((c) => c.channel).join(', ')}: brighter in another detector than in its own, so the control is assigned to the wrong detector. The residuals below cannot show this: they only check the matrix against the assignment it was built from.`);

  if (Number.isFinite(qc.conditionNumber) && qc.conditionNumber > CONDITION_WARN)
    raise(qc.conditionNumber > 100 ? 'bad' : 'caution', `Condition number ${qc.conditionNumber.toFixed(1)}: the inversion amplifies noise and the compensated populations spread out.`);

  const dim = qc.controls.filter((c) => Number.isFinite(c.stainIndex) && c.stainIndex < 3);
  if (dim.length) raise('caution', `${dim.map((c) => c.channel).join(', ')}: the control hardly separates from its negatives, so its slope is unreliable.`);

  const thin = qc.controls.filter((c) => c.nPos < 200);
  if (thin.length) raise('caution', `${thin.map((c) => c.channel).join(', ')}: fewer than 200 positive events.`);

  if (qc.uncontrolled.length) raise('caution', `No control for ${qc.uncontrolled.join(', ')}: those rows are not measured here.`);

  if (!worst) raise('caution', 'The residuals could not be computed, so the matrix is unchecked.');
  else {
    const a = Math.abs(worst.residual);
    if (a > RESIDUAL_BAD) raise('bad', `${worst.source} is still ${worst.residual > 0 ? 'under' : 'over'}compensated in ${worst.detector} by ${Math.abs(worst.residual).toFixed(1)} robust SD.`);
    else if (a > RESIDUAL_WARN) raise('caution', `${worst.source} in ${worst.detector} is ${worst.residual > 0 ? 'slightly under' : 'slightly over'}compensated (${worst.residual.toFixed(2)} robust SD).`);
  }
  return { level, reasons, worst };
}

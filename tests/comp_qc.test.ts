// Detection of single-stained controls and the check of a computed spillover matrix, on synthetic data with a known
// true spillover: there is no public reference file set, so the ground truth is built here.
import { describe, expect, it } from 'vitest';
import { computeSpillover } from '../src/core/autocomp';
import { acquisitionIssues, checkMatrix, detectControls, matrixVerdict, SEPARATED, stainIndex } from '../src/core/compqc';
import { Engine } from '../src/core/engine';
import type { FcsChannel, FcsDataset } from '../src/core/fcs';
import { emptyWorkspace, type Workspace } from '../src/core/model';

const CH = ['FITC-A', 'PE-A', 'PerCP-A', 'APC-A'];
/** true spillover, rows = fluorochrome, cols = detector */
const TRUE_SPILL = [
  [1, 0.22, 0.04, 0.0],
  [0.02, 1, 0.18, 0.01],
  [0.0, 0.03, 1, 0.12],
  [0.0, 0.0, 0.02, 1],
];

/** deterministic uniform generator, so a failure is always reproducible */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** standard normal from two uniforms */
function normal(r: () => number) {
  return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

function channels(): FcsChannel[] {
  return CH.map((name, index) => ({ index, name, label: '', range: 262144, bits: 32, logDecades: 0, logOffset: 0, gain: 1, displayHint: 'log' as const }));
}

/**
 * One file: `n` events, of which the last half are positive in `stain` (null = unstained). A positive event has a
 * bright, spread signal in its own fluorochrome, which appears in every detector according to TRUE_SPILL.
 */
function makeSample(stain: number | null, n: number, seed: number, keywords: Record<string, string> = {}): FcsDataset {
  const r = rng(seed);
  const data = CH.map(() => new Float32Array(n));
  const half = n >> 1;
  for (let e = 0; e < n; e++) {
    const bright = stain !== null && e >= half ? 3000 * Math.exp(0.35 * normal(r)) : 0;
    for (let j = 0; j < CH.length; j++) {
      const spill = stain === null ? 0 : TRUE_SPILL[stain][j];
      data[j][e] = bright * spill + 30 * normal(r) + 100; // autofluorescence offset shared by all files
    }
  }
  const kw: Record<string, string> = { $CYT: 'TestCyt', $CYTSN: 'SN1', $DATE: '01-JAN-2026', $TOT: String(n), ...keywords };
  CH.forEach((_, i) => {
    kw[`$P${i + 1}V`] = kw[`$P${i + 1}V`] ?? '400';
    kw[`$P${i + 1}E`] = kw[`$P${i + 1}E`] ?? '0,0';
    kw[`$P${i + 1}G`] = kw[`$P${i + 1}G`] ?? '1';
  });
  return { version: 'FCS3.1', keywords: kw, channels: channels(), eventCount: n, data, warnings: [] };
}

function world(names: string[], stains: (number | null)[], seeds: number[], kws: Record<string, string>[] = []): { ws: Workspace; eng: Engine } {
  const eng = new Engine();
  const ws = emptyWorkspace();
  names.forEach((name, i) => {
    const ds = makeSample(stains[i], 20000, seeds[i], kws[i] ?? {});
    const id = `s${i}`;
    eng.addSample(id, ds);
    ws.samples.push({ id, name, fileName: `${name}.fcs`, fileSize: 0, eventCount: ds.eventCount, channels: ds.channels.map((c) => ({ name: c.name, label: c.label, range: c.range })), compId: null });
  });
  return { ws, eng };
}

const NAMES = ['Unstained', 'Comp FITC single stain', 'Comp PE single stain', 'Comp PerCP single stain', 'Comp APC single stain'];
const STAINS: (number | null)[] = [null, 0, 1, 2, 3];
const SEEDS = [11, 22, 33, 44, 55];

describe('finding the single-stained controls', () => {
  it('sorts the files into an unstained reference and one control per detector', () => {
    const { ws, eng } = world(NAMES, STAINS, SEEDS);
    const d = detectControls(ws, eng, CH);
    expect(d.unstainedId).toBe('s0');
    expect(d.unstainedFrom).toBe('name');
    expect(d.controls.map((c) => c.channel)).toEqual(CH);
    expect(d.controls.every((c) => c.from === 'name')).toBe(true);
    expect(d.conflicts).toEqual([]);
    expect(d.others).toEqual([]);
  });

  it('falls back to the brightest detector when the name does not say, and to the dimmest file for the unstained', () => {
    const { ws, eng } = world(['Tube A', 'Tube B', 'Tube C', 'Tube D', 'Tube E'], STAINS, SEEDS);
    const d = detectControls(ws, eng, CH);
    expect(d.unstainedId).toBe('s0');
    expect(d.unstainedFrom).toBe('dimmest');
    expect(d.notes.join(' ')).toMatch(/not? file is named|negative reference/i);
    // without a telling name the detector is the best separated one, which here is still the right one
    expect(d.controls.map((c) => c.channel).sort()).toEqual([...CH].sort());
    expect(d.controls.every((c) => c.from === 'brightest')).toBe(true);
  });

  it('keeps only the better separated file when two point at one detector', () => {
    const { ws, eng } = world([...NAMES, 'Comp FITC single stain repeat'], [...STAINS, 0], [...SEEDS, 66]);
    const d = detectControls(ws, eng, CH);
    expect(d.controls.length).toBe(4);
    expect(d.conflicts.length).toBe(1);
    expect(d.conflicts[0].channel).toBe('FITC-A');
    expect(d.conflicts[0].dropped.length).toBe(1);
  });

  it('does not mistake stained samples for controls when the controls name their stain', () => {
    const { ws, eng } = world([...NAMES, 'Patient 01', 'Patient 02', 'Patient 03'], [...STAINS, 0, 1, 2], [...SEEDS, 71, 72, 73]);
    const d = detectControls(ws, eng, CH);
    expect(d.controls.map((c) => c.sampleId)).toEqual(['s1', 's2', 's3', 's4']);
    expect(d.others).toEqual(['s5', 's6', 's7']);
  });

  it('refuses to guess when no name says anything and there are more bright files than detectors', () => {
    const names = Array.from({ length: 7 }, (_, i) => `Tube ${i + 1}`);
    const { ws, eng } = world(names, [null, 0, 1, 2, 3, 0, 1], [11, 22, 33, 44, 55, 66, 77]);
    const d = detectControls(ws, eng, CH);
    expect(d.controls).toEqual([]);
    expect(d.notes.join(' ')).toMatch(/cannot all be single-stained controls/);
  });

  it('a stain index separates a stained detector from an empty one', () => {
    const { ws, eng } = world(NAMES, STAINS, SEEDS);
    const sd = eng.samples.get('s1')!;
    const idx = eng.population(ws, 's1', 'root');
    expect(stainIndex(sd.ds.data[sd.index.get('FITC-A')!], idx)).toBeGreaterThan(10);
    const un = eng.samples.get('s0')!;
    // a detector with nothing in it sits at the noise level of about 1.3, well below SEPARATED
    expect(stainIndex(un.ds.data[un.index.get('FITC-A')!], eng.population(ws, 's0', 'root'))).toBeLessThan(SEPARATED);
  });
});

describe('checking the matrix', () => {
  const build = () => {
    const { ws, eng } = world(NAMES, STAINS, SEEDS);
    const d = detectControls(ws, eng, CH);
    const res = computeSpillover(ws, eng, d.controls.map((c) => ({ sampleId: c.sampleId, channel: c.channel })), { population: 'root', unstainedId: d.unstainedId, method: 'regression' });
    return { ws, eng, d, res };
  };

  it('recovers the true spillover and reports no residual', () => {
    const { ws, eng, res } = build();
    expect(res.warnings).toEqual([]);
    res.channels.forEach((_, k) =>
      res.channels.forEach((__, j) => {
        expect(res.matrix[k][j]).toBeCloseTo(TRUE_SPILL[k][j], 1);
      }),
    );
    const qc = checkMatrix(ws, eng, { channels: res.channels, matrix: res.matrix, details: res.details });
    expect(qc.singular).toBe(false);
    expect(qc.conditionNumber).toBeLessThan(3);
    expect(qc.uncontrolled).toEqual([]);
    for (const c of qc.cells) expect(Math.abs(c.residual)).toBeLessThan(0.5);
    expect(matrixVerdict(qc).level).toBe('ok');
  });

  it('calls a halved matrix undercompensated and a doubled one overcompensated, in the right cell', () => {
    const { ws, eng, res } = build();
    const scale = (f: number) => res.matrix.map((row, k) => row.map((v, j) => (k === j ? 1 : v * f)));
    const under = checkMatrix(ws, eng, { channels: res.channels, matrix: scale(0), details: res.details });
    const over = checkMatrix(ws, eng, { channels: res.channels, matrix: scale(2.5), details: res.details });
    const cell = (qc: typeof under, s: string, det: string) => qc.cells.find((c) => c.source === s && c.detector === det)!;
    // FITC spills ~22 % into PE: with no compensation the positives sit far above the negatives there
    expect(cell(under, 'FITC-A', 'PE-A').residual).toBeGreaterThan(5);
    expect(cell(over, 'FITC-A', 'PE-A').residual).toBeLessThan(-5);
    expect(matrixVerdict(under).level).toBe('bad');
    expect(matrixVerdict(over).level).toBe('bad');
    // the detector the dye does not reach stays near zero either way
    expect(Math.abs(cell(under, 'APC-A', 'FITC-A').residual)).toBeLessThan(1);
  });

  it('reports detectors without a control and a matrix that cannot be inverted', () => {
    const { ws, eng, res } = build();
    const qc = checkMatrix(ws, eng, { channels: res.channels, matrix: res.matrix, details: res.details, matrixChannels: [...res.channels, 'BV421-A'] });
    expect(qc.uncontrolled).toEqual(['BV421-A']);
    expect(qc.warnings.join(' ')).toContain('BV421-A');
    const singular = res.matrix.map((r) => [...r]);
    singular[1] = [...singular[0]]; // two rows alike: the inverse does not exist
    const bad = checkMatrix(ws, eng, { channels: res.channels, matrix: singular, details: res.details });
    expect(bad.singular).toBe(true);
    expect(matrixVerdict(bad).level).toBe('bad');
  });

  it('calls a swapped pair of controls wrong, although their residuals are small', () => {
    // the residual check alone cannot see this: compensating with a matrix built from the swapped assignment still
    // flattens each control in the other detectors. The spillover above 100 % is what gives it away.
    const { ws, eng } = world(NAMES, STAINS, SEEDS);
    const d = detectControls(ws, eng, CH);
    const swapped = d.controls.map((c) => ({ sampleId: c.sampleId, channel: c.channel === 'FITC-A' ? 'PE-A' : c.channel === 'PE-A' ? 'FITC-A' : c.channel }));
    const res = computeSpillover(ws, eng, swapped, { population: 'root', unstainedId: d.unstainedId, method: 'regression' });
    const qc = checkMatrix(ws, eng, { channels: res.channels, matrix: res.matrix, details: res.details });
    expect(Math.max(...qc.cells.map((c) => Math.abs(c.residual)))).toBeLessThan(1); // residuals look innocent
    const v = matrixVerdict(qc);
    expect(v.level).toBe('bad');
    expect(v.reasons.join(' ')).toMatch(/assigned to the wrong detector/);
    expect(qc.controls.some((c) => c.maxSpill >= 1)).toBe(true);
    expect(qc.warnings.join(' ')).toMatch(/brighter in/);
  });

  it('reports a spillover that came out negative instead of hiding the zero', () => {
    const { ws, eng } = world(NAMES, STAINS, SEEDS);
    const d = detectControls(ws, eng, CH);
    // an unstained file brighter than the controls' own background drives one slope below zero
    const res = computeSpillover(ws, eng, d.controls.map((c) => ({ sampleId: c.sampleId, channel: c.channel })), { population: 'root', unstainedId: d.unstainedId, method: 'median' });
    const forced = res.details.map((x) => ({ ...x, rawRow: x.rawRow.map((v, j) => (j === 3 ? -0.05 : v)) }));
    const qc = checkMatrix(ws, eng, { channels: res.channels, matrix: res.matrix, details: forced });
    expect(qc.clamped.length).toBeGreaterThan(0);
    expect(qc.clamped[0].raw).toBeLessThan(0);
  });
});

describe('acquisition settings', () => {
  it('passes when every file was acquired the same way', () => {
    const { ws, eng } = world(NAMES, STAINS, SEEDS);
    expect(acquisitionIssues(ws, eng, ['s1', 's2', 's3', 's4', 's0'], [], CH)).toEqual([]);
  });

  it('flags a detector voltage that differs between control and sample', () => {
    const { ws, eng } = world([...NAMES, 'Stained sample'], [...STAINS, 0], [...SEEDS, 77], [{}, {}, {}, {}, {}, { $P2V: '520' }]);
    const issues = acquisitionIssues(ws, eng, ['s1', 's2', 's3', 's4'], ['s5'], CH);
    const v = issues.find((i) => /voltage/i.test(i.title));
    expect(v?.severity).toBe('high');
    expect(v?.detail).toContain('PE-A');
  });

  it('flags a second cytometer and a different amplification', () => {
    const { ws, eng } = world([...NAMES, 'Stained sample'], [...STAINS, 0], [...SEEDS, 77], [{}, {}, {}, {}, {}, { $CYT: 'OtherCyt', $P1E: '4,1' }]);
    const issues = acquisitionIssues(ws, eng, ['s1', 's2', 's3', 's4'], ['s5'], CH);
    expect(issues.some((i) => /cytometer/i.test(i.title) && i.severity === 'high')).toBe(true);
    expect(issues.some((i) => /amplification/i.test(i.title))).toBe(true);
  });
});

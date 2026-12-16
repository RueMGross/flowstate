/**
 * AI review of a compensation matrix computed from single-stained controls.
 *
 * The matrix, the residual check, the condition number and the acquisition-setting comparison are all computed in
 * core/compqc.ts. The model never computes anything: it reads those numbers and says whether the matrix can be used,
 * what is wrong with it, and what it does not cover. Only the numbers and (unless names are hidden) the file names
 * are sent; no event data.
 */
import type { CellCheck, Detection, MatrixQc, SettingIssue, Verdict } from '../core/compqc';
import { CONDITION_WARN, R2_MIN_SPILL, RESIDUAL_BAD, RESIDUAL_WARN } from '../core/compqc';
import type { Workspace } from '../core/model';
import { anon, chan, redact, sampleLabel } from './context';

export interface CompReviewPrep {
  prompt: string;
  /** built with "Hide sample and file names" on: rebuilt when the setting changes */
  anonymized: boolean;
  withImages: false;
}

export interface CompFinding {
  severity: 'high' | 'medium' | 'low';
  title: string;
  detail: string;
  /** detector the finding is about, as written in the report */
  channel?: string;
}

export interface CompReview {
  /** usable: nothing in the numbers speaks against it · caution: usable with the limitations listed · unusable */
  verdict: 'usable' | 'caution' | 'unusable';
  summary: string;
  findings: CompFinding[];
  limitations: string[];
}

const num = (v: number, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : 'n/a');

/** The worst residual per source detector, so the table stays readable for large panels. */
function cellLines(ws: Workspace, qc: MatrixQc, max = 60): string[] {
  const sorted = [...qc.cells].sort((a, b) => (Math.abs(b.residual) || 0) - (Math.abs(a.residual) || 0));
  const shown = sorted.slice(0, max);
  return shown.map((c: CellCheck) => `${chan(ws, c.source)} -> ${chan(ws, c.detector)} | ${num(c.spill)} | ${c.spill < R2_MIN_SPILL ? 'n/a' : num(c.r2, 2)} | ${num(c.residual, 2)}`);
}

export function prepareCompReview(ws: Workspace, d: Detection, qc: MatrixQc, settings: SettingIssue[], verdict: Verdict, opts: { method: 'regression' | 'median'; population: string; negative: 'unstained' | 'internal' }): CompReviewPrep {
  const hidden = anon();
  const control = (id: string) => sampleLabel(ws, id);
  const lines: string[] = [];

  lines.push('Controls used (detector | file | positive events | negative events | stain index of the control in its own detector | how the detector was chosen):');
  for (const c of qc.controls) {
    const det = d.controls.find((x) => x.sampleId === c.sampleId);
    lines.push(`${chan(ws, c.channel)} | ${control(c.sampleId)} | ${c.nPos} | ${c.nNeg} | ${num(c.stainIndex, 1)} | ${det?.from === 'name' ? 'from the file name' : 'brightest detector (the name does not say)'}`);
  }
  lines.push('');
  lines.push(`Negative reference: ${opts.negative === 'unstained' ? `the unstained file ${control(d.unstainedId ?? '')}${d.unstainedFrom === 'dimmest' ? ' (not named "unstained"; picked because no detector separates anything in it)' : ''}` : 'the dimmest 30 % of each control itself'}.`);
  lines.push(`Method: ${opts.method === 'regression' ? 'robust regression of each detector on the primary detector within the positive events' : 'median(positive) - median(negative) ratios'}. Events: ${opts.population}.`);
  lines.push('');
  lines.push(`Spillover and the check (source -> detector | spillover | R2 of the fit | residual), worst residual first. R2 is "n/a" below ${100 * R2_MIN_SPILL} % spillover, where there is no line to fit; a low R2 there means nothing:`);
  lines.push(...cellLines(ws, qc));
  lines.push('');
  lines.push(
    `Residual = median(positive) - median(negative) in that detector AFTER applying the matrix, in robust standard deviations of the negative population. 0 means the stain is correctly compensated in that detector; clearly positive means undercompensated, clearly negative means overcompensated. Above ${RESIDUAL_WARN} is worth mentioning, above ${RESIDUAL_BAD} is wrong.`,
  );
  lines.push(`Condition number of the matrix: ${num(qc.conditionNumber, 1)} (1 = no amplification of noise; above ${CONDITION_WARN} the compensated populations spread visibly).${qc.singular ? ' The matrix is singular and cannot be applied.' : ''}`);
  if (qc.clamped.length) lines.push(`Spillovers that came out negative and were set to 0: ${qc.clamped.map((c) => `${chan(ws, c.source)} -> ${chan(ws, c.detector)} (${num(c.raw)})`).join(', ')}.`);
  if (qc.uncontrolled.length) lines.push(`Detectors in the matrix with no control of their own: ${qc.uncontrolled.map((c) => chan(ws, c)).join(', ')}.`);
  if (d.conflicts.length) lines.push(`Detectors more than one file pointed at: ${d.conflicts.map((c) => `${chan(ws, c.channel)} (kept ${control(c.kept)}, dropped ${c.dropped.map(control).join(', ')})`).join('; ')}.`);
  if (d.others.length) lines.push(`Loaded files not used as controls: ${d.others.map(control).join(', ')}.`);
  if (d.notes.length) lines.push(...d.notes.map((n) => `Note from the detection: ${n}`));
  if (qc.warnings.length) lines.push(...qc.warnings.map((w) => `Warning from the computation: ${w}`));
  lines.push('');
  lines.push(settings.length ? `Acquisition settings:\n${settings.map((s) => `[${s.severity}] ${s.title}: ${s.detail}`).join('\n')}` : 'Acquisition settings: cytometer, detector voltages, amplification and the detector list agree across all files compared.');
  lines.push('');
  lines.push(
    verdict.reasons.length
      ? `The program's own verdict from these numbers is "${verdict.level}", because:\n${verdict.reasons.map((r) => `- ${r}`).join('\n')}`
      : 'The program\'s own verdict from these numbers is "ok": nothing in them speaks against the matrix.',
  );
  lines.push(
    'Note on the residuals: they only test the matrix against the assignment it was computed from. Two controls swapped between detectors still give small residuals, so a residual near zero does not by itself confirm that each control is on the right detector. A spillover above 100 % does show a wrong assignment, because a dye is brightest in its own detector.',
  );

  const prompt = `You are an expert flow cytometrist reviewing a compensation (spillover) matrix that a program computed from single-stained controls. Judge whether it can be used for this experiment.

${lines.join('\n')}

Use ONLY the numbers above. Do not recompute anything, do not invent values, fluorochromes, instruments or event counts, and do not assume anything about reagents or the panel that is not stated. Where the numbers cannot answer something, say so instead of guessing.

Judge in this order:
1. Can it be applied at all? A singular matrix, fewer than two controls, or a control with no separated positive population makes it unusable.
2. Do the acquisition settings of the controls match the samples? Different voltages, cytometer or amplification make the matrix invalid for those files however well it was computed.
3. Are the assignments plausible? A detector chosen because it was the brightest rather than from the file name can be wrong, above all between neighbouring detectors of one laser.
4. Do the residuals show over- or undercompensation, and in which cells?
5. What does this matrix not cover: detectors without a control, spreading error (which compensation cannot remove), tandem-dye lot differences, autofluorescence differences between the control carrier (beads) and the cells, a control dimmer than the stained sample.

Reply with only a JSON object:
{"verdict": "usable" | "caution" | "unusable", "summary": "one or two sentences", "findings": [{"severity": "high", "title": "short title", "detail": "one or two sentences naming the numbers it rests on", "channel": "PE-A"}], "limitations": ["short sentence", "..."]}
verdict: "usable" = nothing in the numbers speaks against using it; "caution" = usable once the listed points are checked; "unusable" = it should not be applied. severity: "high" = the result would be wrong, "medium" = check it, "low" = minor. channel: the detector a finding is about, or leave it out. limitations: at most 6 short sentences on what this matrix does not cover, each supported by the numbers or true of compensation from single stains in general. Return an empty findings list if you find nothing.`;

  return { prompt: redact(prompt, ws), anonymized: hidden, withImages: false };
}

export function parseCompReview(v: unknown): CompReview {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const verdict = o.verdict === 'usable' || o.verdict === 'unusable' ? o.verdict : 'caution';
  const list = Array.isArray(o.findings) ? (o.findings as Record<string, unknown>[]) : [];
  const findings = list
    .filter((x) => x && typeof x === 'object' && typeof x.title === 'string')
    .slice(0, 20)
    .map((x): CompFinding => ({
      severity: x.severity === 'high' || x.severity === 'low' ? x.severity : 'medium',
      title: String(x.title).slice(0, 120),
      detail: typeof x.detail === 'string' ? x.detail.slice(0, 600) : '',
      channel: typeof x.channel === 'string' && x.channel.trim() ? x.channel.trim().slice(0, 40) : undefined,
    }));
  const rank = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
  const lim = Array.isArray(o.limitations) ? (o.limitations as unknown[]) : [];
  return {
    verdict,
    summary: typeof o.summary === 'string' ? o.summary.slice(0, 400) : '',
    findings,
    limitations: lim.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 8).map((x) => x.slice(0, 300)),
  };
}

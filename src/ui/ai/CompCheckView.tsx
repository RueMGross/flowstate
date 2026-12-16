// "Check compensation": finds the single-stained controls among the loaded files, computes the spillover matrix,
// checks it against those controls, and has the AI read the numbers and say whether it can be used and what it does
// not cover. The matrix and every number are computed in the browser; the AI only judges them.
import { useEffect, useMemo, useState } from 'react';
import { completeJson, type AiProvider } from '../../ai/provider';
import { parseCompReview, prepareCompReview, type CompReview, type CompReviewPrep } from '../../ai/comp';
import { computeSpillover, type AutoCompResult } from '../../core/autocomp';
import { acquisitionIssues, checkMatrix, detectControls, matrixVerdict, R2_MIN_SPILL, RESIDUAL_BAD, RESIDUAL_WARN, type Detection, type MatrixQc, type SettingIssue } from '../../core/compqc';
import { engine } from '../../core/engine';
import { channelDisplayName, popPath, uid, type Workspace } from '../../core/model';
import { useStore } from '../../state/store';
import { defaultBaseMatrixId, fluorChannels, mergeSpillover } from '../CompView';
import { Sel, Seg } from '../widgets';
import { Busy, prepCurrent, Sent, useJob, usePrivacy } from './shared';

interface Computed {
  res: AutoCompResult;
  qc: MatrixQc;
  settings: SettingIssue[];
  detection: Detection;
  opts: { method: 'regression' | 'median'; population: string; negative: 'unstained' | 'internal' };
}

const fmt = (v: number, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : '–');

/**
 * The residual as a word. "flat", not "correct": it says the stain sits level with its negatives in that detector
 * under this matrix, which is a property of this one cell, not a verdict on the matrix (see matrixVerdict).
 */
function residualWord(r: number): { text: string; cls: 'high' | 'medium' | 'low' } {
  const a = Math.abs(r);
  if (!Number.isFinite(r)) return { text: 'not checked', cls: 'low' };
  if (a <= RESIDUAL_WARN) return { text: 'flat', cls: 'low' };
  const dir = r > 0 ? 'under' : 'over';
  return { text: `${dir}compensated`, cls: a > RESIDUAL_BAD ? 'high' : 'medium' };
}

export function CompCheckView({ provider }: { provider: AiProvider | null }) {
  const ws = useStore((s) => s.ws);
  const dataVersion = useStore((s) => s.ui.dataVersion);
  const st = useStore.getState();
  const { anonymize } = usePrivacy();
  const fl = useMemo(() => fluorChannels(ws), [ws.samples, ws.derived]); // eslint-disable-line react-hooks/exhaustive-deps
  const loaded = useMemo(() => ws.samples.filter((s) => engine.has(s.id)), [ws.samples, dataVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  // what the files themselves say; the user can correct it before anything is computed
  const found = useMemo(() => detectControls(ws, engine, fl), [ws.samples, dataVersion, fl]); // eslint-disable-line react-hooks/exhaustive-deps
  const [assign, setAssign] = useState<Record<string, string> | null>(null);
  const [unstained, setUnstained] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    setAssign(null);
    setUnstained(undefined);
    setOut(null);
    setReview(null);
  }, [found]);
  const picks = assign ?? Object.fromEntries(found.controls.map((c) => [c.sampleId, c.channel]));
  const un = unstained === undefined ? found.unstainedId : unstained;

  const [population, setPopulation] = useState('root');
  const [method, setMethod] = useState<'regression' | 'median'>('regression');
  const [baseId, setBaseId] = useState<string>(() => defaultBaseMatrixId(ws));
  const [out, setOut] = useState<Computed | null>(null);
  const [review, setReview] = useState<CompReview | null>(null);
  const [applied, setApplied] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const job = useJob();

  const controls = Object.entries(picks)
    .filter(([id, ch]) => !!ch && id !== un && engine.has(id))
    .map(([sampleId, channel]) => ({ sampleId, channel }));

  const compute = () => {
    setReview(null);
    setApplied(null);
    const seen = new Set<string>();
    for (const c of controls) {
      if (seen.has(c.channel)) {
        setErr(`Two files are assigned to ${channelDisplayName(ws, c.channel)}. Each detector needs exactly one control.`);
        setOut(null);
        return;
      }
      seen.add(c.channel);
    }
    if (controls.length < 2) {
      setErr('At least two single-stained controls are needed. Assign them below, or load the control files.');
      setOut(null);
      return;
    }
    setErr('');
    const res = computeSpillover(ws, engine, controls, { population, unstainedId: un, method });
    const base = ws.compensations.find((c) => c.id === baseId) ?? null;
    const qc = checkMatrix(ws, engine, { channels: res.channels, matrix: res.matrix, details: res.details, matrixChannels: base ? [...new Set([...base.channels, ...res.channels])] : res.channels });
    const others = loaded.filter((s) => !controls.some((c) => c.sampleId === s.id) && s.id !== un).map((s) => s.id);
    const settings = acquisitionIssues(ws, engine, controls.map((c) => c.sampleId).concat(un ? [un] : []), others, res.channels);
    setOut({ res, qc, settings, detection: found, opts: { method, population: population === 'root' ? 'all events' : popPath(ws, population), negative: un ? 'unstained' : 'internal' } });
  };

  // the AI request, rebuilt when the result or the name setting changes
  const prep: CompReviewPrep | null = useMemo(() => (out ? prepareCompReview(ws, out.detection, out.qc, out.settings, matrixVerdict(out.qc), out.opts) : null), [out, anonymize]); // eslint-disable-line react-hooks/exhaustive-deps
  const ready = prepCurrent(prep, provider);
  const ask = () =>
    job.run(async (signal) => {
      if (!provider || !prep || !prepCurrent(prep, provider)) return;
      const { value } = await completeJson(provider, { prompt: prep.prompt, tier: 'default', signal, maxTokens: 6000, fresh: true });
      setReview(parseCompReview(value));
    });

  const apply = () => {
    if (!out) return;
    const base = ws.compensations.find((c) => c.id === baseId) ?? null;
    const merged = mergeSpillover(base, { channels: out.res.channels, matrix: out.res.matrix });
    const id = uid('comp');
    const date = new Date().toLocaleDateString('en-GB');
    st.update((w: Workspace) => {
      w.compensations.push({ id, name: base ? `${base.name} + checked controls ${date}` : `Checked controls ${date}`, channels: merged.channels, matrix: merged.matrix, source: 'computed' });
      for (const s of w.samples) s.compId = id;
    });
    setApplied(id);
    st.toast(`Matrix applied to all samples${merged.kept.length ? `; ${merged.kept.length} detector${merged.kept.length > 1 ? 's' : ''} without a control kept from "${base!.name}"` : ''}.`, 'success');
  };

  const label = (id: string) => ws.samples.find((s) => s.id === id)?.name ?? id;
  const verdict = out ? matrixVerdict(out.qc) : null;
  const worstCells = out ? [...out.qc.cells].filter((c) => Number.isFinite(c.residual)).sort((a, b) => Math.abs(b.residual) - Math.abs(a.residual)).slice(0, 8) : [];

  return (
    <>
      <p className="ai-note">
        Finds the single-stained controls among the loaded files, computes the spillover matrix and checks it: every stain is compensated with the matrix and its positives are compared with its negatives in each other detector. The
        matrix and all numbers are computed here. Only the numbers and the file names go to the AI, which judges them and lists the limitations. No event data is sent.
      </p>

      {!loaded.length && <p className="ai-note">No files are loaded.</p>}

      {!!loaded.length && (
        <>
          <div className="ai-row">
            <label className="ai-l" style={{ minWidth: 120 }}>
              Negative reference
            </label>
            <Sel
              value={un ?? 'none'}
              ariaLabel="Unstained control"
              options={[{ value: 'none', label: 'Dimmest 30 % of each control' }, ...loaded.map((s) => ({ value: s.id, label: s.name }))]}
              onChange={(v) => setUnstained(v === 'none' ? null : v)}
            />
          </div>
          {found.unstainedFrom === 'dimmest' && un === found.unstainedId && <p className="ai-note">No file is named &quot;unstained&quot;; &quot;{label(found.unstainedId!)}&quot; was picked because nothing separates in it.</p>}
          <div className="ai-row">
            <label className="ai-l" style={{ minWidth: 120 }}>
              Events
            </label>
            <Sel
              value={population}
              ariaLabel="Population"
              options={[{ value: 'root', label: 'All events' }, ...ws.populations.filter((p) => p.gate.type !== 'bool').map((p) => ({ value: p.id, label: popPath(ws, p.id) }))]}
              onChange={setPopulation}
            />
          </div>
          <div className="ai-row">
            <label className="ai-l" style={{ minWidth: 120 }}>
              Method
            </label>
            <Seg value={method} options={[{ value: 'regression', label: 'Robust regression' }, { value: 'median', label: 'Median difference' }]} onChange={setMethod} />
          </div>
          <div className="ai-row">
            <label className="ai-l" style={{ minWidth: 120 }}>
              Merge into
            </label>
            <Sel
              value={baseId}
              ariaLabel="Matrix to merge the computed values into"
              options={[...ws.compensations.map((c) => ({ value: c.id, label: `${c.name} (${c.channels.length} detectors)` })), { value: 'none', label: 'Nothing: the control detectors only' }]}
              onChange={setBaseId}
            />
          </div>

          <table className="ai-table" style={{ marginTop: 8 }}>
            <thead>
              <tr>
                <th>File</th>
                <th>Detector of the stain</th>
                <th>Found</th>
              </tr>
            </thead>
            <tbody>
              {loaded.map((s) => {
                const det = found.controls.find((c) => c.sampleId === s.id);
                return (
                  <tr key={s.id}>
                    <td>{s.name}</td>
                    <td>
                      {s.id === un ? (
                        <span className="ai-note">Unstained reference</span>
                      ) : (
                        <Sel
                          value={picks[s.id] ?? ''}
                          ariaLabel={`Detector for ${s.name}`}
                          options={[{ value: '', label: 'Not a control' }, ...fl.map((c) => ({ value: c, label: channelDisplayName(ws, c) }))]}
                          onChange={(v) => setAssign({ ...picks, [s.id]: v })}
                        />
                      )}
                    </td>
                    <td className="ai-note">{s.id === un ? '' : det ? (det.from === 'name' ? 'from the name' : `brightest, stain index ${fmt(det.stainIndex, 1)}`) : 'not a control'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {found.conflicts.map((c) => (
            <p key={c.channel} className="ai-note">
              {[c.kept, ...c.dropped].map(label).join(' and ')} all point at {channelDisplayName(ws, c.channel)}; the best separated one is used. Correct it above if that is wrong.
            </p>
          ))}
          {found.notes.map((n, i) => (
            <p key={i} className="ai-note">
              {n}
            </p>
          ))}

          <div className="ai-row">
            <button className="btn primary" onClick={compute} disabled={job.busy}>
              Compute and check
            </button>
            {err && <span className="ai-err">{err}</span>}
          </div>
        </>
      )}

      {out && verdict && (
        <>
          <div className="ai-card">
            <div className="ai-row">
              <span className={`ai-sev ${verdict.level === 'ok' ? 'low' : verdict.level === 'caution' ? 'medium' : 'high'}`}>{verdict.level === 'ok' ? 'checks out' : verdict.level === 'caution' ? 'check it' : 'do not use'}</span>
              <b className="grow">From the numbers, before any AI</b>
            </div>
            {verdict.level === 'ok' ? (
              <span>
                Every stain is flat in every other detector after compensation
                {verdict.worst ? ` (worst: ${channelDisplayName(ws, verdict.worst.source)} in ${channelDisplayName(ws, verdict.worst.detector)}, ${fmt(verdict.worst.residual, 2)} robust SD)` : ''}, no control outshines its own detector, and the condition number is {fmt(out.qc.conditionNumber, 1)}.
              </span>
            ) : (
              <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
                {verdict.reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            )}
          </div>

          <table className="ai-table">
            <thead>
              <tr>
                <th>Stain</th>
                <th>Spills into</th>
                <th>Spillover</th>
                <th>R²</th>
                <th>Residual</th>
              </tr>
            </thead>
            <tbody>
              {worstCells.map((c, i) => {
                const w = residualWord(c.residual);
                return (
                  <tr key={i}>
                    <td>{channelDisplayName(ws, c.source)}</td>
                    <td>{channelDisplayName(ws, c.detector)}</td>
                    <td>{(100 * c.spill).toFixed(1)} %</td>
                    <td title={c.spill < R2_MIN_SPILL ? 'No measurable spillover, so there is no line to fit' : 'How well the spillover line fits within the positive events'}>{c.spill < R2_MIN_SPILL ? '–' : fmt(c.r2, 2)}</td>
                    <td>
                      <span className={`ai-sev ${w.cls}`}>{w.text}</span> {fmt(c.residual, 2)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="ai-note">
            The residual is the gap between the stain&apos;s positive and negative events in that detector once the matrix is applied, in robust standard deviations of the negatives: 0 (&quot;flat&quot;) is what a correctly
            compensated cell looks like, positive means undercompensated, negative means overcompensated. A flat cell confirms the matrix against the assignment it was built from, not the assignment itself. R² is left out below {100 * R2_MIN_SPILL} % spillover, where there is no line to fit. The {worstCells.length} largest of {out.qc.cells.length} cells are shown.
          </p>

          {out.settings.map((s, i) => (
            <div key={i} className="ai-card">
              <div className="ai-row">
                <span className={`ai-sev ${s.severity}`}>{s.severity}</span>
                <b className="grow">{s.title}</b>
              </div>
              <span>{s.detail}</span>
            </div>
          ))}
          {out.qc.warnings.map((w, i) => (
            <p key={i} className="ai-note">
              {w}
            </p>
          ))}

          {prep && ready && <Sent prompt={prep.prompt} provider={provider} />}
          <div className="ai-row">
            <button className="btn primary" onClick={ask} disabled={!provider || !ready || job.busy}>
              Review with AI
            </button>
            <button className="btn" onClick={apply} disabled={out.qc.singular || !!applied}>
              {applied ? 'Applied' : 'Apply to all samples'}
            </button>
          </div>
          <Busy busy={job.busy} err={job.err} stop={job.stop} label="Reading the numbers…" />
        </>
      )}

      {review && (
        <>
          <div className="ai-card">
            <div className="ai-row">
              <span className={`ai-sev ${review.verdict === 'usable' ? 'low' : review.verdict === 'caution' ? 'medium' : 'high'}`}>{review.verdict}</span>
              <b className="grow">AI review</b>
            </div>
            {review.summary && <span>{review.summary}</span>}
          </div>
          {review.findings.map((f, i) => (
            <div key={i} className="ai-card">
              <div className="ai-row">
                <span className={`ai-sev ${f.severity}`}>{f.severity}</span>
                <b className="grow">{f.title}</b>
                {f.channel && <span className="ai-note">{f.channel}</span>}
              </div>
              {f.detail && <span>{f.detail}</span>}
            </div>
          ))}
          {!review.findings.length && <p className="ai-ok">The AI reports no problem in these numbers.</p>}
          {!!review.limitations.length && (
            <div className="ai-card">
              <b>What this matrix does not cover</b>
              <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
                {review.limitations.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
            </div>
          )}
          <p className="ai-note">A suggestion from the AI, not a validation. The verdict above it comes from the residuals alone and does not depend on the AI.</p>
        </>
      )}
    </>
  );
}

// Templates: save the open analysis as a template, apply a stored one to the files that are open, and choose the
// template that new files are analysed with automatically. The templates live in this browser (io/templates.ts).
import { useEffect, useMemo, useRef, useState } from 'react';
import { planChannelMap, type AvailableChannel, type TemplateDoc, type TemplateMeta } from '../core/template';
import {
  applyTemplateNow,
  autoTemplateId,
  availableChannels,
  deleteTemplate,
  exportTemplateFile,
  getTemplate,
  listTemplates,
  parseTemplateFile,
  putTemplate,
  renameTemplate,
  saveCurrentAsTemplate,
  setAutoTemplate,
} from '../io/templates';
import { useStore } from '../state/store';
import { Check, Modal, Sel, Txt } from './widgets';
import { Icon } from './icons';

const NONE = '— not in these files —';

function ago(t: number): string {
  const s = (Date.now() - t) / 1000;
  if (!Number.isFinite(s)) return '';
  if (s < 3600) return 'just now';
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} days ago`;
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

const countLine = (m: TemplateMeta) =>
  [`${m.populations} gate${m.populations === 1 ? '' : 's'}`, `${m.plots} plot${m.plots === 1 ? '' : 's'}`, m.tables ? `${m.tables} table${m.tables === 1 ? '' : 's'}` : '', m.sheets > 1 ? `${m.sheets} worksheets` : '']
    .filter(Boolean)
    .join(' · ');

export function TemplatesDialog({ onClose }: { onClose: () => void }) {
  const [list, setList] = useState<TemplateMeta[] | null>(null);
  const [auto, setAuto] = useState<string | null>(autoTemplateId);
  const [applying, setApplying] = useState<TemplateDoc | null>(null);
  const [saving, setSaving] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const ws = useStore((s) => s.ws);

  const refresh = () => void listTemplates().then(setList);
  useEffect(refresh, []);

  const hasData = ws.samples.length > 0;
  const hasWork = ws.populations.length > 0 || ws.worksheets.some((s) => s.items.length > 0);

  const openApply = async (id: string) => {
    setBusy(true);
    const doc = await getTemplate(id);
    setBusy(false);
    if (!doc) {
      useStore.getState().toast('This template could not be read.', 'error');
      refresh();
      return;
    }
    setApplying(doc);
  };

  const doDelete = async (id: string) => {
    await deleteTemplate(id);
    setConfirmDel(null);
    setAuto(autoTemplateId());
    refresh();
  };

  const doAuto = async (id: string) => {
    if (auto === id) {
      setAutoTemplate(null);
      setAuto(null);
      return;
    }
    // read it now, so files opened right after are analysed with it
    setBusy(true);
    const doc = await getTemplate(id);
    setBusy(false);
    setAutoTemplate(id, doc);
    setAuto(id);
  };

  const doExport = async (id: string) => {
    const doc = await getTemplate(id);
    if (doc) await exportTemplateFile(doc);
  };

  const doImport = async (f: File) => {
    setBusy(true);
    try {
      const doc = parseTemplateFile(await f.text(), f.name);
      const ok = await putTemplate(doc);
      if (!ok) useStore.getState().toast('The template could not be stored in this browser.', 'error');
      else useStore.getState().toast(`Template "${doc.name}" imported.`, 'success');
      refresh();
    } catch (e) {
      useStore.getState().toast(`${f.name}: ${(e as Error)?.message ?? e}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  if (applying) return <ApplyPanel doc={applying} onClose={onClose} onBack={() => setApplying(null)} />;
  if (saving) return <SavePanel onClose={onClose} onDone={() => { setSaving(false); refresh(); setAuto(autoTemplateId()); }} />;

  return (
    <Modal
      title="Templates"
      onClose={onClose}
      wide
      footer={
        <>
          <span className="grow" />
          <button className="btn" onClick={() => fileRef.current?.click()} disabled={busy}>
            <Icon.open /> Import file…
          </button>
          <button className="btn primary" onClick={() => setSaving(true)} disabled={!hasWork}>
            <Icon.plus /> Save this analysis as a template
          </button>
        </>
      }
    >
      <p className="hint">
        A template holds a gating strategy with its plots, tables and axis scales, without data. Apply it to the files you have open, or have it applied to new
        files automatically: the parameters are matched to the channels of those files.
      </p>
      <input
        ref={fileRef}
        type="file"
        accept=".json,application/json"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void doImport(f);
        }}
      />
      {list === null ? (
        <p className="hint">Looking…</p>
      ) : list.length === 0 ? (
        <p className="hint tpl-empty">
          No templates yet. Set up the plots and gates you use again and again, then save them here with “Save this analysis as a template”.
        </p>
      ) : (
        <ul className="tpl-list">
          {list.map((m) => (
            <li key={m.id} className={auto === m.id ? 'on' : ''}>
              <div className="tpl-main">
                <span className="tpl-ic">
                  <Icon.layers />
                </span>
                <span className="tpl-txt">
                  {renaming === m.id ? (
                    <span className="row">
                      <Txt value={renameText} onChange={setRenameText} ariaLabel="Template name" />
                      <button
                        className="btn sm primary"
                        onClick={async () => {
                          await renameTemplate(m.id, renameText);
                          setRenaming(null);
                          refresh();
                        }}
                      >
                        Rename
                      </button>
                      <button className="btn sm" onClick={() => setRenaming(null)}>
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <span className="tpl-name">{m.name}</span>
                  )}
                  <span className="tpl-meta">
                    {countLine(m)} · {m.channels.length} parameter{m.channels.length === 1 ? '' : 's'} · saved {ago(m.savedAt)}
                    {m.setup?.kind === 'nanoscale' ? ' · nanoscale' : ''}
                    {m.calibrations ? ' · with calibrations' : ''}
                  </span>
                  {m.note && <span className="tpl-note">{m.note}</span>}
                </span>
              </div>
              <div className="tpl-acts">
                <button className="btn sm primary" onClick={() => void openApply(m.id)} disabled={busy} title={hasData ? 'Apply it to the files that are open' : 'Apply it to this analysis (the files can be opened afterwards)'}>
                  Apply
                </button>
                <button className={`btn sm${auto === m.id ? ' primary' : ''}`} onClick={() => void doAuto(m.id)} title="Analyse new files with this template as soon as they are opened in an empty analysis">
                  {auto === m.id ? '✓ For new files' : 'For new files'}
                </button>
                <button
                  className="icon-btn"
                  title="Rename"
                  aria-label={`Rename ${m.name}`}
                  onClick={() => {
                    setRenaming(m.id);
                    setRenameText(m.name);
                  }}
                >
                  <Icon.text />
                </button>
                <button className="icon-btn" title="Save as a file (to share it or keep a copy)" aria-label={`Save ${m.name} as a file`} onClick={() => void doExport(m.id)}>
                  <Icon.export />
                </button>
                {confirmDel === m.id ? (
                  <span className="row">
                    <button className="btn sm danger" onClick={() => void doDelete(m.id)}>
                      Delete
                    </button>
                    <button className="btn sm" autoFocus onClick={() => setConfirmDel(null)}>
                      Keep
                    </button>
                  </span>
                ) : (
                  <button className="icon-btn danger" title="Delete this template" aria-label={`Delete ${m.name}`} onClick={() => setConfirmDel(m.id)}>
                    <Icon.trash />
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {auto && list?.some((m) => m.id === auto) && (
        <p className="hint note">
          New files opened in an empty analysis are analysed with “{list.find((m) => m.id === auto)!.name}” right away. Undo (Ctrl+Z) takes it back.
        </p>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- saving the open analysis

function SavePanel({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const ws = useStore((s) => s.ws);
  const [name, setName] = useState(ws.name && ws.name !== 'Untitled workspace' ? ws.name : 'My standard analysis');
  const [note, setNote] = useState('');
  const [calib, setCalib] = useState(false);
  const [forNew, setForNew] = useState(false);
  const [busy, setBusy] = useState(false);
  const hasCalib = !!ws.derived?.length;
  const plots = ws.worksheets.reduce((a, s) => a + s.items.filter((i) => i.kind === 'plot').length, 0);

  const save = async () => {
    setBusy(true);
    const doc = await saveCurrentAsTemplate(name, { note, calibrations: calib });
    setBusy(false);
    if (!doc) return;
    if (forNew) setAutoTemplate(doc.id, doc);
    useStore.getState().toast(`Template "${doc.name}" saved in this browser.`, 'success');
    onDone();
  };

  return (
    <Modal
      title="Save this analysis as a template"
      onClose={onClose}
      footer={
        <>
          <span className="grow" />
          <button className="btn" onClick={onDone}>
            Back
          </button>
          <button className="btn primary" onClick={() => void save()} disabled={busy || !name.trim()}>
            Save template
          </button>
        </>
      }
    >
      <p className="hint">
        {ws.populations.length} gate{ws.populations.length === 1 ? '' : 's'}, {plots} plot{plots === 1 ? '' : 's'}
        {ws.tables.length ? `, ${ws.tables.length} table${ws.tables.length === 1 ? '' : 's'}` : ''} and the axis scales are kept. Samples, their compensation and
        plate layouts are not.
      </p>
      <div className="frow">
        <label htmlFor="tplname">Name</label>
        <Txt id="tplname" value={name} onChange={setName} ariaLabel="Template name" />
      </div>
      <div className="frow">
        <label htmlFor="tplnote">Note</label>
        <Txt id="tplnote" value={note} onChange={setNote} placeholder="optional, e.g. which instrument and panel it is for" ariaLabel="Note" />
      </div>
      <div className="col" style={{ gap: 6, marginTop: 8 }}>
        <Check checked={forNew} onChange={setForNew} label="Analyse new files with this template automatically" />
        {hasCalib && (
          <Check
            checked={calib}
            onChange={setCalib}
            label="Also keep this run's calibrations (MESF, size, unmixing)"
          />
        )}
      </div>
      {hasCalib && !calib && (
        <p className="hint note">
          Without them, plots on calibrated axes stay empty until this run's own beads are calibrated; the plots then fill in by themselves. Keep them only to
          reuse the calibration of the run the template comes from.
        </p>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- applying

function ApplyPanel({ doc, onClose, onBack }: { doc: TemplateDoc; onClose: () => void; onBack: () => void }) {
  const ws = useStore((s) => s.ws);
  const have: AvailableChannel[] = useMemo(() => availableChannels(ws), [ws]);
  const [map, setMap] = useState<Record<string, string>>(() => planChannelMap(doc.channels, have));
  const [mode, setMode] = useState<'replace' | 'add'>('replace');
  const [scales, setScales] = useState(true);
  const hasWork = ws.populations.length > 0 || ws.worksheets.some((s) => s.items.length > 0);
  const known = new Set(have.map((c) => c.name));
  const missing = doc.channels.filter((c) => !known.has(map[c.name] ?? c.name));
  const options = [{ value: '', label: NONE }, ...have.map((c) => ({ value: c.name, label: c.label && c.label !== c.name ? `${c.name} (${c.label})` : c.name }))];

  const run = () => {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(map)) if (v) clean[k] = v;
    applyTemplateNow(doc, { map: clean, mode, scales });
    onClose();
  };

  return (
    <Modal
      title={`Apply template “${doc.name}”`}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="grow" />
          <button className="btn" onClick={onBack}>
            Back
          </button>
          <button className="btn primary" onClick={run}>
            Apply
          </button>
        </>
      }
    >
      {!have.length && (
        <p className="hint note">
          No files are open, so the parameters cannot be matched yet. The template is applied as it was saved; open the FCS files afterwards, or cancel and open
          them first.
        </p>
      )}
      <div className="frow">
        <label htmlFor="tplmode">The template's gates and plots</label>
        <Sel
          id="tplmode"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'replace', label: hasWork ? 'replace what is in this analysis' : 'are used for this analysis' },
            { value: 'add', label: 'are added to what is there' },
          ]}
        />
      </div>
      {mode === 'replace' && hasWork && (
        <p className="hint note">
          The {ws.populations.length} gate{ws.populations.length === 1 ? '' : 's'} and the worksheets of this analysis are replaced. Undo (Ctrl+Z) takes it back.
        </p>
      )}
      <div className="col" style={{ gap: 6, margin: '8px 0' }}>
        <Check checked={scales} onChange={setScales} label="Use the template's axis scales" />
      </div>
      {have.length > 0 && (
        <>
          <h4 className="tpl-h">Parameters</h4>
          <p className="hint">
            Each parameter of the template and the channel of the open files it is read from. Matched by name, then by the label it had when the template was
            saved.
          </p>
          <ul className="tpl-map">
            {doc.channels.map((c) => {
              const v = map[c.name] ?? '';
              const unknown = !known.has(v || c.name);
              return (
                <li key={c.name} className={unknown ? 'bad' : ''}>
                  <span className="tpl-from" title={c.label ? `Label when the template was saved: ${c.label}` : undefined}>
                    {c.name}
                    {c.label && c.label !== c.name ? <em> {c.label}</em> : null}
                  </span>
                  <span className="tpl-arrow" aria-hidden="true">
                    →
                  </span>
                  <Sel
                    fit
                    ariaLabel={`Channel for ${c.name}`}
                    value={v}
                    options={options}
                    onChange={(x) => setMap((m) => ({ ...m, [c.name]: x }))}
                  />
                </li>
              );
            })}
          </ul>
          {missing.length > 0 && (
            <p className="hint note">
              {missing.length === 1 ? 'One parameter is' : `${missing.length} parameters are`} not in the open files. Gates that use {missing.length === 1 ? 'it' : 'them'} count 0
              events until {missing.length === 1 ? 'it is' : 'they are'} matched to a channel.
            </p>
          )}
        </>
      )}
    </Modal>
  );
}

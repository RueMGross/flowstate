// Floating population menu: pick the population a plot shows, and move a population under another parent (the same
// hierarchy change as dropping it there in the population tree). Opened from a plot's title line and from the tree's
// context menu. Styled like the channel menu (search field, arrow keys, Enter, Escape).
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as RKE } from 'react';
import { createPortal } from 'react-dom';
import { popById, popChildren, uid, type PlotItem, type Workspace } from '../core/model';
import { setPlotPopulation } from '../render/plot';
import { movePopulation, movePopulationReason, useStore } from '../state/store';

export type PopMenuMode = 'show' | 'move';

interface PopRow {
  id: string;
  name: string;
  depth: number;
  /** path of names from All Events down, shown while filtering */
  path: string;
  color: string | null;
}

/** Every population in tree order, All Events first. */
export function populationRows(ws: Workspace): PopRow[] {
  const out: PopRow[] = [{ id: 'root', name: 'All Events', depth: 0, path: 'All Events', color: null }];
  const seen = new Set<string>();
  const walk = (parent: string | null, depth: number, path: string) => {
    for (const p of popChildren(ws, parent)) {
      if (seen.has(p.id)) continue; // a broken tree (a parent cycle) is walked once
      seen.add(p.id);
      const sub = `${path} / ${p.name}`;
      out.push({ id: p.id, name: p.name, depth, path: sub, color: p.color });
      walk(p.id, depth + 1, sub);
    }
  };
  walk(null, 1, 'All Events');
  return out;
}

function matches(rows: PopRow[], query: string): PopRow[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return rows;
  return rows.filter((r) => words.every((w) => r.path.toLowerCase().includes(w)));
}

export interface PopulationMenuProps {
  /** viewport position of the popup's top-left corner (it flips / clamps into the viewport) */
  x: number;
  y: number;
  /** the population the menu is about: the one a plot shows, or the one picked in the tree */
  popId: string;
  /** actions offered; with both, the menu has two tabs */
  modes: PopMenuMode[];
  initialMode?: PopMenuMode;
  /** called with the chosen population in "show" mode */
  onShow?: (popId: string) => void;
  onClose: () => void;
  heading?: string;
}

export function PopulationMenu({ x, y, popId, modes, initialMode, onShow, onClose, heading }: PopulationMenuProps) {
  const ws = useStore((s) => s.ws);
  const [mode, setMode] = useState<PopMenuMode>(initialMode && modes.includes(initialMode) ? initialMode : modes[0]);
  const [query, setQuery] = useState('');
  const all = useMemo(() => populationRows(ws), [ws]);
  const rows = useMemo(() => matches(all, query), [all, query]);
  const pop = popById(ws, popId);
  // in "move" mode a parent that would be a cycle (or the one it already has) is listed but cannot be chosen
  const why = (id: string): string | null => {
    if (mode !== 'move') return null;
    const parent = id === 'root' ? null : id;
    if ((pop?.parentId ?? null) === parent) return 'Already the parent';
    return movePopulationReason(ws, popId, parent);
  };
  const reasons = useMemo(() => new Map(rows.map((r) => [r.id, why(r.id)])), [rows, mode, ws, popId]); // eslint-disable-line react-hooks/exhaustive-deps
  const cur = mode === 'show' ? popId : pop?.parentId ?? 'root';
  const firstPickable = () => rows.findIndex((r) => !reasons.get(r.id));
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; maxH: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const m = 4;
    const below = window.innerHeight - y - m;
    const above = y - m;
    const h = Math.min(r.height, Math.max(below, above));
    const top = r.height <= below || below >= above ? y : Math.max(m, y - h);
    setPos({ left: Math.max(m, Math.min(x, window.innerWidth - m - r.width)), top, maxH: Math.max(160, top === y ? below : above) });
  }, [x, y]);

  // the current population (or parent) is highlighted; while filtering, the first row that can be picked
  useEffect(() => {
    const i = query ? firstPickable() : rows.findIndex((r) => r.id === cur);
    setActive(Math.max(0, i));
  }, [query, mode]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, pos]);

  useEffect(() => {
    const raf = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    const t0 = performance.now();
    const inside = (e: Event) => !!ref.current && e.target instanceof Node && ref.current.contains(e.target);
    const down = (e: PointerEvent) => e.timeStamp > t0 && !inside(e) && close.current();
    const scroll = (e: Event) => (e.type === 'wheel' || e.timeStamp - t0 > 150) && !inside(e) && close.current();
    const gone = () => close.current();
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('wheel', scroll, { capture: true, passive: true });
    window.addEventListener('blur', gone);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('wheel', scroll, true);
      window.removeEventListener('blur', gone);
    };
  }, []);

  const pick = (id: string) => {
    if (reasons.get(id)) return;
    if (mode === 'show') onShow?.(id);
    else movePopulation(popId, id === 'root' ? null : id);
    onClose();
  };
  const step = (dir: 1 | -1) => {
    const n = rows.length;
    if (!n) return;
    for (let k = 1; k <= n; k++) {
      const i = (active + dir * k + n * k) % n;
      if (!reasons.get(rows[i].id)) {
        setActive(i);
        return;
      }
    }
  };
  const onKey = (e: RKE<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      step(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (rows[active]) pick(rows[active].id);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Tab' && modes.length > 1) {
      e.preventDefault();
      setMode(mode === 'show' ? 'move' : 'show');
    } else if (e.key === 'Tab') onClose();
  };
  const style: CSSProperties = {
    left: pos?.left ?? x,
    top: pos?.top ?? y,
    visibility: pos ? 'visible' : 'hidden',
    minWidth: 260,
    maxHeight: pos ? Math.min(440, pos.maxH) : 440,
  };
  const title = mode === 'show' ? 'Show a population in this plot' : `Move '${pop?.name ?? ''}' under…`;
  return createPortal(
    <div ref={ref} className="ctx-menu chan-menu pop-menu" role="dialog" aria-label={title} style={style} onPointerDown={(e) => e.stopPropagation()}>
      {heading && <div className="pop-menu-head">{heading}</div>}
      {modes.length > 1 && (
        <div className="pop-menu-tabs" role="tablist">
          {modes.map((m) => (
            <button key={m} role="tab" aria-selected={mode === m} className={`chip${mode === m ? ' on' : ''}`} onClick={() => setMode(m)}>
              {m === 'show' ? 'Show' : 'Move under'}
            </button>
          ))}
        </div>
      )}
      <input
        ref={inputRef}
        className="inp chan-search"
        value={query}
        placeholder={mode === 'show' ? 'Type to filter populations' : 'Type to filter parents'}
        aria-label={title}
        role="combobox"
        aria-expanded="true"
        aria-controls="pop-list"
        aria-activedescendant={rows[active] ? `pop-opt-${active}` : undefined}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKey}
      />
      <div ref={listRef} className="chan-list" id="pop-list" role="listbox">
        {rows.map((r, i) => {
          const no = reasons.get(r.id) ?? null;
          return (
            <div
              key={r.id}
              id={`pop-opt-${i}`}
              data-i={i}
              role="option"
              aria-selected={r.id === cur}
              aria-disabled={!!no}
              className={`chan-opt pop-opt${i === active && !no ? ' active' : ''}${r.id === cur ? ' cur' : ''}${no ? ' off' : ''}`}
              title={no ? `${r.path} — ${no}` : r.path}
              onPointerMove={() => !no && i !== active && setActive(i)}
              onClick={() => pick(r.id)}
            >
              <span className="pop-ind" style={{ width: query ? 0 : Math.min(72, r.depth * 12) }} />
              <span className="sw" style={{ background: r.color ?? '#9aa3ad' }} />
              <span className="chan-name">{r.name}</span>
              {query && r.depth > 0 && <span className="chan-label">{r.path}</span>}
              {r.id === cur && <span className="chan-tag">{mode === 'show' ? 'shown' : 'parent'}</span>}
            </div>
          );
        })}
        {!rows.length && <div className="chan-empty">No population matches “{query}”</div>}
      </div>
    </div>,
    document.body,
  );
}

/** The menu a click on a plot's title line opens: show another population here, or move that population in the tree. */
export function PlotTitleMenu({ at, sheetId, onClose }: { at: { itemId: string; x: number; y: number }; sheetId: string; onClose: () => void }) {
  const ws = useStore((s) => s.ws);
  const st = useStore.getState();
  const item = ws.worksheets.find((w) => w.id === sheetId)?.items.find((i) => i.id === at.itemId);
  if (!item || item.kind !== 'plot') return null;
  const popId = item.layers.find((l) => l.visible !== false)?.population ?? item.layers[0]?.population ?? 'root';
  const name = popId === 'root' ? 'All Events' : popById(ws, popId)?.name ?? '';
  return (
    <PopulationMenu
      x={at.x}
      y={at.y}
      popId={popId}
      modes={popId === 'root' ? ['show'] : ['show', 'move']}
      heading={`Plot of '${name}'`}
      onShow={(id) =>
        st.update((w) => {
          const it = w.worksheets.find((s) => s.id === sheetId)?.items.find((i) => i.id === at.itemId) as PlotItem | undefined;
          if (!it) return;
          if (it.layers[0]) setPlotPopulation(st.ws, it, id, st.ui.activeSampleId);
          else it.layers.push({ id: uid('ly'), sample: 'active', population: id });
          it.options.labelPos = {};
          it.options.labelOff = {};
        })
      }
      onClose={onClose}
    />
  );
}

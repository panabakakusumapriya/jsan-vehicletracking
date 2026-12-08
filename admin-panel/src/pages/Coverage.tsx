import { AppIcon, PageIcon } from '../components/AppIcon';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { AREA_STATUS, CoverageMap, FC_KEY_PX, deliveryColor, fcColor, type AreaProps } from '../components/CoverageMap';
import { Modal } from '../components/Modal';
import { SplitZonesModal } from '../components/SplitZonesModal';
import { ClearCoverageModal } from '../components/ClearCoverageModal';
import { NameDeliveriesModal } from '../components/NameDeliveriesModal';
import { NewImportModal, dropTarget, zipsIn } from '../components/NewImportModal';
import { zipFiles } from '../lib/storeZip';
import { useProjectScope } from '../components/ProjectSelect';
import { api, downloadFile, uploadRaw } from '../lib/api';
import { PIN_RANK, pinAlpha, statusText, whereText, type DriverPin } from '../lib/driverPins';
import { sessionDt } from '../lib/format';
import { decodePolyline6 } from '../lib/polyline';
import type { StateCoverage } from '../lib/stateCoverage';
import type { ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { isAdminRole, type AreaAssignment, type AreaCoverageDetail, type ColumnMapping, type CoverageArea, type CoverageSummary, type DeliveryBreakdown, type DriverPosition, type ImportJob, type ImportReport, type NetworkVersion, type Project, type SourceFileDownload, type User } from '../lib/types';

/**
 * Coverage — progress against the road network the customer requires us to drive.
 *
 * The distinction from the UKM page matters. UKM measures a driver against themselves: unique
 * kilometres they personally have not repeated, with no denominator, so it can never say how much
 * of the job is left. This page measures the fleet against the customer's own delivery — their
 * work-area polygons and their road links, with their ids — so every number here has a fixed
 * denominator and reconciles against the customer's own file.
 *
 * See backend/src/services/networkImport.js for the import pipeline and
 * backend/src/models/LinkCoverage.js for why the ledger is fleet-wide rather than per driver.
 */

const km = (metres: number) => (metres / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 });
const pct = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);
/** A date input's value, N days from today. Local date parts — a UTC ISO slice shifts the day. */
const isoDay = (offsetDays: number) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;

/** A delivery with no region yet (detection found no positioned area). */
const UNPLACED = 'Not placed';
const regionOf = (v: { region?: string | null }) => v.region || UNPLACED;

/**
 * What a delivery is called in the filter. The customer's import name when it is unique; when two
 * live deliveries share it — three of PRJ-025's do — their size and date, so they can be told apart.
 */
function deliveryNamer(deliveries: NetworkVersion[]) {
  const counts = new Map<string, number>();
  for (const v of deliveries) counts.set(v.label, (counts.get(v.label) || 0) + 1);
  return (v: NetworkVersion) =>
    (counts.get(v.label) || 0) > 1
      ? `${v.label} · ${v.counts.areas.toLocaleString()} areas, ${new Date(v.createdAt).toLocaleDateString(undefined, {
          day: 'numeric',
          month: 'short',
        })}`
      : v.label;
}

/** The filter, remembered per project in this browser. Storage can be unavailable; never required. */
const FILTER_KEY = (projectId: string) => `jsan-cov-filter:${projectId}`;
function readFilter(projectId: string): { region: string; delivery: string } {
  try {
    const raw = localStorage.getItem(FILTER_KEY(projectId));
    const parsed = raw ? JSON.parse(raw) : null;
    return { region: String(parsed?.region || ''), delivery: String(parsed?.delivery || '') };
  } catch {
    return { region: '', delivery: '' };
  }
}
function writeFilter(projectId: string, value: { region: string; delivery: string }) {
  try {
    localStorage.setItem(FILTER_KEY(projectId), JSON.stringify(value));
  } catch {
    /* private window, blocked storage: the filter just is not remembered */
  }
}

/** The pill on a driver's card: is the drive still open, and if so, what is the vehicle doing. */
const POSITION_PILL: Record<DriverPosition['state'], { tone: string; label: string }> = {
  moving: { tone: 'green', label: 'Driving now' },
  stopped: { tone: 'blue', label: 'Stopped · drive open' },
  stale: { tone: 'amber', label: 'No signal' },
  ended: { tone: 'gray', label: 'Stopped here' },
};
/** "Driver positions" window: where each driver stopped within the last 1 / 3 / 7 days. */
const POSITION_DAYS = [1, 3, 7] as const;
/** A pin for someone the palette has not met — cannot normally happen, must not crash if it does. */
const PIN_FALLBACK: [number, number, number] = [71, 85, 105];

const MAPPING_FIELDS: { key: keyof ColumnMapping; label: string; layer: 'boundary' | 'network'; required?: boolean }[] = [
  // Neither code column is required: a file without one gets codes made from each shape (the
  // 2026-11 VIC delivery had no LINK_ID at all) — see linksOfFeature in services/networkImport.js.
  { key: 'areaCode', label: 'Area code', layer: 'boundary' },
  { key: 'areaName', label: 'Area name', layer: 'boundary' },
  { key: 'areaParent', label: 'Parent region', layer: 'boundary' },
  { key: 'priority', label: 'Priority', layer: 'boundary' },
  { key: 'areaSqm', label: 'Area (m²)', layer: 'boundary' },
  { key: 'linkId', label: 'Link id', layer: 'network' },
  { key: 'linkName', label: 'Street name', layer: 'network' },
  { key: 'funcClass', label: 'Functional class', layer: 'network' },
  { key: 'dirTravel', label: 'Direction of travel', layer: 'network' },
  { key: 'autoAccess', label: 'Car accessible', layer: 'network' },
];

/**
 * Find an area by name and go there.
 *
 * Territory is handed out geographically, and the map spans whole states — a dispatcher who
 * knows the suburb they want ("Gachibowli", "SA2-1") should not have to hunt for its polygon
 * by panning and hovering. Matches name, the customer's code, and the parent region, via the
 * same server search as the areas table, so every area is findable, not just the ones loaded.
 *
 * Keyboard: ↑/↓ to move, Enter to go (the top match when nothing is highlighted), Esc to close.
 */
function AreaSearch({ scopeId, onPick }: { scopeId: string; onPick: (area: CoverageArea) => void }) {
  const [text, setText] = useState('');
  const [hits, setHits] = useState<CoverageArea[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const q = text.trim();
    if (!q) { setHits([]); setBusy(false); return; }
    setBusy(true);
    let live = true;
    const t = setTimeout(() => {
      api
        .get<{ areas: CoverageArea[] }>(`/api/network/versions/${scopeId}/areas?q=${encodeURIComponent(q)}`)
        .then((r) => {
          if (!live) return;
          // Names that START with what was typed first: "Mad" should offer Madhapur before
          // Ward 12 Kamalanagar-Madannapet.
          const lower = q.toLowerCase();
          const rank = (a: CoverageArea) => {
            const n = a.name.toLowerCase();
            const bare = n.replace(/^ward\s+\d+\s+/, '');
            if (bare.startsWith(lower) || n.startsWith(lower) || a.areaCode.toLowerCase() === lower) return 0;
            if (n.includes(lower)) return 1;
            return 2;
          };
          setHits([...r.areas].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).slice(0, 8));
          setActive(0);
        })
        .catch(() => { if (live) setHits([]); })
        .finally(() => { if (live) setBusy(false); });
    }, 200);
    return () => { live = false; clearTimeout(t); };
  }, [text, scopeId]);

  // Close when clicking anywhere else on the page.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  const go = (a: CoverageArea | undefined) => {
    if (!a) return;
    onPick(a);
    setText(a.name);
    setOpen(false);
  };

  const showList = open && text.trim() !== '';

  return (
    <div ref={boxRef} style={{ position: 'relative' }}>
      <input
        className="input"
        type="search"
        placeholder="Find an area on the map…"
        aria-label="Find an area on the map"
        value={text}
        style={{ width: 230, padding: '4px 10px', fontSize: 12.5 }}
        onChange={(e) => { setText(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((i) => Math.min(i + 1, hits.length - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
          else if (e.key === 'Enter') { e.preventDefault(); go(hits[active] ?? hits[0]); }
          else if (e.key === 'Escape') setOpen(false);
        }}
      />
      {showList && (
        <div
          role="listbox"
          style={{
            position: 'absolute', top: 'calc(100% + 4px)', left: 0, zIndex: 30, width: 320,
            background: 'var(--panel)', border: '1px solid var(--line-2)', borderRadius: 8,
            boxShadow: '0 8px 24px rgba(0,0,0,.18)', overflow: 'hidden',
          }}
        >
          {busy && hits.length === 0 && (
            <div style={{ padding: '8px 12px', fontSize: 12.5, color: 'var(--muted)' }}>Searching…</div>
          )}
          {!busy && hits.length === 0 && (
            <div style={{ padding: '8px 12px', fontSize: 12.5, color: 'var(--muted)' }}>No area matches “{text.trim()}”</div>
          )}
          {hits.map((a, i) => (
            <button
              key={a._id}
              type="button"
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => setActive(i)}
              onClick={() => go(a)}
              style={{
                display: 'block', width: '100%', textAlign: 'left', padding: '7px 12px',
                border: 'none', cursor: 'pointer', fontSize: 12.5,
                background: i === active ? 'var(--panel-2)' : 'transparent', color: 'var(--text)',
              }}
            >
              <div style={{ fontWeight: 600 }}>{a.name}</div>
              <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                {a.areaCode}{a.parentName ? ` · ${a.parentName}` : ''}
                {' · '}{a.targetLinks.toLocaleString()} roads
                {a.completed ? ' · completed' : ''}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Bar({ value, total, tone = 'brand' }: { value: number; total: number; tone?: 'brand' | 'green' }) {
  const p = Math.min(100, pct(value, total));
  return (
    <div className="cov-bar" title={`${p.toFixed(1)}%`}>
      <div className={`cov-bar-fill ${tone}`} style={{ width: `${p}%` }} />
    </div>
  );
}

/**
 * One row of the map's layer card: switch, label, optional count, and — while "explain" is on —
 * what the layer means in a line under the label. The row is tinted while on.
 */
/** HERE functional classes, for the key under "Colour roads by FC". */
const FC_KEY: [number, string][] = [
  [1, 'motorways and main highways'],
  [2, 'major roads between and through cities'],
  [3, 'secondary roads'],
  [4, 'connecting roads within neighbourhoods'],
  [5, 'local streets'],
];

function LayerRow({
  on,
  onChange,
  label,
  note,
  strong,
  hint,
  explain,
}: {
  on: boolean;
  onChange: (next: boolean) => void;
  label: string;
  note?: ReactNode;
  strong?: boolean;
  hint: ReactNode;
  explain: boolean;
}) {
  return (
    <label className={`cov-layer-row${on ? ' on' : ''}`} title={typeof hint === 'string' && !explain ? hint : undefined}>
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} />
      <span className="cov-switch-track" aria-hidden="true"><span className="cov-switch-thumb" /></span>
      <span className="cov-layer-label">
        {strong ? <b>{label}</b> : label}
        {explain && <small>{hint}</small>}
      </span>
      {note != null && <span className="cov-layer-note">{note}</span>}
    </label>
  );
}

export function Coverage() {
  const { user } = useAuth();
  const canEdit = isAdminRole(user?.role) || user?.role === 'manager';

  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [versions, setVersions] = useState<NetworkVersion[]>([]);
  const [versionId, setVersionId] = useState('');
  const [tab, setTab] = useState<'progress' | 'imports'>('progress');
  const [error, setError] = useState<string | null>(null);
  /** Region filter: '' = everything. `delivery` narrows further to one delivery in that region. */
  const [filter, setFilter] = useState<{ region: string; delivery: string }>({ region: '', delivery: '' });
  const [naming, setNaming] = useState(false);

  // Each project remembers its own filter.
  useEffect(() => {
    if (projectId) setFilter(readFilter(projectId));
  }, [projectId]);
  const pickFilter = (region: string, delivery = '') => {
    const next = { region, delivery };
    setFilter(next);
    if (projectId) writeFilter(projectId, next);
  };

  // The projects this person may look at — every one for an admin, their own for anyone else
  // (components/ProjectSelect.tsx) — starting on HE Drive when they can see it, else the first.
  const projectScope = useProjectScope();
  useEffect(() => {
    if (!projectScope.projects) return;
    setProjects(projectScope.projects);
    if (projectScope.projects.length && !projectScope.projects.some((p) => p._id === projectId)) {
      const heDrive = projectScope.projects.find((p) =>
        (p.name || '').toLowerCase().replace(/[^a-z0-9]/g, '').includes('hedrive'));
      setProjectId((heDrive || projectScope.projects[0])._id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectScope.projects]);

  const loadVersions = useCallback(() => {
    if (!projectId) return;
    api
      .get<{ versions: NetworkVersion[] }>(`/api/network/versions?projectId=${projectId}`)
      .then((r) => {
        setVersions(r.versions);
        setVersionId((current) => {
          if (current && r.versions.some((v) => v._id === current)) return current;
          return (r.versions.find((v) => v.status === 'active') || r.versions[0])?._id || '';
        });
      })
      .catch((e) => setError(e.message));
  }, [projectId]);

  useEffect(loadVersions, [loadVersions]);

  const primaryVersion = versions.find((v) => v._id === versionId) || null;

  /**
   * The deliveries the project works from, grouped by region. An older re-delivery of the same
   * ground is not live, and offering it would show a copy with nothing on it. (`live` absent means
   * an older API: take everything, as before.)
   */
  const liveVersions = useMemo(() => versions.filter((v) => v.live !== false), [versions]);
  const regions = useMemo(() => {
    const map = new Map<string, NetworkVersion[]>();
    for (const v of liveVersions) map.set(regionOf(v), [...(map.get(regionOf(v)) || []), v]);
    return [...map.entries()]
      .map(([name, list]) => ({ name, versions: list }))
      .sort((a, b) => Number(a.name === UNPLACED) - Number(b.name === UNPLACED) || a.name.localeCompare(b.name));
  }, [liveVersions]);
  const nameOf = useMemo(() => deliveryNamer(liveVersions), [liveVersions]);

  // A remembered filter that no longer fits (renamed region, delivery retired) quietly means "all".
  const region = regions.find((r) => r.name === filter.region) || null;
  const delivery = region?.versions.find((v) => v._id === filter.delivery) || null;
  const inScope = delivery ? [delivery] : region ? region.versions : null;

  /**
   * What every read on the page is scoped to. The whole project; one delivery's id; or several
   * deliveries' ids joined with '~', which the API reads as exactly those deliveries — so the map,
   * the numbers and the tables all narrow together without each needing to know about regions.
   */
  const scopeId = !inScope
    ? projectId
    : inScope.length === 1
      ? inScope[0]._id
      : inScope.map((v) => v._id).sort().join('~');
  const scopeLabel = delivery ? `${region!.name} · ${nameOf(delivery)}` : region ? region.name : null;
  const version = inScope ? inScope.find((v) => v.status === 'active') || inScope[0] : primaryVersion;

  // Region filter: the project's deliveries grouped by where they are. Only worth showing when
  // there is something to choose between. Drawn by ProgressTab, beside the stats.
  const filterBar =
    liveVersions.length > 1 ? (
      <div className="cov-filter">
        <div className="cov-chips" role="radiogroup" aria-label="Region">
          <button
            type="button"
            role="radio"
            aria-checked={!region}
            className={!region ? 'on' : ''}
            onClick={() => pickFilter('')}
          >
            All regions
          </button>
          {regions.map((r) => (
            <button
              key={r.name}
              type="button"
              role="radio"
              aria-checked={region?.name === r.name}
              className={region?.name === r.name ? 'on' : ''}
              onClick={() => pickFilter(r.name)}
              title={`${r.versions.length} deliver${r.versions.length === 1 ? 'y' : 'ies'}`}
            >
              {r.name}
              {r.versions.length > 1 && <em>{r.versions.length}</em>}
            </button>
          ))}
        </div>
        {region && region.versions.length > 1 && (
          <select
            className="input cov-filter-select"
            aria-label="Delivery"
            value={delivery?._id || ''}
            onChange={(e) => pickFilter(region.name, e.target.value)}
          >
            <option value="">All {region.versions.length} deliveries in {region.name}</option>
            {region.versions.map((v) => (
              <option key={v._id} value={v._id}>{nameOf(v)}</option>
            ))}
          </select>
        )}
        {canEdit && (
          <button type="button" className="cov-link cov-filter-edit" onClick={() => setNaming(true)}>
            Name deliveries…
          </button>
        )}
      </div>
    ) : null;

  return (
    <div>
      {/* One slim row: what the page is, its two tabs, and which project. The map below is the
          point of the page, so the chrome above it is kept to two short rows. */}
      <div className="cov-topbar">
        <h1 className="cov-topbar-title" title="Progress against the road network the customer requires driven">
          <PageIcon name="coverage" />Coverage
        </h1>
        <div className="cov-tabs cov-topbar-tabs">
          <button className={tab === 'progress' ? 'active' : ''} onClick={() => setTab('progress')}>Work areas</button>
          <button className={tab === 'imports' ? 'active' : ''} onClick={() => setTab('imports')}>
            Network imports
          </button>
        </div>
        <select
          className="input cov-topbar-project"
          aria-label="Project"
          value={projectId}
          onChange={(e) => setProjectId(e.target.value)}
        >
          {projects.map((p) => (
            <option key={p._id} value={p._id}>{p.name}</option>
          ))}
        </select>
      </div>

      {error && <div className="card" style={{ borderColor: 'var(--red)', color: 'var(--red)', marginBottom: 12 }}>{error}</div>}

      {naming && (
        <NameDeliveriesModal
          deliveries={liveVersions}
          onClose={() => setNaming(false)}
          onSaved={() => {
            setNaming(false);
            loadVersions();
          }}
        />
      )}

      {tab === 'progress' &&
        (version ? (
          <ProgressTab
            version={version}
            scopeId={scopeId}
            scopeLabel={scopeLabel}
            onChanged={loadVersions}
            canEdit={canEdit}
            deliveries={liveVersions}
            nameOf={nameOf}
            filterRegion={region?.name || ''}
            onPickFilter={pickFilter}
            filterBar={filterBar}
          />
        ) : (
          <div className="card empty-state">
            <h3 style={{ margin: '0 0 6px' }}>No target network yet</h3>
            <p style={{ margin: '0 0 14px', color: 'var(--muted)', fontSize: 14 }}>
              Import the customer&apos;s work-area polygons and road-network shapefiles to give this
              project a denominator: without one, distance driven has nothing to be measured against.
            </p>
            {canEdit && <button className="btn" onClick={() => setTab('imports')}>Import a network</button>}
          </div>
        ))}

      {tab === 'imports' && (
        <ImportsTab projectId={projectId} canEdit={canEdit} onCommitted={loadVersions} />
      )}
    </div>
  );
}

/* ================================================================= progress */

function ProgressTab({
  version,
  scopeId,
  scopeLabel,
  onChanged,
  canEdit,
  deliveries,
  nameOf,
  filterRegion,
  onPickFilter,
  filterBar,
}: {
  /** The newest delivery — used only for actions that target one, like Make active. */
  version: NetworkVersion;
  /**
   * What every READ is scoped to: the project, not a delivery. The API accepts either id in the
   * same position, and a project means "everything this project has" — which is the only way a
   * project holding two states shows both at once.
   */
  scopeId: string;
  /** "New Zealand", "Australia · Victoria" — null when the whole project is in view. */
  scopeLabel: string | null;
  onChanged: () => void;
  canEdit: boolean;
  /** The project's live deliveries, for naming the rows of the By-region table. */
  deliveries: NetworkVersion[];
  nameOf: (v: NetworkVersion) => string;
  filterRegion: string;
  onPickFilter: (region: string, delivery?: string) => void;
  /** The region chips, drawn on the same row as the stats. Null when there is one region. */
  filterBar: ReactNode;
}) {
  const [summary, setSummary] = useState<CoverageSummary | null>(null);
  const [areas, setAreas] = useState<CoverageArea[]>([]);
  const [priority, setPriority] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [assignments, setAssignments] = useState<AreaAssignment[]>([]);
  const [assigning, setAssigning] = useState<CoverageArea[] | null>(null);
  // Two views, not three: who holds an area and how much of it is done are read together, so they
  // share one picture (outline / fill). The customer's priority band is a label rather than a
  // quantity and cannot share that encoding, so it keeps its own view.
  const [mapMode, setMapMode] = useState<'assignment' | 'priority' | 'delivery'>('assignment');
  /**
   * The deliveries on the map now: those named in the scope ("id~id"), or every live one for the
   * whole project. Each gets its own colour for "Colour areas by → Delivery", in upload order, so
   * the same set always comes out the same colours (Vietnam P1, P2, P3 → teal, fuchsia, mustard).
   */
  const inViewDeliveries = useMemo(() => {
    const ids = new Set(scopeId.split('~'));
    const named = deliveries.filter((v) => ids.has(v._id));
    return (named.length ? named : deliveries)
      .slice()
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  }, [deliveries, scopeId]);
  const deliveryColors = useMemo(
    () => Object.fromEntries(inViewDeliveries.map((v, i) => [v._id, deliveryColor(i)])) as Record<string, [number, number, number]>,
    [inViewDeliveries]
  );
  const deliveryNames = useMemo(
    () => Object.fromEntries(inViewDeliveries.map((v) => [v._id, nameOf(v)])) as Record<string, string>,
    [inViewDeliveries, nameOf]
  );
  // One delivery left in view: nothing to tell apart, back to the status view.
  useEffect(() => {
    if (mapMode === 'delivery' && inViewDeliveries.length < 2) setMapMode('assignment');
  }, [mapMode, inViewDeliveries.length]);
  // Areas picked on the map, waiting to be handed to a driver. Territory is carved
  // geographically, so the selection lives on the map rather than in the table.
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  // Which area the map is framing. The areas are six clusters spread across 295 x 263 km, so the
  // all-areas view is mostly empty space — picking a row has to take the camera there.
  const [focusAreaId, setFocusAreaId] = useState<string | null>(null);
  const mapRef = useRef<HTMLDivElement>(null);

  // Layer switches. Verifying an area is a different job from browsing the programme: the
  // polygons that make the overview readable are exactly what hides the streets underneath.
  const [showAreasLayer, setShowAreasLayer] = useState(true);
  // Roads means ALL roads in view, across every polygon — not just the one that happens to be
  // selected. Picking an area additionally loads that area's roads in full, at any zoom.
  /**
   * Which roads are drawn. One setting, because "show me the roads" is one question asked at three
   * scales: the territory out with crews, everything ever driven, or everything inside every
   * polygon in view. The last exists because the first two are complete but narrow, and a
   * dispatcher looking at a region wants the outstanding red in areas nobody holds yet.
   */
  // Every road, at full detail, by default: the whole network loads once (and is kept by the
  // browser), so there is nothing to be gained by showing less until someone zooms in.
  const [roadScope, setRoadScope] = useState<'off' | 'assigned' | 'covered' | 'all'>('all');
  // Off by default: red/blue is the contract the phone uses, and per-driver hues override it.
  const [colorRoadsByDriver, setColorRoadsByDriver] = useState(false);
  /** Roads still to drive in their functional-class colour, FC1 to FC5. */
  const [colorRoadsByFc, setColorRoadsByFc] = useState(false);
  /** Driven roads in their functional-class colour, FC1 to FC5: the customer's driven-data view. */
  const [colorDrivenByFc, setColorDrivenByFc] = useState(false);
  /**
   * Road classes the map draws; empty = all. Remembered per browser: a QLD team that only drives
   * FC5 picks it once. The map's key says "FC5 only" while it is on.
   */
  const [fcFilter, setFcFilterState] = useState<number[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('cov-fc-filter') || '[]');
      return Array.isArray(saved) ? saved.filter((f) => [1, 2, 3, 4, 5].includes(f)) : [];
    } catch {
      return [];
    }
  });
  const setFcFilter = (next: number[]) => {
    const clean = [...new Set(next)].sort();
    const value = clean.length === 5 ? [] : clean;
    setFcFilterState(value);
    try {
      localStorage.setItem('cov-fc-filter', JSON.stringify(value));
    } catch {
      /* private window: the filter still works, it just is not remembered */
    }
  };
  /** From "all", a class click shows that class alone; after that each click adds or removes one. */
  const toggleFc = (fc: number) => {
    if (!activeFc.length) setFcFilter([fc]);
    else if (activeFc.includes(fc)) setFcFilter(activeFc.filter((f) => f !== fc));
    else setFcFilter([...activeFc, fc]);
  };
  /** The KML download under way (class key, and how far it has got), and the last one's error. */
  const [fcDownload, setFcDownload] = useState<{ key: string; text: string } | null>(null);
  const [fcDownloadError, setFcDownloadError] = useState<string | null>(null);
  const { user: me } = useAuth();
  const canExportRoads = isAdminRole(me?.role) || me?.role === 'manager' || me?.role === 'team_lead';
  /** The FC key appears under its switch, low in the layers list: bring it into view when it does. */
  const revealFcKey = useCallback((el: HTMLDivElement | null) => {
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, []);
  /** Everyone with driven road on this network — NOT the same set as "everyone holding a polygon". */
  const [coverageDrivers, setCoverageDrivers] = useState<
    { driverId: string | null; name: string; links: number; meters: number }[]
  >([]);
  /**
   * Where each current driver last stopped: the end of their latest finished drive on this project,
   * within the chosen days (one by default), refreshed every minute. On by default — "where is the
   * crew up to" is the question the map gets opened with.
   */
  const [showPositions, setShowPositions] = useState(true);
  /**
   * How recent a stop must be to get a pin. One day by default — "where did everyone stop" for
   * planning the next shift; 3 or 7 for a Monday, when the last stops were on Friday.
   */
  const [positionDays, setPositionDays] = useState<number>(1);
  const [positions, setPositions] = useState<DriverPosition[]>([]);
  /** When the positions were last read. Every "3 h ago" on the page is measured from it. */
  const [clock, setClock] = useState(() => Date.now());
  /** The driver whose pin is picked. Their card takes the place of the area card while it is. */
  const [pinDriverId, setPinDriverId] = useState<string | null>(null);
  const pinDriverRef = useRef(pinDriverId);
  pinDriverRef.current = pinDriverId;
  const [pinFocus, setPinFocus] = useState<{ lon: number; lat: number; nonce: number } | null>(null);
  /** The picked driver's last drive, once fetched. Null while it loads. */
  const [trail, setTrail] = useState<{ pending: boolean; paths: [number, number][][] } | null>(null);
  // Driven tracks are off by default: they are the heaviest layer on the map and the one a
  // manager turns ON to answer a specific question, rather than the backdrop they browse in.
  const [showTracks, setShowTracks] = useState(false);
  // Driver markers (incl. thousands imported from VTS) on/off — kept for the next visit.
  const [markersOn, setMarkersOnState] = useState(() => { try { return localStorage.getItem('cov-markers') !== '0'; } catch { return true; } });
  const setMarkersOn = (on: boolean) => { setMarkersOnState(on); try { localStorage.setItem('cov-markers', on ? '1' : '0'); } catch { /* not remembered */ } };
  const [markerCount, setMarkerCount] = useState(0);
  // Coverage by state, worked out by the map from the roads it has loaded (lib/stateCoverage).
  const [stateCov, setStateCov] = useState<StateCoverage | 'loading' | null>(null);
  const [drivenOpen, setDrivenOpen] = useState(false);
  const [stateFocus, setStateFocus] = useState<{ bbox: [number, number, number, number]; nonce: number } | null>(null);
  const deliveryTargets = useMemo(
    () => Object.fromEntries((summary?.byDelivery || []).map((d) => [d.versionId, d.targetMeters])),
    [summary],
  );
  const [tracksFrom, setTracksFrom] = useState(() => isoDay(-14));
  const [tracksTo, setTracksTo] = useState(() => isoDay(0));
  const [tracksMeta, setTracksMeta] = useState<{
    count: number;
    pendingSnap: number;
    truncated: boolean;
  } | null>(null);
  // Stable identity: the map re-fetches whenever this changes, so an inline arrow would loop.
  const onTracksMeta = useCallback(
    (m: { count: number; pendingSnap: number; truncated: boolean }) => setTracksMeta(m),
    []
  );
  // The click-a-polygon panel: the numbers a manager cross-verifies before signing an area off.
  const [detail, setDetail] = useState<AreaCoverageDetail | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Exactly one area picked is the "inspect this" gesture; a multi-selection is the "assign these"
  // gesture and keeps the old bar.
  const singleAreaId = selectedIds.length === 1 ? selectedIds[0] : null;

  // Bumped on every request to frame an area, so asking for the same area twice still moves the
  // camera — after panning away, "take me back to Gachibowli" must work the second time too.
  const [focusNonce, setFocusNonce] = useState(0);

  const showAreaOnMap = useCallback((areaId: string) => {
    setFocusAreaId(areaId);
    setFocusNonce((n) => n + 1);
    mapRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, []);

  /**
   * A search hit: fly there AND select it. Selecting is the point — one selected area opens the
   * panel with Assign in it, so finding a suburb by name and handing it to a driver is two
   * actions, not a hunt across the map for a polygon you can only identify by hovering.
   */
  // The row the search handed back, kept so "Assign driver…" works for it even when the areas
  // table below is filtered to something else and does not contain it.
  const searchPickRef = useRef<CoverageArea | null>(null);
  const pickAreaFromSearch = useCallback((area: CoverageArea) => {
    searchPickRef.current = area;
    setPinDriverId(null);
    setSelectedIds([area._id]);
    setFocusAreaId(area._id);
    setFocusNonce((n) => n + 1);
  }, []);

  /**
   * "Pick more areas": while on, a plain click ADDS a polygon to the selection instead of replacing
   * it. Shift/Ctrl-click always did that, but nothing on screen said so, and a manager clicking a
   * second polygon saw the first one drop -- "unable to assign more than one polygon" to a driver.
   */
  const [pickMore, setPickMore] = useState(false);
  const pickMoreRef = useRef(pickMore);
  pickMoreRef.current = pickMore;
  useEffect(() => {
    if (selectedIds.length === 0) setPickMore(false);
  }, [selectedIds.length]);

  /** Plain click replaces the selection; shift/ctrl-click (or "Pick more") builds a cluster up. */
  const toggleSelect = useCallback((areaId: string, keyHeld: boolean) => {
    const additive = keyHeld || pickMoreRef.current;
    // Clicking a polygon asks about the area, so a picked driver's card gives way to it. If that
    // area was already the one selected, the click only brings its card back — it must not also
    // deselect it.
    const hadPin = pinDriverRef.current != null;
    setPinDriverId(null);
    setSelectedIds((prev) => {
      if (!additive) {
        if (prev.length === 1 && prev[0] === areaId) return hadPin ? prev : [];
        return [areaId];
      }
      return prev.includes(areaId) ? prev.filter((id) => id !== areaId) : [...prev, areaId];
    });
  }, []);

  /** The panel's numbers, reloaded whenever the picked area changes or an action lands. */
  const loadDetail = useCallback(
    (areaId: string | null) => {
      if (!areaId) {
        setDetail(null);
        setDetailError(null);
        return;
      }
      setDetailBusy(true);
      api
        .get<AreaCoverageDetail>(`/api/network/versions/${scopeId}/areas/${areaId}/coverage`)
        .then((r) => {
          setDetail(r);
          setDetailError(null);
        })
        .catch((e) => {
          setDetail(null);
          setDetailError(e instanceof Error ? e.message : 'Could not load this area');
        })
        .finally(() => setDetailBusy(false));
    },
    [scopeId]
  );

  useEffect(() => loadDetail(singleAreaId), [singleAreaId, loadDetail]);

  // Bumped after a sign-off so the table, the stat strip and the choropleth all catch up.
  const [reloadKey, setReloadKey] = useState(0);
  // A sign-off changes an area's status and nothing else: the table, the stat strip and the map's
  // colours follow this key. It used to bump reloadKey, which also re-asked for the drivers, the
  // driver pins and the list of deliveries — eleven requests for one click.
  const [statusKey, setStatusKey] = useState(0);

  /**
   * Sign the area off, or put it back in play.
   *
   * Completing also releases whoever holds it (server side), which is what makes the verdict mean
   * something on the ground: the roads stop appearing as work on the driver's phone.
   */
  const setCompletion = async (complete: boolean) => {
    if (!detail) return;
    const areaId = detail.area._id;
    setDetailBusy(true);
    setDetailError(null);
    try {
      await api.post(
        `/api/network/versions/${scopeId}/areas/${areaId}/${complete ? 'complete' : 'reopen'}`,
        {}
      );
      loadDetail(areaId);
      loadAssignments();
      setStatusKey((n) => n + 1);
    } catch (e) {
      setDetailError(e instanceof Error ? e.message : 'That did not save');
    } finally {
      setDetailBusy(false);
    }
  };

  /** The area being split into zones, while its dialog is open. */
  const [splitting, setSplitting] = useState<AreaCoverageDetail['area'] | null>(null);
  /** A zone (or any area) to cut around other deliveries without splitting it. */
  const [cuttingAround, setCuttingAround] = useState<AreaCoverageDetail['area'] | null>(null);
  /** The area whose driven data is about to be cleared, while its "are you sure?" is open. */
  const [clearing, setClearing] = useState<AreaCoverageDetail | null>(null);

  /**
   * Put a split area back together — from the card of any one of its zones.
   *
   * The way to change the zone size: join, then split again. The server refuses while a zone is
   * in a driver's hands or signed off, and says which.
   */
  const joinZones = async () => {
    if (!detail?.area.splitFrom) return;
    const { name, zones } = detail.area.splitFrom;
    const ok = window.confirm(
      `Join ${zones ? `all ${zones} zones` : 'the zones'} of ${name} back into one area?\n\n` +
      'The zones are removed and the area returns as it was. Roads already driven stay driven. ' +
      'You can then split it again at a different size.'
    );
    if (!ok) return;
    setDetailBusy(true);
    setDetailError(null);
    try {
      const r = await api.post<{ area: { _id: string } }>(
        `/api/network/versions/${scopeId}/areas/${detail.area._id}/join`,
        {}
      );
      setSelectedIds(r.area?._id ? [r.area._id] : []);
      loadAssignments();
      setReloadKey((n) => n + 1);
      onChanged();
    } catch (e) {
      setDetailError(e instanceof Error ? e.message : 'The zones could not be joined');
    } finally {
      setDetailBusy(false);
    }
  };

  const assignmentsSig = useRef('');
  const loadAssignments = useCallback(() => {
    api
      .get<{ assignments: AreaAssignment[] }>(`/api/network/versions/${scopeId}/assignments`)
      .then((r) => {
        // Unchanged -> no new array, so the map and table are not redrawn for nothing.
        const sig = (r.assignments || [])
          .map((a) => `${a._id}:${a.areaId}:${typeof a.driverId === 'object' && a.driverId ? a.driverId._id : a.driverId}`)
          .sort()
          .join('|');
        if (sig === assignmentsSig.current) return;
        assignmentsSig.current = sig;
        setAssignments(r.assignments || []);
      })
      .catch(() => {
        /* a failed refresh keeps the last list rather than blanking every polygon */
      });
  }, [scopeId]);

  useEffect(() => {
    assignmentsSig.current = '';
    setAssignments([]);
    loadAssignments();
  }, [loadAssignments]);

  // Another manager's changes show without a reload: the list is small and cheap to re-read now
  // that the map no longer downloads everything again when it changes.
  useEffect(() => {
    const tick = () => { if (!document.hidden) loadAssignments(); };
    const timer = window.setInterval(tick, 120_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [loadAssignments]);

  useEffect(() => {
    api
      .get<{ drivers: typeof coverageDrivers }>(`/api/network/versions/${scopeId}/coverage-drivers`)
      .then((r) => setCoverageDrivers(r.drivers || []))
      .catch(() => setCoverageDrivers([]));
  }, [scopeId, reloadKey]);

  // A different project — or region — is a different crew and different areas: nothing picked in
  // the last one may linger on the map.
  useEffect(() => {
    setPositions([]);
    setPinDriverId(null);
    setSelectedIds([]);
    setFocusAreaId(null);
  }, [scopeId]);

  useEffect(() => {
    if (!showPositions) {
      setPositions([]);
      setPinDriverId(null);
      return undefined;
    }
    let alive = true;
    const load = () => {
      // A hidden tab asks for nothing; it catches up the moment it is looked at again.
      if (document.hidden) return;
      api
        .get<{ positions: DriverPosition[] }>(`/api/network/versions/${scopeId}/driver-positions?withinHours=${positionDays * 24}`)
        .then((r) => {
          if (!alive) return;
          setPositions(r.positions || []);
          setClock(Date.now());
        })
        // A refresh that fails keeps the last picture rather than blanking the map.
        .catch(() => {});
    };
    load();
    const timer = window.setInterval(load, 60_000);
    document.addEventListener('visibilitychange', load);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [scopeId, showPositions, reloadKey, positionDays]);

  // Who has a position, as a string that changes only when the SET of drivers does. The pins
  // refresh every minute, and the palette below must not be rebuilt — and every road on the map
  // recoloured — along with them.
  const positionDriversKey = useMemo(
    () => positions.map((p) => `${p.driverId}\t${p.name}`).sort().join('\n'),
    [positions]
  );

  /**
   * areaCode -> who holds it now, for the map. Read by code, as the phone and the server read it,
   * and re-read after every save -- so the map shows a new assignment straight away, without
   * downloading every outline and road file of the region again (which is what froze the panel).
   */
  const holdersByCode = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const a of assignments) {
      if (!a.areaCode) continue;
      const name = typeof a.driverId === 'object' && a.driverId ? a.driverId.name : a.driverName || 'Unknown driver';
      const list = out[a.areaCode] || (out[a.areaCode] = []);
      if (!list.includes(name)) list.push(name);
    }
    return out;
  }, [assignments]);

  /** Every polygon on the map as an assignable row -- see findArea. */
  const [mapAreas, setMapAreas] = useState<Map<string, CoverageArea>>(() => new Map());
  const onAreasLoaded = useCallback((list: AreaProps[]) => {
    const m = new Map<string, CoverageArea>();
    for (const p of list) {
      if (!p.areaId) continue;
      m.set(p.areaId, {
        _id: p.areaId,
        areaCode: p.areaCode,
        name: p.name,
        parentName: p.parentName ?? null,
        priority: p.priority ?? 0,
        areaSqKm: p.areaSqKm ?? null,
        targetMeters: p.targetMeters ?? 0,
        targetLinks: p.targetLinks ?? 0,
        coveredMeters: p.coveredMeters ?? 0,
        coveredLinks: p.coveredLinks ?? 0,
        bbox: p.bbox ?? undefined,
        completed: p.completed,
        completedAt: p.completedAt ?? null,
        completedByName: p.completedByName ?? null,
      });
    }
    setMapAreas(m);
  }, []);

  /** Opens the assign dialog; stable, so the memoised table does not redraw over it. */
  const openAssign = useCallback((list: CoverageArea[]) => {
    if (list.length) setAssigning(list);
  }, []);
  /** What the last save left out (signed-off areas), shown under the map until dismissed. */
  const [assignNote, setAssignNote] = useState<string | null>(null);

  // areaId -> the drivers currently responsible for it. Built once per load rather than filtered
  // per row, so a 402-row table is not 402 passes over the assignment list.
  const driversByArea = useMemo(() => {
    const map = new Map<string, { id: string; name: string }[]>();
    for (const a of assignments) {
      const driver =
        typeof a.driverId === 'object' && a.driverId
          ? { id: a.driverId._id, name: a.driverId.name }
          : { id: String(a.driverId), name: a.driverName || 'Unknown' };
      const list = map.get(String(a.areaId)) || [];
      list.push(driver);
      map.set(String(a.areaId), list);
    }
    return map;
  }, [assignments]);

  useEffect(() => {
    api
      .get<{ coverage: CoverageSummary }>(`/api/network/versions/${scopeId}`)
      .then((r) => setSummary(r.coverage))
      .catch(() => setSummary(null));
  }, [scopeId, reloadKey, statusKey]);

  useEffect(() => {
    const params = new URLSearchParams();
    if (priority !== '') params.set('priority', priority);
    if (query.trim()) params.set('q', query.trim());
    const t = setTimeout(() => {
      api
        .get<{ areas: CoverageArea[] }>(`/api/network/versions/${scopeId}/areas?${params}`)
        .then((r) => setAreas(r.areas))
        .catch(() => setAreas([]));
    }, 250);
    return () => clearTimeout(t);
  }, [scopeId, priority, query, reloadKey, statusKey]);

  const activate = async () => {
    setBusy(true);
    try {
      await api.post(`/api/network/versions/${version._id}/activate`, {});
      onChanged();
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to activate');
    } finally {
      setBusy(false);
    }
  };

  /**
   * A stable colour per driver, so the territory carve-up is readable at a glance and does not
   * reshuffle every time the assignment list reloads. Keyed off the sorted driver id list rather
   * than array order, which is why re-fetching does not repaint everyone a different colour.
   */
  const driverViz = useMemo(() => {
    /**
     * No red in here, deliberately. Red is "still to drive" everywhere else on this map and on
     * the driver's phone, so handing it to a person made their finished roads indistinguishable
     * from outstanding ones — which is exactly what happened before it was removed.
     */
    const PALETTE: [number, number, number][] = [
      [0, 80, 169], [37, 99, 235], [5, 150, 105], [217, 119, 6],
      [219, 39, 119], [8, 145, 178], [132, 204, 22], [120, 53, 15],
      [99, 102, 241], [20, 184, 166], [234, 88, 12], [168, 85, 247],
    ];
    /**
     * Everyone the map might need a colour for: whoever holds a polygon AND whoever has driven
     * road on this network. Those two sets diverge the moment an area is released or a history
     * import lands, and colouring only the holders left thousands of kilometres of real work
     * drawn in a default blue with nobody's name against it.
     */
    // …and whoever has a position here: a driver's first day shows up as a pin before it shows
    // up as coverage.
    const positionDrivers = positionDriversKey
      ? positionDriversKey.split('\n').map((row) => row.split('\t') as [string, string])
      : [];
    const ids = [...new Set([
      ...assignments.map((a) =>
        typeof a.driverId === 'object' && a.driverId ? a.driverId._id : String(a.driverId)
      ),
      ...coverageDrivers.map((d) => d.driverId).filter((id): id is string => Boolean(id)),
      ...positionDrivers.map(([id]) => id),
    ])].sort();
    const nameFromPosition = new Map(positionDrivers);
    const colorFor = new Map(ids.map((id, i) => [id, PALETTE[i % PALETTE.length]]));
    const metersById = new Map(coverageDrivers.map((d) => [String(d.driverId), d.meters]));
    const nameFromCoverage = new Map(coverageDrivers.map((d) => [String(d.driverId), d.name]));

    const byArea: Record<string, [number, number, number]> = {};
    const namesByArea: Record<string, string[]> = {};
    const nameFor = new Map<string, string>();

    for (const a of assignments) {
      const id = typeof a.driverId === 'object' && a.driverId ? a.driverId._id : String(a.driverId);
      const name =
        (typeof a.driverId === 'object' && a.driverId ? a.driverId.name : null) ||
        a.driverName ||
        'Unknown';
      nameFor.set(id, name);

      const areaKey = String(a.areaId);
      // First holder wins the FILL — a polygon has one colour. Every holder is listed in
      // `namesByArea`, which is what the tooltip shows, so a shared area is still legible.
      if (!byArea[areaKey]) byArea[areaKey] = colorFor.get(id)!;
      (namesByArea[areaKey] ||= []).push(name);
    }

    // Most road driven first. Alphabetical would bury the person who did 3,701 km under a test
    // account that holds an empty area.
    const legend = ids
      .map((id) => ({
        id,
        name: nameFor.get(id) || nameFromCoverage.get(id) || nameFromPosition.get(id) || 'Unknown',
        color: colorFor.get(id)!,
        meters: metersById.get(id) || 0,
      }))
      .sort((a, b) => b.meters - a.meters || a.name.localeCompare(b.name));

    // Same palette keyed by driver, so a driven track and the polygons that driver holds are
    // visibly the same person.
    const byDriver: Record<string, [number, number, number]> = {};
    for (const [id, color] of colorFor) byDriver[id] = color;

    return { byArea, namesByArea, legend, byDriver };
  }, [assignments, coverageDrivers, positionDriversKey]);

  /**
   * Any area by id: the table's row when it has one, else the polygon the map drew.
   *
   * The table holds at most 1,000 areas (3,000 for a whole project), biggest first, and assigning
   * used to look the picked polygon up there only. For every polygon past that cut -- most of a
   * region's small areas and zones -- "Assign driver..." silently did nothing, and a multi-pick
   * quietly dropped them: "unable to assign the work area in most of the areas".
   */
  const findArea = useCallback(
    (id: string): CoverageArea | null =>
      areas.find((a) => a._id === id) ??
      mapAreas.get(id) ??
      (searchPickRef.current?._id === id ? searchPickRef.current : null),
    [areas, mapAreas]
  );
  const selectedAreas = useMemo(
    () => selectedIds.map((id) => findArea(id)).filter((a): a is CoverageArea => Boolean(a)),
    [findArea, selectedIds]
  );

  /**
   * Drivers focused from the crew panel. Empty means everyone — focusing narrows the picture to
   * "what is Morgan's": their tracks, their driven roads, their polygons, with the rest faded
   * rather than hidden so the territory keeps its context.
   */
  const [driverFilter, setDriverFilter] = useState<string[]>([]);
  const toggleDriver = (id: string) =>
    setDriverFilter((prev) => (prev.includes(id) ? prev.filter((d) => d !== id) : [...prev, id]));

  /** Areas held by a focused driver, or null when nobody is focused (nothing is faded). */
  const highlightAreaIds = useMemo(() => {
    if (!driverFilter.length) return null;
    const wanted = new Set(driverFilter);
    const ids = new Set<string>();
    for (const a of assignments) {
      const id = typeof a.driverId === 'object' && a.driverId ? a.driverId._id : String(a.driverId);
      if (wanted.has(id)) ids.add(String(a.areaId));
    }
    return ids;
  }, [driverFilter, assignments]);

  const positionById = useMemo(() => new Map(positions.map((p) => [p.driverId, p])), [positions]);
  const pinned = pinDriverId ? positionById.get(pinDriverId) ?? null : null;
  const pinnedColor = pinned ? driverViz.byDriver[pinned.driverId] || PIN_FALLBACK : null;

  // The picked driver is no longer among the positions (moved off the project): drop the pick.
  useEffect(() => {
    if (pinDriverId && positions.length && !positionById.has(pinDriverId)) setPinDriverId(null);
  }, [pinDriverId, positions, positionById]);

  /** The pins as the map draws them. A focused crew narrows them, like everything else. */
  const driverPins = useMemo<DriverPin[]>(() => {
    const wanted = driverFilter.length ? new Set(driverFilter) : null;
    return positions
      .filter((p) => !wanted || wanted.has(p.driverId) || p.driverId === pinDriverId)
      .map((p) => ({
        kind: 'pin' as const,
        driverId: p.driverId,
        name: p.name,
        lon: p.lon,
        lat: p.lat,
        state: p.state,
        color: driverViz.byDriver[p.driverId] || PIN_FALLBACK,
        alpha: pinAlpha(p, clock),
        status: statusText(p, clock),
        where: whereText(p),
      }))
      // Later is drawn on top: finished drives underneath, whoever is out now above them, and the
      // picked pin over everything.
      .sort(
        (a, b) =>
          Number(a.driverId === pinDriverId) - Number(b.driverId === pinDriverId) ||
          PIN_RANK[a.state] - PIN_RANK[b.state]
      );
  }, [positions, driverFilter, pinDriverId, driverViz.byDriver, clock]);

  // The route of the picked driver's last drive. Keyed on the trip, not on the position, so the
  // minute-by-minute refresh does not refetch it — only a new drive does, or the matcher finishing.
  const pinnedTripId = pinned?.trip.id ?? null;
  const pinnedSnapped = pinned?.trip.snapped ?? false;
  useEffect(() => {
    setTrail(null);
    if (!pinnedTripId) return undefined;
    let alive = true;
    api
      .get<{ pending: boolean; shapes: string[] }>(
        `/api/network/versions/${scopeId}/driver-positions/route?tripId=${pinnedTripId}`
      )
      .then((r) => {
        if (!alive) return;
        setTrail({
          pending: r.pending,
          // A one-point chunk is not a line; deck.gl would draw nothing and warn.
          paths: r.shapes.map(decodePolyline6).filter((path) => path.length > 1),
        });
      })
      .catch(() => {
        if (alive) setTrail({ pending: false, paths: [] });
      });
    return () => {
      alive = false;
    };
  }, [scopeId, pinnedTripId, pinnedSnapped]);

  const pinTrail = useMemo(
    () => (trail && trail.paths.length && pinnedColor ? { color: pinnedColor, paths: trail.paths } : null),
    [trail, pinnedColor]
  );

  const onPickPin = useCallback((driverId: string | null) => setPinDriverId(driverId), []);
  /** From the crew list: go to where this driver is, and open their card. */
  const locateDriver = (p: DriverPosition) => {
    setPinDriverId(p.driverId);
    setPinFocus((prev) => ({ lon: p.lon, lat: p.lat, nonce: (prev?.nonce ?? 0) + 1 }));
  };
  /** From a driver's card: the area they stopped in, selected and framed like a search hit. */
  const openAreaOf = (p: DriverPosition) => {
    if (!p.area) return;
    setPinDriverId(null);
    setSelectedIds([p.area._id]);
    setFocusAreaId(p.area._id);
    setFocusNonce((n) => n + 1);
  };

  /**
   * The map fills whatever the screen has left below the header rows, so it is seen whole without
   * scrolling — on a laptop and on a big monitor alike. Measured against the page's scroll box
   * (.content), and again whenever that box or the rows above the map change size.
   */
  const headRef = useRef<HTMLDivElement>(null);
  const [mapHeight, setMapHeight] = useState(620);
  useLayoutEffect(() => {
    const card = mapRef.current;
    const box = card?.closest('.content') as HTMLElement | null;
    if (!card || !box) return undefined;
    const measure = () => {
      const top = card.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      const fit = Math.max(440, Math.round(box.clientHeight - top - 20));
      setMapHeight((prev) => (Math.abs(prev - fit) < 3 ? prev : fit));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    if (headRef.current) ro.observe(headRef.current);
    return () => ro.disconnect();
  }, []);

  // Every control lives ON the map, so fullscreen loses nothing — it takes the whole card along.
  const [isFullscreen, setIsFullscreen] = useState(false);
  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement === mapRef.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else mapRef.current?.requestFullscreen?.().catch(() => {});
  };

  // The layer card stays on the map; folding it away is remembered for the next visit.
  const [layersCollapsed, setLayersCollapsedState] = useState(() => {
    try { return localStorage.getItem('cov-layers-collapsed') === '1'; } catch { return false; }
  });
  const setLayersCollapsed = (v: boolean) => {
    setLayersCollapsedState(v);
    try { localStorage.setItem('cov-layers-collapsed', v ? '1' : '0'); } catch { /* not remembered */ }
  };
  /** A line under each layer saying what it shows. On until someone hides it; remembered. */
  const [layersExplain, setLayersExplainState] = useState(() => {
    try { return localStorage.getItem('cov-layers-explain') !== '0'; } catch { return true; }
  });
  const setLayersExplain = (v: boolean) => {
    setLayersExplainState(v);
    try { localStorage.setItem('cov-layers-explain', v ? '1' : '0'); } catch { /* not remembered */ }
  };
  /** Areas nobody holds yet (and nobody signed off) stand out; every other area is pushed back. */
  const [highlightUnassigned, setHighlightUnassigned] = useState(false);
  /** Completed (signed-off) polygons on the map, or hidden to leave only the ground still in play.
   *  Remembered for the next visit. */
  const [showCompletedAreas, setShowCompletedAreasState] = useState(() => {
    try {
      return localStorage.getItem('cov-show-completed') !== '0';
    } catch {
      return true;
    }
  });
  const setShowCompletedAreas = (on: boolean) => {
    setShowCompletedAreasState(on);
    try {
      localStorage.setItem('cov-show-completed', on ? '1' : '0');
    } catch {
      /* private window: the switch still works, it just is not remembered */
    }
  };
  /**
   * What the map draws. "Colour driven roads by FC" works with every road layer off too: then the
   * map draws the driven roads alone, in their class colours, and the uploaded network stays off.
   */
  const mapRoadScope = roadScope === 'off' && colorDrivenByFc ? 'covered' : roadScope;
  /** The road layers are one choice shown as switches: turning one on turns the others off. */
  const roadSwitch = (scope: 'assigned' | 'covered' | 'all') => (on: boolean) =>
    setRoadScope(on ? scope : roadScope === scope ? 'off' : roadScope);
  const [crewOpen, setCrewOpen] = useState(true);

  /** A tracks window ending today, N days long — the three windows people actually ask about. */
  const tracksPreset = (days: number) => {
    setTracksFrom(isoDay(-days));
    setTracksTo(isoDay(0));
    setShowTracks(true);
  };
  const activePreset = tracksTo === isoDay(0)
    ? [7, 14, 30].find((d) => tracksFrom === isoDay(-d)) ?? null
    : null;

  /** Drawn layers, counted for the badge on the Layers button so a closed panel still says so. */
  const layersOn =
    Number(showAreasLayer) + Number(mapRoadScope !== 'off') + Number(showTracks) + Number(showPositions) + Number(markersOn);

  /**
   * Denominators come from the SUMMARY, which is project-wide. `version` is only the newest
   * delivery, and mixing the two printed "335 assigned" beside "134 work areas".
   */
  // Each road once across the deliveries in view (summary.combined); the per-delivery sums
  // double-counted the roads two deliveries share.
  const covered = summary?.combined ? summary.combined.coveredMeters : summary?.coveredMeters || 0;
  /** Driven by functional class, each road once (summary.combined.byFuncClass); empty until loaded. */
  const drivenByClass = useMemo(
    () => (summary?.combined?.byFuncClass || []).filter((r) => r.targetLinks > 0 || r.coveredLinks > 0),
    [summary],
  );
  /** The classes the deliveries in view actually have, for the map's class filter. */
  const fcClassesHere = useMemo(
    () => drivenByClass.map((r) => r.funcClass).filter((f): f is number => typeof f === 'number' && f >= 1 && f <= 5),
    [drivenByClass],
  );
  /** The remembered filter, less any class this project does not have (else the map would go blank). */
  const activeFc = useMemo(() => fcFilter.filter((f) => fcClassesHere.includes(f)), [fcFilter, fcClassesHere]);
  /** One class's driven roads as a KML ('1'..'5', 'none'), or every class as a zip of KMLs ('all'). */
  const downloadDriven = async (key: string) => {
    setFcDownloadError(null);
    setFcDownload({ key, text: 'Preparing…' });
    try {
      await downloadFile(
        `/api/network/versions/${scopeId}/driven-roads${key === 'all' ? '' : `?fc=${key}`}`,
        key === 'all' ? 'driven-roads.zip' : `driven-roads-${key}.kml`,
        (received) => setFcDownload({ key, text: received > 0 ? `${(received / 1e6).toFixed(1)} MB…` : 'Preparing…' }),
      );
    } catch (err) {
      setFcDownloadError((err as Error).message || 'The download failed');
    } finally {
      setFcDownload(null);
    }
  };
  const totalAreas = summary?.totalAreas ?? version.counts.areas;
  const completedCount = summary?.completedAreas ?? 0;
  const assignedCount = summary?.assignedAreas ?? 0;
  // Completing an area releases its holder, so the two counts do not overlap.
  const openCount = Math.max(0, totalAreas - completedCount - assignedCount);
  // How far the areas in drivers' hands are driven: their road and what is driven of it, from the
  // areas table (every area in view, so only while the table is not searched or filtered).
  const heldDriven = useMemo(() => {
    if (query.trim() || priority !== '') return null;
    const held = new Set(assignments.filter((a) => !a.releasedAt && a.areaCode).map((a) => a.areaCode as string));
    let t = 0;
    let c = 0;
    let n = 0;
    for (const a of areas) {
      if (!held.has(a.areaCode)) continue;
      t += a.targetMeters || 0;
      c += a.coveredMeters || 0;
      n++;
    }
    return n ? { target: t, covered: c, areas: n } : null;
  }, [areas, assignments, query, priority]);

  /**
   * The figures split by where they are. Everything in view and more than one region: a row per
   * region, which picks it. One region (or a project in one place) holding several deliveries: a
   * row per delivery, which picks that. A single delivery in view: no table — the page is it.
   */
  const breakdown = useMemo(() => {
    const rows = summary?.byDelivery || [];
    if (rows.length < 2) return null;
    const byId = new Map(deliveries.map((v) => [v._id, v]));
    const regionFor = (d: DeliveryBreakdown) => regionOf(byId.get(d.versionId) || d);
    type Row = Omit<DeliveryBreakdown, 'versionId' | 'label' | 'region' | 'status' | 'createdAt'> & {
      key: string;
      name: string;
      sub: string;
      pick: () => void;
    };
    const blank = { areas: 0, links: 0, targetMeters: 0, coveredMeters: 0, coveredLinks: 0, completedAreas: 0, assignedAreas: 0 };
    const add = (acc: Row, d: DeliveryBreakdown) => {
      for (const k of Object.keys(blank) as (keyof typeof blank)[]) acc[k] += d[k];
    };

    const regionNames = new Set(rows.map(regionFor));
    if (!filterRegion && regionNames.size > 1) {
      const groups = new Map<string, Row>();
      const deliveriesIn = new Map<string, number>();
      for (const d of rows) {
        const name = regionFor(d);
        const acc = groups.get(name) || { ...blank, key: name, name, sub: '', pick: () => onPickFilter(name) };
        add(acc, d);
        groups.set(name, acc);
        deliveriesIn.set(name, (deliveriesIn.get(name) || 0) + 1);
      }
      return {
        title: 'By region',
        hint: 'Where the work is. Pick a region to see only its areas, drivers and figures.',
        rows: [...groups.values()]
          .map((r) => {
            const n = deliveriesIn.get(r.name) || 0;
            return { ...r, sub: `${n} deliver${n === 1 ? 'y' : 'ies'}` };
          })
          .sort((a, b) => b.targetMeters - a.targetMeters),
      };
    }
    return {
      title: 'By delivery',
      hint: 'Each import the customer sent. Pick one to see only its areas.',
      rows: rows
        .map((d) => {
          const v = byId.get(d.versionId);
          const row: Row = {
            ...blank,
            key: d.versionId,
            name: v ? nameOf(v) : d.label,
            sub: `${regionFor(d)} · imported ${new Date(d.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`,
            pick: () => onPickFilter(regionFor(d), d.versionId),
          };
          add(row, d);
          return row;
        })
        .sort((a, b) => b.targetMeters - a.targetMeters),
    };
  }, [summary, deliveries, nameOf, filterRegion, onPickFilter]);
  const maxCrewMeters = Math.max(1, ...driverViz.legend.map((d) => d.meters));

  /**
   * One polygon picked = inspect it. This is the card a manager cross-verifies in before signing
   * the area off: the total, the split by who actually drove it first, and who is holding it now.
   * It is pinned beside the polygon on the map (see CoverageMap's areaPopup).
   */
  // Only the picked area's numbers — never the previous area's for the moment the new one loads.
  const shownDetail = detail && detail.area._id === singleAreaId ? detail : null;
  const shownDone = shownDetail?.completion?.status === 'completed';
  const areaCard = singleAreaId ? (
    <div className="cov-pop-card">
      {!shownDetail && !detailError && (
        <div className="cov-pop-loading"><span className="cov-spinner" /> Loading area…</div>
      )}
      {detailError && (
        <div className="cov-pop-head">
          <div className="error-text" style={{ flex: 1 }}>{detailError}</div>
          <button type="button" className="cov-pop-x" aria-label="Close" onClick={() => setSelectedIds([])}>✕</button>
        </div>
      )}
      {shownDetail && (
        <>
          <div className="cov-pop-head">
            <div className="cov-pop-title">
              <strong>{shownDetail.area.name}</strong>
              <span>
                {shownDetail.area.parentName ? `${shownDetail.area.parentName} · ` : ''}
                P{shownDetail.area.priority} · {shownDetail.area.areaCode}
              </span>
            </div>
            <button type="button" className="cov-pop-x" aria-label="Close" onClick={() => setSelectedIds([])}>✕</button>
          </div>

          <div className="cov-pop-status">
            {shownDone ? (
              <span className="cov-pill green">✓ Completed</span>
            ) : shownDetail.assignments.length ? (
              <span className="cov-pill blue">Assigned</span>
            ) : (
              <span className="cov-pill gray">Unassigned</span>
            )}
            {shownDetail.assignments.length > 0 && (
              <span className="cov-pop-holder">
                {shownDetail.assignments.map((a) => a.driverName || 'Unknown').join(', ')}
              </span>
            )}
          </div>

          <div className="cov-pop-progress">
            <div className="cov-pop-progress-row">
              <span>Roads driven</span>
              <b>{shownDetail.pct.toFixed(1)}%</b>
            </div>
            <div className="cov-bar">
              <div className="cov-bar-fill green" style={{ width: `${Math.min(100, shownDetail.pct)}%` }} />
            </div>
            <div className="cov-pop-muted">
              {km(shownDetail.coveredMeters)} of {km(shownDetail.area.targetMeters)} km
              {shownDetail.assignments.length > 0 &&
                ` · ${shownDetail.assignedPct.toFixed(1)}% by the current holder`}
            </div>
          </div>

          {/* Who got there first, because first-cover-wins is fleet-wide: an area can go green
              because another crew drove it, and a sign-off must not silently imply the assigned
              driver did the work. */}
          {shownDetail.byDriver.length > 0 && (
            <div className="cov-pop-drivers">
              {shownDetail.byDriver.slice(0, 4).map((d) => (
                <div key={d.driverId || 'none'}>
                  <span
                    className="cov-crew-dot"
                    style={{ background: `rgb(${(d.driverId && driverViz.byDriver[d.driverId] || [148, 163, 184]).join(',')})` }}
                  />
                  <span className="name">{d.name}</span>
                  <span className="cov-pop-muted">{km(d.meters)} km · {d.links.toLocaleString()} roads</span>
                </div>
              ))}
            </div>
          )}

          {shownDone && shownDetail.completion && (
            <div className="cov-pop-done">
              Signed off
              {shownDetail.completion.completedByName ? ` by ${shownDetail.completion.completedByName}` : ''}
              {shownDetail.completion.completedAt
                ? ` · ${new Date(shownDetail.completion.completedAt).toLocaleDateString()}`
                : ''}
              {typeof shownDetail.completion.pctAtCompletion === 'number'
                ? ` · at ${shownDetail.completion.pctAtCompletion.toFixed(1)}%`
                : ''}
            </div>
          )}

          <div className="cov-pop-actions">
            {canEdit && !shownDone && (
              <button className="btn" disabled={detailBusy} onClick={() => setCompletion(true)}>
                ✓ Mark completed
              </button>
            )}
            {canEdit && shownDone && (
              <button className="btn-ghost" disabled={detailBusy} onClick={() => setCompletion(false)}>
                Reopen
              </button>
            )}
            {canEdit && !shownDone && (
              <button
                className="btn-ghost"
                onClick={() => {
                  const a = shownDetail.area;
                  const row = findArea(a._id) ?? {
                    _id: a._id, areaCode: a.areaCode, name: a.name, parentName: a.parentName,
                    priority: a.priority, areaSqKm: null, targetMeters: a.targetMeters,
                    targetLinks: a.targetLinks, coveredMeters: shownDetail.coveredMeters,
                    coveredLinks: shownDetail.coveredLinks, completed: false,
                  };
                  setAssigning([row]);
                }}
              >
                Assign driver…
              </button>
            )}
            {canEdit && !shownDone && (
              <button
                className="btn-ghost"
                title="Then click more polygons on the map to add them, and assign them all to one driver"
                onClick={() => setPickMore(true)}
              >
                + Pick more areas
              </button>
            )}
            {/* Too much road for one driver? Cut it into zones of a chosen size. Only while nobody
                holds it: an assignment is keyed by the area's code, which is about to change. */}
            {canEdit && !shownDone && !shownDetail.area.splitFrom && shownDetail.assignments.length === 0 && (
              <button className="btn-ghost" disabled={detailBusy} onClick={() => setSplitting(shownDetail.area)}>
                Split into zones…
              </button>
            )}
            {canEdit && shownDetail.area.splitFrom && (
              <button className="btn-ghost" disabled={detailBusy} onClick={joinZones}>
                Join zones back…
              </button>
            )}
            {/* A zone cannot be split again, but it can still be drawn over another delivery's
                ground: take that ground out of it, keeping it whole. (An unsplit area has the same
                choice inside "Split into zones…".) */}
            {canEdit && !shownDone && shownDetail.area.splitFrom && (
              <button
                className="btn-ghost"
                disabled={detailBusy}
                title="Check whether this zone overlaps another delivery's areas, and cut them out of it"
                onClick={() => setCuttingAround(shownDetail.area)}
              >
                Cut around…
              </button>
            )}
            {/* Hand the area over afresh: the ledger is fleet-wide, so a second driver would open
                it already blue. Asks first — this wipes recorded progress. */}
            {canEdit && !shownDone && shownDetail.coveredLinks > 0 && (
              <button className="btn-danger" disabled={detailBusy} onClick={() => setClearing(shownDetail)}>
                Clear driven data…
              </button>
            )}
            {shownDetail.area.bbox && shownDetail.area.bbox.length === 4 && (
              <a
                className="cov-pop-link"
                href={`https://www.google.com/maps?q=${(
                  (shownDetail.area.bbox[1] + shownDetail.area.bbox[3]) / 2
                ).toFixed(5)},${((shownDetail.area.bbox[0] + shownDetail.area.bbox[2]) / 2).toFixed(5)}`}
                target="_blank"
                rel="noreferrer"
              >
                Google Maps ↗
              </a>
            )}
          </div>

          <div className="cov-pop-foot">
            {shownDone
              ? 'Completed areas cannot be assigned to another driver without an override.'
              : 'Completing releases the driver, takes these roads off their phone and shows them all as done (blue) here.'}
            {shownDetail.area.splitFrom &&
              ` One of ${shownDetail.area.splitFrom.zones ?? 'the'} zones ${shownDetail.area.splitFrom.name} was split into.`}
            {shownDetail.lastCleared &&
              ` ${shownDetail.lastCleared.date
                ? `${shownDetail.lastCleared.driverName ? `${shownDetail.lastCleared.driverName}'s` : "All drivers'"} driving on ${shownDetail.lastCleared.date} cleared`
                : 'Driven data cleared'} ${new Date(shownDetail.lastCleared.at).toLocaleDateString()}${shownDetail.lastCleared.byName ? ` by ${shownDetail.lastCleared.byName}` : ''}.`}
          </div>
        </>
      )}
    </div>
  ) : null;

  /**
   * One pin picked = where that driver is up to: when and where the last drive stopped, whether
   * that is their own patch, and the way to the trip itself. The route of that drive is drawn on
   * the map behind it.
   */
  const pinCard = pinned ? (
    <div className="cov-pop-card">
      <div className="cov-pop-head">
        <span
          className="cov-crew-dot"
          style={{ background: `rgb(${(pinnedColor || PIN_FALLBACK).join(',')})`, marginTop: 5, flexShrink: 0 }}
        />
        <div className="cov-pop-title">
          <strong>{pinned.name}</strong>
          <span>{statusText(pinned, clock)}</span>
        </div>
        <button type="button" className="cov-pop-x" aria-label="Close" onClick={() => setPinDriverId(null)}>✕</button>
      </div>

      <div className="cov-pop-status">
        <span className={`cov-pill ${POSITION_PILL[pinned.state].tone}`}>{POSITION_PILL[pinned.state].label}</span>
        {pinned.state === 'moving' && pinned.speedKmh != null && pinned.speedKmh >= 1 && (
          <span className="cov-pop-holder">{Math.round(pinned.speedKmh)} km/h</span>
        )}
        {pinned.drivingNow && <span className="cov-pill green">Driving again now</span>}
      </div>

      <dl className="cov-pop-facts">
        <dt>{pinned.state === 'ended' ? 'Stopped' : 'Last seen'}</dt>
        <dd>{sessionDt(pinned.at)}</dd>
        <dt>Where</dt>
        <dd>
          {pinned.area ? (
            <>
              {pinned.area.name}
              <small>{pinned.area.mine ? 'one of their own areas' : 'not an area they hold'}</small>
            </>
          ) : (
            'Outside every work area'
          )}
        </dd>
        <dt>{pinned.trip.endedAt ? 'Last drive' : 'This drive'}</dt>
        <dd>
          {km(pinned.trip.meters)} km
          <small>started {sessionDt(pinned.trip.startedAt)}</small>
        </dd>
      </dl>

      <div className="cov-pop-actions">
        {pinned.area && (
          <button className="btn-ghost" onClick={() => openAreaOf(pinned)}>Open this area</button>
        )}
        <Link className="cov-pop-link" to={`/trips/${pinned.trip.id}`} target="_blank" rel="noreferrer">
          Trip ↗
        </Link>
        <a
          className="cov-pop-link"
          style={{ marginLeft: 4 }}
          href={`https://www.google.com/maps?q=${pinned.lat.toFixed(6)},${pinned.lon.toFixed(6)}`}
          target="_blank"
          rel="noreferrer"
        >
          Google Maps ↗
        </a>
      </div>

      <div className="cov-pop-foot">
        {!trail
          ? 'Loading the route of this drive…'
          : trail.paths.length
            ? 'The band in their colour is the route of this drive, up to where it stopped.'
            : trail.pending
              ? pinned.trip.endedAt
                ? 'The route of this drive is still being snapped to roads: it will appear here shortly.'
                : 'The route is drawn once this drive has ended and been snapped to roads.'
              : 'This drive has no snapped route to draw.'}
      </div>
    </div>
  ) : null;

  return (
    <>
      {version.status !== 'active' && version.live === false && canEdit && (
        <div className="card cov-notice">
          <div>
            <strong>This version is not active.</strong>{' '}
            <span style={{ color: 'var(--muted)' }}>
              Coverage is only recorded against the active version. Activating supersedes the
              current one without deleting it.
            </span>
          </div>
          <button className="btn" disabled={busy} onClick={activate}>Make active</button>
        </div>
      )}

      {/* The headline, in one slim strip beside the region chips: how far along (with the bar), the
          areas by state, and who is on the map. It used to be a tall card that pushed the map half
          off the screen. */}
      <div ref={headRef} className="cov-head-row">
        {filterBar}
        <div className="card cov-strip">
          {/* Driven only: each road counted once across the deliveries in view. No "of <total>" and no
              percentage — the total double-counted shared roads and the % invited comparing unlike things. */}
          <div
            className="cov-strip-main cov-strip-click"
            role="button"
            tabIndex={0}
            onClick={() => setDrivenOpen(true)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setDrivenOpen(true); } }}
            title="Customer road driven: Atlas trips and the migrated VTS data, each road counted once. Click for inside / outside the work areas."
          >
            <div className="cov-strip-col">
              <div className="cov-strip-line">
                <b>{km(covered)} km</b> driven{scopeLabel ? <span className="cov-strip-scope"> · {scopeLabel}</span> : null}
              </div>
              <div className="cov-strip-sub">each road counted once{summary?.combined ? ` · ${summary.combined.coveredLinks.toLocaleString()} roads` : ''}</div>
            </div>
          </div>

          <div className="cov-strip-areas">
            <div className="cov-strip-line"><b>{totalAreas.toLocaleString()}</b> work areas</div>
            <div className="cov-stack" role="img" aria-label="Work areas by state">
              <span className="done" style={{ flexGrow: completedCount }} />
              <span className="held" style={{ flexGrow: assignedCount }} />
              <span className="open" style={{ flexGrow: openCount }} />
            </div>
            <div className="cov-stack-key">
              <span><i className="done" />{completedCount.toLocaleString()} completed</span>
              <span><i className="held" />{assignedCount.toLocaleString()} assigned</span>
              <span><i className="open" />{openCount.toLocaleString()} unassigned</span>
            </div>
            {heldDriven && (
              <div
                className="cov-strip-sub"
                title={`Road driven in the ${heldDriven.areas} area${heldDriven.areas === 1 ? '' : 's'} with a driver, each road counted once`}
              >
                With a driver: <b>{km(heldDriven.covered)} km</b> driven
              </div>
            )}
          </div>

          <div className="cov-strip-facts">
            <span><b>{coverageDrivers.length.toLocaleString()}</b> drivers with coverage</span>
            <span>
              {showTracks && tracksMeta ? (
                <>
                  <b>{tracksMeta.count.toLocaleString()}{tracksMeta.truncated ? '+' : ''}</b> trips on the map
                  {tracksMeta.pendingSnap > 0 && ` · ${tracksMeta.pendingSnap} snapping`}
                </>
              ) : (
                'Tracks hidden'
              )}
            </span>
          </div>
        </div>
      </div>

      {/* The map is the view, not a place you navigate to. Every control floats on it, so the
          fullscreen view is the same tool rather than a stripped-down one. */}
      <div
        ref={mapRef}
        className={`card cov-map-card${isFullscreen ? ' is-fullscreen' : ''}`}
        style={{ padding: 0, marginBottom: 16, overflow: 'hidden', position: 'relative' }}
      >
        <div className="cov-map-toolbar">
          <div className="cov-map-toolbar-row">
            <AreaSearch scopeId={scopeId} onPick={pickAreaFromSearch} />
            <button
              type="button"
              className="cov-map-btn icon"
              onClick={toggleFullscreen}
              title={isFullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen'}
              aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                {isFullscreen
                  ? <path d="M6 1v5H1M10 1v5h5M6 15v-5H1M10 15v-5h5" />
                  : <path d="M1 6V1h5M15 6V1h-5M1 10v5h5M15 10v5h-5" />}
              </svg>
            </button>
          </div>

          {/* Every layer as a switch, always in reach under the search — no pop-up to open first. */}
          <div className="cov-layers">
            <div className="cov-layers-head">
              <button
                type="button"
                className="cov-layers-fold"
                onClick={() => setLayersCollapsed(!layersCollapsed)}
                aria-expanded={!layersCollapsed}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                  <path d="M8 1.5 1.5 5 8 8.5 14.5 5 8 1.5Z" />
                  <path d="M1.5 8 8 11.5 14.5 8" />
                  <path d="M1.5 11 8 14.5 14.5 11" />
                </svg>
                <span>Map layers</span>
                {layersCollapsed && <span className="cov-badge">{layersOn}</span>}
                <span className={`cov-layers-caret${layersCollapsed ? '' : ' open'}`} aria-hidden="true">▾</span>
              </button>
              {!layersCollapsed && (
                <button
                  type="button"
                  className={`cov-layers-info${layersExplain ? ' on' : ''}`}
                  onClick={() => setLayersExplain(!layersExplain)}
                  title={layersExplain ? 'Hide what each layer means' : 'Show what each layer means'}
                  aria-pressed={layersExplain}
                >
                  i
                </button>
              )}
            </div>

            {!layersCollapsed && (
              <div className="cov-layers-body">
                <LayerRow
                  on={showAreasLayer}
                  onChange={setShowAreasLayer}
                  label="Areas (polygons)"
                  explain={layersExplain}
                  hint="The work areas, coloured by what they are:"
                />
                {showAreasLayer && mapMode === 'assignment' && (
                  <div className="cov-status-key">
                    {(['done', 'held', 'open'] as const).map((st) => (
                      <span key={st}>
                        <i style={{ background: AREA_STATUS[st].css }} />
                        <b>{AREA_STATUS[st].label}</b>
                        {layersExplain && (
                          <small>
                            {st === 'done'
                              ? 'signed off by a manager'
                              : st === 'held'
                                ? 'a driver holds it now'
                                : 'nobody holds it yet'}
                          </small>
                        )}
                      </span>
                    ))}
                  </div>
                )}
                <LayerRow
                  on={roadScope === 'assigned'}
                  onChange={roadSwitch('assigned')}
                  label="Assigned routes"
                  explain={layersExplain}
                  hint="Every road inside areas a driver holds. Red = still to drive, blue = driven."
                />
                <LayerRow
                  on={roadScope === 'covered'}
                  onChange={roadSwitch('covered')}
                  label="Road coverage"
                  explain={layersExplain}
                  hint="Only the roads already driven, across the whole project, each counted once."
                />
                <LayerRow
                  on={roadScope === 'all'}
                  onChange={roadSwitch('all')}
                  label="All uploaded roads"
                  explain={layersExplain}
                  hint="The customer's whole road network, red and blue, in every area."
                />
                <LayerRow
                  on={showTracks}
                  onChange={setShowTracks}
                  label="Driven tracks"
                  explain={layersExplain}
                  hint="The routes drivers actually drove (cleaned GPS) in the dates below."
                />
                {showTracks && (
                  <div className="cov-layer-sub">
                    <div className="cov-presets">
                      {[7, 14, 30].map((d) => (
                        <button
                          key={d}
                          type="button"
                          className={activePreset === d ? 'on' : ''}
                          onClick={() => tracksPreset(d)}
                        >
                          {d} days
                        </button>
                      ))}
                    </div>
                    <div className="cov-dates">
                      <input
                        type="date"
                        aria-label="Tracks from"
                        value={tracksFrom}
                        max={tracksTo}
                        onChange={(e) => setTracksFrom(e.target.value)}
                      />
                      <span>to</span>
                      <input
                        type="date"
                        aria-label="Tracks to"
                        value={tracksTo}
                        min={tracksFrom}
                        onChange={(e) => setTracksTo(e.target.value)}
                      />
                    </div>
                  </div>
                )}
                <LayerRow
                  on={showPositions}
                  onChange={setShowPositions}
                  label="Driver positions"
                  explain={layersExplain}
                  hint="A pin where each driver last stopped (the end of their latest drive) within the days below. Only drivers on the project now; anyone who has left is not shown."
                />
                {showPositions && (
                  <div className="cov-layer-sub">
                    <div className="cov-presets" role="group" aria-label="Stopped within">
                      {POSITION_DAYS.map((d) => (
                        <button
                          key={d}
                          type="button"
                          className={positionDays === d ? 'on' : ''}
                          onClick={() => setPositionDays(d)}
                          title={`Drivers who stopped in the last ${d === 1 ? 'day' : `${d} days`}`}
                        >
                          {d === 1 ? 'Last day' : `${d} days`}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <LayerRow
                  on={markersOn}
                  onChange={setMarkersOn}
                  label="Markers"
                  note={markersOn && markerCount > 0 ? markerCount.toLocaleString() : undefined}
                  explain={layersExplain}
                  hint="Points drivers dropped in the app (and VTS) in the last year. Click one for details."
                />

                <div className="cov-layers-sep" />

                <LayerRow
                  on={highlightUnassigned}
                  onChange={(on) => {
                    setHighlightUnassigned(on);
                    if (on) {
                      setShowAreasLayer(true);
                      setMapMode('assignment');
                    }
                  }}
                  label="Highlight unassigned"
                  note={openCount.toLocaleString()}
                  strong
                  explain={layersExplain}
                  hint="Makes the orange areas stand out and fades the rest, to find ground to hand out."
                />
                <LayerRow
                  on={showCompletedAreas}
                  onChange={(on) => {
                    setShowCompletedAreas(on);
                    if (on) setShowAreasLayer(true);
                  }}
                  label="Completed areas"
                  note={completedCount.toLocaleString()}
                  explain={layersExplain}
                  hint="The dark-green, signed-off polygons. Switch off to see only the ground still being worked."
                />
                {roadScope !== 'off' && (
                  <LayerRow
                    on={colorRoadsByDriver}
                    onChange={(on) => {
                      setColorRoadsByDriver(on);
                      // One colour per driven road: the driver's, or its class's.
                      if (on) setColorDrivenByFc(false);
                    }}
                    label="Tint roads by driver"
                    explain={layersExplain}
                    hint="Driven roads take the colour of the driver who drove them first."
                  />
                )}
                {roadScope !== 'off' && (
                  <LayerRow
                    on={colorRoadsByFc}
                    onChange={setColorRoadsByFc}
                    label="Colour roads by FC"
                    explain={layersExplain}
                    hint="Roads still to drive in the colour of their road class:"
                  />
                )}
                {roadScope !== 'off' && colorRoadsByFc && (
                  // The key right under the switch, as the area colours sit under "Areas" — no
                  // hunting for the legend at the foot of the map.
                  <div className="cov-status-key roads" ref={revealFcKey}>
                    {FC_KEY.map(([fc, what]) => (
                      <span key={fc}>
                        <i style={{ background: `rgb(${fcColor(fc).join(',')})`, height: FC_KEY_PX[fc] }} />
                        <b>FC{fc}</b>
                        {layersExplain && <small>{what}</small>}
                      </span>
                    ))}
                    <span>
                      <i style={{ background: '#2563EB' }} />
                      <b>Driven</b>
                      {layersExplain && <small>any class, once a trip has covered it</small>}
                    </span>
                  </div>
                )}
                {/* Always offered: with every road layer off it draws the driven roads alone. */}
                <LayerRow
                  on={colorDrivenByFc}
                  onChange={(on) => {
                    setColorDrivenByFc(on);
                    if (on) setColorRoadsByDriver(false);
                  }}
                  label="Colour driven roads by FC"
                  explain={layersExplain}
                  hint="Driven roads in the colour of their road class, with the km driven in each. Works with the road layers off too: then only driven roads are drawn."
                />
                {colorDrivenByFc && fcClassesHere.length > 0 && (
                  <div className="cov-layer-sub">
                    <div className="cov-presets cov-fc-chips" role="group" aria-label="Driven road class">
                      <button
                        type="button"
                        className={activeFc.length === 0 ? 'on' : ''}
                        onClick={() => setFcFilter([])}
                        title="Driven roads of every class"
                      >
                        All
                      </button>
                      {fcClassesHere.map((fc) => (
                        <button
                          key={fc}
                          type="button"
                          className={activeFc.includes(fc) ? 'on' : ''}
                          onClick={() => toggleFc(fc)}
                          title={`FC${fc}: ${FC_KEY.find(([f]) => f === fc)?.[1] || ''}`}
                        >
                          <i style={{ background: `rgb(${fcColor(fc).join(',')})` }} />
                          FC{fc}
                        </button>
                      ))}
                    </div>
                    {layersExplain && (
                      <small className="cov-fc-chips-note">
                        Shows only the driven roads of the classes picked. Roads still to drive are not
                        filtered. Driven tracks are trip routes and are not split by class.
                      </small>
                    )}
                  </div>
                )}
                {colorDrivenByFc && (
                  <div className="cov-status-key roads" ref={revealFcKey}>
                    {FC_KEY.map(([fc, what]) => {
                      const row = drivenByClass.find((r) => r.funcClass === fc);
                      return (
                        <span key={fc}>
                          <i style={{ background: `rgb(${fcColor(fc).join(',')})`, height: FC_KEY_PX[fc] }} />
                          <b>
                            FC{fc}
                            {row ? <span className="cov-key-km"> · {km(row.coveredMeters)} km</span> : null}
                          </b>
                          {layersExplain && <small>{what}, driven</small>}
                        </span>
                      );
                    })}
                    <span>
                      <i style={{ background: '#2563EB' }} />
                      <b>Driven, no class</b>
                      {layersExplain && <small>a road the delivery gives no class</small>}
                    </span>
                    {!colorRoadsByFc && (
                      <span>
                        <i style={{ background: 'rgb(176,186,200)' }} />
                        <b>Still to drive</b>
                        {layersExplain && <small>grey here, so it is not mistaken for red FC5</small>}
                      </span>
                    )}
                  </div>
                )}
                <div className="cov-layer-row static">
                  <span className="cov-layer-label">
                    Colour areas by
                    {layersExplain && (
                      <small>
                        Status (above), the customer's priority band, or (with several deliveries in view)
                        which delivery each area and road belongs to.
                      </small>
                    )}
                  </span>
                  <div className="cov-seg">
                    <button className={mapMode === 'assignment' ? 'active' : ''} onClick={() => setMapMode('assignment')}>
                      Status
                    </button>
                    <button className={mapMode === 'priority' ? 'active' : ''} onClick={() => setMapMode('priority')}>
                      Priority
                    </button>
                    {inViewDeliveries.length > 1 && (
                      <button
                        className={mapMode === 'delivery' ? 'active' : ''}
                        onClick={() => setMapMode('delivery')}
                        title="Each delivery in its own colour: its areas and its roads still to drive"
                      >
                        Delivery
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* The crew, on the map they are working. Ranked by road driven; the bar is relative to
            the busiest driver, so a 0 km test account reads as exactly that. */}
        {driverViz.legend.length > 0 && (
          crewOpen ? (
            <div className="cov-crew">
              <div className="cov-crew-head">
                <span>Crew <em>{driverViz.legend.length}</em></span>
                {driverFilter.length > 0 && (
                  <button type="button" className="cov-link" onClick={() => setDriverFilter([])}>Show all</button>
                )}
                <button type="button" className="cov-crew-x" onClick={() => setCrewOpen(false)} aria-label="Hide crew">
                  –
                </button>
              </div>
              <div className="cov-crew-list">
                {driverViz.legend.map((d) => {
                  const on = driverFilter.includes(d.id);
                  const dim = driverFilter.length > 0 && !on;
                  const rgb = `rgb(${d.color.join(',')})`;
                  const pos = positionById.get(d.id);
                  return (
                    <div key={d.id} className="cov-crew-item">
                      <button
                        type="button"
                        className={`cov-crew-row${on ? ' on' : ''}${dim ? ' dim' : ''}`}
                        onClick={() => toggleDriver(d.id)}
                        aria-pressed={on}
                        title={on ? 'Stop focusing on this driver' : 'Focus the map on this driver'}
                      >
                        <span className="cov-crew-dot" style={{ background: rgb }} />
                        <span className="cov-crew-name">{d.name}</span>
                        <span className="cov-crew-km">{km(d.meters)} km</span>
                        <span className="cov-crew-bar">
                          <span style={{ width: `${(d.meters / maxCrewMeters) * 100}%`, background: rgb }} />
                        </span>
                        {/* Where they are up to — the same words as their pin and their card. */}
                        {pos && (
                          <span className={`cov-crew-last ${pos.state}`}>
                            {statusText(pos, clock)}
                            {pos.area ? ` · ${pos.area.name}` : ''}
                          </span>
                        )}
                      </button>
                      {/* Its own button, beside the row rather than inside it: the row focuses the
                          map on a driver's work, this goes to where the driver is. */}
                      {pos && (
                        <button
                          type="button"
                          className="cov-crew-loc"
                          onClick={() => locateDriver(pos)}
                          title={`Show where ${d.name} ${pos.state === 'ended' ? 'last stopped' : 'is'}`}
                          aria-label={`Show where ${d.name} ${pos.state === 'ended' ? 'last stopped' : 'is'}`}
                        >
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                            <circle cx="8" cy="8" r="4.2" />
                            <path d="M8 1v2.6M8 12.4V15M1 8h2.6M12.4 8H15" strokeLinecap="round" />
                          </svg>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <button type="button" className="cov-map-btn cov-crew-pill" onClick={() => setCrewOpen(true)}>
              Crew <span className="cov-badge">{driverFilter.length || driverViz.legend.length}</span>
            </button>
          )
        )}
        <CoverageMap
          versionId={scopeId}
          mode={mapMode}
          deliveryColors={deliveryColors}
          deliveryNames={deliveryNames}
          height={isFullscreen ? '100vh' : mapHeight}
          focusAreaId={focusAreaId}
          focusNonce={focusNonce}
          selectedIds={selectedIds}
          onToggleSelect={toggleSelect}
          driverColorByArea={driverViz.byArea}
          driverNamesByArea={driverViz.namesByArea}
          showAreas={showAreasLayer}
          showCompleted={showCompletedAreas}
          roadScope={mapRoadScope}
          // Refetch outlines and roads only when THEY change (a sign-off, a clear, a split). Who
          // holds what is passed live instead, so an assignment does not re-download the region.
          assignedKey={`${reloadKey}:${statusKey}`}
          holdersByCode={holdersByCode}
          onAreasLoaded={onAreasLoaded}
          showTracks={showTracks}
          markersOn={markersOn}
          onMarkersOnChange={setMarkersOn}
          onMarkerCount={setMarkerCount}
          tracksFrom={tracksFrom}
          tracksTo={tracksTo}
          // With one polygon picked, narrow the tracks to trips recorded while it was assigned —
          // the question stops being "where did the fleet go" and becomes "who drove THIS area".
          tracksAreaId={singleAreaId}
          colorRoadsByDriver={colorRoadsByDriver}
          colorRoadsByFc={colorRoadsByFc}
          colorDrivenByFc={colorDrivenByFc}
          fcFilter={colorDrivenByFc ? activeFc : []}
          driverColorById={driverViz.byDriver}
          driverFilter={driverFilter}
          highlightAreaIds={highlightAreaIds}
          highlightUnassigned={highlightUnassigned}
          onTracksMeta={onTracksMeta}
          areaPopupId={singleAreaId}
          areaPopup={areaCard}
          driverPins={driverPins}
          selectedPinId={pinDriverId}
          onPickPin={onPickPin}
          pinPopup={pinCard}
          pinTrail={pinTrail}
          focusPoint={pinFocus}
          focusBox={stateFocus}
          onStateCoverage={setStateCov}
          deliveryTargets={deliveryTargets}
        />

        {(selectedIds.length > 1 || pickMore) && (
          <div className="cov-selection-bar">
            <div>
              <strong>{selectedIds.length} area{selectedIds.length === 1 ? '' : 's'} selected</strong>
              {pickMore && (
                <span style={{ color: 'var(--muted)' }}> · click more polygons to add them (click one again to drop it)</span>
              )}
              <span style={{ color: 'var(--muted)' }}>
                {' · '}{km(selectedAreas.reduce((sum, a) => sum + a.targetMeters, 0))} km
                {' · '}{selectedAreas.reduce((sum, a) => sum + a.targetLinks, 0).toLocaleString()} links
              </span>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn-ghost" onClick={() => setSelectedIds([])}>Clear</button>
              {canEdit && !pickMore && (
                <button className="btn-ghost" title="Plain clicks add areas instead of replacing them" onClick={() => setPickMore(true)}>
                  + Pick more
                </button>
              )}
              {canEdit && (
                <button className="btn" disabled={selectedAreas.length === 0} onClick={() => openAssign(selectedAreas)}>
                  Assign {selectedAreas.length > 1 ? `${selectedAreas.length} areas` : 'driver'}…
                </button>
              )}
            </div>
          </div>
        )}
        {assignNote && (
          <div
            className="cov-issue warn"
            style={{
              marginTop: 8, display: 'flex', gap: 10, alignItems: 'flex-start',
              // Under the map is off-screen in fullscreen (the map is 100vh), so float it on the map.
              ...(isFullscreen
                ? { position: 'absolute', top: 12, left: '50%', transform: 'translateX(-50%)', zIndex: 20, maxWidth: 'min(640px, calc(100% - 24px))', marginTop: 0 }
                : {}),
            }}
          >
            <span style={{ flex: 1 }}>{assignNote}</span>
            <button type="button" className="cov-pop-x" aria-label="Dismiss" onClick={() => setAssignNote(null)}>✕</button>
          </div>
        )}
      </div>

      {drivenOpen && summary && (
        <Modal title={`Road driven${scopeLabel ? ` · ${scopeLabel}` : ''}`} onClose={() => setDrivenOpen(false)}>
          <p className="cov-sub" style={{ marginTop: 0 }}>
            Customer road driven: Atlas trips and the migrated VTS data, each road counted once. Inside
            means within the customer&apos;s work areas; outside means on roads of the delivery that lie in no
            work area.
          </p>
          <table className="cov-mini">
            <thead>
              <tr><th>{(summary.byDelivery || []).length > 1 ? 'Delivery' : ''}</th><th>Inside areas</th><th>Outside areas</th><th>Total</th></tr>
            </thead>
            <tbody>
              {(summary.byDelivery || []).length > 1 && (summary.byDelivery || []).map((d) => {
                const v = deliveries.find((x) => x._id === d.versionId);
                return (
                  <tr key={d.versionId}>
                    <td>{v ? nameOf(v) : d.label}</td>
                    <td>{km(d.coveredInAreaMeters || 0)} km</td>
                    <td>{km(d.coveredOutAreaMeters || 0)} km</td>
                    <td>{km(d.coveredMeters)} km</td>
                  </tr>
                );
              })}
              <tr style={{ fontWeight: 700 }}>
                <td>{(summary.byDelivery || []).length > 1 ? 'Total: each road once' : 'Total'}</td>
                <td>{km(summary.combined?.coveredInAreaMeters ?? 0)} km</td>
                <td>{km(summary.combined?.coveredOutAreaMeters ?? 0)} km</td>
                <td>{km(covered)} km</td>
              </tr>
            </tbody>
          </table>
          {(summary.byDelivery || []).length > 1 && (
            <p className="cov-sub" style={{ marginTop: 10, marginBottom: 0 }}>
              A road in two deliveries is in both of their rows but once in the total, so the rows add up to
              more than the total.
            </p>
          )}
        </Modal>
      )}

      {stateCov && (
        <div className="card cov-breakdown">
          <h3 className="cov-h3">
            {stateCov !== 'loading' && stateCov.rows.some((r) => r.country === 'New Zealand') ? 'By state and region' : 'By state'}
            <span className="cov-h3-tag">all deliveries combined</span>
          </h3>
          <p className="cov-sub">
            Every delivery in view together, each road counted once even where deliveries overlap, so a
            state can add up to less than the headline. Driven means a trip is recorded on it. Click a
            state to see it on the map.
          </p>
          {stateCov === 'loading' ? (
            <div className="cov-progress-live"><div className="cov-spinner" /><div>Working out the figures by state from the roads on the map…</div></div>
          ) : (
            <>
              <table>
                <thead>
                  <tr>
                    <th>{stateCov.rows.some((r) => r.country === 'New Zealand') ? 'State / region' : 'State'}</th>
                    <th>Road network</th>
                    <th>Driven</th>
                    <th style={{ width: '30%' }}>Progress</th>
                    <th>Still to drive</th>
                  </tr>
                </thead>
                <tbody>
                  {stateCov.rows.map((r) => (
                    <tr
                      key={r.code + r.name}
                      className="cov-row-clickable"
                      onClick={() => {
                        // Up to the map first, then frame the state's roads there.
                        mapRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        setStateFocus({ bbox: r.roadsBbox, nonce: Date.now() });
                      }}
                      title={`Show ${r.name} on the map · ${r.links.toLocaleString()} road links, ${r.coveredLinks.toLocaleString()} driven`}
                    >
                      <td>
                        <div style={{ fontWeight: 600 }}>{r.name}</div>
                        <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{r.country} · {r.links.toLocaleString()} links</div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{km(r.meters)} km</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{km(r.coveredMeters)} km</td>
                      <td>
                        <div className="cov-cell">
                          <Bar value={r.coveredMeters} total={r.meters} tone="green" />
                          <span className="cov-pct">{pct(r.coveredMeters, r.meters).toFixed(1)}%</span>
                        </div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{km(Math.max(0, r.meters - r.coveredMeters))} km</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {(stateCov.sharedLinks > 0 || stateCov.elsewhere.links > 0) && (
                <p className="cov-sub" style={{ marginTop: 8, marginBottom: 0 }}>
                  {stateCov.sharedLinks > 0 && <>{stateCov.sharedLinks.toLocaleString()} links appear in more than one delivery and are counted once. </>}
                  {stateCov.elsewhere.links > 0 && <>{km(stateCov.elsewhere.meters)} km of road lies outside every state&apos;s boundary and is left out.</>}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {drivenByClass.some((r) => r.funcClass !== null) && (
        <div className="card cov-breakdown">
          <div className="cov-fc-head">
            <h3 className="cov-h3" style={{ margin: 0 }}>
              Driven by road class
              <span className="cov-h3-tag">FC1 to FC5</span>
            </h3>
            {canExportRoads && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={Boolean(fcDownload)}
                onClick={() => downloadDriven('all')}
                title="Every class with driven road, one KML file each, in a zip"
              >
                {fcDownload?.key === 'all' ? fcDownload.text : 'Download all classes (KML)'}
              </button>
            )}
          </div>
          <p className="cov-sub">
            The customer&apos;s road driven so far, split by HERE functional class, each road counted once.
            {canExportRoads && ' Each KML holds the driven roads of one class, coloured as on the map, with the link id, street, length, area and the date first driven.'}
          </p>
          {fcDownloadError && <div className="cov-fc-error">{fcDownloadError}</div>}
          <table>
            <thead>
              <tr>
                <th>Class</th>
                <th>Road network</th>
                <th>Driven</th>
                <th style={{ width: '26%' }}>Progress</th>
                <th>Still to drive</th>
                {canExportRoads && <th aria-label="Download" />}
              </tr>
            </thead>
            <tbody>
              {drivenByClass.map((r) => {
                const label = r.funcClass === null ? 'No class' : `FC${r.funcClass}`;
                const what = r.funcClass === null ? 'roads the delivery gives no class' : FC_KEY.find(([f]) => f === r.funcClass)?.[1];
                const key = r.funcClass === null ? 'none' : String(r.funcClass);
                return (
                  <tr key={key}>
                    <td>
                      <div className="cov-fc-name">
                        <i style={{ background: r.funcClass === null ? '#2563EB' : `rgb(${fcColor(r.funcClass).join(',')})` }} />
                        <b>{label}</b>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{what}</div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>{r.targetLinks > 0 ? `${km(r.targetMeters)} km` : '-'}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {km(r.coveredMeters)} km
                      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{r.coveredLinks.toLocaleString()} roads</div>
                    </td>
                    <td>
                      {r.targetMeters > 0 ? (
                        <div className="cov-cell">
                          <Bar value={Math.min(r.coveredMeters, r.targetMeters)} total={r.targetMeters} tone="green" />
                          <span className="cov-pct">{Math.min(100, pct(r.coveredMeters, r.targetMeters)).toFixed(1)}%</span>
                        </div>
                      ) : '-'}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>{r.targetMeters > 0 ? `${km(Math.max(0, r.targetMeters - r.coveredMeters))} km` : '-'}</td>
                    {canExportRoads && (
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={Boolean(fcDownload) || r.coveredLinks === 0}
                          onClick={() => downloadDriven(key)}
                          title={r.coveredLinks === 0 ? `No ${label} road driven yet` : `The driven ${label} roads as one KML file`}
                        >
                          {fcDownload?.key === key ? fcDownload.text : 'KML'}
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {breakdown && (
        <div className="card cov-breakdown">
          <h3 className="cov-h3">{breakdown.title}</h3>
          <p className="cov-sub">{breakdown.hint}</p>
          <table>
            <thead>
              <tr>
                <th>{breakdown.title === 'By region' ? 'Region' : 'Delivery'}</th>
                <th>Areas</th>
                <th>Target</th>
                <th>Driven</th>
                <th style={{ width: '26%' }}>Progress</th>
                <th>Signed off</th>
                <th>With a driver</th>
              </tr>
            </thead>
            <tbody>
              {breakdown.rows.map((r) => (
                <tr key={r.key} className="cov-row-clickable" onClick={r.pick} title={`Show only ${r.name}`}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{r.name}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{r.sub}</div>
                  </td>
                  <td>{r.areas.toLocaleString()}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>{km(r.targetMeters)} km</td>
                  <td style={{ whiteSpace: 'nowrap' }}>{km(r.coveredMeters)} km</td>
                  <td>
                    <div className="cov-cell">
                      <Bar value={r.coveredMeters} total={r.targetMeters} tone="green" />
                      <span className="cov-pct">{pct(r.coveredMeters, r.targetMeters).toFixed(1)}%</span>
                    </div>
                  </td>
                  <td>{r.completedAreas.toLocaleString()}</td>
                  <td>{r.assignedAreas.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card" style={{ padding: 0 }}>
        <div className="cov-table-head">
          <div>
            <h3 className="cov-h3" style={{ margin: 0 }}>All areas</h3>
            <p className="cov-sub" style={{ margin: '2px 0 0' }}>
              {areas.length.toLocaleString()} shown · click a row to find it on the map
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="input"
              placeholder="Search area…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              style={{ width: 200 }}
            />
            <select className="input" value={priority} onChange={(e) => setPriority(e.target.value)} style={{ width: 'auto' }}>
              <option value="">All priorities</option>
              {(summary?.byPriority || version.byPriority).map((b) => (
                <option key={b.priority} value={b.priority}>P{b.priority}</option>
              ))}
            </select>
          </div>
        </div>
        <AreasTable
          areas={areas}
          driversByArea={driversByArea}
          onShow={showAreaOnMap}
          onAssign={openAssign}
        />
      </div>

      {splitting && (
        <SplitZonesModal
          scopeId={scopeId}
          area={splitting}
          onClose={() => setSplitting(null)}
          onDone={(result) => {
            setSplitting(null);
            // The area is gone; land on its first zone so the map does not show an empty card.
            setSelectedIds(result.zones[0]?._id ? [result.zones[0]._id] : []);
            loadAssignments();
            setReloadKey((n) => n + 1);
            onChanged();
          }}
          onCut={(result) => {
            // Kept whole, only its outline changed: same area, redrawn.
            setSplitting(null);
            loadDetail(result.area._id);
            setReloadKey((n) => n + 1);
            onChanged();
          }}
        />
      )}

      {cuttingAround && (
        <SplitZonesModal
          mode="cut"
          scopeId={scopeId}
          area={cuttingAround}
          onClose={() => setCuttingAround(null)}
          onDone={() => setCuttingAround(null)}
          onCut={(result) => {
            setCuttingAround(null);
            loadDetail(result.area._id);
            setReloadKey((n) => n + 1);
            onChanged();
          }}
        />
      )}

      {clearing && (
        <ClearCoverageModal
          scopeId={scopeId}
          detail={clearing}
          onClose={() => setClearing(null)}
          onDone={() => {
            const areaId = clearing.area._id;
            setClearing(null);
            loadDetail(areaId);
            loadAssignments();
            setReloadKey((n) => n + 1);
            onChanged();
          }}
        />
      )}

      {assigning && assigning.length > 0 && (
        <AssignDriversModal
          version={version}
          scopeId={scopeId}
          areas={assigning}
          driversByArea={driversByArea}
          onClose={() => setAssigning(null)}
          onSaved={(note) => {
            setAssigning(null);
            setSelectedIds([]);
            setAssignNote(note);
            loadAssignments();
          }}
        />
      )}

      {version.counts.orphanLinks > 0 && (
        <p className="cov-sub" style={{ marginTop: 12 }}>
          {version.counts.orphanLinks.toLocaleString()} link(s) ({km(version.orphanMeters)} km) fall
          outside every work area and are {version.targetMeters > version.counts.links ? 'included in' : 'excluded from'} the target.
        </p>
      )}
    </>
  );
}

/* ================================================================= imports */

const fileSize = (bytes: number) =>
  bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;

/**
 * Download buttons for the customer's original zips, byte for byte as uploaded and under the same
 * name (GET /api/network/source-files/:id). Admins and managers, like uploading.
 */
function OriginalFiles({ files, compact = false }: { files?: SourceFileDownload[]; compact?: boolean }) {
  const { user } = useAuth();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const allowed = isAdminRole(user?.role) || user?.role === 'manager';
  if (!allowed || !files || !files.length) return null;

  const get = async (f: SourceFileDownload) => {
    setBusy(f.fileId);
    setError(null);
    try {
      await downloadFile(`/api/network/source-files/${f.fileId}`, f.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The download failed');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={`cov-orig${compact ? ' compact' : ''}`} onClick={(e) => e.stopPropagation()}>
      {!compact && <span className="cov-orig-label">Uploaded files</span>}
      {files.map((f) => (
        <button
          key={f.fileId}
          type="button"
          className="cov-orig-btn"
          disabled={busy !== null}
          onClick={() => get(f)}
          title={`Download ${f.name} exactly as it was uploaded${f.fromJobLabel ? ` (from the import "${f.fromJobLabel}")` : ''}`}
        >
          <AppIcon name="download" size={14} />
          <span className="cov-orig-kind">{f.layer === 'boundary' ? 'Areas' : 'Roads'}</span>
          <span className="cov-orig-name">{f.name}</span>
          <span className="cov-orig-size">{busy === f.fileId ? 'downloading…' : fileSize(f.bytes)}</span>
        </button>
      ))}
      {error && <span className="cov-fc-error">{error}</span>}
    </div>
  );
}

function ImportsTab({
  projectId,
  canEdit,
  onCommitted,
}: {
  projectId: string;
  canEdit: boolean;
  onCommitted: () => void;
}) {
  const [jobs, setJobs] = useState<ImportJob[]>([]);
  const [keptOnly, setKeptOnly] = useState<NetworkVersion[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(() => {
    if (!projectId) return;
    Promise.all([
      api.get<{ jobs: ImportJob[] }>(`/api/network/imports?projectId=${projectId}`),
      api.get<{ versions: NetworkVersion[] }>(`/api/network/versions?projectId=${projectId}`).catch(() => ({ versions: [] as NetworkVersion[] })),
    ])
      .then(([j, v]) => {
        setJobs(j.jobs);
        // A delivery whose import was deleted keeps its uploaded files: list those here, since
        // there is no import row left to carry them.
        const listed = new Set(j.jobs.map((x) => x._id));
        setKeptOnly(v.versions.filter((x) => x.downloads?.length && !listed.has(String(x.importJobId || ''))));
      })
      .catch(() => setJobs([]));
  }, [projectId]);

  useEffect(load, [load]);


  return (
    <>
      <div className="cov-table-head" style={{ padding: '0 0 14px' }}>
        <p className="cov-sub" style={{ margin: 0 }}>
          A shapefile is six or seven sibling files, so each layer comes as a single .zip. Choose the
          work areas and the road network together and they load as one delivery: it only stops to
          ask if something is actually wrong. Roads on their own are added to the current areas.
        </p>
        {canEdit && <button className="btn" disabled={!projectId} onClick={() => setCreating(true)}>+ New import</button>}
      </div>

      {creating && (
        <NewImportModal
          projectId={projectId}
          defaultLabel=""
          onClose={() => setCreating(false)}
          onStarted={(jobId) => {
            setCreating(false);
            load();
            setOpenId(jobId);
          }}
        />
      )}

      {jobs.length === 0 && (
        <div className="card empty-state">
          <p style={{ margin: 0, color: 'var(--muted)' }}>No imports yet for this project.</p>
        </div>
      )}

      {jobs.map((job) =>
        openId === job._id ? (
          <ImportDetail
            key={job._id}
            jobId={job._id}
            downloads={job.downloads}
            canEdit={canEdit}
            onClose={() => setOpenId(null)}
            onChanged={() => { load(); onCommitted(); }}
          />
        ) : (
          <div key={job._id} className="card cov-job-row" onClick={() => setOpenId(job._id)}>
            <div>
              <div style={{ fontWeight: 600 }}>{job.label}</div>
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                {new Date(job.createdAt).toLocaleString()}
                {job.report ? ` · ${job.report.totals.links.toLocaleString()} links · ${km(job.report.totals.targetMeters)} km` : ''}
              </div>
              <OriginalFiles files={job.downloads} compact />
            </div>
            <StatusBadge job={job} />
          </div>
        )
      )}

      {keptOnly.length > 0 && (
        <>
          <h4 className="cov-h3" style={{ margin: '20px 0 4px', fontSize: 14 }}>Files kept from deleted imports</h4>
          <p className="cov-sub" style={{ margin: '0 0 10px' }}>
            These deliveries are still in use, but the imports that loaded them were deleted. Their uploaded files were kept.
          </p>
          {keptOnly.map((v) => (
            <div key={v._id} className="card cov-job-row" style={{ cursor: 'default' }}>
              <div>
                <div style={{ fontWeight: 600 }}>{v.label}</div>
                <OriginalFiles files={v.downloads} compact />
              </div>
            </div>
          ))}
        </>
      )}
    </>
  );
}

/**
 * Where a running import is, as a bar: the steps in order with the current one marked, a filling
 * bar with its % and the time left while road links are written (the long part: ~50k links a
 * minute), and a moving bar for the steps that report no total. Reads the job's own progress
 * (importRunner: phase / done / total), polled by ImportDetail every 2 s.
 */
const IMPORT_STEPS: Array<{ key: string; label: string; phases: string[] }> = [
  { key: 'check', label: 'Check files', phases: ['queued', 'parsing', 'boundary', 'network', 'loading'] },
  { key: 'areas', label: 'Areas', phases: ['areas'] },
  { key: 'links', label: 'Roads', phases: ['links'] },
  { key: 'zones', label: 'Zones', phases: ['zones'] },
  { key: 'done', label: 'Finish', phases: ['loaded'] },
];

function ImportProgress({ job }: { job: ImportJob }) {
  const phase = job.progress.phase || job.status;
  const { done, total } = job.progress;
  // While checking, "zones" means reading the zone layer; while committing, drawing them.
  const stepIdx = Math.max(
    0,
    job.status !== 'committing' ? 0 : IMPORT_STEPS.findIndex((s) => s.phases.includes(phase)),
  );
  const step = IMPORT_STEPS[stepIdx];
  const exact = total > 0 && done <= total;
  const pct = exact ? Math.min(100, (done / total) * 100) : null;

  // Time left, from the speed seen since this step began (sampled as the panel polls).
  const sampleRef = useRef<{ phase: string; t: number; done: number } | null>(null);
  if (!sampleRef.current || sampleRef.current.phase !== phase || done < sampleRef.current.done) {
    sampleRef.current = { phase, t: Date.now(), done };
  }
  const s = sampleRef.current;
  const secs = (Date.now() - s.t) / 1000;
  const rate = secs > 5 ? (done - s.done) / secs : 0; // per second
  const left = exact && rate > 0 ? (total - done) / rate : null;
  const leftText = left == null ? null : left < 60 ? 'under a minute left' : `about ${Math.round(left / 60)} min left`;

  const what =
    step.key === 'check' ? (job.status === 'committing' ? 'Preparing to write' : 'Checking the files')
      : step.key === 'areas' ? 'Writing work areas'
        : step.key === 'links' ? 'Writing road links'
          : step.key === 'zones' ? 'Drawing zones'
            : 'Finishing';

  return (
    <div className="imp-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct == null ? undefined : Math.round(pct)} aria-label={what}>
      <div className="imp-progress-head">
        <strong>{what}</strong>
        <span>
          {exact
            ? `${done.toLocaleString()} of ${total.toLocaleString()} · ${pct!.toFixed(0)}%`
            : done > 0 ? `${done.toLocaleString()} so far` : 'working…'}
          {leftText ? ` · ${leftText}` : ''}
        </span>
      </div>
      <div className={`imp-bar${pct == null ? ' is-indeterminate' : ''}`}>
        <div style={pct == null ? undefined : { width: `${pct}%` }} />
      </div>
      <ol className="imp-steps">
        {IMPORT_STEPS.map((st, i) => (
          <li key={st.key} className={i < stepIdx ? 'is-done' : i === stepIdx ? 'is-active' : ''}>{st.label}</li>
        ))}
      </ol>
    </div>
  );
}

function StatusBadge({ job }: { job: ImportJob }) {
  const tone =
    job.status === 'ready' ? 'green'
      : job.status === 'failed' ? 'red'
        : job.status === 'awaiting_approval' ? 'amber'
          : 'gray';
  const label = job.status.replace(/_/g, ' ');
  return <span className={`badge ${tone}`}>{label}</span>;
}

function ImportDetail({
  jobId,
  downloads,
  canEdit,
  onClose,
  onChanged,
}: {
  jobId: string;
  /** The original zips still stored for this import (from the list). */
  downloads?: SourceFileDownload[];
  canEdit: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [job, setJob] = useState<ImportJob | null>(null);
  const [uploading, setUploading] = useState<{ layer: string; percent: number } | null>(null);
  const [busy, setBusy] = useState(false);
  /** The file slot a dragged archive is over. */
  const [dragOver, setDragOver] = useState<'boundary' | 'network' | null>(null);
  const boundaryRef = useRef<HTMLInputElement>(null);
  const networkRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    const r = await api.get<{ job: ImportJob }>(`/api/network/imports/${jobId}`);
    setJob(r.job);
    return r.job;
  }, [jobId]);

  useEffect(() => { refresh().catch(() => {}); }, [refresh]);

  // Poll only while the runner actually has work in hand.
  const live = job && ['queued', 'parsing', 'committing'].includes(job.status);
  useEffect(() => {
    if (!live) return undefined;
    const t = setInterval(() => {
      refresh()
        .then((j) => { if (!['queued', 'parsing', 'committing'].includes(j.status)) onChanged(); })
        .catch(() => {});
    }, 2000);
    return () => clearInterval(t);
  }, [live, refresh, onChanged]);

  const upload = async (layer: 'boundary' | 'network', picked: File | File[]) => {
    setUploading({ layer, percent: 0 });
    try {
      // Several road zips (one per road class) go up as one zip of zips; the server opens them.
      const list = Array.isArray(picked) ? picked : [picked];
      const file = list.length > 1 ? await zipFiles(list, `${job?.label || 'roads'} roads.zip`) : list[0];
      // A draft waits for the other archive and an explicit start. A checked job re-checks at once
      // when both archives are in; with only one, the server holds it so the other can be added.
      const hold = job?.status === 'draft' ? '&hold=1' : '';
      await uploadRaw(`/api/network/imports/${jobId}/file?layer=${layer}${hold}`, file, (percent) =>
        setUploading({ layer, percent })
      );
      await refresh();
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Upload failed');
    } finally {
      setUploading(null);
    }
  };

  const act = async (path: string, body: unknown = {}) => {
    setBusy(true);
    try {
      await api.post(`/api/network/imports/${jobId}${path}`, body);
      await refresh();
      onChanged();
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  };

  const patch = async (body: Record<string, unknown>) => {
    try {
      await api.patch(`/api/network/imports/${jobId}`, body);
      await refresh();
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Update failed');
    }
  };

  const remove = async () => {
    if (
      !confirm(
        'Delete this import?\n\nIts uploaded files go, and so do the work areas and roads it loaded, ' +
          'unless drivers have been assigned, driven or signed off there, in which case those stay.'
      )
    ) return;
    try {
      const res = await api.del<{ ok: boolean; delivery?: { removed: boolean; reason?: string | null; areas?: number; reactivated?: string | null } }>(
        `/api/network/imports/${jobId}`
      );
      const d = res?.delivery;
      if (d?.removed) {
        alert(
          `Import deleted, and its ${d.areas?.toLocaleString() ?? ''} work area(s) and roads removed from the map.` +
            (d.reactivated ? `\n“${d.reactivated}” is the active delivery again.` : '')
        );
      } else if (d?.reason) {
        alert(`Import deleted. ${d.reason}`);
      }
      onChanged();
      onClose();
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Delete failed');
    }
  };

  if (!job) return <div className="card">Loading…</div>;

  // Work areas alone are a valid import; the road layer is optional (see networkImport.js).
  // Either archive is enough — roads alone attach to the active version's existing areas.
  const canLoad = Boolean(job.files.boundary.name || job.files.network.name);
  const report = job.report;

  return (
    <div className="card cov-detail">
      <div className="cov-table-head" style={{ padding: 0, marginBottom: 16 }}>
        <div>
          <h3 className="cov-h3" style={{ margin: 0 }}>{job.label}</h3>
          <p className="cov-sub" style={{ margin: '2px 0 0' }}>
            Created {new Date(job.createdAt).toLocaleString()}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <StatusBadge job={job} />
          <button className="btn-ghost" onClick={onClose}>Close</button>
        </div>
      </div>

      {job.error && (
        <div className="cov-issue error" style={{ marginBottom: 14 }}>
          <strong>Import failed.</strong> {job.error}
        </div>
      )}

      {live && <ImportProgress job={job} />}

      <OriginalFiles files={downloads} />

      {/* ---- files ---- */}
      <div className="cov-split">
        {(['boundary', 'network'] as const).map((layer) => {
          const info = job.files[layer];
          const ref = layer === 'boundary' ? boundaryRef : networkRef;
          const active = uploading?.layer === layer;
          const droppable = canEdit && !live && job.status !== 'ready' && !uploading;
          return (
            <div
              key={layer}
              className={`cov-file${dragOver === layer ? ' over' : ''}`}
              {...dropTarget(
                (files) => {
                  const zips = zipsIn(files);
                  if (zips.length) upload(layer, layer === 'network' ? zips : zips[0]);
                  else alert('Drop the .zip archive: a shapefile has to be zipped with its sibling files.');
                },
                (o) => setDragOver(o ? layer : null),
                !droppable
              )}
            >
              <div className="cov-file-label">
                {layer === 'boundary'
                  ? 'Work areas (polygons)'
                  : 'Road network (lines)'}
              </div>
              {info.name ? (
                <div className="cov-file-have">
                  <div style={{ fontWeight: 600, wordBreak: 'break-all' }}>{info.name}</div>
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                    {mb(info.bytes)} · sha {info.sha256?.slice(0, 12)}
                  </div>
                </div>
              ) : (
                <div style={{ color: 'var(--muted)', fontSize: 13, padding: '8px 0' }}>No archive uploaded</div>
              )}
              {active && (
                <div className="cov-bar" style={{ margin: '8px 0' }}>
                  <div className="cov-bar-fill brand" style={{ width: `${uploading.percent}%` }} />
                </div>
              )}
              {canEdit && !live && job.status !== 'ready' && (
                <>
                  <input
                    ref={ref}
                    type="file"
                    multiple={layer === 'network'}
                    accept=".zip,application/zip"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const picked = [...(e.target.files || [])];
                      if (picked.length) upload(layer, layer === 'network' ? picked : picked[0]);
                      e.target.value = '';
                    }}
                  />
                  <button className="btn-ghost" disabled={Boolean(uploading)} onClick={() => ref.current?.click()}>
                    {active ? `Uploading ${uploading.percent}%` : info.name ? 'Replace .zip' : 'Choose .zip'}
                  </button>
                </>
              )}
            </div>
          );
        })}
      </div>

      {/* ---- roads with no polygons: zones drawn from them ---- */}
      {!job.files.boundary.name && job.files.network.name && (
        <DrawZonesControl job={job} canEdit={canEdit && !live && job.status !== 'ready'} onPatch={patch} />
      )}

      {/* ---- actions ---- */}
      {/* Loading starts by itself once both archives are in. Buttons here exist only for the
          cases where it could NOT just proceed: something blocked it, or it failed. */}
      {canEdit && !live && (
        <div className="cov-actions">
          {job.status === 'draft' && !canLoad && (
            <span className="cov-sub" style={{ margin: 0, alignSelf: 'center' }}>
              Choose the work areas and the road network, then start.
            </span>
          )}
          {job.status === 'draft' && canLoad && (
            <>
              <button className="btn" disabled={busy || Boolean(uploading)} onClick={() => act('/validate')}>
                Start import
              </button>
              <span className="cov-sub" style={{ margin: 0, alignSelf: 'center' }}>
                {job.files.boundary.name && job.files.network.name
                  ? 'Both archives are in.'
                  : job.files.boundary.name
                    ? 'Add the road network first if you have it: otherwise the areas load on their own.'
                    : job.drawZones
                      ? `Roads only: an outline is drawn round them and cut into zones of ${job.drawZones.minKm}–${job.drawZones.maxKm} km.`
                      : 'Roads only will be added to the current work areas. Add the work areas first for a new place.'}
              </span>
            </>
          )}
          {job.status === 'awaiting_approval' && (
            <>
              <button
                className="btn"
                disabled={busy || (report?.errors.length ?? 0) > 0}
                title={report?.errors.length ? 'Fix the blocking problems first' : undefined}
                onClick={() => act('/commit')}
              >
                Load anyway
              </button>
              <button className="btn-ghost" disabled={busy} onClick={() => act('/validate')}>
                Re-check
              </button>
            </>
          )}
          {job.status === 'failed' && (
            <button className="btn" disabled={!canLoad || busy} onClick={() => act('/validate')}>
              Retry
            </button>
          )}
          {job.status === 'ready' && (
            <span className="cov-sub" style={{ margin: 0, alignSelf: 'center' }}>
              Loaded and active. See the Progress and Map tabs.
            </span>
          )}
          <button className="btn-danger" onClick={remove}>Delete</button>
        </div>
      )}

      {report && (job.status === 'awaiting_approval' || report.errors.length > 0 || report.warnings.length > 0) && (
        <ReportView job={job} report={report} canEdit={canEdit && !live} onPatch={patch} />
      )}
    </div>
  );
}

/**
 * Roads that came without work-area polygons: draw the zones from the roads, and how big. Set
 * before the import runs (or while it waits for approval — changing it re-checks); once loaded,
 * says how the cut went. The size can be changed afterwards on the map: "Join zones back", then
 * "Split into zones" — it is the same cut.
 */
function DrawZonesControl({
  job,
  canEdit,
  onPatch,
}: {
  job: ImportJob;
  canEdit: boolean;
  onPatch: (body: Record<string, unknown>) => void;
}) {
  const [minKm, setMinKm] = useState(String(job.drawZones?.minKm ?? 250));
  const [maxKm, setMaxKm] = useState(String(job.drawZones?.maxKm ?? 300));
  const [absorb, setAbsorb] = useState(job.drawZones?.absorbRemainder !== false);
  const result = job.drawZonesResult;
  const send = (on: boolean, next = { minKm, maxKm, absorb }) => {
    if (!on) return onPatch({ drawZones: null });
    const a = Number(next.minKm);
    const b = Number(next.maxKm);
    if (!(a >= 5 && b >= 5)) return undefined;
    return onPatch({ drawZones: { minKm: a, maxKm: b, absorbRemainder: next.absorb } });
  };

  if (job.status === 'ready') {
    if (!job.drawZones || !result) return null;
    return 'error' in result ? (
      <div className="cov-issue warn" style={{ marginBottom: 14 }}>
        The roads were loaded as one area ({job.report?.drawn?.name || 'drawn from the roads'}). It could not be cut into
        zones: {result.error} Pick it on the map and use “Split into zones” to choose another size.
      </div>
    ) : (
      <div className="cov-issue ok" style={{ marginBottom: 14 }}>
        <strong>{result.zones} zones drawn from the roads</strong> · {Math.round(result.km).toLocaleString()} km of road at{' '}
        {job.drawZones.minKm}–{job.drawZones.maxKm} km each
        {result.unplacedKm > 0.05 ? `; ${result.unplacedKm.toFixed(1)} km on scraps too small for a zone stay outside` : ''}.
        To change the size: on the map pick a zone, “Join zones back”, then “Split into zones”.
      </div>
    );
  }

  return (
    <div className="newimp-draw" style={{ marginBottom: 14 }}>
      <label className="cov-toggle" style={{ margin: 0 }}>
        <input type="checkbox" disabled={!canEdit} checked={Boolean(job.drawZones)} onChange={(e) => send(e.target.checked)} />
        <span>
          <b>No work areas? Draw zones from the roads.</b> An outline is drawn round the roads and cut
          into zones of about this much road each. Unticked, the roads are added to the project’s
          current work areas.
        </span>
      </label>
      {job.drawZones && (
        <div className="newimp-draw-size">
          <span>Each zone</span>
          <input
            className="input"
            type="number"
            min={5}
            value={minKm}
            disabled={!canEdit}
            aria-label="Smallest zone, km"
            onChange={(e) => setMinKm(e.target.value)}
            onBlur={() => send(true)}
          />
          <span>to</span>
          <input
            className="input"
            type="number"
            min={5}
            value={maxKm}
            disabled={!canEdit}
            aria-label="Largest zone, km"
            onChange={(e) => setMaxKm(e.target.value)}
            onBlur={() => send(true)}
          />
          <span>km of road</span>
          <label className="newimp-draw-left">
            <input
              type="checkbox"
              checked={absorb}
              disabled={!canEdit}
              onChange={(e) => { setAbsorb(e.target.checked); send(true, { minKm, maxKm, absorb: e.target.checked }); }}
            />
            Share the leftover out (zones may run a little over)
          </label>
        </div>
      )}
      {job.report?.drawn && (
        <div className="cov-sub" style={{ margin: '8px 0 0 26px' }}>
          Outline drawn round {Math.round(job.report.drawn.km).toLocaleString()} km of road
          {job.report.network?.layers && job.report.network.layers.length > 1
            ? ` from ${job.report.network.layers.length} road files`
            : ''}
          , in {job.report.drawn.pieces} piece{job.report.drawn.pieces === 1 ? '' : 's'}.
        </div>
      )}
    </div>
  );
}

/* ================================================================= report */

/**
 * The preflight, deliberately short.
 *
 * An earlier version of this rendered everything the parser knew: coordinate-system tables, the
 * link-length distribution, priority bands, road-class and direction breakdowns, every .dbf column.
 * All of it true, none of it a decision. The operator is answering one question — is this the right
 * delivery, and can it be committed — so what stays is what changes that answer: anything blocking,
 * anything worth a second look, the four numbers that say how big the job is, a map to confirm the
 * areas are actually where they should be, and the two things that are genuinely editable.
 *
 * The distributions did not disappear; they moved to the Progress and Map tabs, where they describe
 * committed data rather than padding a decision screen.
 */
function ReportView({
  job,
  report,
  canEdit,
  onPatch,
}: {
  job: ImportJob;
  report: ImportReport;
  canEdit: boolean;
  onPatch: (body: Record<string, unknown>) => void;
}) {
  const [showColumns, setShowColumns] = useState(false);
  const [showChecks, setShowChecks] = useState(false);

  const hasNetwork = report.network !== null;

  const fieldsFor = useMemo(
    // report.network is null for an areas-only import. Reading .fields off it threw during render
    // and took the whole page down with it.
    () => ({ boundary: report.boundary.fields, network: report.network?.fields ?? [] }),
    [report]
  );

  const blocking = report.errors.length;
  const checks = report.warnings.length;

  return (
    <div style={{ marginTop: 22 }}>
      <div className="cov-table-head" style={{ padding: 0, marginBottom: 12 }}>
        <div>
          <h3 className="cov-h3" style={{ margin: 0 }}>Preflight</h3>
          <p className="cov-sub" style={{ margin: '2px 0 0' }}>
            {job.status === 'ready' ? 'Checked and loaded' : 'Nothing has been written yet'} ·{' '}
            {new Date(report.generatedAt).toLocaleString()}
          </p>
        </div>
      </div>

      {/* Blocking problems always show in full — they are the reason commit is disabled. */}
      {report.errors.map((issue) => (
        <div key={issue.code} className="cov-issue error">
          <strong>Blocking</strong> · {issue.message}
        </div>
      ))}

      {blocking === 0 && checks === 0 && (
        <div className="cov-issue ok"><strong>Clean</strong> · Nothing to flag. Ready to commit.</div>
      )}

      {/* Advisories collapse to one line. They are worth reading once, not worth four paragraphs
          between the operator and the commit button every time they open the job. */}
      {checks > 0 && (
        <div className="cov-issue warn">
          <button className="cov-disclosure" onClick={() => setShowChecks((v) => !v)}>
            {showChecks ? '▾' : '▸'} {checks} thing{checks === 1 ? '' : 's'} worth checking
            {!showChecks && blocking === 0 && ', none of them block the import'}
          </button>
          {showChecks && (
            <ul style={{ margin: '8px 0 0', paddingLeft: 18 }}>
              {report.warnings.map((issue) => (
                <li key={issue.code} style={{ marginBottom: 5 }}>{issue.message}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="stat-row" style={{ marginTop: 14 }}>
        <div className="stat"><div className="v">{report.totals.areas.toLocaleString()}</div><div className="k">Work areas</div></div>
        <div className="stat"><div className="v">{report.totals.links.toLocaleString()}</div><div className="k">Road links</div></div>
        <div className="stat"><div className="v">{km(report.totals.targetMeters)} km</div><div className="k">Target</div></div>
        <div className="stat"><div className="v">{report.boundary.byPriority.length}</div><div className="k">Priority bands</div></div>
      </div>

      {/* The check no table can do: are these areas in the right place at all. */}
      <p className="cov-sub" style={{ marginTop: 16 }}>
        Work areas as they will be imported, shaded by priority band. Road links appear on the Map
        tab once this is committed.
      </p>
      <CoverageMap importJobId={job._id} mode="priority" height={420} />

      <details
        className="cov-details"
        open={showColumns}
        onToggle={(e) => setShowColumns((e.target as HTMLDetailsElement).open)}
      >
        <summary>
          Column mapping
          <span className="cov-details-hint">
            {report.mapping.areaCode || 'codes from shape'} · {report.mapping.linkId || (hasNetwork ? 'ids from shape' : '-')} · {report.mapping.priority || 'no priority'}
          </span>
        </summary>
        <p className="cov-sub" style={{ marginTop: 10 }}>
          Detected from the .dbf headers. Override before committing: the next delivery will not
          necessarily use the same column names.
          {!hasNetwork && ' Road-network columns are hidden because no road archive was uploaded.'}
        </p>
        <div className="cov-mapping">
          {MAPPING_FIELDS.filter((f) => f.layer === 'boundary' || hasNetwork).map(({ key, label, layer, required }) => (
            <label key={key} className="field">
              <span>
                {label}
                {required && <b style={{ color: 'var(--red)' }}> *</b>}
                <em style={{ color: 'var(--muted)', fontStyle: 'normal', fontWeight: 400 }}> · {layer}</em>
              </span>
              <select
                className="input"
                disabled={!canEdit}
                value={job.mapping[key] || ''}
                onChange={(e) => onPatch({ mapping: { [key]: e.target.value || null } })}
              >
                <option value="">{key === 'areaCode' || key === 'linkId' ? 'None (made from each shape)' : 'None'}</option>
                {fieldsFor[layer].map((f) => (
                  <option key={f.name} value={f.name}>{f.name} ({f.type}{f.length})</option>
                ))}
              </select>
            </label>
          ))}
        </div>
      </details>

      {report.join.orphanLinks > 0 && (
        <label className="cov-toggle">
          <input
            type="checkbox"
            disabled={!canEdit}
            checked={job.includeOrphanLinks}
            onChange={(e) => onPatch({ includeOrphanLinks: e.target.checked })}
          />
          <span>
            Count the {report.join.orphanLinks.toLocaleString()} link(s) outside every work area
            ({km(report.join.orphanMeters)} km) toward the target. They are imported either way:
            this only decides whether they are part of the denominator.
          </span>
        </label>
      )}

      {/* Offered whenever area codes repeat: either the file is a merge of several layers (copies —
          keep the first), or each row is a PIECE of one area (HERE Admin4 — join them). Only the
          operator knows which; changing it re-checks the files. */}
      {(job.joinAreaParts || report.joinAreaParts || report.warnings.some((w) => w.code === 'DUPLICATE_AREA_CODE' || w.code === 'JOINED_AREA_PARTS')) && (
        <label className="cov-toggle">
          <input
            type="checkbox"
            disabled={!canEdit}
            // What the check actually did: the operator's choice, or the default for this kind of
            // file (on for HERE Admin layers) until they make one.
            checked={Boolean(report.joinAreaParts ?? job.joinAreaParts)}
            onChange={(e) => onPatch({ joinAreaParts: e.target.checked })}
          />
          <span>
            Rows that share an area code are <b>pieces of one area</b> (islands, slivers, split
            parts). Join them into one area. Leave off when the file is several layers merged
            together and the repeats are copies. Changing this re-checks the files.
          </span>
        </label>
      )}
      {/* A re-delivery brings back, whole, an area this project has already split into zones.
          Kept split by default — the zones are what drivers are assigned to. */}
      {(job.keepAreaSplits === false || (report.split?.length ?? 0) > 0) && (
        <label className="cov-toggle">
          <input
            type="checkbox"
            disabled={!canEdit}
            checked={job.keepAreaSplits !== false}
            onChange={(e) => onPatch({ keepAreaSplits: e.target.checked })}
          />
          <span>
            Keep areas that were <b>split into zones</b> earlier in this project split
            {report.split?.length
              ? ` (${report.split.map((s) => `${s.name}: ${s.zones.length} zones`).slice(0, 3).join(', ')})`
              : ''}
            . The zones keep their codes, so drivers and sign-offs stay attached. Untick to import
            those areas whole, as delivered. Changing this re-checks the files.
          </span>
        </label>
      )}
    </div>
  );
}

/* ================================================================= assignment */

/**
 * The areas table under the map, on its own so a click on the map does not redraw it.
 *
 * It used to render every row it was given (up to 3,000 areas) inside the page, so each click that
 * picked or added a polygon re-rendered thousands of rows as well as the map; building up a
 * selection of a few areas felt like the panel had hung. Memoised, and drawn 200 rows at a time.
 */
const TABLE_PAGE = 200;
const AreasTable = memo(function AreasTable({
  areas,
  driversByArea,
  onShow,
  onAssign,
}: {
  areas: CoverageArea[];
  driversByArea: Map<string, { id: string; name: string }[]>;
  onShow: (areaId: string) => void;
  onAssign: (areas: CoverageArea[]) => void;
}) {
  const [limit, setLimit] = useState(TABLE_PAGE);
  // A new search or filter starts from the top again.
  useEffect(() => setLimit(TABLE_PAGE), [areas]);
  const shown = areas.length > limit ? areas.slice(0, limit) : areas;
  return (
    <table>
      <thead>
        <tr>
          <th>Area</th>
          <th>Region</th>
          <th>Priority</th>
          <th>Links</th>
          <th>Target</th>
          <th>Assigned to</th>
          <th style={{ width: '18%' }}>Progress</th>
        </tr>
      </thead>
      <tbody>
        {shown.map((a) => (
          <tr
            key={a._id}
            className="cov-row-clickable"
            onClick={() => onShow(a._id)}
            title={`Show ${a.name} on the map`}
          >
            <td>
              <div style={{ fontWeight: 600 }}>
                {a.name}
                {a.completed && (
                  <span
                    className="badge green"
                    style={{ marginLeft: 6 }}
                    title={`Signed off${a.completedByName ? ` by ${a.completedByName}` : ''}${
                      a.completedAt ? ` on ${new Date(a.completedAt).toLocaleDateString()}` : ''
                    }`}
                  >
                    ✓ Completed
                  </span>
                )}
              </div>
              <div style={{ fontSize: 11, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>{a.areaCode}</div>
            </td>
            <td style={{ color: 'var(--muted)' }}>{a.parentName || '-'}</td>
            <td><span className="badge gray">P{a.priority}</span></td>
            <td>{a.targetLinks.toLocaleString()}</td>
            <td style={{ whiteSpace: 'nowrap' }}>{km(a.targetMeters)} km</td>
            <td onClick={(e) => e.stopPropagation()}>
              <button
                className="cov-assign-cell"
                onClick={() => onAssign([a])}
                title="Assign drivers to this area"
              >
                {(driversByArea.get(a._id) || []).length === 0 ? (
                  <span style={{ color: 'var(--muted)' }}>+ assign</span>
                ) : (
                  (driversByArea.get(a._id) || []).map((d) => (
                    <span key={d.id} className="badge gray" style={{ marginRight: 4 }}>{d.name}</span>
                  ))
                )}
              </button>
            </td>
            <td>
              <div className="cov-cell">
                <Bar value={a.coveredMeters} total={a.targetMeters} tone="green" />
                <span className="cov-pct">{pct(a.coveredMeters, a.targetMeters).toFixed(1)}%</span>
              </div>
            </td>
          </tr>
        ))}
        {areas.length === 0 && (
          <tr><td colSpan={7} style={{ textAlign: 'center', padding: '40px 24px', color: 'var(--muted)' }}>No areas match.</td></tr>
        )}
        {areas.length > shown.length && (
          <tr>
            <td colSpan={7} style={{ textAlign: 'center', padding: '14px 24px' }}>
              <button type="button" className="btn-ghost" onClick={() => setLimit((n) => n + TABLE_PAGE)}>
                Show {Math.min(TABLE_PAGE, areas.length - shown.length)} more
              </button>
              <span style={{ color: 'var(--muted)', fontSize: 12, marginLeft: 10 }}>
                {shown.length.toLocaleString()} of {areas.length.toLocaleString()} shown · search to find one quickly
              </span>
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
});

/**
 * Set which drivers are responsible for one work area.
 *
 * A multi-select rather than one-driver-per-area: a 1,400 km² rural SA2 is realistically shared
 * between crews, while a dense urban one is one person's morning. The backend treats the result as
 * a set — drivers removed here are released and kept as history, never deleted.
 */
function AssignDriversModal({
  version,
  scopeId,
  areas,
  driversByArea,
  onClose,
  onSaved,
}: {
  version: NetworkVersion;
  /** Project scope, so areas from any of its deliveries can be assigned in one call. */
  scopeId: string;
  /** One area from the table, or a whole cluster picked on the map. */
  areas: CoverageArea[];
  driversByArea: Map<string, { id: string; name: string }[]>;
  onClose: () => void;
  /** `note`: what the save left out (signed-off areas), for the page to show; null if nothing. */
  onSaved: (note: string | null) => void;
}) {
  /**
   * Pre-tick only drivers who hold EVERY selected area.
   *
   * Saving replaces the assignment on all of them, so anyone shown as ticked must really be on
   * all of them — pre-ticking someone who holds just one would silently spread them across the
   * whole selection the moment you pressed save.
   */
  const commonDrivers = useMemo(() => {
    if (!areas.length) return [];
    const lists = areas.map((a) => new Set((driversByArea.get(a._id) || []).map((d) => d.id)));
    return [...lists[0]].filter((id) => lists.every((set) => set.has(id)));
  }, [areas, driversByArea]);

  const [drivers, setDrivers] = useState<User[]>([]);
  // One area belongs to one driver, so this is a single choice, not a set. Kept as an array
  // because the endpoint takes driverIds — and because releasing is "nobody", i.e. empty.
  const [selected, setSelected] = useState<string[]>(commonDrivers.slice(0, 1));
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set by a refusal the server says this user may force past — only ever a completed area.
  const [canOverride, setCanOverride] = useState(false);
  /**
   * Several areas at once: signed-off ones are left out rather than failing the whole save (the
   * server's skipCompleted). Listed here first, so nothing is skipped without being said.
   */
  const multi = areas.length > 1;
  const completedOnes = useMemo(() => (multi ? areas.filter((a) => a.completed) : []), [areas, multi]);
  const allCompleted = multi && completedOnes.length === areas.length;

  useEffect(() => {
    const projectId =
      typeof version.projectId === 'object' ? version.projectId._id : version.projectId;
    // Scoped to the project this network belongs to. The backend enforces the same rule on save,
    // so another customer's crew cannot be assigned even by a crafted request.
    api
      .get<{ users: User[] }>(`/api/users?role=user&projectId=${projectId}`)
      .then((r) => setDrivers(r.users || []))
      .catch(() => setDrivers([]));
  }, [version.projectId]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = q ? drivers.filter((d) => d.name.toLowerCase().includes(q)) : drivers;
    // Selected first, so what you have already chosen never scrolls out of sight behind a filter.
    return [...rows].sort((a, b) => {
      const sa = selected.includes(a._id) ? 0 : 1;
      const sb = selected.includes(b._id) ? 0 : 1;
      return sa - sb || a.name.localeCompare(b.name);
    });
  }, [drivers, query, selected]);

  /** Picking a driver replaces whoever was picked; picking the same one again releases the area. */
  const toggle = (id: string) => setSelected((prev) => (prev[0] === id ? [] : [id]));

  const save = async (override = false) => {
    setBusy(true);
    setError(null);
    setCanOverride(false);
    try {
      // One request for the whole selection — see bulkAssign in network.controller.js.
      const r = await api.put<{ skipped?: { name: string }[] }>(`/api/network/versions/${scopeId}/assignments`, {
        areaIds: areas.map((a) => a._id),
        driverIds: selected,
        mode: 'set',
        ...(multi && !override ? { skipCompleted: true } : {}),
        ...(override ? { override: true } : {}),
      });
      const skipped = r?.skipped || [];
      onSaved(
        skipped.length
          ? `${skipped.length} signed-off area${skipped.length === 1 ? ' was' : 's were'} left as ${skipped.length === 1 ? 'it was' : 'they were'}: ${skipped
              .slice(0, 6)
              .map((b) => b.name)
              .join(', ')}${skipped.length > 6 ? ` +${skipped.length - 6} more` : ''}. Reopen an area first to hand it out again.`
          : null
      );
    } catch (e) {
      // A 409 is a rule, not a failure: the area is signed off, or it already has a driver. The
      // body says which, and whether this user is allowed to force past it.
      const body = (e as ApiError).body as
        | { blockers?: { reason: string }[]; canOverride?: boolean; hint?: string }
        | undefined;
      if (body?.blockers?.length) {
        setCanOverride(body.canOverride === true);
        setError(
          `${e instanceof Error ? e.message : 'Blocked'}${body.hint ? ` · ${body.hint}` : ''}`
        );
        return;
      }
      setError(e instanceof Error ? e.message : 'Failed to save');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={areas.length === 1 ? `Assign · ${areas[0].name}` : `Assign · ${areas.length} areas`}
      onClose={onClose}
    >
      <p className="cov-sub" style={{ marginTop: 0 }}>
        {areas.length === 1
          ? `${areas[0].areaCode} · P${areas[0].priority} · `
          : `${areas.map((a) => a.name).slice(0, 3).join(', ')}${areas.length > 3 ? ` +${areas.length - 3} more` : ''} · `}
        {km(areas.reduce((sum, a) => sum + a.targetMeters, 0))} km across{' '}
        {areas.reduce((sum, a) => sum + a.targetLinks, 0).toLocaleString()} links
      </p>
      {areas.some((a) => a.coveredMeters > 0) && (
        <div className="cov-issue warn" style={{ marginBottom: 10 }}>
          {km(areas.reduce((sum, a) => sum + a.coveredMeters, 0))} km here is already marked driven:
          coverage belongs to whoever drove a road first, so the driver will see those roads as done.
          To have {areas.length === 1 ? 'it' : 'an area'} driven again from zero, use
          {' '}<b>Clear driven data</b> on the area’s card first.
        </div>
      )}
      {completedOnes.length > 0 && (
        <div className="cov-issue warn" style={{ marginBottom: 10 }}>
          {allCompleted
            ? 'Every selected area is signed off (completed). Reopen one first to hand it out again.'
            : `${completedOnes.length} of these ${areas.length} areas ${completedOnes.length === 1 ? 'is' : 'are'} signed off and will be left as ${completedOnes.length === 1 ? 'it is' : 'they are'}: ${completedOnes
                .slice(0, 4)
                .map((a) => a.name)
                .join(', ')}${completedOnes.length > 4 ? ` +${completedOnes.length - 4} more` : ''}. The other ${areas.length - completedOnes.length} will be saved.`}
        </div>
      )}
      {areas.length > 1 && commonDrivers.length === 0 &&
        areas.some((a) => (driversByArea.get(a._id) || []).length > 0) && (
        <div className="cov-issue warn" style={{ marginBottom: 10 }}>
          These areas currently have different drivers. Saving replaces the assignment on all
          {' '}{areas.length} with whatever you pick here.
        </div>
      )}

      <input
        className="input"
        placeholder="Search drivers…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        style={{ marginBottom: 10 }}
      />

      <div className="cov-driver-list">
        {visible.map((d) => (
          <label key={d._id} className="cov-driver-row">
            <input
              type="radio"
              name="assign-driver"
              checked={selected.includes(d._id)}
              // onChange never fires for the already-checked radio, and clicking the current
              // choice again is how an area is released — so the clear lives on click.
              onChange={() => toggle(d._id)}
              onClick={() => { if (selected[0] === d._id) toggle(d._id); }}
            />
            <span>
              <span style={{ fontWeight: 600 }}>{d.name}</span>
              <span style={{ color: 'var(--muted)', fontSize: 12 }}> · {d.email}</span>
            </span>
          </label>
        ))}
        {visible.length === 0 && (
          <p style={{ color: 'var(--muted)', fontSize: 13, margin: 8 }}>
            {drivers.length === 0 ? 'No drivers on this project yet.' : 'No drivers match.'}
          </p>
        )}
      </div>

      {error && <div className="cov-issue error" style={{ marginTop: 10 }}>{error}</div>}

      <div className="modal-actions">
        <button className="btn-ghost" onClick={onClose}>Cancel</button>
        {canOverride && (
          <button className="btn-ghost" disabled={busy} onClick={() => save(true)}>
            Assign anyway
          </button>
        )}
        <button className="btn" disabled={busy || (allCompleted && selected.length > 0)} onClick={() => save()}>
          {busy ? 'Saving…' : selected.length === 0 ? (multi ? 'Release areas' : 'Release area') : multi ? `Assign ${areas.length - completedOnes.length} areas` : 'Assign driver'}
        </button>
      </div>
    </Modal>
  );
}

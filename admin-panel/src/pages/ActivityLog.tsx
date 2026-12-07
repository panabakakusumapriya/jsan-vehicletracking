import { Fragment, useEffect, useMemo, useState } from 'react';
import { PageIcon } from '../components/AppIcon';
import { api, downloadFile } from '../lib/api';
import { useAuth } from '../lib/auth';
import { isAdminRole, roleLabel, TAB_LABELS } from '../lib/types';
import type { TabKey } from '../lib/types';

/**
 * The activity log: every change anyone made in the panel (people, vehicles, mobiles, area
 * assignments, cleared driven data, deliveries, imports, projects, app versions...), every panel
 * sign-in and every export, with who did it and when. Written by the backend for every request
 * (middleware/auditTrail.js), so nothing depends on a page remembering to log.
 *
 * Admins see everyone. A manager or team lead given the Activity Log module sees their own actions
 * and those of people on their projects (filtered by the server).
 */

interface LogChange { field: string; from: unknown; to: unknown }
interface LogRow {
  _id: string;
  at: string;
  actorId?: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  actorRole?: string | null;
  action: string;
  category: string;
  summary: string;
  target?: { kind?: string | null; id?: string | null; name?: string | null };
  changes?: LogChange[];
  details?: unknown;
  method: string;
  path: string;
  status?: number | null;
  ok: boolean;
  error?: string | null;
  ip?: string | null;
}
interface LogResponse {
  rows: LogRow[];
  total: number;
  page: number;
  pageSize: number;
  actors: { id: string; name: string; email?: string; role?: string }[];
  categories: string[];
}

const RANGES = [
  { key: 'today', label: 'Today', days: 0 },
  { key: '7', label: 'Last 7 days', days: 7 },
  { key: '30', label: 'Last 30 days', days: 30 },
  { key: '90', label: 'Last 90 days', days: 90 },
  { key: 'all', label: 'All time', days: -1 },
  { key: 'custom', label: 'Custom', days: -2 },
] as const;
type RangeKey = typeof RANGES[number]['key'];

const CATEGORY_COLOR: Record<string, string> = {
  'People': 'blue',
  'Vehicles': 'green',
  'Mobiles': 'green',
  'Area assignment': 'violet',
  'Areas': 'violet',
  'Driven data': 'red',
  'Deliveries': 'amber',
  'Network imports': 'amber',
  'Projects': 'blue',
  'App updates': 'gray',
  'Markers': 'gray',
  'Hotels': 'gray',
  'Exports': 'gray',
  'Sign-in': 'gray',
};

const PAGE_SIZE = 50;

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const dayInput = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** The from/to instants (local days) for a range. */
function bounds(range: RangeKey, from: string, to: string): { from?: string; to?: string } {
  if (range === 'all') return {};
  if (range === 'custom') {
    const out: { from?: string; to?: string } = {};
    if (from) out.from = new Date(`${from}T00:00:00`).toISOString();
    if (to) {
      const end = new Date(`${to}T00:00:00`);
      end.setDate(end.getDate() + 1);
      out.to = end.toISOString();
    }
    return out;
  }
  const days = RANGES.find((r) => r.key === range)!.days;
  const start = startOfDay(new Date());
  start.setDate(start.getDate() - Math.max(days - 1, 0));
  return { from: start.toISOString() };
}

const FIELD_LABELS: Record<string, string> = {
  vehicleIds: 'Vehicles',
  mobileDeviceIds: 'Mobiles',
  projectIds: 'Projects',
  projectId: 'Project',
  driverIds: 'Drivers',
  driverId: 'Driver',
  managerId: 'Manager',
  teamLeadId: 'Team lead',
  assignedDriverId: 'Driver',
  currentDriverId: 'Driver',
  plateNumber: 'Plate number',
  imei: 'IMEI',
  isActive: 'Required version',
  active: 'Active',
  tripEndAfterMinutes: 'Trip ends after (minutes)',
};

function fieldLabel(field: string) {
  if (field.startsWith('module: ')) {
    const tab = field.slice(8) as TabKey;
    return `Module: ${TAB_LABELS[tab] || tab}`;
  }
  if (FIELD_LABELS[field]) return FIELD_LABELS[field];
  const words = field.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
function valueText(v: unknown): string {
  if (v === null || v === undefined || v === '') return '(empty)';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'string' && ISO_DATE.test(v)) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? v : d.toLocaleDateString(undefined, { dateStyle: 'medium' });
  }
  if (Array.isArray(v)) return v.length ? v.map(valueText).join(', ') : '(none)';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function when(iso: string) {
  const d = new Date(iso);
  return {
    date: d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }),
    time: d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }),
    full: d.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' }),
  };
}

/** The request copy, as label: value lines (lists and nested objects kept short). */
function detailLines(details: unknown): [string, string][] {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return [];
  const d = details as Record<string, unknown>;
  // Area assignment saves: list who got which area, who lost it.
  if (Array.isArray(d.assigned) || Array.isArray(d.released)) {
    const pairs = (list: unknown) =>
      Array.isArray(list) ? list.map((r) => `${(r as { area?: string }).area} → ${(r as { driver?: string }).driver}`).join('; ') : '';
    const out: [string, string][] = [];
    if (Array.isArray(d.assigned) && d.assigned.length) out.push(['Assigned', pairs(d.assigned)]);
    if (Array.isArray(d.released) && d.released.length) out.push(['Taken off', pairs(d.released)]);
    if (d.skipped) out.push(['Left as they were', `${d.skipped} signed-off areas`]);
    return out;
  }
  return Object.entries(d)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .slice(0, 30)
    .map(([k, v]) => [fieldLabel(k), valueText(v)]);
}

export function ActivityLog() {
  const { user } = useAuth();
  const wholeTeam = isAdminRole(user?.role);
  const [range, setRange] = useState<RangeKey>('7');
  const [customFrom, setCustomFrom] = useState(() => dayInput(new Date(Date.now() - 6 * 864e5)));
  const [customTo, setCustomTo] = useState(() => dayInput(new Date()));
  const [actorId, setActorId] = useState('');
  const [category, setCategory] = useState('');
  const [failedOnly, setFailedOnly] = useState(false);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState(''); // the search, once typing pauses
  const [page, setPage] = useState(1);
  const [data, setData] = useState<LogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 350);
    return () => clearTimeout(t);
  }, [search]);

  // A new filter starts again at the first page.
  useEffect(() => { setPage(1); }, [range, customFrom, customTo, actorId, category, failedOnly, query]);

  const params = useMemo(() => {
    const p = new URLSearchParams();
    const b = bounds(range, customFrom, customTo);
    if (b.from) p.set('from', b.from);
    if (b.to) p.set('to', b.to);
    if (actorId) p.set('actorId', actorId);
    if (category) p.set('category', category);
    if (failedOnly) p.set('result', 'failed');
    if (query) p.set('q', query);
    return p;
  }, [range, customFrom, customTo, actorId, category, failedOnly, query]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    const p = new URLSearchParams(params);
    p.set('page', String(page));
    p.set('limit', String(PAGE_SIZE));
    api.get<LogResponse>(`/api/audit-logs?${p.toString()}`)
      .then((r) => { if (alive) setData(r); })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : 'Could not load the activity log'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [params, page, tick]);

  const rows = data?.rows || [];
  const total = data?.total || 0;
  const firstShown = total ? (page - 1) * PAGE_SIZE + 1 : 0;
  const lastShown = Math.min(page * PAGE_SIZE, total);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const exportCsv = async () => {
    setExporting(true);
    try {
      await downloadFile(`/api/audit-logs/export.csv?${params.toString()}`, `activity-log-${dayInput(new Date())}.csv`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The export failed');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title"><PageIcon name="shield" />Activity log</h1>
          <p style={{ margin: '4px 0 0', color: 'var(--muted)', fontSize: 13 }}>
            {wholeTeam
              ? 'Every change made in the panel: who did it, what it was and when'
              : 'Changes made by you and the people on your projects: who did it, what it was and when'}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn-ghost" onClick={() => setTick((t) => t + 1)} disabled={loading}>Refresh</button>
          <button className="btn" onClick={exportCsv} disabled={exporting || !total}>
            {exporting ? 'Exporting…' : 'Export CSV'}
          </button>
        </div>
      </div>

      <div className="card act-filters">
        <div className="act-chips" role="group" aria-label="Date range">
          {RANGES.map((r) => (
            <button
              key={r.key}
              className={`act-chip${range === r.key ? ' on' : ''}`}
              onClick={() => setRange(r.key)}
            >
              {r.label}
            </button>
          ))}
        </div>
        {range === 'custom' && (
          <div className="act-dates">
            <input type="date" className="input" value={customFrom} max={customTo || undefined} onChange={(e) => setCustomFrom(e.target.value)} aria-label="From" />
            <span style={{ color: 'var(--muted)', fontSize: 12.5 }}>to</span>
            <input type="date" className="input" value={customTo} min={customFrom || undefined} onChange={(e) => setCustomTo(e.target.value)} aria-label="To" />
          </div>
        )}
        <div className="act-row-filters">
          <select className="input" value={actorId} onChange={(e) => setActorId(e.target.value)} aria-label="Who">
            <option value="">Everyone</option>
            {(data?.actors || []).map((a) => (
              <option key={a.id} value={a.id}>{a.name}{a.role ? ` (${roleLabel(a.role)})` : ''}</option>
            ))}
          </select>
          <select className="input" value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Type">
            <option value="">All types</option>
            {(data?.categories || []).map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <input
            className="input act-search"
            placeholder="Search: a driver, plate, area, delivery…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <label className="act-check">
            <input type="checkbox" checked={failedOnly} onChange={(e) => setFailedOnly(e.target.checked)} />
            Failed only
          </label>
        </div>
      </div>

      {error && <div className="error-text" style={{ marginBottom: 12 }}>{error}</div>}

      <div className="card" style={{ padding: 0, overflow: 'auto' }}>
        <table className="act-table">
          <thead>
            <tr>
              <th style={{ width: 150 }}>Date and time</th>
              <th style={{ width: 190 }}>Who</th>
              <th style={{ width: 140 }}>Type</th>
              <th>What happened</th>
              <th style={{ width: 90 }}>Result</th>
            </tr>
          </thead>
          <tbody>
            {loading && !rows.length && (
              <tr><td colSpan={5} className="act-empty">Loading the activity log…</td></tr>
            )}
            {!loading && !rows.length && (
              <tr>
                <td colSpan={5} className="act-empty">
                  Nothing recorded for this filter.
                  <br />
                  <span style={{ fontSize: 12 }}>The log starts from the day this feature went live: earlier actions were not recorded.</span>
                </td>
              </tr>
            )}
            {rows.map((r) => {
              const w = when(r.at);
              const isOpen = open === r._id;
              const lines = detailLines(r.details);
              const canOpen = Boolean(r.changes?.length || lines.length || r.error || r.path);
              return (
                <Fragment key={r._id}>
                  <tr
                    className={`act-tr${isOpen ? ' open' : ''}${r.ok ? '' : ' failed'}`}
                    onClick={() => canOpen && setOpen(isOpen ? null : r._id)}
                    style={{ cursor: canOpen ? 'pointer' : 'default' }}
                  >
                    <td title={w.full}>
                      <div style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{w.date}</div>
                      <div style={{ fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap' }}>{w.time}</div>
                    </td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{r.actorName || (r.actorEmail ? 'Unknown' : '-')}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        {r.actorRole ? roleLabel(r.actorRole) : r.actorEmail || ''}
                      </div>
                    </td>
                    <td>
                      <span className={`badge ${CATEGORY_COLOR[r.category] || 'gray'}`} style={{ fontSize: 11 }}>{r.category}</span>
                    </td>
                    <td>
                      <div className="act-summary">{r.summary}</div>
                      {r.changes && r.changes.length > 0 && !isOpen && (
                        <div className="act-hint">
                          {r.changes.slice(0, 4).map((c) => fieldLabel(c.field)).join(', ')}
                          {r.changes.length > 4 ? ` and ${r.changes.length - 4} more` : ''}
                        </div>
                      )}
                    </td>
                    <td>
                      {r.ok
                        ? <span className="badge green" style={{ fontSize: 11 }}>Done</span>
                        : <span className="badge red" style={{ fontSize: 11 }} title={r.error || undefined}>Failed</span>}
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="act-detail">
                      <td colSpan={5}>
                        {!r.ok && r.error && (
                          <div className="act-error">Refused: {r.error}{r.status ? ` (${r.status})` : ''}</div>
                        )}
                        {r.changes && r.changes.length > 0 && (
                          <table className="act-changes">
                            <thead>
                              <tr><th>Field</th><th>Before</th><th>After</th></tr>
                            </thead>
                            <tbody>
                              {r.changes.map((c, i) => (
                                <tr key={`${c.field}-${i}`}>
                                  <td style={{ fontWeight: 600 }}>{fieldLabel(c.field)}</td>
                                  <td className="act-from">{valueText(c.from)}</td>
                                  <td className="act-to">{valueText(c.to)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                        {lines.length > 0 && !(r.changes && r.changes.length) && (
                          <dl className="act-dl">
                            {lines.map(([k, v]) => (
                              <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>
                            ))}
                          </dl>
                        )}
                        <div className="act-meta">
                          {w.full}
                          {r.actorEmail ? ` · ${r.actorEmail}` : ''}
                          {r.target?.name ? ` · ${r.target.kind ? `${r.target.kind}: ` : ''}${r.target.name}` : ''}
                          {r.ip ? ` · IP ${r.ip}` : ''}
                          {` · ${r.method} ${r.path}`}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {total > 0 && (
        <div className="act-pager">
          <span>
            Showing {firstShown.toLocaleString()}-{lastShown.toLocaleString()} of {total.toLocaleString()}
          </span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button className="btn-ghost" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)}>← Newer</button>
            <span style={{ alignSelf: 'center', fontSize: 12.5, color: 'var(--muted)' }}>Page {page} of {pages}</span>
            <button className="btn-ghost" disabled={page >= pages || loading} onClick={() => setPage((p) => p + 1)}>Older →</button>
          </div>
        </div>
      )}
    </div>
  );
}

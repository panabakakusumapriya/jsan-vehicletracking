import { PageIcon } from '../components/AppIcon';
import { ProjectSelect, useDefaultProject, useProjectScope } from '../components/ProjectSelect';
import { useEffect, useRef, useState } from 'react';
import { Modal } from '../components/Modal';
import { api } from '../lib/api';
import type { Project, User, Vehicle } from '../lib/types';

const driverObj = (v: Vehicle['assignedDriverId']) => (v && typeof v === 'object' ? v : null);
const assigned = (v: Vehicle['assignedDriverId']) => (v && typeof v === 'object' ? v.name : '-');
const assignedId = (v: Vehicle['assignedDriverId']) => (v && typeof v === 'object' ? v._id : (v as string | null | undefined) ?? '');

export function Vehicles() {
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [drivers, setDrivers] = useState<User[]>([]);
  const [projectOptions, setProjectOptions] = useState<Project[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [editing, setEditing] = useState<Vehicle | null>(null);
  const [projectFilter, setProjectFilter] = useState('');
  const [countryFilter, setCountryFilter] = useState('');
  const projectScope = useProjectScope();
  useDefaultProject(projectScope, projectFilter, setProjectFilter);
  const [statusFilter, setStatusFilter] = useState<'' | 'active' | 'inactive'>('');
  /** A chip clicked as a filter: vehicles with a driver, or active ones without. */
  const [holderFilter, setHolderFilter] = useState<'' | 'held' | 'free'>('');
  /** Free text over plate, VID, model, driver and comments. */
  const [query, setQuery] = useState('');
  // A new filter starts the list from the top — the table scrolls inside its own card.
  const tableRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tableRef.current) tableRef.current.scrollTop = 0;
  }, [projectFilter, countryFilter, statusFilter, holderFilter, query]);

  const load = () => {
    Promise.all([
      api.get<{ vehicles: Vehicle[] }>('/api/vehicles'),
      api.get<{ users: User[] }>('/api/users?role=user'),
      api.get<{ projects: Project[] }>('/api/projects'),
    ]).then(([vr, ur, pr]) => {
      setVehicles(vr.vehicles);
      setDrivers(ur.users ?? []);
      setProjectOptions(pr.projects ?? []);
    });
  };
  useEffect(load, []);

  const remove = async (v: Vehicle) => {
    if (!confirm(`Delete vehicle ${v.plateNumber}?`)) return;
    await api.del(`/api/vehicles/${v._id}`);
    load();
  };

  // Derive project from assigned driver
  const vehicleProject = (v: Vehicle): string | null => {
    const d = driverObj(v.assignedDriverId);
    return d?.project || null;
  };

  const filteredByProject = projectFilter
    ? vehicles.filter(v => vehicleProject(v) === projectFilter)
    : vehicles;

  const countries = Array.from(new Set(
    filteredByProject.map(v => v.country).filter(Boolean)
  )).sort() as string[];

  // Project / country / search narrow what the chips count; the chips pick status and holder, so
  // each chip's number is what clicking it would show. Same pattern as the Drivers page.
  const q = query.trim().toLowerCase();
  const inScope = filteredByProject.filter(v => {
    if (countryFilter && v.country !== countryFilter) return false;
    if (q) {
      const hay = [v.plateNumber, v.vid, v.model, v.comments, driverObj(v.assignedDriverId)?.name]
        .filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const hasDriver = (v: Vehicle) => Boolean(driverObj(v.assignedDriverId));
  const filtered = inScope.filter(v => {
    if (statusFilter === 'active' && !v.active) return false;
    if (statusFilter === 'inactive' && v.active) return false;
    if (holderFilter === 'held' && !hasDriver(v)) return false;
    if (holderFilter === 'free' && hasDriver(v)) return false;
    return true;
  });
  const activeCount = inScope.filter(v => v.active).length;
  const inactiveCount = inScope.length - activeCount;
  // Driver chips count vehicles in service: an inactive vehicle with nobody on it is not news.
  const working = inScope.filter(v => v.active);
  const withDriver = working.filter(hasDriver).length;
  const unassigned = working.length - withDriver;
  const pickStatus = (v: 'active' | 'inactive') => {
    setHolderFilter('');
    setStatusFilter(cur => (cur === v && !holderFilter ? '' : v));
  };
  const pickHolder = (v: 'held' | 'free') => {
    const off = holderFilter === v;
    setHolderFilter(off ? '' : v);
    setStatusFilter(off ? '' : 'active');
  };
  const anyFilter = Boolean(projectFilter || countryFilter || statusFilter || holderFilter || q);
  const clearAll = () => {
    setProjectFilter(''); setCountryFilter(''); setStatusFilter(''); setHolderFilter(''); setQuery('');
  };

  return (
    <div className="list-page">
      {/* One slim row: the title, the numbers (each one a filter), search, filters, Add. */}
      <div className="dr-bar">
        <h1 className="dr-title"><PageIcon name="vehicle" />Vehicles</h1>

        <div className="dr-stats" role="group" aria-label="Vehicle counts. Click one to filter">
          <button type="button" className={`dr-stat${!statusFilter && !holderFilter ? ' on' : ''}`}
            onClick={() => { setStatusFilter(''); setHolderFilter(''); }} title="Every vehicle matching the filters">
            <b>{inScope.length}</b> Total
          </button>
          <button type="button" className={`dr-stat green${statusFilter === 'active' && !holderFilter ? ' on' : ''}`}
            onClick={() => pickStatus('active')} title="In service">
            <b>{activeCount}</b> Active
          </button>
          <button type="button" className={`dr-stat${statusFilter === 'inactive' ? ' on' : ''}`}
            onClick={() => pickStatus('inactive')} title="Out of service">
            <b>{inactiveCount}</b> Inactive
          </button>
          <span className="dr-sep" aria-hidden="true" />
          <button type="button" className={`dr-stat${holderFilter === 'held' ? ' on' : ''}`}
            onClick={() => pickHolder('held')} title="Active vehicles assigned to a driver">
            <b>{withDriver}</b> With driver
          </button>
          {(unassigned > 0 || holderFilter === 'free') && (
            <button type="button" className={`dr-stat amber${holderFilter === 'free' ? ' on' : ''}`}
              onClick={() => pickHolder('free')} title="Active vehicles nobody is assigned to">
              <b>{unassigned}</b> Unassigned
            </button>
          )}
        </div>

        <div className="dr-tools">
          <input
            className="input dr-search"
            type="search"
            placeholder="Search vehicles…"
            title="Plate, VID, model, driver or comments"
            aria-label="Search vehicles"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          <ProjectSelect scope={projectScope} className="input dr-filter" value={projectFilter}
            onChange={v => { setProjectFilter(v); setCountryFilter(''); }} options={projectOptions.map(p => ({ value: p.name, label: p.name }))} />
          <select className="input dr-filter" aria-label="Country" value={countryFilter} onChange={e => setCountryFilter(e.target.value)}>
            <option value="">All countries</option>
            {countries.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          {anyFilter && <button type="button" className="cov-link" onClick={clearAll}>Clear</button>}
          <button className="btn dr-add" onClick={() => setShowAdd(true)}>+ Add vehicle</button>
        </div>
      </div>

      <div ref={tableRef} className="card list-card">
        <table>
          <thead>
            <tr>
              <th>VID</th>
              <th>Licence Plate</th>
              <th>Model</th>
              <th>Country</th>
              <th>Assigned Driver</th>
              <th>Comments</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((v) => (
              <tr key={v._id}>
                <td style={{ fontVariantNumeric: 'tabular-nums', fontSize: 12 }}>{v.vid || '-'}</td>
                <td>{v.plateNumber}</td>
                <td>{v.model || '-'}</td>
                <td>{v.country || '-'}</td>
                <td>{assigned(v.assignedDriverId)}</td>
                <td>{v.comments || '-'}</td>
                <td>
                  <span className={`badge ${v.active ? 'green' : 'gray'}`}>{v.active ? 'active' : 'inactive'}</span>
                </td>
                <td style={{ display: 'flex', gap: 6, alignItems: 'center', whiteSpace: 'nowrap' }}>
                  <button className="btn-ghost" style={{ fontSize: 12, padding: '4px 10px' }} onClick={() => setEditing(v)}>Edit</button>
                  <button className="btn-danger" onClick={() => remove(v)}>
                    Delete
                  </button>
                </td>
              </tr>
            ))}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={8} className="muted" style={{ textAlign: 'center', padding: '40px 24px' }}>
                  {vehicles.length ? 'No vehicle matches these filters.' : 'No vehicles yet. Add one to get started.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {showAdd && (
        <AddVehicle
          drivers={drivers}
          onClose={() => setShowAdd(false)}
          onSaved={() => {
            setShowAdd(false);
            load();
          }}
        />
      )}
      {editing && (
        <EditVehicle
          vehicle={editing}
          drivers={drivers}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
    </div>
  );
}

function AddVehicle({ drivers, onClose, onSaved }: { drivers: User[]; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({ plateNumber: '', vid: '', model: '', country: '', assignedDriverId: '', comments: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    setError(null);
    setBusy(true);
    try {
      await api.post('/api/vehicles', {
        plateNumber: form.plateNumber,
        vid: form.vid || undefined,
        model: form.model || undefined,
        country: form.country || undefined,
        assignedDriverId: form.assignedDriverId || undefined,
        comments: form.comments || undefined,
      });
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create vehicle');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Add vehicle" onClose={onClose}>
      <div className="field">
        <label>Plate number</label>
        <input className="input" value={form.plateNumber} onChange={(e) => set('plateNumber', e.target.value)} />
      </div>
      <div className="field">
        <label>VID</label>
        <input className="input" value={form.vid} onChange={(e) => set('vid', e.target.value)} />
      </div>
      <div className="field">
        <label>Model (optional)</label>
        <input className="input" value={form.model} onChange={(e) => set('model', e.target.value)} />
      </div>
      <div className="field">
        <label>Country (optional)</label>
        <input className="input" value={form.country} onChange={(e) => set('country', e.target.value)} />
      </div>
      <div className="field">
        <label>Comments (optional)</label>
        <input className="input" value={form.comments} onChange={(e) => set('comments', e.target.value)} />
      </div>
      <div className="field">
        <label>Assign to driver (optional)</label>
        <select className="input" value={form.assignedDriverId} onChange={(e) => set('assignedDriverId', e.target.value)}>
          <option value="">Unassigned</option>
          {drivers.map(d => (
            <option key={d._id} value={d._id}>{d.name}{d.country ? ` (${d.country})` : ''}</option>
          ))}
        </select>
      </div>

      {error && <div className="error-text">{error}</div>}
      <div className="modal-actions">
        <button className="btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button className="btn" onClick={save} disabled={busy}>
          {busy ? 'Saving…' : 'Create vehicle'}
        </button>
      </div>
    </Modal>
  );
}

function EditVehicle({ vehicle, drivers, onClose, onSaved }: {
  vehicle: Vehicle; drivers: User[]; onClose: () => void; onSaved: () => void;
}) {
  const [form, setForm] = useState({
    plateNumber: vehicle.plateNumber,
    vid: vehicle.vid || '',
    model: vehicle.model || '',
    country: vehicle.country || '',
    active: vehicle.active,
    assignedDriverId: assignedId(vehicle.assignedDriverId),
    comments: vehicle.comments || '',
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    setError(null);
    setBusy(true);
    try {
      await api.patch(`/api/vehicles/${vehicle._id}`, {
        plateNumber: form.plateNumber,
        vid: form.vid || null,
        model: form.model || null,
        country: form.country || null,
        active: form.active,
        assignedDriverId: form.assignedDriverId || null,
        comments: form.comments || null,
      });
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update vehicle');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Edit · ${vehicle.plateNumber}`} onClose={onClose}>
      <div className="field">
        <label>Plate number</label>
        <input className="input" value={form.plateNumber} onChange={(e) => set('plateNumber', e.target.value)} />
      </div>
      <div className="field">
        <label>VID</label>
        <input className="input" value={form.vid} onChange={(e) => set('vid', e.target.value)} />
      </div>
      <div className="field">
        <label>Model</label>
        <input className="input" value={form.model} onChange={(e) => set('model', e.target.value)} />
      </div>
      <div className="field">
        <label>Country</label>
        <input className="input" value={form.country} onChange={(e) => set('country', e.target.value)} />
      </div>
      <div className="field">
        <label>Assigned driver</label>
        <select className="input" value={form.assignedDriverId} onChange={(e) => set('assignedDriverId', e.target.value)}>
          <option value="">Unassigned</option>
          {drivers.map(d => (
            <option key={d._id} value={d._id}>{d.name}{d.country ? ` (${d.country})` : ''}</option>
          ))}
        </select>
      </div>
      <div className="field">
        <label>Comments</label>
        <input className="input" value={form.comments} onChange={(e) => set('comments', e.target.value)} />
      </div>
      <div className="field">
        <label>Status</label>
        <select className="input" value={form.active ? 'active' : 'inactive'} onChange={(e) => setForm(f => ({ ...f, active: e.target.value === 'active' }))}>
          <option value="active">Active</option>
          <option value="inactive">Inactive</option>
        </select>
      </div>

      {error && <div className="error-text">{error}</div>}
      <div className="modal-actions">
        <button className="btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button className="btn" onClick={save} disabled={busy}>
          {busy ? 'Saving…' : 'Save changes'}
        </button>
      </div>
    </Modal>
  );
}

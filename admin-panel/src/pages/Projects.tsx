import { PageIcon } from '../components/AppIcon';
import { useEffect, useState } from 'react';
import { Modal } from '../components/Modal';
import { api } from '../lib/api';
import type { Project } from '../lib/types';

/**
 * Projects — the tenancy boundary managers, team leads and drivers operate inside.
 *
 * A manager/team lead can only ever create drivers inside their OWN project (enforced on the
 * backend, not just here), so this list is what actually shapes who can see and manage whom —
 * see docs/asset-custody-design.md's sibling note in user.controller.js for the enforcement.
 */
export function Projects() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [editing, setEditing] = useState<Project | null>(null);

  const load = () => {
    api.get<{ projects: Project[] }>('/api/projects?all=true').then((r) => setProjects(r.projects));
  };
  useEffect(load, []);

  const remove = async (p: Project) => {
    if (!confirm(`Delete project "${p.name}"? This only works if nobody is assigned to it.`)) return;
    try {
      await api.del(`/api/projects/${p._id}`);
      load();
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to delete project');
    }
  };

  const active = projects.filter((p) => p.active).length;

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title"><PageIcon name="folder" />Projects</h1>
          <p style={{ margin: '4px 0 0', color: 'var(--muted)', fontSize: 13 }}>
            Every manager, team lead and driver belongs to one of these. A project's coverage scope
            decides which history its UKM is measured against.
          </p>
        </div>
        <button className="btn" onClick={() => setShowAdd(true)}>+ Add project</button>
      </div>

      <div className="stat-row">
        <div className="stat"><div className="v">{projects.length}</div><div className="k">Total</div></div>
        <div className="stat"><div className="v">{active}</div><div className="k">Active</div></div>
        <div className="stat"><div className="v">{projects.length - active}</div><div className="k">Inactive</div></div>
      </div>

      <div className="card" style={{ padding: 0 }}>
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Code</th>
              <th>Country</th>
              <th title="Projects sharing a coverage scope deduplicate UKM against each other">Coverage scope</th>
              <th title="How trips start and end on the driver's phone">Trips</th>
              <th title="How long a vehicle must sit still before its trip is ended">Stop after</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {projects.map((p) => (
              <tr key={p._id}>
                <td style={{ fontWeight: 600 }}>{p.name}</td>
                <td style={{ fontVariantNumeric: 'tabular-nums', fontSize: 12 }}>{p.code || '-'}</td>
                <td>{p.country || '-'}</td>
                <td style={{ fontSize: 12 }}>
                  {p.coverageScopeId
                    ? <span style={{ fontVariantNumeric: 'tabular-nums' }}>{p.coverageScopeId}</span>
                    : <span style={{ color: 'var(--muted)' }} title="Shares the fleet-wide default scope: deduplicates against every other project">shared default</span>}
                  {p.coverageCycleId && (
                    <span style={{ color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}> · {p.coverageCycleId}</span>
                  )}
                </td>
                <td style={{ fontSize: 12 }}>
                  {p.tripMode === 'manual'
                    ? <span className="badge" title="Drivers press Start trip / Stop trip; walking is recorded too">Manual start/stop</span>
                    : <span style={{ color: 'var(--muted)' }} title="Trips start and end by themselves when the vehicle moves">Automatic</span>}
                </td>
                <td style={{ fontSize: 12 }}>
                  {p.tripMode === 'manual'
                    ? <span style={{ color: 'var(--muted)' }} title="Manual trips end only when the driver presses Stop trip">-</span>
                    : typeof p.tripEndAfterMinutes === 'number'
                      ? <span>{p.tripEndAfterMinutes} min</span>
                      : <span style={{ color: 'var(--muted)' }} title="Uses the app default">10 min · default</span>}
                </td>
                <td><span className={`badge ${p.active ? 'green' : 'gray'}`}>{p.active ? 'Active' : 'Inactive'}</span></td>
                <td style={{ display: 'flex', gap: 6, alignItems: 'center', whiteSpace: 'nowrap' }}>
                  <button className="btn-ghost" style={{ fontSize: 12, padding: '4px 10px' }} onClick={() => setEditing(p)}>Edit</button>
                  <button className="btn-danger" onClick={() => remove(p)}>Delete</button>
                </td>
              </tr>
            ))}
            {projects.length === 0 && (
              <tr><td colSpan={8} style={{ textAlign: 'center', padding: '40px 24px', color: 'var(--muted)' }}>No projects yet. Add one to get started.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {showAdd && <ProjectForm onClose={() => setShowAdd(false)} onSaved={() => { setShowAdd(false); load(); }} />}
      {editing && <ProjectForm project={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </div>
  );
}

function ProjectForm({ project, onClose, onSaved }: { project?: Project; onClose: () => void; onSaved: () => void }) {
  const ALL_MODULES = [
    { key: 'dashboard', label: 'Dashboard' },
    { key: 'map', label: 'My Map' },
  ];

  const [form, setForm] = useState({
    name: project?.name || '',
    code: project?.code || '',
    country: project?.country || '',
    coverageScopeId: project?.coverageScopeId || '',
    coverageCycleId: project?.coverageCycleId || '',
    active: project?.active ?? true,
    enabledModules: Array.isArray(project?.enabledModules) ? project.enabledModules : ['dashboard', 'map'],
    // Undefined means a project that predates the setting — those keep their sign-out button.
    showLogout: project?.showLogout !== false,
    // Kept as a string so the box can be genuinely EMPTY, which is how an admin says "use the
    // app default" — a number state would have to pick some sentinel and 0 means "end the trip
    // the instant it stops".
    tripEndAfterMinutes:
      typeof project?.tripEndAfterMinutes === 'number' ? String(project.tripEndAfterMinutes) : '',
    // Absent on a project that predates the setting, and absent is automatic.
    tripMode: project?.tripMode === 'manual' ? 'manual' : 'auto',
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    if (!form.name.trim()) { setError('Project name is required'); return; }
    const stopRaw = form.tripEndAfterMinutes.trim();
    const stopMinutes = stopRaw === '' ? null : Number(stopRaw);
    if (stopMinutes !== null && (!Number.isFinite(stopMinutes) || stopMinutes < 2 || stopMinutes > 30)) {
      setError('Stop timeout must be between 2 and 30 minutes, or empty to use the default');
      return;
    }
    setError(null); setBusy(true);
    try {
      const body = {
        name: form.name.trim(),
        code: form.code || null,
        country: form.country || null,
        coverageScopeId: form.coverageScopeId.trim() || null,
        coverageCycleId: form.coverageCycleId.trim() || null,
        active: form.active,
        enabledModules: form.enabledModules,
        showLogout: form.showLogout,
        tripEndAfterMinutes: stopMinutes,
        tripMode: form.tripMode,
      };
      if (project) await api.patch(`/api/projects/${project._id}`, body);
      else await api.post('/api/projects', body);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save project');
    } finally { setBusy(false); }
  };

  return (
    <Modal title={project ? `Edit · ${project.name}` : 'Add project'} onClose={onClose}>
      <div className="field">
        <label>Project name *</label>
        <input className="input" value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="e.g. PRJ-007-CT-SV-AU-Google" />
      </div>
      <div className="field">
        <label>Code (optional)</label>
        <input className="input" value={form.code} onChange={(e) => set('code', e.target.value)} />
      </div>
      <div className="field">
        <label>Country (optional)</label>
        <input className="input" value={form.country} onChange={(e) => set('country', e.target.value)} />
      </div>
      <div className="field">
        <label>Coverage scope (optional)</label>
        <input className="input" value={form.coverageScopeId}
          onChange={(e) => set('coverageScopeId', e.target.value)}
          placeholder="leave empty to share the fleet-wide default" />
        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4, lineHeight: 1.5 }}>
          Projects that share a scope share one coverage history: a road first driven under another
          project in the same scope earns <b>no</b> UKM here. Leave this empty unless this project's
          coverage must be counted <b>separately</b>: a different customer, or a deliberately
          repeated capture. Giving a project its own scope creates duplicate billable road by
          definition, and only affects trips recorded from now on.
        </div>
      </div>
      <div className="field">
        <label>Coverage cycle (optional)</label>
        <input className="input" value={form.coverageCycleId}
          onChange={(e) => set('coverageCycleId', e.target.value)}
          placeholder="e.g. 2027-refresh" />
        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4, lineHeight: 1.5 }}>
          Starts uniqueness again from scratch inside the scope, without touching the previous
          cycle's numbers. Use for a re-capture campaign where the same streets must be paid for
          again.
        </div>
      </div>
      <div className="field">
        <label>Mobile App Permissions</label>
        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 8, lineHeight: 1.5 }}>
          Select which tabs are visible in the mobile app for drivers in this project.
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {ALL_MODULES.map(m => (
            <label key={m.key} style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13 }}>
              <input
                type="checkbox"
                checked={form.enabledModules.includes(m.key)}
                onChange={e => {
                  setForm(f => ({
                    ...f,
                    enabledModules: e.target.checked
                      ? [...f.enabledModules, m.key]
                      : f.enabledModules.filter(k => k !== m.key),
                  }));
                }}
              />
              {m.label}
            </label>
          ))}
        </div>

        <div style={{ fontSize: 11.5, color: 'var(--muted)', margin: '12px 0 8px', lineHeight: 1.5 }}>
          Sign-out is shown on the Dashboard tab. Turning it off keeps a driver signed in on a
          handset that stays with the vehicle: they cannot end the session themselves, so
          tracking is not left switched off between shifts. An admin can still deactivate the
          user, which signs them out on their next request.
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13 }}>
          <input
            type="checkbox"
            checked={form.showLogout}
            onChange={(e) => setForm((f) => ({ ...f, showLogout: e.target.checked }))}
          />
          Sign out button
        </label>
      </div>

      <div className="field">
        <label>Trip recording</label>
        <select className="input" value={form.tripMode} onChange={(e) => set('tripMode', e.target.value)}>
          <option value="auto">Automatic: trips start and stop by themselves (vehicles)</option>
          <option value="manual">Manual: the driver presses Start trip and Stop trip (on foot or in a vehicle)</option>
        </select>
        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4, lineHeight: 1.5 }}>
          {form.tripMode === 'manual' ? (
            <>
              The app shows a <b>Start trip</b> button. Everything from Start to <b>Stop trip</b> is
              recorded, <b>walking included</b>. Use this for crews who collect on foot. Nothing
              is recorded until the driver presses Start, and a trip only ends when they press
              Stop (or sign out), so the stop timeout below does not apply. Needs app version
              1.0.28 or later; older apps keep recording automatically.
            </>
          ) : (
            <>
              The app records a trip on its own when the vehicle moves, and ends it after the stop
              timeout below. Walking is never recorded as a trip.
            </>
          )}
          {' '}Changes reach handsets within about two minutes.
        </div>
      </div>

      <div className="field">
        <label>Stop timeout (optional)</label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input
            className="input"
            type="number"
            min={2}
            max={30}
            step={1}
            style={{ width: 110 }}
            value={form.tripEndAfterMinutes}
            onChange={(e) => set('tripEndAfterMinutes', e.target.value)}
            placeholder="10"
          />
          <span style={{ fontSize: 13, color: 'var(--muted)' }}>minutes</span>
        </div>
        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4, lineHeight: 1.5 }}>
          How long a vehicle must sit still before its trip is ended and the driver goes idle.
          Leave empty for the app default of <b>10 minutes</b>, which is sized to survive traffic
          signals. Set <b>3</b> for a project whose crews park at each site and want the trip
          closed promptly, but note that any genuine halt longer than this splits one drive into
          two trips. Changes reach handsets within about two minutes; no app update needed.
        </div>
      </div>

      {project && (
        <div className="field">
          <label>Status</label>
          <select className="input" value={form.active ? 'active' : 'inactive'} onChange={(e) => setForm((f) => ({ ...f, active: e.target.value === 'active' }))}>
            <option value="active">Active: selectable when creating users</option>
            <option value="inactive">Inactive: hidden from new assignments</option>
          </select>
        </div>
      )}

      {error && <div className="error-text">{error}</div>}
      <div className="modal-actions">
        <button className="btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn" onClick={save} disabled={busy}>{busy ? 'Saving…' : project ? 'Save changes' : 'Create project'}</button>
      </div>
    </Modal>
  );
}

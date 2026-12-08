import { useEffect, useMemo, useState } from 'react';
import { Modal } from './Modal';
import { api } from '../lib/api';
import type { AreaCoverageDetail } from '../lib/types';

/** What POST …/areas/:id/clear-coverage answers. */
export interface ClearCoverageResult {
  clearedLinks: number;
  clearedMeters: number;
  tripsAffected: number;
  tripsPending: number;
  /** One-day clear only: the day, and roads still driven because another day drove them too. */
  date?: string;
  recreditedLinks?: number;
  recreditedMeters?: number;
}

/** GET …/areas/:id/driven-days: the days that added driven road here, per driver. */
interface DrivenDay {
  date: string;
  meters: number;
  links: number;
  byDriver: { driverId: string | null; name: string; meters: number; links: number }[];
}
interface DrivenDays {
  timezone: string;
  today: string;
  yesterday: string;
  days: DrivenDay[];
}

const dayLabel = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/**
 * "Are you sure?" for wiping an area's driven data: everything, one driver's, or ONE DAY of it
 * ("Robert's driving on 6 December only").
 *
 * Coverage is fleet-wide and first-cover-wins: hand an area to a driver a second time — a trial
 * run, a re-drive — and their phone opens it already blue wherever anyone drove before. This puts
 * the area back to zero, or removes just one driver's claims while keeping the rest. A one-day clear
 * removes what that day's driving added; a road also driven on another day stays driven, credited
 * to that day (backend services/coverageReset.js).
 *
 * It destroys recorded progress, and it is not reversible: the server also refuses to count the
 * cleared driving again, so re-running attribution will not bring it back. Hence a dialog that says
 * exactly what goes and what stays, and a box that has to be ticked before the button works — a
 * single mis-click on the area card must not be enough.
 */
export function ClearCoverageModal({
  scopeId,
  detail,
  onClose,
  onDone,
}: {
  scopeId: string;
  detail: AreaCoverageDetail;
  onClose: () => void;
  onDone: (result: ClearCoverageResult) => void;
}) {
  const [sure, setSure] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedDriver, setSelectedDriver] = useState<string | null>(null);
  const [mode, setMode] = useState<'all' | 'day'>('all');
  const [date, setDate] = useState('');
  const [days, setDays] = useState<DrivenDays | null>(null);
  const [daysError, setDaysError] = useState<string | null>(null);
  const [done, setDone] = useState<ClearCoverageResult | null>(null);

  const { area } = detail;
  const base = `/api/network/versions/${scopeId}/areas/${area._id}`;
  const km = (m: number) => (m / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 });

  // The days list, when "One day only" is first chosen.
  useEffect(() => {
    if (mode !== 'day' || days) return;
    api.get<DrivenDays>(`${base}/driven-days`)
      .then((d) => {
        setDays(d);
        // Start on the newest day that has driving, else yesterday.
        setDate((cur) => cur || (d.days[0] ? d.days[0].date : d.yesterday));
      })
      .catch((e) => setDaysError(e instanceof Error ? e.message : 'Could not load the days'));
  }, [mode, days, base]);

  const theDay = useMemo(() => (days && date ? days.days.find((d) => d.date === date) || null : null), [days, date]);

  // Who can be chosen: everyone with driving in the area, or (one day) everyone who added road that day.
  const drivers = mode === 'day'
    ? (theDay ? theDay.byDriver.filter((d) => d.links > 0) : [])
    : detail.byDriver.filter((d) => d.links > 0);
  const total = mode === 'day'
    ? { meters: theDay ? theDay.meters : 0, links: theDay ? theDay.links : 0 }
    : { meters: detail.coveredMeters, links: detail.coveredLinks };

  const targetName = selectedDriver
    ? drivers.find((d) => d.driverId === selectedDriver)?.name || 'selected driver'
    : null;
  const nothingThatDay = mode === 'day' && !!date && !!days && !theDay;
  const canClear = sure && !busy && (mode === 'all' || (!!date && !!theDay));

  const pickMode = (m: 'all' | 'day') => { setMode(m); setSelectedDriver(null); setSure(false); };
  const pickDate = (d: string) => { setDate(d); setSelectedDriver(null); setSure(false); };

  const clear = async () => {
    if (!canClear) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.post<ClearCoverageResult>(`${base}/clear-coverage`, {
        confirm: true,
        note: note.trim() || undefined,
        driverId: selectedDriver || undefined,
        date: mode === 'day' ? date : undefined,
      });
      if (mode === 'day') {
        // Say what happened before closing: some roads may have stayed driven, by other days.
        setDone(result);
        setBusy(false);
      } else {
        onDone(result);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The driven data could not be cleared');
      setBusy(false);
    }
  };

  if (done) {
    const gone = done.clearedLinks - (done.recreditedLinks || 0);
    return (
      <Modal title="Driven data cleared" onClose={() => onDone(done)}>
        <p className="cov-sub" style={{ marginTop: 0 }}>
          {targetName ? <><b style={{ color: 'var(--text)' }}>{targetName}</b>'s driving</> : 'All driving'} on{' '}
          <b style={{ color: 'var(--text)' }}>{dayLabel(done.date || date)}</b> in <b style={{ color: 'var(--text)' }}>{area.name}</b> no longer counts.
        </p>
        <ul className="clear-list">
          <li><b>{gone.toLocaleString()}</b> road{gone === 1 ? '' : 's'} went back to "to drive".</li>
          {(done.recreditedLinks || 0) > 0 && (
            <li>
              <b>{(done.recreditedLinks || 0).toLocaleString()}</b> road{done.recreditedLinks === 1 ? '' : 's'} ({km(done.recreditedMeters || 0)} km)
              {' '}stay driven: they were driven on another day too, and that day now has the credit.
            </li>
          )}
          {done.tripsPending > 0 && <li>{done.tripsPending} more trips are being re-checked in the background; the map settles in a few minutes.</li>}
        </ul>
        <div className="modal-actions">
          <button className="btn" onClick={() => onDone(done)}>Done</button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="Clear driven data?" onClose={busy ? () => {} : onClose}>
      <p className="cov-sub" style={{ marginTop: 0 }}>
        <b style={{ color: 'var(--text)' }}>{area.name}</b> has{' '}
        <b style={{ color: 'var(--text)' }}>{km(detail.coveredMeters)} km driven</b> across{' '}
        {detail.coveredLinks.toLocaleString()} roads ({detail.pct.toFixed(1)}% of the area).
      </p>

      <div className="clear-mode" role="radiogroup" aria-label="What to clear">
        <button type="button" role="radio" aria-checked={mode === 'all'} className={mode === 'all' ? 'on' : ''} disabled={busy} onClick={() => pickMode('all')}>
          Everything up to now
        </button>
        <button type="button" role="radio" aria-checked={mode === 'day'} className={mode === 'day' ? 'on' : ''} disabled={busy} onClick={() => pickMode('day')}>
          One day only
        </button>
      </div>

      {mode === 'day' && (
        <div className="clear-day">
          {daysError && <div className="cov-issue error">{daysError}</div>}
          {!days && !daysError && <div className="cov-sub">Loading the days…</div>}
          {days && (
            <>
              <div className="clear-day-pick">
                <input
                  type="date"
                  className="input"
                  value={date}
                  max={days.today}
                  disabled={busy}
                  onChange={(e) => pickDate(e.target.value)}
                  aria-label="Day to clear"
                />
                <button type="button" className={`clear-day-chip${date === days.yesterday ? ' on' : ''}`} disabled={busy} onClick={() => pickDate(days.yesterday)}>Yesterday</button>
                <button type="button" className={`clear-day-chip${date === days.today ? ' on' : ''}`} disabled={busy} onClick={() => pickDate(days.today)}>Today</button>
              </div>
              <div className="clear-day-tz">Days in the area's own time ({days.timezone.replace(/_/g, ' ')}).</div>
              {days.days.length > 0 ? (
                <div className="clear-day-list">
                  <span>Days that added driven road here:</span>
                  {days.days.slice(0, 14).map((d) => (
                    <button
                      key={d.date}
                      type="button"
                      className={`clear-day-chip${d.date === date ? ' on' : ''}`}
                      disabled={busy}
                      onClick={() => pickDate(d.date)}
                      title={d.byDriver.map((x) => `${x.name}: ${km(x.meters)} km`).join('\n')}
                    >
                      {dayLabel(d.date).replace(/ \d{4}$/, '')} · {km(d.meters)} km
                    </button>
                  ))}
                </div>
              ) : (
                <div className="cov-sub">No driving has been recorded in this area yet.</div>
              )}
              {nothingThatDay && (
                <div className="cov-issue warn" style={{ marginTop: 10 }}>
                  No new road was driven here on <b>{dayLabel(date)}</b>, so there is nothing to clear for that day.
                </div>
              )}
              {theDay && (
                <p className="cov-sub" style={{ margin: '10px 0 0' }}>
                  On <b style={{ color: 'var(--text)' }}>{dayLabel(date)}</b>: <b style={{ color: 'var(--text)' }}>{km(theDay.meters)} km</b> of new road,{' '}
                  {theDay.links.toLocaleString()} roads.
                </p>
              )}
            </>
          )}
        </div>
      )}

      {drivers.length > 0 && (
        <div className="clear-drivers" style={{ marginTop: 12 }}>
          <label className={`clear-driver-row${selectedDriver === null ? ' active' : ''}`}>
            <input
              type="radio"
              name="clear-target"
              checked={selectedDriver === null}
              disabled={busy}
              onChange={() => { setSelectedDriver(null); setSure(false); }}
            />
            <span className="name">{mode === 'day' ? 'All drivers that day' : 'All drivers'}</span>
            <span className="what">{km(total.meters)} km · {total.links.toLocaleString()} roads</span>
          </label>
          {drivers.map((d) => (
            <label key={d.driverId || 'none'} className={`clear-driver-row${selectedDriver === d.driverId ? ' active' : ''}`}>
              <input
                type="radio"
                name="clear-target"
                checked={selectedDriver === d.driverId}
                disabled={busy}
                onChange={() => { setSelectedDriver(d.driverId); setSure(false); }}
              />
              <span className="name">{d.name}</span>
              <span className="what">{km(d.meters)} km · {d.links.toLocaleString()} roads</span>
            </label>
          ))}
        </div>
      )}

      {!(mode === 'day' && !theDay) && (
        <div className="cov-issue warn" style={{ marginTop: 14 }}>
          {mode === 'day' ? (
            <>
              Clearing removes {selectedDriver ? <><b>{targetName}</b>'s</> : <b>all drivers'</b>} driving on <b>{dayLabel(date)}</b> in this area only:
              <ul className="clear-list">
                <li>roads that day was first to drive go back to "to drive", here and on the phones;</li>
                <li>a road also driven on another day stays driven, credited to that day instead;</li>
                <li>that day's driving here will <b>not</b> count again. Other days and other drivers are not affected.</li>
              </ul>
            </>
          ) : selectedDriver ? (
            <>
              Clearing removes <b>{targetName}</b>'s driven data only. Their roads go back to "to drive":
              <ul className="clear-list">
                <li>their credit for these roads is removed from their trips;</li>
                <li>other drivers' coverage in this area is <b>not</b> affected;</li>
                <li>their driving before now will <b>not</b> count again for these roads.</li>
              </ul>
            </>
          ) : (
            <>
              Clearing puts the whole area back to <b>0%: every road "to drive"</b>:
              <ul className="clear-list">
                <li>on this map and on the driver's phone (within a few minutes);</li>
                <li>the credit those drivers had for these roads is removed from their trips;</li>
                <li>anything driven before now will <b>not</b> count again: the area has to be driven afresh.</li>
              </ul>
            </>
          )}
          Trips, routes and GPS history are kept. Other areas are not affected.
        </div>
      )}

      <div className="field" style={{ marginTop: 14, marginBottom: 0 }}>
        <label htmlFor="clear-note">Reason (optional)</label>
        <input
          id="clear-note"
          className="input"
          placeholder={mode === 'day' ? 'e.g. GPS drift, drove the wrong area' : 'e.g. test run, handing over to a new driver'}
          value={note}
          maxLength={200}
          disabled={busy}
          onChange={(e) => setNote(e.target.value)}
        />
      </div>

      <label className="cov-toggle clear-sure">
        <input type="checkbox" checked={sure} disabled={busy || (mode === 'day' && !theDay)} onChange={(e) => setSure(e.target.checked)} />
        <span>
          {mode === 'day'
            ? <>Yes, clear {selectedDriver ? <b>{targetName}</b> : 'all drivers'}{selectedDriver ? "'s" : "'"} driving on <b>{date ? dayLabel(date) : 'the chosen day'}</b> in <b>{area.name}</b>. I understand this cannot be undone.</>
            : selectedDriver
              ? <>Yes, clear <b>{targetName}</b>'s driven data in <b>{area.name}</b>. I understand this cannot be undone.</>
              : <>Yes, clear the driven data for <b>{area.name}</b>. I understand this cannot be undone.</>}
        </span>
      </label>

      {error && <div className="cov-issue error" style={{ marginTop: 12 }}>{error}</div>}

      <div className="modal-actions">
        <button className="btn-ghost" disabled={busy} onClick={onClose}>Keep it</button>
        <button className="btn danger" disabled={!canClear} onClick={clear}>
          {busy
            ? 'Clearing…'
            : mode === 'day'
              ? (selectedDriver ? `Clear ${targetName}'s day` : 'Clear this day')
              : selectedDriver ? `Clear ${targetName}'s data` : 'Clear driven data'}
        </button>
      </div>
    </Modal>
  );
}

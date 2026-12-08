const WorkArea = require('../models/WorkArea');
const RoadLink = require('../models/RoadLink');
const LinkCoverage = require('../models/LinkCoverage');
const AreaCompletion = require('../models/AreaCompletion');
const CoverageReset = require('../models/CoverageReset');
const Project = require('../models/Project');
const User = require('../models/User');
const { computeTripLinkMetrics, attributeTripLinks } = require('./linkCoverage');
const { clearVersionMemo } = require('./driverRoads');
const { timezoneFromCoords } = require('../utils/tzFromCoords');
const { dayRange, formatDateInZone } = require('../utils/timezone');

/**
 * Clearing an area's driven data — see models/CoverageReset.js for why it is more than a delete.
 *
 * What it does, in this order:
 *   1. writes the CoverageReset row, so nothing driven up to now can be claimed again;
 *   2. deletes the area's LinkCoverage rows — in every delivery of the project that carries the
 *      same area code, since those are the same ground;
 *   3. recalculates the trips that owned those rows, because a trip's assigned-route km is
 *      "the links whose ledger row names this trip", and those rows are gone;
 *   4. forgets the cached road-layer version, so phones see the change at their next check.
 *
 * What it does not touch: trips, GPS points, routes, distances, the global-UKM ledger, any other
 * area. The driver's history is intact; only the "this road is done" marks go.
 */

/** Recalculated in the request up to this many trips; the rest carry on after it has answered. */
const INLINE_TRIPS = 40;
/** A one-day clear re-runs other days' trips over the area; this many before answering. */
const INLINE_RECREDIT = 15;

const refuse = (message, status = 409) => Object.assign(new Error(message), { status });

/**
 * The area's own time zone, from where it is: "6 December" for a Brisbane area is a Brisbane day,
 * whatever the clock of the office clearing it.
 */
async function areaTimezone(area) {
  let b = Array.isArray(area.bbox) && area.bbox.length === 4 ? area.bbox : null;
  if (!b) {
    const g = await WorkArea.findById(area._id).select('geometry').lean();
    const flat = JSON.stringify((g && g.geometry && g.geometry.coordinates) || []).match(/-?\d+(\.\d+)?/g) || [];
    if (flat.length >= 2) b = [Number(flat[0]), Number(flat[1]), Number(flat[0]), Number(flat[1])];
  }
  if (!b) return 'UTC';
  return timezoneFromCoords((b[1] + b[3]) / 2, (b[0] + b[2]) / 2) || 'UTC';
}

/** The [from, to) of one calendar day in the area's zone, checked. */
async function dayWindow(area, date) {
  const tz = await areaTimezone(area);
  let range;
  try {
    range = dayRange(date, tz);
  } catch (err) {
    throw refuse(err.message, 400);
  }
  if (range.from.getTime() > Date.now()) throw refuse('That day has not happened yet', 400);
  return { from: range.from, to: range.to, tz: range.tz, date };
}

/**
 * Clear an area's driven data: everything up to now, or (with `date`) one day's driving only.
 *
 * One day ("Robert's driving on 6 December"): the ledger rows that day's driving won are removed,
 * and that day can never claim them again — but a road also driven on another day is handed to that
 * day's trip instead of going back to "to drive". Driving on every other day is untouched.
 */
async function clearAreaCoverage({ versionId, areaId, userId = null, userName = null, note = null, driverId = null, date = null }) {
  const area = await WorkArea.findOne({ _id: areaId, networkVersionId: versionId })
    .select('projectId networkVersionId areaCode name bbox')
    .lean();
  if (!area) throw refuse('Work area not found in this network version', 404);
  const window = date ? await dayWindow(area, date) : null;

  // A sign-off records the percentage it was made at. Wiping the roads under it would leave
  // "completed at 87%" over an area showing nothing driven.
  const project = await Project.findById(area.projectId).select('coverageCycleId').lean();
  const signedOff = await AreaCompletion.exists({
    projectId: area.projectId,
    coverageCycleId: (project && project.coverageCycleId) || '',
    areaCode: area.areaCode,
    status: 'completed',
  });
  if (signedOff) throw refuse(`${area.name} is marked completed. Reopen it before clearing its driven data`);

  // The same area in the project's other deliveries is the same ground.
  const copies = await WorkArea.find({ projectId: area.projectId, areaCode: area.areaCode })
    .select('_id networkVersionId')
    .lean();
  const area0 = { $or: copies.map((c) => ({ networkVersionId: c.networkVersionId, areaId: c._id })) };
  const everywhere = { ...area0 };
  if (driverId) everywhere.firstDriverId = driverId;
  // One day: only what that day's driving won.
  if (window) everywhere.firstAt = { $gte: window.from, $lt: window.to };

  const [links, rows] = await Promise.all([
    RoadLink.find({ networkVersionId: versionId, areaId }).select('linkId -_id').lean(),
    LinkCoverage.find(everywhere).select('networkVersionId lengthMeters firstTripId lastTripId linkId').lean(),
  ]);
  const here = rows.filter((r) => String(r.networkVersionId) === String(versionId));
  const tripIds = [...new Set(rows.map((r) => String(r.firstTripId)).filter(Boolean))];

  // Per-driver clear only blocks the links that driver actually claimed. A one-day clear blocks the
  // whole area for that day (for that driver, when one is chosen): that day's driving here is gone.
  const resetLinkIds = driverId && !window ? [...new Set(rows.map((r) => r.linkId))] : links.map((l) => l.linkId);

  let driverName = null;
  if (driverId) {
    const drv = await User.findById(driverId).select('name').lean();
    driverName = drv ? drv.name : null;
  }

  // 1. The marker first: an attribution running right now must find it before it can re-insert.
  const resetAt = new Date();
  const reset = await CoverageReset.create({
    projectId: area.projectId,
    networkVersionId: versionId,
    areaId,
    areaCode: area.areaCode,
    areaName: area.name,
    resetAt,
    linkIds: resetLinkIds,
    clearedDriverId: driverId || null,
    clearedDriverName: driverName,
    windowFrom: window ? window.from : null,
    windowTo: window ? window.to : null,
    windowDate: window ? window.date : null,
    timezone: window ? window.tz : null,
    clearedLinks: here.length,
    clearedMeters: here.reduce((sum, r) => sum + (r.lengthMeters || 0), 0),
    tripsAffected: tripIds.length,
    clearedBy: userId,
    clearedByName: userName,
    note: note ? String(note).trim().slice(0, 500) : null,
  });

  // 2. The rows.
  await LinkCoverage.deleteMany(everywhere);
  clearVersionMemo();

  // 3. The trips that owned them. A few are done before answering; a long tail is not worth
  //    holding a request open for, and each trip's figures are right the moment it is reached.
  const recalc = async (ids) => {
    for (const id of ids) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await computeTripLinkMetrics(id);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[coverage reset] recalculating trip', id, err.message);
      }
    }
  };
  if (window) {
    // 3'. One day: roads that day won may have been driven on another day too. Re-run the trips
    //     that drove in this area from that day on (they are the only ones that can claim: anything
    //     earlier would have won the road in the first place), so each road goes to the next drive
    //     instead of back to "to drive". That day's own trips are re-run too: a trip that ran past
    //     midnight keeps what it drove after it.
    const [firstAfter, lastAfter] = await Promise.all([
      LinkCoverage.distinct('firstTripId', { ...area0, firstAt: { $gte: window.from } }),
      LinkCoverage.distinct('lastTripId', { ...area0, lastAt: { $gte: window.from } }),
    ]);
    const candidates = [...new Set([
      ...rows.map((r) => r.lastTripId && String(r.lastTripId)),
      ...firstAfter.map(String),
      ...lastAfter.map(String),
      ...tripIds,
    ].filter(Boolean))];
    const recredit = async (ids) => {
      for (const id of ids) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const done = await attributeTripLinks(id);
          // eslint-disable-next-line no-await-in-loop
          if (done == null) await computeTripLinkMetrics(id); // still running, or not claimable
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error('[coverage reset] re-crediting trip', id, err.message);
        }
      }
    };
    await recredit(candidates.slice(0, INLINE_RECREDIT));
    const rest = candidates.slice(INLINE_RECREDIT);
    // A claim that landed in the window meanwhile is not allowed (other days' claims are kept).
    await LinkCoverage.deleteMany(everywhere);
    clearVersionMemo();
    const back = here.length
      ? await LinkCoverage.find({ networkVersionId: versionId, linkId: { $in: here.map((r) => r.linkId) } }).select('lengthMeters').lean()
      : [];
    if (rest.length) {
      recredit(rest)
        .then(() => LinkCoverage.deleteMany(everywhere))
        .then(() => clearVersionMemo())
        .catch(() => {});
    }
    return {
      area: { _id: area._id, code: area.areaCode, name: area.name },
      resetId: reset._id,
      resetAt,
      date: window.date,
      timezone: window.tz,
      clearedLinks: reset.clearedLinks,
      clearedMeters: reset.clearedMeters,
      // Of those, still driven because another day's trip drove them too (counted so far).
      recreditedLinks: back.length,
      recreditedMeters: back.reduce((s, r) => s + (r.lengthMeters || 0), 0),
      tripsAffected: tripIds.length,
      tripsPending: rest.length,
    };
  }

  await recalc(tripIds.slice(0, INLINE_TRIPS));
  const later = tripIds.slice(INLINE_TRIPS);
  if (later.length) recalc(later).catch(() => {});

  // A claim that was mid-flight when the marker went in may have landed after the delete.
  await LinkCoverage.deleteMany({ ...everywhere, firstAt: { $lte: resetAt } });
  clearVersionMemo();

  return {
    area: { _id: area._id, code: area.areaCode, name: area.name },
    resetId: reset._id,
    resetAt,
    clearedLinks: reset.clearedLinks,
    clearedMeters: reset.clearedMeters,
    tripsAffected: tripIds.length,
    tripsPending: later.length,
  };
}

/**
 * The days that added driven road in an area, newest first, with each driver's share — what the
 * one-day clear offers. "Added": a day counts here only for roads it was first to drive (the
 * ledger keeps the first drive of each road), so a day spent re-driving done roads lists nothing.
 * Days are the area's own calendar days.
 */
async function drivenDays({ versionId, areaId }) {
  const area = await WorkArea.findOne({ _id: areaId, networkVersionId: versionId })
    .select('projectId networkVersionId areaCode name bbox')
    .lean();
  if (!area) throw refuse('Work area not found in this network version', 404);
  const tz = await areaTimezone(area);
  const groups = await LinkCoverage.aggregate([
    { $match: { networkVersionId: area.networkVersionId, areaId: area._id } },
    {
      $group: {
        _id: { day: { $dateToString: { format: '%Y-%m-%d', date: '$firstAt', timezone: tz } }, driver: '$firstDriverId' },
        meters: { $sum: '$lengthMeters' },
        links: { $sum: 1 },
      },
    },
  ]);
  const ids = [...new Set(groups.map((g) => g._id.driver).filter(Boolean).map(String))];
  const users = await User.find({ _id: { $in: ids } }).select('name').lean();
  const nameOf = new Map(users.map((u) => [String(u._id), u.name]));
  const days = new Map();
  for (const g of groups) {
    const d = days.get(g._id.day) || { date: g._id.day, meters: 0, links: 0, byDriver: [] };
    d.meters += g.meters;
    d.links += g.links;
    d.byDriver.push({
      driverId: g._id.driver ? String(g._id.driver) : null,
      name: g._id.driver ? nameOf.get(String(g._id.driver)) || 'Unknown driver' : 'Unknown driver',
      meters: g.meters,
      links: g.links,
    });
    days.set(g._id.day, d);
  }
  const now = new Date();
  return {
    timezone: tz,
    today: formatDateInZone(now, tz),
    yesterday: formatDateInZone(new Date(now.getTime() - 86400000), tz),
    days: [...days.values()]
      .map((d) => ({ ...d, byDriver: d.byDriver.sort((a, b) => b.meters - a.meters) }))
      .sort((a, b) => (a.date < b.date ? 1 : -1)),
  };
}

/** The most recent clear of an area, for the panel's card. Null when it has never been cleared. */
async function lastReset(projectId, areaCode) {
  if (!areaCode) return null;
  const row = await CoverageReset.findOne({ projectId, areaCode })
    .sort({ resetAt: -1 })
    .select('resetAt clearedByName clearedLinks clearedMeters windowDate clearedDriverName')
    .lean();
  return row
    ? {
      at: row.resetAt,
      byName: row.clearedByName,
      links: row.clearedLinks,
      meters: row.clearedMeters,
      // A one-day clear: which day, and whose driving (null = everyone's).
      date: row.windowDate || null,
      driverName: row.clearedDriverName || null,
    }
    : null;
}

module.exports = { clearAreaCoverage, lastReset, drivenDays };

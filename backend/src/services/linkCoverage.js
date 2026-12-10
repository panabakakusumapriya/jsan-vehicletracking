const mongoose = require('mongoose');
const Trip = require('../models/Trip');
const RoadLink = require('../models/RoadLink');
const LinkCoverage = require('../models/LinkCoverage');
const NetworkVersion = require('../models/NetworkVersion');
const WorkArea = require('../models/WorkArea');
const CoverageReset = require('../models/CoverageReset');
const User = require('../models/User');
const env = require('../config/env');
const { bboxOf, bboxPad, bearing, bearingDelta, haversine, Grid } = require('../utils/geo');
const { encodePolyline6 } = require('./valhalla');
const { walkTrip, eligibility } = require('./globalUkm');
const { assignedAreasForTrip, makeAreaTester } = require('./assignedAreas');
const { syncEffectiveUkm } = require('./ukmBasis');

/**
 * ASSIGNED-NETWORK COVERAGE — the writer LinkCoverage never had.
 *
 * Two questions the global engine cannot answer, because it only knows about other driving:
 *
 *   1. Of the road links the CUSTOMER asked us to drive, which did this trip cover, and was it the
 *      first trip in the network to do so? That is the ledger the driver's phone paints blue from
 *      and the Coverage tab reports % complete from — and until this module existed nothing wrote
 *      it, so every assigned street stayed red forever.
 *   2. How much of the driving happened INSIDE the polygons this driver was assigned, and how much
 *      outside? (README EC-25.) Outside driving may still be globally new road; it is not the job.
 *
 * And from them, the driver-facing rule: a driver holding polygons is measured on the links inside
 * them ("assigned-route UKM"); a driver holding none is measured on global UKM. See ukmBasis.js.
 *
 * Road identity here is the customer's LINK_ID, not a snapped-vertex pair — the "canonical road
 * attribution" the end-goal document asks for, applied to the assigned case. Matching is geometric
 * with a buffer: a link is covered when enough of it lies within LINK_COVER_BUFFER_METERS of the
 * snapped route, in a compatible direction of travel. Whole-link granularity with the covered
 * fraction stored is the documented tolerance; along-link intervals are the next phase.
 *
 * Ownership, takeovers and passes follow globalUkm.claimTrip exactly, keyed (networkVersionId,
 * linkId), with the unique index as the lock. Everything written is derivable from trip geometry
 * plus the ledger, so rebuildNetworkCoverage() can clear and replay a version at any time.
 */

// Candidate links are fetched per stretch of route this long. The alternative — one query over the
// whole trip's bbox — pulls tens of thousands of links for a rural trip that only drove a few
// hundred of them.
const WINDOW_METERS = 3000;
// Route windows asked for in one road query (candidateLinks); one $or branch each.
const WINDOWS_PER_QUERY = 50;
// Sample spacing along a link when measuring how much of it the route touched. Links average 94 m,
// so this is ~12 samples each — fine enough that the 60 % threshold means what it says.
const SAMPLE_METERS = 8;
// ~111 m cells. The buffer is 15 m, so the containing cell plus its ring always covers it.
const GRID_CELL_DEG = 0.001;
const BULK_CHUNK = 1000;
const D = Math.PI / 180;

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

/**
 * The route as an in-memory spatial index. Each step from walkTrip becomes an item carrying its
 * projected endpoints and bearing, registered in a Grid by bbox so a sample point can ask for the
 * handful of steps near it instead of scanning thousands.
 */
function routeIndex(steps) {
  const grid = new Grid(GRID_CELL_DEG);
  const mx = 111320 * Math.cos(steps[0].a.lat * D);
  const my = 110574;
  const items = steps.map((s, i) => {
    const p = [s.a.lon, s.a.lat];
    const q = [s.b.lon, s.b.lat];
    const it = {
      i,
      p,
      q,
      ax: p[0] * mx,
      ay: p[1] * my,
      bx: q[0] * mx,
      by: q[1] * my,
      brg: bearing(p, q),
      meters: s.meters,
      observedAt: s.observedAt,
      shapeIndex: s.shapeIndex,
    };
    grid.insert(bboxOf([p, q]), it);
    return it;
  });
  return { grid, mx, my, items };
}

function headingCompatible(stepBrg, linkBrg, dirTravel) {
  const max = env.LINK_COVER_HEADING_MAX_DELTA_DEG;
  const along = bearingDelta(stepBrg, linkBrg) <= max;
  const against = bearingDelta(stepBrg, (linkBrg + 180) % 360) <= max;
  if (dirTravel === 'F') return along;
  if (dirTravel === 'T') return against;
  return along || against;
}

/** The nearest route step within `buffer` metres of `pt` whose heading suits the link, or null. */
function nearestCompatibleStep(index, pt, linkBrg, dirTravel, buffer) {
  const px = pt[0] * index.mx;
  const py = pt[1] * index.my;
  let best = null;
  let bestD2 = buffer * buffer;
  for (const it of index.grid.near(pt, 1)) {
    if (!headingCompatible(it.brg, linkBrg, dirTravel)) continue;
    const dx = it.bx - it.ax;
    const dy = it.by - it.ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((px - it.ax) * dx + (py - it.ay) * dy) / len2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = px - (it.ax + t * dx);
    const ey = py - (it.ay + t * dy);
    const d2 = ex * ex + ey * ey;
    if (d2 <= bestD2) {
      bestD2 = d2;
      best = it;
    }
  }
  return best;
}

/** Points every SAMPLE_METERS along a [lon, lat][] line, each with the bearing of its segment. */
function sampleLink(coords) {
  const samples = [];
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const len = haversine(a, b);
    if (len <= 0) continue;
    const brg = bearing(a, b);
    const n = Math.max(1, Math.ceil(len / SAMPLE_METERS));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      samples.push({ pt: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], brg });
    }
    if (i === coords.length - 1) samples.push({ pt: b, brg });
  }
  return samples;
}

const boxesIntersect = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

// Where each delivery lies, so a route is only looked up against the ones it could reach: the union
// of its areas' bboxes and of its links that sit outside every area. The second part is not a
// rounding error — PRJ-025's Queensland delivery has 196k such links (31 %) running clear across
// the state while its areas stop at Toowoomba, and an extent of areas alone skipped every route
// out there. A delivery with neither has no extent and is always looked up.
const EXTENT_TTL_MS = 60 * 60 * 1000;
const EXTENT_PAD_DEG = 0.02;
const extentCache = new Map();
async function versionExtent(networkVersionId) {
  const key = String(networkVersionId);
  const hit = extentCache.get(key);
  if (hit && Date.now() - hit.at < EXTENT_TTL_MS) return hit.box;
  const id = new mongoose.Types.ObjectId(key);
  const [areas] = await WorkArea.aggregate([
    { $match: { networkVersionId: id, 'bbox.3': { $exists: true } } },
    {
      $group: {
        _id: null,
        w: { $min: { $arrayElemAt: ['$bbox', 0] } },
        s: { $min: { $arrayElemAt: ['$bbox', 1] } },
        e: { $max: { $arrayElemAt: ['$bbox', 2] } },
        n: { $max: { $arrayElemAt: ['$bbox', 3] } },
      },
    },
  ]);
  // Links outside every area, by their first vertex (rides the networkVersionId+areaId index).
  const [loose] = await RoadLink.aggregate([
    { $match: { networkVersionId: id, areaId: null } },
    { $project: { p: { $arrayElemAt: ['$geometry.coordinates', 0] } } },
    {
      $group: {
        _id: null,
        w: { $min: { $arrayElemAt: ['$p', 0] } },
        s: { $min: { $arrayElemAt: ['$p', 1] } },
        e: { $max: { $arrayElemAt: ['$p', 0] } },
        n: { $max: { $arrayElemAt: ['$p', 1] } },
      },
    },
  ]);
  const union = [areas, loose].filter((r) => r && Number.isFinite(r.w)).reduce((acc, r) => (acc
    ? [Math.min(acc[0], r.w), Math.min(acc[1], r.s), Math.max(acc[2], r.e), Math.max(acc[3], r.n)]
    : [r.w, r.s, r.e, r.n]), null);
  const box = union ? [union[0] - EXTENT_PAD_DEG, union[1] - EXTENT_PAD_DEG, union[2] + EXTENT_PAD_DEG, union[3] + EXTENT_PAD_DEG] : null;
  extentCache.set(key, { at: Date.now(), box });
  return box;
}

/**
 * Every link of the version that the route passes near. Windowed by route length: each window's
 * padded bbox is one $geoIntersects on the 2dsphere index, and a window never spans a gap between
 * two separately-matched shapes (the bbox across a gap would be all countryside).
 */
async function candidateLinks(networkVersionId, items, extent = null) {
  const links = new Map();
  let pts = [];
  let acc = 0;
  let shape = -1;

  // The windows are cut first, then asked for together: one query per WINDOWS_PER_QUERY windows,
  // each window one branch of an $or that the 2dsphere index serves branch by branch. The same
  // windows as one query each, so the same links; a 180 km route over five overlapping deliveries
  // went from 420 road queries to 10.
  const boxes = [];
  const cut = () => {
    if (!pts.length) return;
    const [w, s, e, n] = bboxPad(bboxOf(pts), env.LINK_COVER_BUFFER_METERS + 5);
    // A window nowhere near the delivery cannot find any of its links: not asked at all.
    if (!extent || boxesIntersect([w, s, e, n], extent)) boxes.push([w, s, e, n]);
    pts = [];
    acc = 0;
  };
  for (const it of items) {
    if (shape !== -1 && it.shapeIndex !== shape) cut();
    shape = it.shapeIndex;
    pts.push(it.p, it.q);
    acc += it.meters;
    if (acc >= WINDOW_METERS) cut();
  }
  cut();

  for (let i = 0; i < boxes.length; i += WINDOWS_PER_QUERY) {
    const rows = await RoadLink.find({
      networkVersionId,
      $or: boxes.slice(i, i + WINDOWS_PER_QUERY).map(([w, s, e, n]) => ({
        geometry: {
          $geoIntersects: {
            $geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
          },
        },
      })),
    })
      .select('linkId funcClass dirTravel areaId priority lengthMeters geometry.coordinates')
      .lean();
    for (const r of rows) if (!links.has(r.linkId)) links.set(r.linkId, r);
  }
  return links;
}

/**
 * Which candidate links the route covered: Map(linkId -> { link, fraction, observedAt }).
 *
 * A link is covered when at least LINK_COVER_MIN_FRACTION of its samples have a route step within
 * the buffer in a compatible direction. Its observation time is the earliest such step's — the
 * moment the vehicle reached it — which is what ownership is decided on.
 */
function matchLinks(index, links) {
  const covered = new Map();
  const buffer = env.LINK_COVER_BUFFER_METERS;
  for (const link of links.values()) {
    const coords = link.geometry && link.geometry.coordinates;
    if (!coords || coords.length < 2) continue;
    const samples = sampleLink(coords);
    if (!samples.length) continue;
    let hits = 0;
    let firstAt = null;
    for (const s of samples) {
      const it = nearestCompatibleStep(index, s.pt, s.brg, link.dirTravel || 'B', buffer);
      if (!it) continue;
      hits += 1;
      if (!firstAt || it.observedAt < firstAt) firstAt = it.observedAt;
    }
    const fraction = hits / samples.length;
    if (fraction >= env.LINK_COVER_MIN_FRACTION) {
      covered.set(link.linkId, { link, fraction, observedAt: firstAt });
    }
  }
  return covered;
}

/** Contiguous runs of steps matching `predicate` (never joined across shapes), as polyline6. */
function runsToShapes(items, predicate) {
  const shapes = [];
  let run = null;
  let runShape = -1;
  const flush = () => {
    if (run && run.length > 1) shapes.push(encodePolyline6(run.map(([lon, lat]) => ({ lat, lon }))));
    run = null;
  };
  for (const it of items) {
    const hit = predicate(it);
    if (!hit || it.shapeIndex !== runShape) flush();
    if (!hit) continue;
    if (!run) {
      run = [it.p, it.q];
      runShape = it.shapeIndex;
    } else {
      run.push(it.q);
    }
  }
  flush();
  return shapes;
}

/** In/out split over the route steps, by midpoint, against the assigned polygons. */
function splitByArea(items, areas) {
  const inside = makeAreaTester(areas, env.AREA_BOUNDARY_BUFFER_METERS);
  let inMeters = 0;
  let outMeters = 0;
  for (const it of items) {
    it.inside = inside([(it.p[0] + it.q[0]) / 2, (it.p[1] + it.q[1]) / 2]);
    if (it.inside) inMeters += it.meters;
    else outMeters += it.meters;
  }
  return { inMeters, outMeters, outShapes: runsToShapes(items, (it) => !it.inside) };
}

// ---------------------------------------------------------------------------------------------
// Analysis: everything derivable from the trip alone, before the ledger is consulted
// ---------------------------------------------------------------------------------------------

const TRIP_FIELDS =
  '_id driverId projectId startedAt endedAt status cleanedRouteShapes cleanedMatchedRatio ' +
  'mapMatchStatus cleanedDistanceMeters parkedJitter';

/**
 * Up to ~`n` [lon, lat] points spread along the route, ends included — enough to tell which
 * delivery's polygons it ran through, and small enough to send as one MultiPoint query.
 */
function routeSample(steps, n = 24) {
  if (!steps.length) return [];
  const stride = Math.max(1, Math.floor(steps.length / n));
  const out = [];
  for (let i = 0; i < steps.length; i += stride) out.push([steps[i].a.lon, steps[i].a.lat]);
  const last = steps[steps.length - 1].b;
  out.push([last.lon, last.lat]);
  return out.filter(
    ([x, y]) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 180 && Math.abs(y) <= 90
  );
}

/**
 * Resolve the assignment, walk the route, split it by area and match it to links. Returns
 * { ctx: null } when the project has no active network, { ctx, steps: [] } when the trip has no
 * usable geometry, and the full picture otherwise. Nothing here writes.
 */
async function analyseTrip(trip, { others: withOthers = true } = {}) {
  // Walked first: where the route went is what decides which of the project's live deliveries
  // the trip is measured against (see pickVersion in assignedAreas.js).
  const steps = walkTrip(trip);
  const ctx = await assignedAreasForTrip(trip, routeSample(steps));
  if (!ctx) return { ctx: null };

  if (!steps.length) return { ctx, steps, index: null, covered: new Map(), split: null, others: [] };

  const index = routeIndex(steps);
  // In/out of area against the driver's areas in every live delivery (see assignedAreasForTrip).
  const mineAll = ctx.allAreas || ctx.areas;
  const split = mineAll.length ? splitByArea(index.items, mineAll) : null;
  const links = await candidateLinks(ctx.networkVersionId, index.items);
  const covered = matchLinks(index, links);

  /**
   * The same drive also covers whatever OTHER live delivery's links lie under it.
   *
   * Deliveries can overlap on the ground — PRJ-025's two Queensland deliveries share much of
   * Brisbane — and the ledger is keyed per delivery. Measured against one delivery only, a trip
   * left the other copy of every street it drove red on the map and on the phones, under a route
   * that plainly drove it: 1,133 km on just 16 trips in the Brisbane audit of 2026-10-19, and the
   * main reason the map read below the old VTS app's. So coverage is claimed in every delivery the
   * route reaches. The trip's FIGURES (UKM, in/out of area, basis) stay with ctx's delivery alone.
   */
  const others = withOthers ? await otherDeliveries(ctx, index) : [];
  return { ctx, steps, index, covered, split, others };
}

/** The links each OTHER live delivery has under this route: [{ networkVersionId, covered }]. */
async function otherDeliveries(ctx, index) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const it of index.items) {
    for (const [x, y] of [it.p, it.q]) {
      if (x < box[0]) box[0] = x;
      if (y < box[1]) box[1] = y;
      if (x > box[2]) box[2] = x;
      if (y > box[3]) box[3] = y;
    }
  }
  const others = [];
  for (const v of ctx.liveVersionIds || []) {
    if (String(v) === String(ctx.networkVersionId)) continue;
    const extent = await versionExtent(v);
    if (extent && !boxesIntersect(box, extent)) continue;
    const found = matchLinks(index, await candidateLinks(v, index.items, extent));
    if (found.size) others.push({ networkVersionId: v, covered: found });
  }
  return others;
}

// ---------------------------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------------------------

async function bulkChunked(ops) {
  for (let i = 0; i < ops.length; i += BULK_CHUNK) {
    await LinkCoverage.bulkWrite(ops.slice(i, i + BULK_CHUNK), { ordered: false });
  }
}

async function ledgerFor(networkVersionId, linkIds) {
  const found = new Map();
  const list = [...linkIds];
  for (let i = 0; i < list.length; i += BULK_CHUNK) {
    const rows = await LinkCoverage.find({ networkVersionId, linkId: { $in: list.slice(i, i + BULK_CHUNK) } })
      .select('linkId lengthMeters areaId firstTripId firstAt lastTripId')
      .lean();
    for (const r of rows) found.set(r.linkId, r);
  }
  return found;
}

/**
 * The covered links a trip may still claim: all of them, less any whose driven data a manager has
 * cleared SINCE this trip drove them (models/CoverageReset.js).
 *
 * This is what makes a clear permanent. The ledger is derived, so re-attributing an old trip — a
 * re-match, the catch-up sweep, a full rebuild — would otherwise hand it back the very roads that
 * were wiped, and the area would turn blue again on its own. Driving after the clear is untouched.
 */
async function withoutCleared(projectId, covered, driverId = null) {
  if (!covered.size) return covered;
  const ids = [...covered.keys()];
  // linkId -> the spans of driving that may not claim it: [from, to) in ms. A whole clear blocks
  // everything up to and including its moment; a one-day clear blocks that day only.
  const blocked = new Map();
  for (let i = 0; i < ids.length; i += BULK_CHUNK) {
    const rows = await CoverageReset.find({ projectId, linkIds: { $in: ids.slice(i, i + BULK_CHUNK) } })
      .select('resetAt linkIds clearedDriverId windowFrom windowTo')
      .lean();
    for (const row of rows) {
      if (row.clearedDriverId && driverId && String(row.clearedDriverId) !== String(driverId)) continue;
      const span = row.windowFrom
        ? [new Date(row.windowFrom).getTime(), new Date(row.windowTo).getTime()]
        : [-Infinity, new Date(row.resetAt).getTime() + 1];
      for (const linkId of row.linkIds) {
        if (!covered.has(linkId)) continue;
        const list = blocked.get(linkId);
        if (list) list.push(span);
        else blocked.set(linkId, [span]);
      }
    }
  }
  if (!blocked.size) return covered;
  const allowed = new Map();
  for (const [linkId, hit] of covered) {
    const spans = blocked.get(linkId);
    const t = new Date(hit.observedAt).getTime();
    if (spans && spans.some(([from, to]) => t >= from && t < to)) continue;
    allowed.set(linkId, hit);
  }
  return allowed;
}

/** Is (aAt, aTrip) strictly earlier than (bAt, bTrip)? Same tie-break as globalUkm. */
function earlierThan(aAt, aTrip, bAt, bTrip) {
  const d = new Date(aAt).getTime() - new Date(bAt).getTime();
  if (d !== 0) return d < 0;
  return String(aTrip) < String(bTrip);
}

/**
 * Stake the trip's claim on every link it covered. Three outcomes per link — unheld: claim it;
 * held by a later observation: take it (their trip is now stale); held by an earlier one: record a
 * pass. Plus one this ledger needs that the global one does not: links this trip USED to own but
 * no longer covers (its route was re-matched) are released. Returns the displaced trip ids.
 */
async function claimLinks(trip, ctx, matched) {
  // Roads cleared after this trip drove them are not this trip's to claim — and since they are
  // then absent from `covered`, the release at the end drops any row it still held for them.
  const covered = await withoutCleared(ctx.projectId, matched, trip.driverId);
  const displaced = new Set();
  const base = (linkId) => ({ networkVersionId: ctx.networkVersionId, linkId });

  const settle = (linkId, hit, held, takeovers, passes) => {
    if (String(held.firstTripId) === String(trip._id)) return;
    if (earlierThan(hit.observedAt, trip._id, held.firstAt, held.firstTripId)) {
      displaced.add(String(held.firstTripId));
      takeovers.push({
        updateOne: {
          filter: {
            ...base(linkId),
            $or: [
              { firstAt: { $gt: hit.observedAt } },
              { firstAt: hit.observedAt, firstTripId: { $gt: trip._id } },
            ],
          },
          update: {
            $set: {
              firstTripId: trip._id,
              firstDriverId: trip.driverId,
              firstAt: hit.observedAt,
              firstFraction: hit.fraction,
            },
          },
        },
      });
    } else {
      passes.push({
        updateOne: {
          filter: { ...base(linkId), firstTripId: { $ne: trip._id }, lastTripId: { $ne: trip._id } },
          update: { $inc: { passes: 1 }, $set: { lastTripId: trip._id, lastAt: hit.observedAt } },
        },
      });
    }
  };

  const existing = await ledgerFor(ctx.networkVersionId, covered.keys());
  const inserts = [];
  const takeovers = [];
  const passes = [];
  const attempted = [];

  for (const [linkId, hit] of covered) {
    const held = existing.get(linkId);
    if (!held) {
      attempted.push(linkId);
      const l = hit.link;
      inserts.push({
        updateOne: {
          filter: base(linkId),
          update: {
            $setOnInsert: {
              ...base(linkId),
              projectId: ctx.projectId,
              lengthMeters: l.lengthMeters,
              areaId: l.areaId || null,
              priority: l.priority ?? null,
              funcClass: l.funcClass ?? null,
              firstTripId: trip._id,
              firstDriverId: trip.driverId,
              firstAt: hit.observedAt,
              firstFraction: hit.fraction,
              passes: 1,
              lastTripId: trip._id,
              lastAt: hit.observedAt,
            },
          },
          upsert: true,
        },
      });
      continue;
    }
    settle(linkId, hit, held, takeovers, passes);
  }

  await bulkChunked(inserts);
  // Re-read what we tried to insert: an upsert that lost a race to another worker no-ops silently,
  // and that link still has to be settled one way or the other. See globalUkm.claimTrip.
  if (attempted.length) {
    const settled = await ledgerFor(ctx.networkVersionId, attempted);
    for (const linkId of attempted) {
      const held = settled.get(linkId);
      if (held) settle(linkId, covered.get(linkId), held, takeovers, passes);
    }
  }
  await bulkChunked(takeovers);
  await bulkChunked(passes);

  // Release. A row this trip owns for a link it no longer covers describes a route that no longer
  // exists. It goes unclaimed rather than to the next pass — the ledger only remembers the LAST
  // pass, not every one, so "next earliest" is a rebuildNetworkCoverage question.
  await LinkCoverage.deleteMany({
    networkVersionId: ctx.networkVersionId,
    firstTripId: trip._id,
    linkId: { $nin: [...covered.keys()] },
  });

  return displaced;
}

/**
 * Claim a trip's roads in the live deliveries OTHER than the one it is measured against, leaving
 * its own delivery's claims and its figures as they are. The catch-up for trips attributed before
 * analyseTrip looked beyond one delivery (seed/backfillCrossDeliveryCoverage.js); attributeTripLinks
 * does all of this and more for a trip being attributed now. Trips it displaces are re-measured,
 * since a delivery that is "other" for this trip may be the one they are measured against.
 */
async function claimInOtherDeliveries(tripId) {
  if (!env.LINK_COVERAGE_ENABLED) return null;
  const trip = await Trip.findById(tripId).select(TRIP_FIELDS).lean();
  if (!trip || (trip.status !== 'completed' && trip.status !== 'timed_out')) return null;
  if (!eligibility(trip).eligible) return null;
  const steps = walkTrip(trip);
  if (!steps.length) return null;
  const ctx = await assignedAreasForTrip(trip, routeSample(steps));
  if (!ctx) return null;
  const others = await otherDeliveries(ctx, routeIndex(steps));
  const displaced = new Set();
  for (const other of others) {
    for (const d of await claimLinks(trip, { ...ctx, networkVersionId: other.networkVersionId }, other.covered)) displaced.add(d);
  }
  for (const d of displaced) if (String(d) !== String(trip._id)) await computeTripLinkMetrics(d);
  return { deliveries: others.length, links: others.reduce((n, o) => n + o.covered.size, 0) };
}

// ---------------------------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------------------------

const NULL_METRICS = {
  inAreaMeters: null,
  outAreaMeters: null,
  linkUkmMeters: null,
  linkUkmNetworkMeters: null,
  linkCoveredCount: null,
  ukmOverlap: null,
};

/**
 * A trip's UKM from the ledger, over EVERY live delivery the trip claimed in, each road once.
 *
 * Deliveries overlap on the ground (QLD: the P2 polygons, two copies of the highway roads and two
 * roads-only deliveries all over Emerald), and the same road appears in each under the same LINK_ID.
 * Measured against one delivery, the trip was credited only with what that delivery held: when the
 * one picked was a delivery where the driver had no area, his in-area work read as outside UKM, or
 * as nothing at all (Samson Gachunu, 5-9 Dec 2026: 69.6 km shown against 666.5 km driven).
 *
 *   new road  = a link this trip is first on, in a delivery it claimed in, that no other live
 *               delivery credits to an earlier drive (first driver wins, once per road)
 *   assigned  = a new road whose ledger row lies in one of the driver's areas, in any delivery
 *   outside   = the rest of the new road (networkMeters - ukmMeters, read by every screen)
 *
 * Outside UKM therefore fills for every measured trip, assigned driver or not.
 */
async function figuresFromLedger(trip, a, assigned, later) {
  const live = [...new Set([a.ctx.networkVersionId, ...(a.ctx.liveVersionIds || [])].map(String))];
  // Shapes and the covered count come from the route analysis, in every delivery it matched.
  const linkOf = new Map();
  for (const [linkId, hit] of a.covered) linkOf.set(linkId, hit.link);
  for (const o of a.others || []) for (const [linkId, hit] of o.covered) if (!linkOf.has(linkId)) linkOf.set(linkId, hit.link);

  const mine = await LinkCoverage.find({ firstTripId: trip._id, networkVersionId: { $in: live } })
    .select('linkId lengthMeters areaId firstAt networkVersionId')
    .lean();
  const byLink = new Map();
  for (const r of mine) {
    const e = byLink.get(r.linkId) || { lengthMeters: r.lengthMeters, firstAt: r.firstAt, areaIds: [], versions: [] };
    if (r.areaId) e.areaIds.push(String(r.areaId));
    e.versions.push(String(r.networkVersionId));
    if (new Date(r.firstAt) < new Date(e.firstAt)) e.firstAt = r.firstAt;
    byLink.set(r.linkId, e);
  }

  // The same road credited to an EARLIER drive in another delivery is not new road for this trip:
  // e.g. a delivery imported after that drive, whose ledger never saw it. Unless a manager cleared
  // that road's driven data after the earlier drive: a clear empties the ledger of the delivery it
  // was made in, but the duplicate copies of the same road in other deliveries keep their old rows,
  // and those must not take the road back from the driver who re-drove it (Samson: Central
  // Highlands - West and the highway zones, cleared 4 and 7 Dec 2026, would have lost ~400 km).
  const beaten = new Set();
  const ids = [...byLink.keys()];
  for (let i = 0; i < ids.length; i += BULK_CHUNK) {
    const chunk = ids.slice(i, i + BULK_CHUNK);
    const rows = await LinkCoverage.find({
      networkVersionId: { $in: live },
      linkId: { $in: chunk },
      firstTripId: { $ne: trip._id },
    })
      .select('linkId firstTripId firstDriverId firstAt')
      .lean();
    const earlier = rows.filter((r) => {
      const e = byLink.get(r.linkId);
      return e && earlierThan(r.firstAt, r.firstTripId, e.firstAt, trip._id);
    });
    if (!earlier.length) continue;
    const resets = await CoverageReset.find({ projectId: a.ctx.projectId, linkIds: { $in: [...new Set(earlier.map((r) => r.linkId))] } })
      .select('resetAt linkIds clearedDriverId windowFrom windowTo')
      .lean();
    const clearedFor = (r) => resets.some((row) => {
      if (!row.linkIds.includes(r.linkId)) return false;
      if (row.clearedDriverId && String(row.clearedDriverId) !== String(r.firstDriverId)) return false;
      const t = new Date(r.firstAt).getTime();
      return row.windowFrom
        ? t >= new Date(row.windowFrom).getTime() && t < new Date(row.windowTo).getTime()
        : t <= new Date(row.resetAt).getTime();
    });
    for (const r of earlier) if (!clearedFor(r)) beaten.add(r.linkId);
  }

  let ukmMeters = 0;
  let laterMeters = 0;
  let networkMeters = 0;
  let sharedMeters = 0;
  let copiesMeters = 0;
  let earlierMeters = 0;
  const networks = new Set();
  const areaNetworks = new Set();
  const areaVersion = new Map();
  for (const r of mine) if (r.areaId) areaVersion.set(String(r.areaId), String(r.networkVersionId));
  const shapes = [];
  const assignedLinks = [];
  for (const [linkId, e] of byLink) {
    if (beaten.has(linkId)) {
      earlierMeters += e.lengthMeters;
      continue;
    }
    networkMeters += e.lengthMeters;
    for (const v of e.versions) networks.add(v);
    if (e.versions.length > 1) {
      sharedMeters += e.lengthMeters;
      copiesMeters += e.lengthMeters * (e.versions.length - 1);
    }
    const areaId = e.areaIds.find((id) => assigned.has(id));
    if (!areaId) continue;
    areaNetworks.add(areaVersion.get(areaId));
    ukmMeters += e.lengthMeters;
    if (later.has(areaId)) laterMeters += e.lengthMeters;
    assignedLinks.push(linkId);
  }
  // Shapes of the assigned roads. Roads the route analysis did not match in this pass (another
  // delivery, when the trip is re-figured without re-matching every delivery) are read by id: one
  // indexed lookup instead of matching the whole route against every overlapping delivery again.
  const missing = assignedLinks.filter((id) => !linkOf.get(id) || !linkOf.get(id).geometry);
  for (let i = 0; i < missing.length; i += BULK_CHUNK) {
    const rows = await RoadLink.find({ networkVersionId: { $in: live }, linkId: { $in: missing.slice(i, i + BULK_CHUNK) } })
      .select('linkId geometry.coordinates')
      .lean();
    for (const r of rows) if (!linkOf.get(r.linkId) || !linkOf.get(r.linkId).geometry) linkOf.set(r.linkId, r);
  }
  for (const linkId of assignedLinks) {
    const link = linkOf.get(linkId);
    if (link && link.geometry) shapes.push(encodePolyline6(link.geometry.coordinates.map(([lon, lat]) => ({ lat, lon }))));
  }
  let ukmOverlap = null;
  if (networks.size > 1 || earlierMeters > 0) {
    const ids = [...new Set([...networks, ...areaNetworks])].filter(Boolean);
    const labels = new Map(
      (await NetworkVersion.find({ _id: { $in: ids } }).select('label').lean()).map((v) => [String(v._id), v.label])
    );
    const named = (set) => [...set].filter(Boolean).map((id) => labels.get(id) || 'a network').sort();
    ukmOverlap = {
      networks: named(networks),
      sharedMeters: Math.round(sharedMeters),
      copiesMeters: Math.round(copiesMeters),
      earlierMeters: Math.round(earlierMeters),
      areaNetworks: named(areaNetworks),
    };
  }
  // Links the route drove, in the delivery the trip is filed under: the same count whichever path
  // (attribution or a re-figure) computed it.
  return { ukmMeters, laterMeters, networkMeters, shapes, coveredCount: a.covered.size, ukmOverlap };
}

/**
 * Work out one trip's figures from the ledger as it stands, and persist them. A trip's numbers are
 * a pure function of (its geometry, its assignment, the ledger): assigned-route UKM is exactly the
 * assigned links whose ledger row names this trip first. `analysis` may be passed by attribution
 * to skip re-walking a route it just walked.
 */
async function computeTripLinkMetrics(tripId, analysis = null) {
  const trip = await Trip.findById(tripId).select(TRIP_FIELDS).lean();
  if (!trip) return null;
  const now = new Date();
  const finish = async (set, unsetShapes = true) => {
    await Trip.updateOne(
      { _id: trip._id },
      {
        $set: { ...set, linkCoverageComputedAt: now },
        ...(unsetShapes ? { $unset: { outAreaShapes: 1, linkUkmShapes: 1 } } : {}),
      }
    );
    const eff = await syncEffectiveUkm(trip._id);
    return { tripId: trip._id, ...set, ...eff };
  };

  // Figures come from the ledger over every live delivery (figuresFromLedger), which the claims
  // already cover, so a re-figure does not re-match the route against the other deliveries.
  const a = analysis || (await analyseTrip(trip, { others: false }));
  if (!a.ctx) {
    return finish({
      ...NULL_METRICS,
      assignedAreaIds: [],
      assignedNetworkVersionId: null,
      linkCoverageStatus: 'no_network',
      ukmBasis: 'global',
    });
  }

  // The driver's areas in EVERY live delivery of the project, not only the one the trip is filed
  // under: where deliveries overlap, his polygons and his highway zones can sit in different ones.
  const assignedIds = (a.ctx.allAreas || a.ctx.areas).map((x) => x._id);
  // Before anything is measured, the basis is what the driver held during the trip.
  const heldBasis = assignedIds.length ? 'assigned' : 'global';
  const { eligible, status } = eligibility(trip);
  if (!eligible || !a.steps.length) {
    return finish({
      ...NULL_METRICS,
      assignedAreaIds: assignedIds,
      assignedNetworkVersionId: a.ctx.networkVersionId,
      // The eligibility verdict verbatim — 'review' under a no-claim policy and 'failed' are both
      // final answers, not a 'pending' that something might still resolve.
      linkCoverageStatus: eligible ? 'pending' : status,
      ukmBasis: heldBasis,
    });
  }

  // Polygons assigned to the driver after this trip count for the roads it was first on inside
  // them (see assignedAreasForTrip) — the same driver's early work, not outside driving.
  const laterIds = (a.ctx.allLaterAreas || a.ctx.laterAreas || []).map((x) => String(x._id));
  const { ukmMeters, laterMeters, networkMeters, shapes, coveredCount, ukmOverlap } = await figuresFromLedger(
    trip, a, new Set([...assignedIds.map(String), ...laterIds]), new Set(laterIds)
  );
  // A free-drive trip becomes an assigned one only if it actually drove a polygon the driver was
  // given later; any other free drive stays on global UKM, untouched.
  const basis = assignedIds.length || laterMeters > 0 ? 'assigned' : 'global';

  const set = {
    assignedAreaIds: assignedIds,
    assignedNetworkVersionId: a.ctx.networkVersionId,
    inAreaMeters: a.split ? a.split.inMeters : null,
    outAreaMeters: a.split ? a.split.outMeters : null,
    outAreaShapes: a.split ? a.split.outShapes : [],
    linkUkmMeters: basis === 'assigned' ? ukmMeters : null,
    linkUkmNetworkMeters: networkMeters,
    linkUkmShapes: shapes,
    linkCoveredCount: coveredCount,
    ukmOverlap,
    linkCoverageStatus: status, // 'computed' or 'review'
    ukmBasis: basis,
  };
  return finish(set, false);
}

/**
 * Attribute one trip: claim its links, then recompute its figures and those of anything it
 * displaced. The incremental path, called by the map-matcher once snapped geometry exists.
 */
/**
 * @param opts.allowActive  the live matcher's provisional pass on a RUNNING trip
 *   (services/liveMatcher.js). Safe because a claim here is idempotent and settled by when each
 *   road was driven: every pass keeps what the route so far covers, releases what it no longer
 *   does, and the full pass after the trip closes has the last word.
 */
async function attributeTripLinks(tripId, opts = {}) {
  if (!env.LINK_COVERAGE_ENABLED) return null;
  const trip = await Trip.findById(tripId).select(TRIP_FIELDS).lean();
  if (!trip) return null;
  // Closed rides only, for the reason given in globalUkm.attributeTrip — except the live pass,
  // which runs on the route so far (see opts.allowActive).
  const closed = trip.status === 'completed' || trip.status === 'timed_out';
  if (!closed && !(opts.allowActive && trip.status === 'active')) return null;

  try {
    const analysis = await analyseTrip(trip);
    if (!analysis.ctx || !analysis.steps.length || !eligibility(trip).eligible) {
      // A trip that can no longer claim anything must not keep what it claimed before. A re-match
      // that lost its geometry, or a drop to review under a no-claim policy, would otherwise leave
      // its streets blue on every phone and unclaimable by the next driver over them.
      if (analysis.ctx) await releaseLinks(trip._id);
      return await computeTripLinkMetrics(trip._id, analysis);
    }

    const displaced = await claimLinks(trip, analysis.ctx, analysis.covered);
    for (const other of analysis.others) {
      const ctx = { ...analysis.ctx, networkVersionId: other.networkVersionId };
      for (const d of await claimLinks(trip, ctx, other.covered)) displaced.add(d);
    }
    // claimLinks releases within each delivery it visits; a delivery the route no longer reaches
    // at all (a re-match moved it) is not visited, so what the trip held there goes here.
    await LinkCoverage.deleteMany({
      firstTripId: trip._id,
      networkVersionId: { $nin: [analysis.ctx.networkVersionId, ...analysis.others.map((o) => o.networkVersionId)] },
    });
    const result = await computeTripLinkMetrics(trip._id, analysis);
    for (const other of displaced) {
      if (String(other) === String(trip._id)) continue;
      await computeTripLinkMetrics(other);
    }
    return result;
  } catch (err) {
    // Stamped as failed so one trip with a persistent error cannot sit at the head of every
    // catch-up batch and starve everything behind it. Rethrown so the caller can log it.
    await Trip.updateOne(
      { _id: trip._id },
      { $set: { linkCoverageStatus: 'failed', linkCoverageComputedAt: new Date() } }
    ).catch(() => {});
    throw err;
  }
}

/**
 * Drop every claim this trip holds. In every delivery: a trip claims in each one its route drove
 * (see analyseTrip), so releasing only the delivery it is measured against would strand the rest.
 * The second argument is accepted for older callers and ignored.
 */
// eslint-disable-next-line no-unused-vars
function releaseLinks(tripId, _networkVersionId) {
  return LinkCoverage.deleteMany({ firstTripId: tripId });
}

/**
 * Rebuild one ACTIVE version's ledger from scratch: clear it, let every matched trip on the
 * project claim in observation order, then measure each. Two passes for the reason rebuildScope
 * gives — a figure must not depend on the order trips were visited.
 *
 * Which trips: those stamped with the project, plus legacy trips with no project whose driver is
 * on it today. Only LinkCoverage rows for this version are deleted; nothing else is touched.
 */
async function rebuildNetworkCoverage(networkVersionId, { onProgress } = {}) {
  const version = await NetworkVersion.findById(networkVersionId).select('_id projectId status').lean();
  if (!version) throw new Error('Network version not found');
  if (version.status !== 'active') throw new Error('Only the active version can be attributed against');

  await LinkCoverage.deleteMany({ networkVersionId: version._id });

  const members = await User.find({ projectIds: version.projectId }).select('_id').lean();
  const trips = await Trip.find({
    status: { $in: ['completed', 'timed_out'] },
    mapMatchStatus: 'matched',
    cleanedRouteShapes: { $exists: true, $ne: [] },
    $or: [
      { projectId: version.projectId },
      { projectId: null, driverId: { $in: members.map((m) => m._id) } },
    ],
  })
    .select(TRIP_FIELDS)
    .sort({ startedAt: 1, _id: 1 })
    .lean();

  let claimed = 0;
  for (const trip of trips) {
    if (!eligibility(trip).eligible) continue;
    const analysis = await analyseTrip(trip);
    if (!analysis.ctx || !analysis.steps.length) continue;
    // Measured against this delivery, or merely drove some of it (see analyseTrip's `others`).
    const mine = String(analysis.ctx.networkVersionId) === String(version._id)
      ? analysis.covered
      : analysis.others.find((o) => String(o.networkVersionId) === String(version._id))?.covered;
    if (!mine) continue;
    await claimLinks(trip, { ...analysis.ctx, networkVersionId: version._id }, mine);
    claimed += 1;
    if (onProgress && claimed % 25 === 0) onProgress({ phase: 'claim', done: claimed, total: trips.length });
  }

  let measured = 0;
  for (const trip of trips) {
    await computeTripLinkMetrics(trip._id);
    measured += 1;
    if (onProgress && measured % 25 === 0) onProgress({ phase: 'measure', done: measured, total: trips.length });
  }

  const total = await LinkCoverage.aggregate([
    { $match: { networkVersionId: version._id } },
    { $group: { _id: null, meters: { $sum: '$lengthMeters' }, links: { $sum: 1 } } },
  ]);
  return {
    networkVersionId: version._id,
    trips: trips.length,
    attributed: claimed,
    coveredLinks: total[0]?.links ?? 0,
    coveredMeters: total[0]?.meters ?? 0,
  };
}

/** VTS floor placeholders own ledger rows but have no points: their figures are never re-worked. */
const FLOOR_BATCH = /^vtsfloor-/;

/**
 * The polygons an area code stands for on the ground: the area itself in every delivery that has
 * it, plus the zones it was cut into (props.splitFrom.cut), a generation at a time — the same
 * reading resolveAssignedAreas gives a driver who holds the code.
 */
async function groundOfCode(projectId, areaCode) {
  const docs = await WorkArea.find({ projectId, areaCode }).select('_id networkVersionId').lean();
  let frontier = [areaCode];
  for (let depth = 0; depth < 8 && frontier.length; depth++) {
    // eslint-disable-next-line no-await-in-loop
    const zones = await WorkArea.find({ projectId, 'props.splitFrom.code': { $in: frontier }, 'props.splitFrom.cut': true })
      .select('_id networkVersionId areaCode')
      .lean();
    docs.push(...zones);
    frontier = zones.map((z) => z.areaCode);
  }
  return docs;
}

/**
 * A polygon was just assigned: re-figure the drivers' EARLIER trips that were first on roads inside
 * it, so that work moves from outside UKM into their assigned UKM (see assignedAreasForTrip).
 * Only trips that own a road there can change — every other trip's figures are untouched.
 * Failures are logged, never thrown.
 *
 * @param opts.yieldBetween  give the event loop back between trips (the API's background queue)
 * @param opts.skip          (tripId) => true to leave a trip out — one already re-figured since
 */
async function recomputeForAssignment(projectId, assignments, opts = {}) {
  let trips = 0;
  for (const { driverId, areaCode } of assignments) {
    try {
      const ground = await groundOfCode(projectId, areaCode);
      if (!ground.length) continue;
      // networkVersionId leads the query so it rides an index (cov_version_area_len); without it
      // every assignment scanned the whole coverage ledger.
      const ids = await LinkCoverage.distinct('firstTripId', {
        networkVersionId: { $in: [...new Set(ground.map((a) => String(a.networkVersionId)))].map((id) => new mongoose.Types.ObjectId(id)) },
        areaId: { $in: ground.map((a) => a._id) },
        firstDriverId: driverId,
      });
      if (!ids.length) continue;
      const tripIds = await Trip.find({ _id: { $in: ids }, importBatchId: { $not: FLOOR_BATCH } }).distinct('_id');
      for (const id of tripIds) {
        if (opts.skip && opts.skip(String(id))) continue;
        // eslint-disable-next-line no-await-in-loop
        await computeTripLinkMetrics(id);
        trips += 1;
        if (opts.onTrip) opts.onTrip(String(id));
        // eslint-disable-next-line no-await-in-loop
        if (opts.yieldBetween) await new Promise((resolve) => setImmediate(resolve));
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[assignment] re-figuring earlier trips', String(driverId), areaCode, err.message);
    }
  }
  return { trips };
}

/**
 * The same, for the API: queued and worked one trip at a time in the background.
 *
 * Each save used to start its own re-figuring at once. A manager assigning a run of areas in a row
 * started a run of them side by side, all CPU-heavy, all in the process that also answers every
 * request — and the panel hung until they were through. Now the save returns straight away and
 * the work joins one queue: the same driver + area queued twice is done once, a trip already
 * re-figured since its assignment was saved is not done again, and the event loop is handed back
 * between trips so requests keep being answered.
 */
const assignmentQueue = { items: [], keys: new Set(), running: false, doneAt: new Map() };

function queueRecomputeForAssignment(projectId, assignments) {
  const now = Date.now();
  for (const { driverId, areaCode } of assignments || []) {
    if (!driverId || !areaCode) continue;
    const key = `${projectId}|${driverId}|${areaCode}`;
    if (assignmentQueue.keys.has(key)) continue;
    assignmentQueue.keys.add(key);
    assignmentQueue.items.push({ key, projectId, driverId, areaCode, queuedAt: now });
  }
  if (!assignmentQueue.running && assignmentQueue.items.length) {
    assignmentQueue.running = true;
    setImmediate(() => drainAssignmentQueue().catch((err) => {
      // eslint-disable-next-line no-console
      console.error('[assignment] background queue', err.message);
    }));
  }
  return assignmentQueue.items.length;
}

async function drainAssignmentQueue() {
  try {
    while (assignmentQueue.items.length) {
      const item = assignmentQueue.items.shift();
      assignmentQueue.keys.delete(item.key);
      // eslint-disable-next-line no-await-in-loop
      await recomputeForAssignment(item.projectId, [item], {
        yieldBetween: true,
        skip: (id) => (assignmentQueue.doneAt.get(id) || 0) >= item.queuedAt,
        onTrip: (id) => assignmentQueue.doneAt.set(id, Date.now()),
      });
    }
  } finally {
    assignmentQueue.running = false;
    assignmentQueue.doneAt.clear();
    // Something queued in the last instant, after the loop saw an empty queue.
    if (assignmentQueue.items.length) queueRecomputeForAssignment(null, []);
  }
}

/** Resolves once the background queue is empty — for tests and scripts. */
async function assignmentQueueIdle() {
  while (assignmentQueue.running || assignmentQueue.items.length) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

module.exports = {
  attributeTripLinks,
  claimInOtherDeliveries,
  computeTripLinkMetrics,
  recomputeForAssignment,
  queueRecomputeForAssignment,
  assignmentQueueIdle,
  rebuildNetworkCoverage,
  releaseLinks,
  // exported for the tests
  analyseTrip,
  figuresFromLedger,
  matchLinks,
  sampleLink,
  routeIndex,
};

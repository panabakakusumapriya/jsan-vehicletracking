const AreaAssignment = require('../models/AreaAssignment');
const WorkArea = require('../models/WorkArea');
const { liveNetworkVersions, resolveAssignedAreas } = require('./liveNetworks');
const User = require('../models/User');
const { bboxOf, bboxUnion, bboxPad, pointInPolygon } = require('../utils/geo');

/**
 * Which polygons a driver held WHILE A TRIP WAS DRIVEN, with geometry ready for point tests.
 *
 * Resolved against the assignment ledger's time range rather than "who holds it now": an area
 * released the morning after still counted on the day, and a trip measured against today's roster
 * would change its numbers every time the roster changed. AreaAssignment is append-only precisely
 * so this question stays answerable.
 *
 * Areas are matched by areaCode against the project's LIVE deliveries, the same rule myAreas and
 * authoriseArea use — a re-import mints new WorkArea ids and would otherwise strand every
 * assignment, and a project can hold several deliveries of different ground at once (see
 * liveNetworks.js).
 */

const D = Math.PI / 180;

/** Live network version(s) the trip could be measured against, best-ranked first. */
async function liveVersionsForTrip(trip) {
  const projectIds = [];
  if (trip.projectId) projectIds.push(String(trip.projectId));
  else {
    // Trips predating the projectId stamp: fall back to what the driver is on today. Documented
    // approximation for legacy rows only; new trips always carry their project.
    const driver = await User.findById(trip.driverId).select('projectIds').lean();
    for (const p of driver?.projectIds || []) projectIds.push(String(p));
  }
  if (!projectIds.length) return [];
  return liveNetworkVersions(projectIds);
}

/**
 * Which live delivery was this trip actually driven in?
 *
 * Asked of the ground first: the delivery whose polygons the route passes through most. Only one
 * delivery can take a trip — the ledger is keyed per version — and choosing by assignment alone put
 * a Victorian trip on the Queensland network whenever the driver also held a Queensland area,
 * crediting nothing. Ties keep the better-ranked delivery, so where a re-delivery overlaps an older
 * copy of the same ground, the current copy wins. A route that touches no polygon at all falls back
 * to the delivery holding the driver's areas, then to the best-ranked one.
 *
 * The driver's own areas come first, though: where the route runs through polygons the driver holds,
 * the delivery holding them is the one, however many smaller zones another delivery has on the same
 * ground. Counting polygons alone let a newer roads-only delivery, where the driver held nothing,
 * take every trip off the delivery that held his areas (Samson, Emerald, 5-9 Dec 2026).
 */
async function pickVersion(versions, areas, samplePoints) {
  if (versions.length === 1) return versions[0];
  if (samplePoints.length && areas.length) {
    const mine = new Map();
    for (const a of areas) {
      const key = String(a.networkVersionId);
      const test = makeAreaTester([prepareArea(a)], 0);
      const n = samplePoints.filter((pt) => test(pt)).length;
      if (n) mine.set(key, (mine.get(key) || 0) + n);
    }
    let bestMine = null;
    for (const v of versions) {
      const n = mine.get(String(v._id)) || 0;
      if (n > 0 && (!bestMine || n > (mine.get(String(bestMine._id)) || 0))) bestMine = v;
    }
    if (bestMine) return bestMine;
  }
  if (samplePoints.length) {
    const hits = await Promise.all(
      versions.map((v) =>
        WorkArea.countDocuments({
          networkVersionId: v._id,
          geometry: { $geoIntersects: { $geometry: { type: 'MultiPoint', coordinates: samplePoints } } },
        }).catch(() => 0)
      )
    );
    let best = -1;
    hits.forEach((n, i) => {
      if (n > 0 && (best < 0 || n > hits[best])) best = i;
    });
    if (best >= 0) return versions[best];
  }
  const holding = versions.find((v) => areas.some((a) => String(a.networkVersionId) === String(v._id)));
  return holding || versions[0];
}

/** Full geometry as a list of polygons, each a list of rings (outer first), plus a bbox. */
function prepareArea(a) {
  const g = a.geometry;
  const polygons = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  let bbox = Array.isArray(a.bbox) && a.bbox.length === 4 ? a.bbox : null;
  if (!bbox) for (const rings of polygons) bbox = bboxUnion(bbox, bboxOf(rings[0]));
  return { _id: a._id, areaCode: a.areaCode, name: a.name, polygons, bbox };
}

/**
 * Returns { networkVersionId, projectId, areas } or null when the trip's project has no live
 * network at all. `areas` is empty when the driver held no polygon during the trip — the caller
 * treats the two cases differently (no_network vs. unassigned), so they are kept apart here.
 */
async function assignedAreasForTrip(trip, samplePoints = []) {
  const versions = await liveVersionsForTrip(trip);
  if (!versions.length) return null;

  const startedAt = new Date(trip.startedAt);
  const endedAt = trip.endedAt ? new Date(trip.endedAt) : new Date();
  // Every assignment not released before the trip began: the ones held DURING it, and the ones
  // made to this driver AFTER it.
  const assignments = await AreaAssignment.find({
    driverId: trip.driverId,
    $or: [{ releasedAt: null }, { releasedAt: { $gte: startedAt } }],
  })
    .select('areaId areaCode assignedAt')
    .lean();
  const held = assignments.filter((a) => new Date(a.assignedAt) <= endedAt);
  const later = assignments.filter((a) => new Date(a.assignedAt) > endedAt);

  const fields = '_id name geometry bbox';
  const [areas, laterAreas] = await Promise.all([
    resolveAssignedAreas(versions, held, fields),
    later.length ? resolveAssignedAreas(versions, later, fields) : [],
  ]);
  const version = await pickVersion(versions, [...areas, ...laterAreas], samplePoints);
  const inVersion = (list) =>
    list.filter((a) => String(a.networkVersionId) === String(version._id)).map(prepareArea);
  const sameProject = new Set(versions.filter((v) => String(v.projectId) === String(version.projectId)).map((v) => String(v._id)));
  const inProject = (list) => list.filter((a) => sameProject.has(String(a.networkVersionId))).map(prepareArea);
  const heldIds = new Set(areas.map((a) => String(a._id)));

  return {
    networkVersionId: version._id,
    projectId: version.projectId,
    // Every live delivery of the same project, the chosen one included. The trip's figures belong
    // to `networkVersionId` alone, but its road coverage is claimed in each of these the route
    // actually drove (linkCoverage.analyseTrip) — deliveries can overlap on the ground.
    liveVersionIds: versions.filter((v) => String(v.projectId) === String(version.projectId)).map((v) => v._id),
    // Held during the trip: these decide the basis, the in/out-of-area split and "outside your
    // area" — what the driver was asked to do at the time.
    areas: inVersion(areas),
    /**
     * Assigned to this driver AFTER the trip. Roads the trip was first to drive inside them count
     * as the driver's assigned UKM, not outside UKM: someone who free-drove a polygon and is then
     * given it did that polygon's work, just early. Only the UKM split uses them.
     */
    laterAreas: inVersion(laterAreas).filter((a) => !areas.some((h) => String(h._id) === String(a._id))),
    /**
     * The same two lists over EVERY live delivery of the project. A trip's figures are measured
     * against these (linkCoverage.computeTripLinkMetrics): where deliveries overlap, a driver's
     * areas can sit in several of them, and a road inside any of them is his assigned work.
     */
    allAreas: inProject(areas),
    allLaterAreas: inProject(laterAreas).filter((a) => !heldIds.has(String(a._id))),
  };
}

/**
 * Distance in metres from a [lon, lat] point to the nearest point on a ring. Local equirectangular
 * projection, like simplifyPath — accurate to well under a metre at the scale of a buffer test.
 * Returns early the moment a segment inside `limit` is found; the exact figure is not needed then.
 */
function distanceToRingMeters(pt, ring, limit) {
  const mx = 111320 * Math.cos(pt[1] * D);
  const my = 110574;
  const px = pt[0] * mx;
  const py = pt[1] * my;
  const limit2 = limit * limit;
  let best = Infinity;
  for (let i = 1; i < ring.length; i++) {
    const ax = ring[i - 1][0] * mx;
    const ay = ring[i - 1][1] * my;
    const dx = ring[i][0] * mx - ax;
    const dy = ring[i][1] * my - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = px - (ax + t * dx);
    const ey = py - (ay + t * dy);
    const d2 = ex * ex + ey * ey;
    if (d2 < best) {
      best = d2;
      if (best <= limit2) return Math.sqrt(best);
    }
  }
  return Math.sqrt(best);
}

/**
 * A predicate: is this [lon, lat] inside any of the areas, counting a point within `bufferMeters`
 * of a boundary as inside. Holes are respected by pointInPolygon; the buffer test walks every ring
 * (holes included — near a hole's edge is near the boundary too).
 *
 * Point-in-polygon first, then the buffer walk only for points that failed it. Rings run to several
 * thousand vertices, so the order matters: the common case (well inside the patch) never pays for
 * the distance scan.
 */
function makeAreaTester(areas, bufferMeters) {
  const prepared = areas.map((a) => ({ ...a, pbox: bboxPad(a.bbox, Math.max(0, bufferMeters)) }));
  const inBox = (pt, [w, s, e, n]) => pt[0] >= w && pt[0] <= e && pt[1] >= s && pt[1] <= n;

  return (pt) => {
    for (const a of prepared) {
      if (!inBox(pt, a.pbox)) continue;
      for (const rings of a.polygons) if (pointInPolygon(pt, rings)) return true;
    }
    if (bufferMeters <= 0) return false;
    for (const a of prepared) {
      if (!inBox(pt, a.pbox)) continue;
      for (const rings of a.polygons) {
        for (const ring of rings) {
          if (distanceToRingMeters(pt, ring, bufferMeters) <= bufferMeters) return true;
        }
      }
    }
    return false;
  };
}

module.exports = { assignedAreasForTrip, makeAreaTester, distanceToRingMeters, prepareArea };

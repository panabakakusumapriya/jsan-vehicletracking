const mongoose = require('mongoose');
const NetworkVersion = require('../models/NetworkVersion');
const WorkArea = require('../models/WorkArea');
const LinkCoverage = require('../models/LinkCoverage');
const AreaAssignment = require('../models/AreaAssignment');

/**
 * Which network deliveries a project is working from RIGHT NOW — for the driver's app and for trip
 * attribution, not just the admin map.
 *
 * "The active version" used to be the answer, and it is wrong for a project whose deliveries are
 * different GROUND rather than re-deliveries of the same ground. PRJ-025 holds Victoria (402 areas),
 * Queensland (330) and a Queensland P2 top-up (134). Importing the top-up activated it and
 * superseded the other two, and from that moment every one of the project's 335 live assignments —
 * 13 drivers — resolved to nothing: their phones drew no polygons and no roads, and their trips
 * were measured against a network 1,000 km away, crediting nothing. The panel kept showing the
 * assignments, because it already read the project this way (resolveNetworkScope), so nothing
 * looked wrong from the office.
 *
 * The rule is the panel's rule, so the two cannot disagree: the active version, plus any superseded
 * one that still holds a live assignment or a coverage ledger. A superseded re-delivery of the same
 * ground carries neither, so it drops out and its duplicate areas never compete. One marked
 * keepLive (imported alongside, not replaced — Vietnam's three priorities) stays in regardless.
 *
 * Returned active-first, then newest-first. That order is what resolves an areaCode present in more
 * than one live delivery: the current copy of an area wins over an older one.
 */
async function liveNetworkVersions(projectIds) {
  const ids = (projectIds || [])
    .map(String)
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  if (!ids.length) return [];

  const all = await NetworkVersion.find({
    projectId: { $in: ids },
    status: { $in: ['active', 'superseded'] },
  })
    .select('_id projectId status createdAt keepLive')
    .lean();
  if (!all.length) return [];

  // Which of the rest hold coverage or a live assignment: two queries for all of them, not two per
  // version (34 round trips on PRJ-025's 17 deliveries, on every my-areas poll from every phone and
  // every trip attributed). distinct() on the leading key of each index is a DISTINCT_SCAN: it hops
  // from one version's first key to the next, never reading the rows in between.
  const unsure = all.filter((v) => !(v.status === 'active' || v.keepLive)).map((v) => v._id);
  const [covIds, asgIds] = unsure.length
    ? await Promise.all([
      LinkCoverage.distinct('networkVersionId', { networkVersionId: { $in: unsure } }),
      AreaAssignment.distinct('networkVersionId', { networkVersionId: { $in: unsure }, releasedAt: null }),
    ])
    : [[], []];
  const held = new Set([...covIds, ...asgIds].map(String));
  const flags = all.map((v) => v.status === 'active' || Boolean(v.keepLive) || held.has(String(v._id)));

  return all
    .filter((_, i) => flags[i])
    .sort(
      (a, b) =>
        (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1) ||
        new Date(b.createdAt) - new Date(a.createdAt)
    );
}

/**
 * The WorkArea rows a set of assignments refers to, one per area, from the live deliveries.
 *
 * Matched by areaCode — the customer's stable id, which survives re-imports — with the raw id kept
 * for rows predating the code snapshot. When a code exists in several live deliveries, the copy in
 * the highest-ranked one (see liveNetworkVersions) is the one returned.
 *
 * An area later CUT along decided ground (workAreaSplit.cutCommittedArea, props.splitFrom.cut) is
 * still the ground the assignment was for: its two zones come back with it, and theirs if one was
 * cut again. Without them a trip re-figured after a cut would find its driver held nothing there,
 * and the work it did would move from assigned UKM to outside UKM. Only cuts: an area a manager
 * split into zones by size keeps the behaviour it always had.
 */
async function resolveAssignedAreas(versions, assignments, select) {
  if (!versions.length || !assignments.length) return [];
  const codes = [...new Set(assignments.map((a) => a.areaCode).filter(Boolean))];
  const legacyIds = assignments.filter((a) => !a.areaCode).map((a) => a.areaId);
  const versionIds = versions.map((v) => v._id);

  const rows = await WorkArea.find({
    networkVersionId: { $in: versionIds },
    $or: [{ areaCode: { $in: codes } }, { _id: { $in: legacyIds } }],
  })
    .select(`${select} areaCode networkVersionId`)
    .lean();
  // The cut zones of those codes, a generation at a time.
  let frontier = codes;
  for (let depth = 0; frontier.length && depth < 8; depth++) {
    // eslint-disable-next-line no-await-in-loop
    const zones = await WorkArea.find({
      networkVersionId: { $in: versionIds },
      'props.splitFrom.code': { $in: frontier },
      'props.splitFrom.cut': true,
    })
      .select(`${select} areaCode networkVersionId`)
      .lean();
    rows.push(...zones);
    frontier = [...new Set(zones.map((z) => z.areaCode))];
  }

  const rank = new Map(versions.map((v, i) => [String(v._id), i]));
  const best = new Map();
  for (const row of rows) {
    const key = row.areaCode || String(row._id);
    const held = best.get(key);
    if (!held || rank.get(String(row.networkVersionId)) < rank.get(String(held.networkVersionId))) {
      best.set(key, row);
    }
  }
  return [...best.values()];
}

module.exports = { liveNetworkVersions, resolveAssignedAreas };

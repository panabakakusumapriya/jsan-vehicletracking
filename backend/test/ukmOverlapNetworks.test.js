// UKM where road networks overlap (linkCoverage.figuresFromLedger, assignedAreas.pickVersion).
//
// Samson Gachunu, 5-9 Dec 2026: five networks over Emerald (his P2 polygons, two copies of the
// highway roads, two roads-only deliveries). Each trip was measured against ONE network, picked by
// polygon count with ties to the newest, so a network where he held no area took his trips and
// his in-area work read as outside UKM or zero: 69.6 km shown against 666.5 km driven.
//
// The rules pinned here:
//   1. the network holding the driver's area wins the pick, however many zones another one has;
//      each road is counted once across networks; inside his area = Assigned, the rest = Outside,
//      and Outside is filled; the trip records what was done (ukmOverlap)
//   2. a manager's clear empties only the network it was made in: the old copy of the same road in
//      another network must not take the re-driven road back from the driver who re-drove it
//   3. a road another network credits to an EARLIER, uncleared drive is not new road, even where
//      this trip is first in a network imported after that drive (no double credit)
//   4. the map-matcher sweep brings trips computed by older code (no ukmOverlap) up to date
//
// Run: node test/ukmOverlapNetworks.test.js
process.env.JWT_SECRET = process.env.JWT_SECRET || 'ukm_overlap_networks_secret_1234567890';
process.env.VALHALLA_ENABLED = 'false';

let passed = 0;
function assert(cond, msg) {
  if (!cond) { console.error('❌ FAIL:', msg); process.exitCode = 1; throw new Error(msg); }
  passed += 1;
  console.log('✅', msg);
}
const near = (a, b) => Math.abs(a - b) < 1;

(async () => {
  const { MongoMemoryServer } = require('mongodb-memory-server');
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri('ukm_overlap_networks_test');

  const { encodePolyline6 } = require('../src/services/valhalla');
  const { attributeTripLinks } = require('../src/services/linkCoverage');
  const { tick } = require('../src/services/mapMatcher');
  const { lineLength } = require('../src/utils/geo');
  const { connectDB } = require('../src/config/db');
  await connectDB();
  const mongoose = require('mongoose');
  const request = require('supertest');
  const { createApp } = require('../src/app');
  const Trip = require('../src/models/Trip');
  const User = require('../src/models/User');
  const Project = require('../src/models/Project');
  const NetworkVersion = require('../src/models/NetworkVersion');
  const WorkArea = require('../src/models/WorkArea');
  const RoadLink = require('../src/models/RoadLink');
  const AreaAssignment = require('../src/models/AreaAssignment');
  const LinkCoverage = require('../src/models/LinkCoverage');
  await RoadLink.syncIndexes();
  await LinkCoverage.syncIndexes();
  await WorkArea.init();
  const app = createApp();

  try {
    // 0.001 deg lat ~ 111 m. Each scenario sits at its own longitude so their roads never touch.
    const line = (lon, a, b) => { const p = []; for (let i = a; i <= b; i++) p.push([lon, 50 + i * 0.001]); return p; };
    const shape = (lon, a, b) => encodePolyline6(line(lon, a, b).map(([ln, lt]) => ({ lat: lt, lon: ln })));
    const box = (lon, a, b) => {
      const [w, e, s, n] = [lon - 0.004, lon + 0.004, 50 + a * 0.001, 50 + b * 0.001];
      return { geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] }, bbox: [w, s, e, n] };
    };
    let seqV = 0;
    const mkVersion = (project, label, status, created) => NetworkVersion.create({
      projectId: project._id, label, status, keepLive: status !== 'active', createdAt: created || new Date(Date.UTC(2026, 0, 1 + ++seqV)),
    });
    const mkArea = (project, version, code, geo) => WorkArea.create({
      projectId: project._id, networkVersionId: version._id, areaCode: code, name: code, ...geo, targetMeters: 1000, targetLinks: 3,
    });
    const mkLink = (project, version, area, linkId, coords) => RoadLink.create({
      projectId: project._id, networkVersionId: version._id, linkId, dirTravel: 'B', areaId: area._id, areaCode: area.areaCode,
      geometry: { type: 'LineString', coordinates: coords }, lengthMeters: lineLength(coords),
    });
    const mkUser = async (project, name, role) => {
      const u = new User({ name, email: `${name}@x.com`, role, projectIds: [project._id] });
      await u.setPassword('pw123456'); await u.save();
      return u;
    };
    const assign = (project, version, area, driver, at) => AreaAssignment.create({
      projectId: project._id, networkVersionId: version._id, areaId: area._id, areaCode: area.areaCode, driverId: driver._id, assignedAt: at,
    });
    let seqT = 0;
    const mkTrip = (project, driver, shapes, startedAt) => Trip.create({
      clientTripId: `t${++seqT}`, driverId: driver._id, projectId: project._id, status: 'completed',
      startedAt, endedAt: new Date(startedAt.getTime() + 10 * 60000), cleanedRouteShapes: shapes,
      cleanedDistanceMeters: 1000, cleanedMatchedRatio: 1, mapMatchStatus: 'matched', distanceMeters: 1000,
    });
    const outside = (t) => Math.max(0, (t.linkUkmNetworkMeters || 0) - (t.linkUkmMeters || 0));

    /* ── 1. the wrong network no longer takes the trip; each road once; outside filled ── */
    {
      const lon = 8;
      const p = await Project.create({ name: 'QLD' });
      const P2 = await mkVersion(p, 'QLD-P2', 'superseded');
      const H = await mkVersion(p, 'QLD-highways', 'superseded');
      const FC = await mkVersion(p, 'New area QLD FC5', 'active');
      const big = await mkArea(p, P2, 'BIG', box(lon, -0.5, 6.2));
      const hz = await mkArea(p, H, 'HWY', box(lon, 1.8, 4.2));
      const z1 = await mkArea(p, FC, 'Z1', box(lon, -0.5, 2.5));
      const z2 = await mkArea(p, FC, 'Z2', box(lon, 2.5, 5));
      const z3 = await mkArea(p, FC, 'Z3', box(lon, 5, 8.5));
      for (const [v, a] of [[P2, big], [FC, z1]]) await mkLink(p, v, a, 'L1', line(lon, 0, 2));
      for (const [v, a] of [[P2, big], [FC, z2], [H, hz]]) await mkLink(p, v, a, 'L2', line(lon, 2, 4));
      await mkLink(p, P2, big, 'L3', line(lon, 4, 6));
      await mkLink(p, FC, z2, 'L3', line(lon, 4, 6));
      await mkLink(p, FC, z3, 'L4', line(lon, 6, 8));
      const len = (a, b) => lineLength(line(lon, a, b));
      const samson = await mkUser(p, 'samson', 'user');
      await assign(p, P2, big, samson, new Date('2026-01-01'));

      const trip = await mkTrip(p, samson, [shape(lon, 0, 8)], new Date('2026-12-08T00:00:00Z'));
      await attributeTripLinks(trip._id);
      const t = await Trip.findById(trip._id).lean();
      assert(String(t.assignedNetworkVersionId) === String(P2._id),
        'the trip is filed under the network holding his area (QLD-P2), not the newer one with more zones');
      assert(t.ukmBasis === 'assigned' && near(t.linkUkmMeters, len(0, 6)),
        `Assigned UKM = his three in-area roads, each once (${Math.round(t.linkUkmMeters)} m, expected ${Math.round(len(0, 6))} m)`);
      assert(near(outside(t), len(6, 8)), `Outside UKM is filled: the road outside his area (${Math.round(outside(t))} m)`);
      assert(near(t.linkUkmNetworkMeters, len(0, 8)), 'total new road counts every road once, however many networks hold it');
      assert(t.ukmOverlap && t.ukmOverlap.networks.length === 3 && t.ukmOverlap.networks.includes('QLD-highways'),
        `the trip records the overlap: ${JSON.stringify(t.ukmOverlap && t.ukmOverlap.networks)}`);
      assert(near(t.ukmOverlap.sharedMeters, len(0, 6)) && near(t.ukmOverlap.copiesMeters, len(0, 2) + 2 * len(2, 4) + len(4, 6)),
        'and how much road it found in more than one network, and the duplicate copies left out');
      assert(t.ukmOverlap.areaNetworks.length === 1 && t.ukmOverlap.areaNetworks[0] === 'QLD-P2', 'and which network held his area');
      assert(t.linkUkmShapes.length === 3, 'the three assigned roads are drawn');
      const inArea = t.inAreaMeters != null && t.inAreaMeters > t.outAreaMeters;
      assert(inArea, 'the in/out-of-area split is measured against his area');
    }

    /* ── 2. a clear in one network does not let the other copy take the road back ── */
    {
      const lon = 9;
      const p = await Project.create({ name: 'QLD clear' });
      const P2 = await mkVersion(p, 'P2', 'superseded');
      const FC = await mkVersion(p, 'FC34 copy', 'active');
      const area = await mkArea(p, P2, 'CHW', box(lon, -0.5, 2.5));
      const zone = await mkArea(p, FC, 'ZC', box(lon, -0.5, 2.5));
      await mkLink(p, P2, area, 'C1', line(lon, 0, 2));
      await mkLink(p, FC, zone, 'C1', line(lon, 0, 2));
      const sam = await mkUser(p, 'sam2', 'user');
      const samson = await mkUser(p, 'samson2', 'user');
      const boss = await mkUser(p, 'boss2', 'manager');
      const token = (await request(app).post('/api/auth/login').send({ email: 'boss2@x.com', password: 'pw123456' })).body.token;

      const old = await mkTrip(p, sam, [shape(lon, 0, 2)], new Date('2026-11-01T00:00:00Z'));
      await attributeTripLinks(old._id);
      const clear = await request(app).post(`/api/network/versions/${P2._id}/areas/${area._id}/clear-coverage`)
        .set('Authorization', `Bearer ${token}`).send({ confirm: true });
      assert(clear.status === 200, `the manager clears the area in P2 (${clear.status})`);
      assert(await LinkCoverage.exists({ networkVersionId: FC._id, linkId: 'C1' }), 'the other network still holds the old drive of the same road');
      await assign(p, P2, area, samson, new Date('2026-12-04T08:00:00Z'));

      // Driven AFTER the clear (the clear is stamped with the real clock).
      const trip = await mkTrip(p, samson, [shape(lon, 0, 2)], new Date(Date.now() + 2000));
      await attributeTripLinks(trip._id);
      const t = await Trip.findById(trip._id).lean();
      assert(near(t.linkUkmMeters, lineLength(line(lon, 0, 2))),
        `the re-driven road is his Assigned UKM, not taken back by the old copy (${Math.round(t.linkUkmMeters || 0)} m)`);
      assert(!t.ukmOverlap || t.ukmOverlap.earlierMeters === 0, 'and nothing is reported as driven earlier');
    }

    /* ── 3. an earlier uncleared drive in another network: not new road, no double credit ── */
    {
      const lon = 10;
      const p = await Project.create({ name: 'QLD dup' });
      const FC = await mkVersion(p, 'FC5', 'active', new Date('2026-01-01'));
      const zone = await mkArea(p, FC, 'ZE', box(lon, -0.5, 2.5));
      await mkLink(p, FC, zone, 'E1', line(lon, 0, 2));
      const sam = await mkUser(p, 'sam3', 'user');
      const samson = await mkUser(p, 'samson3', 'user');
      const old = await mkTrip(p, sam, [shape(lon, 0, 2)], new Date('2026-11-01T00:00:00Z'));
      await attributeTripLinks(old._id);
      // A delivery imported AFTER Sam's drive holds the same road; its ledger never saw that drive.
      const N2 = await mkVersion(p, 'P3 later import', 'superseded', new Date('2026-12-01'));
      const area = await mkArea(p, N2, 'EA', box(lon, -0.5, 2.5));
      await mkLink(p, N2, area, 'E1', line(lon, 0, 2));
      await assign(p, N2, area, samson, new Date('2026-12-02'));

      const trip = await mkTrip(p, samson, [shape(lon, 0, 2)], new Date('2026-12-07T00:00:00Z'));
      await attributeTripLinks(trip._id);
      const t = await Trip.findById(trip._id).lean();
      assert((t.linkUkmMeters || 0) === 0 && (t.linkUkmNetworkMeters || 0) === 0,
        'a road another network credits to an earlier drive is not new road for this trip');
      assert(t.ukmOverlap && near(t.ukmOverlap.earlierMeters, lineLength(line(lon, 0, 2))),
        'and the trip says so, for the manager');
    }

    /* ── 4. the sweep brings trips from older code up to date ── */
    {
      const stale = await Trip.findOne({ clientTripId: 't1' }).lean();
      await Trip.updateOne({ _id: stale._id }, { $unset: { ukmOverlap: 1 }, $set: { linkUkmMeters: 0 } });
      const counts = await tick({ sweep: true });
      const t = await Trip.findById(stale._id).lean();
      assert(counts.ukmUpgraded >= 1 && 'ukmOverlap' in t && t.linkUkmMeters > 0,
        `the map-matcher sweep re-counts a trip with no ukmOverlap (${counts.ukmUpgraded} upgraded)`);
      const again = await tick({ sweep: true });
      assert(!again.ukmUpgraded, 'and has nothing left to do on the next sweep');
    }

    console.log(`\n🎉 UKM ACROSS OVERLAPPING NETWORKS — ${passed} assertions passed`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    await mongod.stop();
  }
})();

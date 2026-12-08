// Clearing ONE DAY of driven data in an area, for one driver or all (services/coverageReset.js,
// window on models/CoverageReset.js).
//
// The rule under test: that day's driving no longer counts in the area, for good (a re-match or a
// full rebuild does not bring it back); a road that day won but another day also drove goes to that
// other day's trip instead of back to "to drive"; every other day, and every other driver, is
// untouched. Days are the area's own calendar days.
//
// Run: node test/coverageResetDay.test.js
process.env.JWT_SECRET = process.env.JWT_SECRET || 'coverage_reset_day_test_secret_1234567890';
process.env.VALHALLA_ENABLED = 'false';

let passed = 0;
function assert(cond, msg) {
  if (!cond) { console.error('❌ FAIL:', msg); process.exitCode = 1; throw new Error(msg); }
  passed += 1;
  console.log('✅', msg);
}
const tick = () => new Promise((r) => setTimeout(r, 150));

(async () => {
  const { MongoMemoryServer } = require('mongodb-memory-server');
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri('coverage_reset_day_test');

  const { encodePolyline6 } = require('../src/services/valhalla');
  const { attributeTripLinks, rebuildNetworkCoverage } = require('../src/services/linkCoverage');
  const { lineLength } = require('../src/utils/geo');
  const { formatDateInZone } = require('../src/utils/timezone');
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
  const CoverageReset = require('../src/models/CoverageReset');
  const AuditLog = require('../src/models/AuditLog');
  await RoadLink.syncIndexes();
  await LinkCoverage.syncIndexes();
  await WorkArea.init();
  const app = createApp();

  // One area at lon 8, lat 50 (Europe/Berlin): three streets W1, W2, W3. 0.001° lat ≈ 111 m.
  const line = (lon, a, b) => { const p = []; for (let i = a; i <= b; i++) p.push([lon, 50 + i * 0.001]); return p; };
  const shape = (lon, a, b) => encodePolyline6(line(lon, a, b).map(([ln, lt]) => ({ lat: lt, lon: ln })));
  const project = await Project.create({ name: 'HE Drive' });
  const version = await NetworkVersion.create({ projectId: project._id, label: 'v1', status: 'active' });
  const west = await WorkArea.create({
    projectId: project._id, networkVersionId: version._id, areaCode: 'WEST', name: 'Westside',
    geometry: { type: 'Polygon', coordinates: [[[7.99, 49.999], [8.01, 49.999], [8.01, 50.005], [7.99, 50.005], [7.99, 49.999]]] },
    bbox: [7.99, 49.999, 8.01, 50.005], targetMeters: 1000, targetLinks: 3,
  });
  const mkLink = (linkId, coords) => RoadLink.create({
    projectId: project._id, networkVersionId: version._id, linkId, dirTravel: 'B', areaId: west._id, areaCode: 'WEST',
    geometry: { type: 'LineString', coordinates: coords }, lengthMeters: lineLength(coords),
  });
  await mkLink('W1', line(8, 0, 2));
  await mkLink('W2', line(8, 2, 4));
  await mkLink('W3', line(8.003, 0, 2));

  const mkUser = async (name, role) => {
    const u = new User({ name, email: `${name}@x.com`, role, projectIds: [project._id] });
    await u.setPassword('pw123456'); await u.save();
    const token = (await request(app).post('/api/auth/login').send({ email: `${name}@x.com`, password: 'pw123456' })).body.token;
    return { user: u, as: (r) => r.set('Authorization', `Bearer ${token}`) };
  };
  const boss = await mkUser('boss', 'manager');
  const ravi = await mkUser('ravi', 'user');
  const sam = await mkUser('sam', 'user');
  await AreaAssignment.create({ projectId: project._id, networkVersionId: version._id, areaId: west._id, driverId: ravi.user._id, areaCode: 'WEST', assignedAt: new Date('2026-01-01') });

  let seq = 0;
  const mkTrip = (who, shapes, startedAt) => Trip.create({
    clientTripId: `d${++seq}`, driverId: who.user._id, projectId: project._id, status: 'completed',
    startedAt, endedAt: new Date(startedAt.getTime() + 10 * 60000), cleanedRouteShapes: shapes,
    cleanedDistanceMeters: 0, cleanedMatchedRatio: 1, mapMatchStatus: 'matched', distanceMeters: 0,
  });
  const owner = async (linkId) => (await LinkCoverage.findOne({ networkVersionId: version._id, linkId }).lean())?.firstTripId;
  const url = (what) => `/api/network/versions/${version._id}/areas/${west._id}/${what}`;
  const reload = (t) => Trip.findById(t._id).lean();

  // Two days ago (noon UTC = 13:00 in Berlin): Ravi drives W1 and W2.
  const dayAAt = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() - 2, 12));
  const dayBAt = new Date(dayAAt.getTime() + 86400000);
  const dayA = formatDateInZone(dayAAt, 'Europe/Berlin');
  const dayB = formatDateInZone(dayBAt, 'Europe/Berlin');
  const tA = await mkTrip(ravi, [shape(8, 0, 4)], dayAAt);
  // Yesterday: Ravi drives W3, and W2 again.
  const tB = await mkTrip(ravi, [shape(8.003, 0, 2), shape(8, 2, 4)], dayBAt);
  // Just now: Sam drives W1.
  const tNow = await mkTrip(sam, [shape(8, 0, 2)], new Date(Date.now() - 15 * 60000));
  for (const t of [tA, tB, tNow]) await attributeTripLinks(t._id);
  assert(String(await owner('W1')) === String(tA._id) && String(await owner('W2')) === String(tA._id) && String(await owner('W3')) === String(tB._id),
    'before: the day-A trip owns W1 and W2, the day-B trip W3');

  /* ── the days list ── */
  const days = await boss.as(request(app).get(url('driven-days')));
  assert(days.status === 200 && days.body.timezone === 'Europe/Berlin', `days are the area's own (${days.body.timezone})`);
  const dA = days.body.days.find((d) => d.date === dayA);
  const dB = days.body.days.find((d) => d.date === dayB);
  assert(dA && dA.links === 2 && dA.byDriver.length === 1 && dA.byDriver[0].name === 'ravi', `day A lists Ravi's 2 new roads (${JSON.stringify(dA)})`);
  assert(dB && dB.links === 1, 'day B lists the 1 road it added (re-driving W2 adds nothing)');
  assert(days.body.days[0].date >= days.body.days[days.body.days.length - 1].date, 'newest day first');
  assert((await ravi.as(request(app).get(url('driven-days')))).status === 403, 'a driver may not read it');

  /* ── refusals ── */
  const tomorrow = formatDateInZone(new Date(Date.now() + 2 * 86400000), 'Europe/Berlin');
  const future = await boss.as(request(app).post(url('clear-coverage'))).send({ confirm: true, date: tomorrow, driverId: String(ravi.user._id) });
  assert(future.status === 400 && /not happened/.test(future.body.error), 'a day in the future is refused');
  const bad = await boss.as(request(app).post(url('clear-coverage'))).send({ confirm: true, date: '6 Dec' });
  assert(bad.status === 400 && (await CoverageReset.countDocuments()) === 0, 'a malformed date is refused and nothing is written');

  /* ── clear Ravi's day A only ── */
  const res = await boss.as(request(app).post(url('clear-coverage'))).send({ confirm: true, date: dayA, driverId: String(ravi.user._id), note: 'GPS drift' });
  assert(res.status === 200 && res.body.clearedLinks === 2 && res.body.date === dayA && res.body.timezone === 'Europe/Berlin', `day A cleared: ${res.body.clearedLinks} roads`);
  assert(String(await owner('W2')) === String(tB._id), 'W2 (driven again yesterday) now belongs to yesterday\'s trip');
  assert(String(await owner('W1')) === String(tNow._id), 'W1 (driven again today by Sam) now belongs to Sam\'s trip');
  assert(res.body.recreditedLinks === 2, 'the answer says both roads are still driven, by other days');
  assert(String(await owner('W3')) === String(tB._id), 'yesterday\'s own road is untouched');
  assert((await reload(tA)).linkUkmMeters === 0, 'the day-A trip is no longer credited with anything here');
  assert((await reload(tB)).linkUkmMeters > 0, 'yesterday\'s trip is credited, now with W2 as well');
  const rec = await CoverageReset.findOne({ windowDate: dayA }).lean();
  assert(rec && String(rec.clearedDriverId) === String(ravi.user._id) && rec.timezone === 'Europe/Berlin' && rec.note === 'GPS drift', 'the clear is on record with its day, driver and reason');

  /* ── it stays cleared, and only that day ── */
  await attributeTripLinks(tA._id);
  assert(String(await owner('W1')) === String(tNow._id) && String(await owner('W2')) === String(tB._id), 're-running the day-A trip does not win its roads back');
  await rebuildNetworkCoverage(version._id);
  assert(String(await owner('W1')) === String(tNow._id) && String(await owner('W2')) === String(tB._id) && String(await owner('W3')) === String(tB._id),
    'a full rebuild keeps day A out and every other day in');

  /* ── another driver's day, and a day with nothing ── */
  const none = await boss.as(request(app).post(url('clear-coverage'))).send({ confirm: true, date: dayB, driverId: String(sam.user._id) });
  assert(none.status === 200 && none.body.clearedLinks === 0 && String(await owner('W3')) === String(tB._id), 'clearing Sam\'s day B (he drove nothing then) touches nothing of Ravi\'s');
  const tomorrowOfSam = await boss.as(request(app).post(url('clear-coverage'))).send({ confirm: true, date: formatDateInZone(new Date(), 'Europe/Berlin'), driverId: String(sam.user._id) });
  assert(tomorrowOfSam.status === 200 && (await owner('W1')) == null, 'clearing Sam\'s today: W1 has no other drive left, so it is "to drive" again');

  /* ── the card and the activity log ── */
  const card = await boss.as(request(app).get(url('coverage')));
  assert(card.body.lastCleared && card.body.lastCleared.driverName === 'sam' && card.body.lastCleared.date, 'the area card says whose day was cleared, and which');
  await tick();
  const log = await AuditLog.findOne({ action: 'coverage.clear', ok: true }).sort({ at: 1 }).lean();
  assert(log && log.summary.startsWith(`Cleared ravi's driving on ${dayA} in area Westside (WEST)`), `the activity log names the driver and the day (${log && log.summary})`);

  /* ── a whole clear still works as before ── */
  const whole = await boss.as(request(app).post(url('clear-coverage'))).send({ confirm: true });
  assert(whole.status === 200 && (await LinkCoverage.countDocuments({ areaId: west._id })) === 0, 'a whole clear (no date) still empties the area');
  assert((await Trip.countDocuments({})) === 3, 'no trip was deleted by any of it');

  console.log(`\n${passed} assertions passed`);
  await mongoose.disconnect();
  await mongod.stop();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

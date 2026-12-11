// Driven roads by functional class: GET /api/network/versions/:id/driven-roads and the Coverage
// summary's combined.byFuncClass.
//
// Covers: one class as a KML with only that class's driven roads (undriven ones left out), the
// class colour and the customer's fields (LINK_ID, street, class, length, area, local first-driven
// date, delivery); a road shared by two deliveries written once and credited to the active one;
// every class as a zip of one KML per class (a delivery with no class in its own file); 404 for a
// class with nothing driven, 400 for a bad class; per-class km each road once; drivers and other
// projects' managers refused.
// Run: node test/drivenRoadsExport.test.js
const zlib = require('zlib');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'driven_roads_test_secret_1234567890';
process.env.LEDGER_MEMO_MS = '0';

let passed = 0;
function assert(cond, msg) {
  if (!cond) { console.error('❌ FAIL:', msg); process.exitCode = 1; throw new Error(msg); }
  passed += 1;
  console.log('✅', msg);
}

/** The files in a zip, by name (archiver writes data descriptors, so read the central directory). */
function unzip(buf) {
  const out = {};
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.slice(at + 46, at + 46 + nameLen).toString('utf8');
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.slice(dataAt, dataAt + size);
    out[name] = (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const placemarks = (kml) => kml.split('<Placemark>').slice(1);
const field = (pm, name) => (new RegExp(`<SimpleData name="${name}">([^<]*)</SimpleData>`).exec(pm) || [])[1];
const linkIds = (kml) => placemarks(kml).map((pm) => field(pm, 'LINK_ID')).sort();

(async () => {
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri('driven_roads_test');
  const { connectDB } = require('../src/config/db');
  await connectDB();
  const mongoose = require('mongoose');
  const request = require('supertest');
  const { createApp } = require('../src/app');
  const User = require('../src/models/User');
  const Project = require('../src/models/Project');
  const NetworkVersion = require('../src/models/NetworkVersion');
  const WorkArea = require('../src/models/WorkArea');
  const RoadLink = require('../src/models/RoadLink');
  const LinkCoverage = require('../src/models/LinkCoverage');
  const { lineLength } = require('../src/utils/geo');
  await Promise.all([WorkArea.init(), RoadLink.init(), LinkCoverage.init()]);
  const app = createApp();

  const project = await Project.create({ name: 'HE Drive' });
  const other = await Project.create({ name: 'Elsewhere' });
  // Auckland: the main delivery (active) and a top-up (kept live) that shares link 200.
  const main = await NetworkVersion.create({ projectId: project._id, label: 'AKL main', status: 'active', region: 'New Zealand' });
  const topUp = await NetworkVersion.create({ projectId: project._id, label: 'AKL top-up', status: 'superseded', keepLive: true, region: 'New Zealand' });
  const box = { type: 'Polygon', coordinates: [[[174.7, -36.9], [174.8, -36.9], [174.8, -36.8], [174.7, -36.8], [174.7, -36.9]]] };
  const area = await WorkArea.create({ projectId: project._id, networkVersionId: main._id, areaCode: 'AKL-01', name: 'Ponsonby', geometry: box, bbox: [174.7, -36.9, 174.8, -36.8] });

  const mk = (v, linkId, coords, fc, name = null, a = null) => RoadLink.create({
    projectId: project._id, networkVersionId: v._id, linkId, name, dirTravel: 'B', funcClass: fc,
    areaId: a ? a._id : null, areaCode: a ? a.areaCode : null,
    geometry: { type: 'LineString', coordinates: coords }, lengthMeters: lineLength(coords),
  });
  const L = {
    motorway: await mk(main, '101', [[174.71, -36.81], [174.72, -36.82]], 1, 'Southern Motorway', area),
    ponsonby: await mk(main, '300', [[174.7412345678, -36.8512345678], [174.742, -36.852], [174.743, -36.853]], 3, 'Ponsonby Rd', area),
    karangahape: await mk(main, '301', [[174.75, -36.86], [174.751, -36.861]], 3, 'Karangahape Rd & Co', area),
    undriven3: await mk(main, '302', [[174.76, -36.87], [174.761, -36.871]], 3, 'Never Driven St', area),
    lane: await mk(main, '500', [[174.77, -36.88], [174.771, -36.881]], 5, null, area),
    sharedMain: await mk(main, '200', [[174.78, -36.89], [174.781, -36.891]], 3, 'Shared Ave', area),
    sharedTop: await mk(topUp, '200', [[174.78, -36.89], [174.781, -36.891]], 3, 'Shared Ave', null),
    topOnly: await mk(topUp, '700', [[174.79, -36.80], [174.791, -36.801]], null, 'Unclassed Way', null),
  };

  const mkUser = async (name, role, p = project) => {
    const u = new User({ name, email: `${name}@x.com`, role, projectIds: [p._id] });
    await u.setPassword('pw123456');
    await u.save();
    const token = (await request(app).post('/api/auth/login').send({ email: `${name}@x.com`, password: 'pw123456' })).body.token;
    return { user: u, as: (r) => r.set('Authorization', `Bearer ${token}`) };
  };
  const boss = await mkUser('boss', 'manager');
  const ravi = await mkUser('ravi', 'user');
  const stranger = await mkUser('stranger', 'manager', other);

  const trip = new mongoose.Types.ObjectId();
  // 13:00 UTC on 1 Aug is 01:00 on 2 Aug in Auckland: the file must say the 2nd.
  const firstAt = new Date('2026-08-01T13:00:00Z');
  const cover = (v, link, extra = {}) => LinkCoverage.create({
    projectId: project._id, networkVersionId: v._id, linkId: link.linkId, lengthMeters: link.lengthMeters,
    areaId: link.areaId, funcClass: link.funcClass, firstTripId: trip, firstDriverId: ravi.user._id, firstAt, ...extra,
  });
  await cover(main, L.motorway);
  await cover(main, L.ponsonby);
  await cover(main, L.karangahape);
  await cover(main, L.lane);
  await cover(main, L.sharedMain);
  await cover(topUp, L.sharedTop);
  await cover(topUp, L.topOnly);
  // A ledger row for a road the delivery no longer holds: nothing to draw, left out.
  await LinkCoverage.create({ projectId: project._id, networkVersionId: main._id, linkId: 'gone', lengthMeters: 5, funcClass: 3, firstTripId: trip, firstDriverId: ravi.user._id, firstAt });

  const get = (who, path) => who.as(request(app).get(`/api/network${path}`)).buffer(true).parse((r, cb) => {
    const chunks = [];
    r.on('data', (c) => chunks.push(c));
    r.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  const json = (res) => JSON.parse(res.body.toString('utf8'));

  console.log('\n── one class ──');
  const fc3 = await get(boss, `/versions/${project._id}/driven-roads?fc=3`);
  assert(fc3.status === 200, `FC3 exports (got ${fc3.status})`);
  assert(/google-earth\.kml/.test(fc3.headers['content-type']) && /driven-roads_New-Zealand_FC3_\d{4}-\d{2}-\d{2}\.kml"/.test(fc3.headers['content-disposition']),
    `served as a KML named for the region and class (got ${fc3.headers['content-disposition']})`);
  const k3 = fc3.body.toString('utf8');
  assert(linkIds(k3).join() === '200,300,301', `only FC3 roads that are driven, the shared one once, the vanished one left out (got ${linkIds(k3).join()})`);
  assert(!k3.includes('Never Driven St'), 'an undriven FC3 road is not in the file');
  assert(k3.includes('<color>ffd326c0</color>'), 'FC3 lines in the map\'s FC3 magenta, as KML aabbggrr');
  const pon = placemarks(k3).find((pm) => field(pm, 'LINK_ID') === '300');
  assert(field(pon, 'ST_NAME') === 'Ponsonby Rd' && field(pon, 'FUNC_CLASS') === '3' && field(pon, 'AREA') === 'AKL-01',
    'each road carries its street, class and area');
  assert(field(pon, 'FIRST_DRIVEN') === '2026-08-02', `first driven as the Auckland date, not UTC (got ${field(pon, 'FIRST_DRIVEN')})`);
  assert(Math.abs(Number(field(pon, 'LENGTH_M')) - L.ponsonby.lengthMeters) < 0.1, 'and its length in metres');
  assert(pon.includes('174.741235,-36.851235 174.742000,-36.852000 174.743000,-36.853000'), 'every vertex, to 6 decimals (≈0.1 m)');
  const shared = placemarks(k3).find((pm) => field(pm, 'LINK_ID') === '200');
  assert(field(shared, 'DELIVERY') === 'AKL main', 'a road in two deliveries is credited to the active one');
  assert(k3.includes('Karangahape Rd &amp; Co'), 'text is XML-escaped');
  assert(!k3.includes('—'), 'no em dash in the file');

  const one = await get(boss, `/versions/${topUp._id}/driven-roads?fc=3`);
  assert(one.status === 200 && linkIds(one.body.toString('utf8')).join() === '200' && /AKL-top-up_FC3/.test(one.headers['content-disposition']),
    'scoped to one delivery, only that delivery\'s roads, named after it');

  console.log('\n── every class ──');
  const all = await get(boss, `/versions/${project._id}/driven-roads`);
  assert(all.status === 200 && all.headers['content-type'] === 'application/zip' && /_FC1-FC5_.*\.zip"/.test(all.headers['content-disposition']),
    'without a class: a zip');
  const files = unzip(all.body);
  const names = Object.keys(files).map((n) => n.replace(/^driven-roads_New-Zealand_|_\d{4}-\d{2}-\d{2}\.kml$/g, ''));
  assert(names.join() === 'FC1,FC3,FC5,no-class', `one KML per class with driven road, in order, none for an empty class (got ${names.join()})`);
  const fileFor = (k) => files[Object.keys(files).find((n) => n.includes(`_${k}_`))];
  assert(linkIds(fileFor('FC1')).join() === '101' && linkIds(fileFor('FC5')).join() === '500' && linkIds(fileFor('no-class')).join() === '700',
    'each file holds its own class\'s roads');
  assert(linkIds(fileFor('FC3')).join() === '200,300,301', 'the FC3 file in the zip is the same as the FC3 download');
  assert(!/FUNC_CLASS/.test(placemarks(fileFor('no-class'))[0]), 'a road with no class says none rather than a made-up one');
  const lane = placemarks(fileFor('FC5'))[0];
  assert(/<name>500<\/name>/.test(lane), 'a road with no street name is named by its link id');

  console.log('\n── nothing to export / bad input ──');
  const none = await get(boss, `/versions/${project._id}/driven-roads?fc=2`);
  assert(none.status === 404 && /No FC2 road has been driven/.test(json(none).error), 'a class with nothing driven: 404 that says so');
  const bad = await get(boss, `/versions/${project._id}/driven-roads?fc=9`);
  assert(bad.status === 400, 'a class that does not exist: 400');

  console.log('\n── who may ──');
  const drv = await get(ravi, `/versions/${project._id}/driven-roads?fc=3`);
  assert(drv.status === 403, `a driver is refused (got ${drv.status})`);
  const out = await get(stranger, `/versions/${project._id}/driven-roads?fc=3`);
  assert(out.status === 403, `another project's manager is refused (got ${out.status})`);

  console.log('\n── per-class km in the summary ──');
  const sum = await get(boss, `/versions/${project._id}`);
  const rows = json(sum).coverage.combined.byFuncClass;
  const row = (fc) => rows.find((r) => r.funcClass === fc);
  assert(rows.map((r) => r.funcClass).join() === '1,3,5,', `classes in order, no class last (got ${rows.map((r) => r.funcClass).join()})`);
  const want3 = L.ponsonby.lengthMeters + L.karangahape.lengthMeters + L.sharedMain.lengthMeters + 5;
  assert(Math.abs(row(3).coveredMeters - want3) < 0.01 && row(3).coveredLinks === 4,
    'FC3 driven: each road once (the shared road counted one time)');
  assert(row(3).targetLinks === 4 && Math.abs(row(3).targetMeters - (L.ponsonby.lengthMeters + L.karangahape.lengthMeters + L.undriven3.lengthMeters + L.sharedMain.lengthMeters)) < 0.01,
    'FC3 network: every FC3 road once, driven or not');
  assert(row(1).coveredLinks === 1 && row(5).coveredLinks === 1, 'FC1 and FC5 counted');
  const total = json(sum).coverage.combined;
  assert(Math.abs(rows.reduce((s, r) => s + r.coveredMeters, 0) - total.coveredMeters) < 0.01, 'the classes add up to the headline');

  console.log(`\n${passed} checks passed`);
  await mongoose.disconnect();
  await mongod.stop();
})().catch(async (err) => {
  console.error(err);
  process.exitCode = 1;
  try { await require('mongoose').disconnect(); } catch { /* already gone */ }
  process.exit(1);
});

// A full upload batch must finish inside the phone's 30 s timeout even when the database is slow.
//
// The field case (14 Dec 2026): each database round trip rose to about 150 ms, ingest stored points
// one at a time, so a 200-point batch took over 30 s. The phone gave up, re-sent the same 200, and
// no backlog could drain. Here every round trip is delayed 150 ms by a small TCP proxy.
//
// Run: node test/ingestBatch.test.js
// Compare another copy of the controller: INGEST_CONTROLLER=<file> node test/ingestBatch.test.js
const net = require('net');
const fs = require('fs');
const Module = require('module');
const { MongoMemoryServer } = require('mongodb-memory-server');

const ROUND_TRIP_MS = 150;
const PHONE_TIMEOUT_MS = 30 * 1000; // Uploader.kt readTimeout
let delayMs = 0;

let passed = 0;
function assert(cond, msg) {
  if (!cond) { console.error('❌ FAIL:', msg); process.exitCode = 1; throw new Error(msg); }
  passed += 1;
  console.log('✅', msg);
}

/** Forwards to the database, holding each chunk of its replies for delayMs (order kept). */
function slowProxy(targetPort) {
  const server = net.createServer((client) => {
    const db = net.connect(targetPort, '127.0.0.1');
    client.setNoDelay(true); db.setNoDelay(true);
    client.pipe(db);
    db.on('data', (chunk) => setTimeout(() => { if (!client.destroyed) client.write(chunk); }, delayMs));
    db.on('close', () => client.destroy());
    client.on('close', () => db.destroy());
    client.on('error', () => {}); db.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

(async () => {
  const mongod = await MongoMemoryServer.create();
  const proxy = await slowProxy(mongod.instanceInfo.port);
  process.env.MONGODB_URI = `mongodb://127.0.0.1:${proxy.address().port}/ingest_batch_test?directConnection=true`;
  process.env.JWT_SECRET = 'ingest_batch_test_secret_1234567890';
  const { connectDB } = require('../src/config/db');
  await connectDB();
  const mongoose = require('mongoose');
  const request = require('supertest');
  const User = require('../src/models/User');
  const Trip = require('../src/models/Trip');
  const LocationPoint = require('../src/models/LocationPoint');
  const RejectedPoint = require('../src/models/RejectedPoint');
  await Trip.init(); await LocationPoint.init(); await RejectedPoint.init();

  if (process.env.INGEST_CONTROLLER) {
    const real = require.resolve('../src/controllers/tracking.controller');
    const mod = new Module(real, module);
    mod.filename = real;
    mod.paths = module.paths;
    require.cache[real] = mod;
    mod._compile(fs.readFileSync(process.env.INGEST_CONTROLLER, 'utf8'), real);
    mod.loaded = true;
    console.log('(using', process.env.INGEST_CONTROLLER, ')');
  }
  const { createApp } = require('../src/app');
  const app = createApp();

  const driver = new User({ name: 'D', email: 'd@x.com', role: 'user', timezone: 'Pacific/Auckland' });
  await driver.setPassword('pw123456'); await driver.save();
  const token = (await request(app).post('/api/auth/login').send({ email: 'd@x.com', password: 'pw123456' })).body.token;
  const ingest = async (points) => {
    const t = Date.now();
    const r = await request(app).post('/api/tracking/ingest').set('Authorization', `Bearer ${token}`).send({ points });
    return { status: r.status, body: r.body, ms: Date.now() - t };
  };
  const t0 = Date.now() - 60 * 60 * 1000;
  const pt = (trip, i, extra = {}) => ({
    clientId: `${trip}-${i}`, clientTripId: trip, lat: -43.5 + i * 0.0002, lon: 172.6, speedKmh: 40,
    accuracy: 5, recordedAt: new Date(t0 + i * 3000).toISOString(), tripStatus: 'active', ...extra,
  });
  const batch = (trip, from, n) => Array.from({ length: n }, (_, i) => pt(trip, from + i));
  const tripOf = (key) => Trip.findOne({ clientTripId: key }).lean();

  // ── Speed, with the database as slow as it was in the field ─────────────────
  delayMs = ROUND_TRIP_MS;
  const small = await ingest(batch('slow', 0, 3));
  const full = await ingest(batch('slow', 3, 200));
  const again = await ingest(batch('slow', 3, 200));
  delayMs = 0;
  console.log(`   3 points ${small.ms} ms · 200 points ${full.ms} ms · the same 200 re-sent ${again.ms} ms`);
  const slow = await tripOf('slow');
  console.log(`   trip: ${slow.pointCount} points, ${slow.distanceMeters.toFixed(1)} m, max ${slow.maxSpeedKmh} km/h`);
  assert(full.status === 200 && full.body.accepted === 200 && full.body.rejected === 0, 'a full batch is stored and acked');
  assert(again.body.accepted === 200 && again.body.rejected === 0, 'the same batch re-sent is acked in full, so the phone can delete it');
  assert(await LocationPoint.countDocuments({ tripId: slow._id }) === 203 && slow.pointCount === 203, '…and nothing is stored or counted twice');
  assert(Math.abs(slow.distanceMeters - 202 * 22.24) < 5, `the distance is the road driven once (${Math.round(slow.distanceMeters)} m)`);
  assert(full.ms < PHONE_TIMEOUT_MS / 5, `a full batch finishes far inside the phone's 30 s (${full.ms} ms)`);
  assert(again.ms < PHONE_TIMEOUT_MS / 5, `so does a re-sent one (${again.ms} ms)`);

  // ── Half of the batch already on the server: what a stuck phone sends ───────
  await ingest(batch('half', 0, 100));
  const half = await ingest(batch('half', 0, 200));
  const h = await tripOf('half');
  assert(half.body.accepted === 200 && h.pointCount === 200, 'a half-stored batch is completed, every point acked');
  assert(Math.abs(h.distanceMeters - 199 * 22.24) < 5, '…and its distance has no gap and no double count');

  // ── Bad points among good ones ──────────────────────────────────────────────
  const mixed = [
    pt('mix', 0), pt('mix', 1, { lat: 95 }), pt('mix', 2, { recordedAt: 'nonsense' }),
    pt('mix', 3, { heading: 'north' }), pt('mix', 4), pt('mix', 4), pt('mix', 5, { clientId: null }),
  ];
  const m = await ingest(mixed);
  const mt = await tripOf('mix');
  assert(m.status === 200 && m.body.rejected === 3, 'three unusable points are reported');
  assert(mixed.filter((p) => p.clientId).every((p) => m.body.acceptedClientIds.includes(p.clientId)), '…every point is still acked, so the queue drains');
  assert(mt.pointCount === 3, '…the good ones are stored, a duplicate inside the batch once');
  assert(await RejectedPoint.countDocuments({ clientTripId: 'mix' }) === 3, '…and the bad ones are kept as they arrived');

  // ── A stored point has the same fields as before ────────────────────────────
  const stored = await LocationPoint.collection.findOne({ clientId: 'mix-0' });
  assert(Object.keys(stored).sort().join() === '__v,_id,accuracy,altitude,batteryLevel,clientId,driverId,heading,isMoving,lat,lon,receivedAt,recordedAt,speedKmh,tripId,vehicleId'
    && stored.recordedAt instanceof Date && stored.receivedAt instanceof Date && stored.tripId.equals(mt._id), 'a stored point keeps its shape and types');

  // ── A point the DATABASE refuses (not a duplicate) ──────────────────────────
  const col = LocationPoint.collection;
  await mongoose.connection.db.command({ collMod: 'locationpoints', validator: { lat: { $lt: 80 } } });
  const v = await ingest([pt('val', 0), pt('val', 1, { lat: 85 }), pt('val', 2)]);
  await mongoose.connection.db.command({ collMod: 'locationpoints', validator: {} });
  assert(v.body.accepted === 3 && v.body.rejected === 1 && v.body.rejectedClientIds[0].clientId === 'val-1', 'one point the database refuses does not stop the others');
  assert((await tripOf('val')).pointCount === 2 && await RejectedPoint.countDocuments({ clientId: 'val-1' }) === 1, '…and it is kept, not lost');

  // ── Database unreachable: the phone must keep its points ────────────────────
  const down = () => { throw new Error('connection lost'); };
  const real = { insertMany: col.insertMany, insertOne: col.insertOne };
  col.insertMany = down; col.insertOne = down;
  const d = await ingest(batch('down', 0, 5));
  Object.assign(col, real);
  assert(d.status === 500 && !d.body.acceptedClientIds, 'when the database is unreachable nothing is acked');
  const r = await ingest(batch('down', 0, 5));
  assert(r.body.accepted === 5 && (await tripOf('down')).pointCount === 5, '…and the same points land on the next try');

  console.log(`\n🎉 INGEST BATCH VERIFIED — ${passed} assertions passed`);
  await mongoose.disconnect();
  proxy.close();
  await mongod.stop();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

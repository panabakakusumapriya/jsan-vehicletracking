// The activity log: every panel change, sign-in and export is recorded with who, when and what;
// drivers' phone traffic is not; secrets never are; GET /api/audit-logs reads it, for admins
// everyone, for a granted manager their own projects' people only.
//
// Run: node test/auditLog.test.js
const { MongoMemoryServer } = require('mongodb-memory-server');

let passed = 0;
function assert(cond, msg) {
  if (!cond) { console.error('❌ FAIL:', msg); process.exitCode = 1; throw new Error(msg); }
  passed += 1;
  console.log('✅', msg);
}
const tick = () => new Promise((r) => setTimeout(r, 150)); // rows are written after the response

(async () => {
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri('audit_test');
  process.env.JWT_SECRET = 'audit_test_secret_1234567890';
  const { connectDB } = require('../src/config/db');
  await connectDB();
  const mongoose = require('mongoose');
  const request = require('supertest');
  const { createApp } = require('../src/app');
  const User = require('../src/models/User');
  const Project = require('../src/models/Project');
  const AuditLog = require('../src/models/AuditLog');
  const NetworkVersion = require('../src/models/NetworkVersion');
  const WorkArea = require('../src/models/WorkArea');
  const { describeAssignment } = require('../src/middleware/auditTrail');
  const app = createApp();

  try {
    const p1 = await Project.create({ name: 'PRJ-1' });
    const p2 = await Project.create({ name: 'PRJ-2' });
    const mk = async (email, role, projectIds = [], perms) => {
      const u = new User({ name: email.split('@')[0], email, role, projectIds });
      if (perms) u.tabPermissions = new Map(Object.entries(perms));
      await u.setPassword('pw123456'); await u.save();
      return u;
    };
    const signIn = async (email) => (await request(app).post('/api/auth/login').send({ email, password: 'pw123456' })).body.token;
    await mk('root@x.com', 'superadmin');
    await mk('mgr@x.com', 'manager', [p1._id], { activity_log: 'view' });
    await mk('other@x.com', 'manager', [p2._id]);
    await mk('plain@x.com', 'manager', [p1._id]);
    const driver = await mk('drv@x.com', 'user', [p1._id]);
    const rootT = await signIn('root@x.com');
    const mgrT = await signIn('mgr@x.com');
    const otherT = await signIn('other@x.com');
    const plainT = await signIn('plain@x.com');
    const drvT = await signIn('drv@x.com');
    await request(app).post('/api/auth/login').send({ email: 'root@x.com', password: 'wrong-one' });
    await request(app).post('/api/auth/login').send({ email: 'drv@x.com', password: 'wrong-one' });
    await tick();
    const as = (t) => ({ Authorization: `Bearer ${t}` });

    // Sign-ins.
    const signins = await AuditLog.find({ action: 'auth.login' }).lean();
    assert(signins.filter((r) => r.ok).length === 4, 'each panel sign-in is a row (superadmin and three managers)');
    assert(!signins.some((r) => r.actorEmail === 'drv@x.com'), 'a driver signing in on the phone is not');
    const failed = signins.filter((r) => !r.ok);
    assert(failed.length === 1 && failed[0].actorEmail === 'root@x.com' && /Failed sign-in/.test(failed[0].summary),
      'a failed panel sign-in is kept with the email typed; a driver\'s mistyped password is not');
    assert(!JSON.stringify(signins).includes('pw123456') && !JSON.stringify(signins).includes('wrong-one'),
      'no password is ever stored, right or wrong');

    // Creating a driver, a vehicle, a mobile.
    const created = await request(app).post('/api/users').set(as(mgrT))
      .send({ name: 'Sam Driver', email: 'sam@x.com', password: 'secret999', role: 'user', projectIds: [String(p1._id)] });
    assert(created.status === 201, `the manager creates a driver (${created.status})`);
    const samId = created.body.user._id;
    const veh = await request(app).post('/api/vehicles').set(as(mgrT)).send({ plateNumber: 'abc123', model: 'Corolla' });
    const mob = await request(app).post('/api/mobiles').set(as(mgrT)).send({ phoneModel: 'Galaxy A15', imei: '356789012345678' });
    await tick();
    const rowOf = async (action) => AuditLog.findOne({ action }).sort({ at: -1 }).lean();
    const cDriver = await rowOf('user.create');
    assert(cDriver && cDriver.summary === 'Created driver Sam Driver (sam@x.com)' && cDriver.actorName === 'mgr' && cDriver.actorRole === 'manager',
      `driver creation: "${cDriver && cDriver.summary}" by the manager`);
    assert(!JSON.stringify(cDriver).includes('secret999'), 'the new driver\'s password is not in the row');
    assert(cDriver.category === 'People' && cDriver.target.id === String(samId), 'the row points at the new driver');
    assert(cDriver.at instanceof Date && Date.now() - cDriver.at.getTime() < 10000, 'and is dated now');
    const cVeh = await rowOf('vehicle.create');
    assert(veh.status === 201 && cVeh && cVeh.summary === 'Created vehicle ABC123 · Corolla', `vehicle creation: "${cVeh && cVeh.summary}"`);
    const cMob = await rowOf('mobile.create');
    assert(mob.status === 201 && cMob && /^Created mobile Galaxy A15/.test(cMob.summary), `mobile creation: "${cMob && cMob.summary}"`);

    // An edit records what changed, from and to, with names for ids.
    await request(app).patch(`/api/users/${samId}`).set(as(mgrT))
      .send({ phone: '0400 111 222', vehicleIds: [veh.body.vehicle._id], password: 'another999' });
    await tick();
    const edit = await rowOf('user.update');
    const field = (f) => (edit.changes || []).find((ch) => ch.field === f);
    assert(edit.summary === 'Changed driver Sam Driver (sam@x.com)', `the edit is worded (${edit.summary})`);
    assert(field('phone') && field('phone').from === null && field('phone').to === '0400 111 222', 'phone: from nothing to the new number');
    assert(field('vehicleIds') && JSON.stringify(field('vehicleIds').to) === '["ABC123"]', 'the vehicle given shows as its plate, not an id');
    assert(field('password') && field('password').to === '(new password set)' && !JSON.stringify(edit).includes('another999'),
      'a password change shows only that one was set');

    // Deactivating names who it was.
    await request(app).delete(`/api/users/${samId}`).set(as(rootT));
    await request(app).delete(`/api/vehicles/${veh.body.vehicle._id}`).set(as(rootT));
    await tick();
    assert((await rowOf('user.deactivate')).summary === 'Deactivated driver Sam Driver (sam@x.com)', 'deactivating a driver is named');
    assert((await rowOf('vehicle.delete')).summary === 'Deleted vehicle ABC123 · Corolla', 'a deleted vehicle keeps its name in the log');

    // A refused change is logged as failed, with the reason.
    await request(app).post('/api/users').set(as(mgrT)).send({ name: 'Dup', email: 'sam@x.com', password: 'x12345678', role: 'user' });
    await tick();
    const refused = await AuditLog.findOne({ action: 'user.create', ok: false }).lean();
    assert(refused && refused.status === 409 && /already in use/i.test(refused.error), 'a refused change is a failed row with its reason');

    // Area clear and assignment are named by area.
    const v = await NetworkVersion.create({ projectId: p1._id, label: 'QLD main', status: 'active' });
    const area = await WorkArea.create({
      projectId: p1._id, networkVersionId: v._id, areaCode: 'KEW01', name: 'Kew',
      geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
    });
    const sam2 = await User.create({ name: 'Dan', email: 'dan@x.com', role: 'user', projectIds: [p1._id], passwordHash: 'x' });
    await request(app).put(`/api/network/versions/${v._id}/areas/${area._id}/assignments`).set(as(mgrT)).send({ driverIds: [String(sam2._id)] });
    await tick();
    const assign = await rowOf('area.assign');
    assert(assign && assign.summary === 'Assigned area Kew (KEW01) to Dan', `assignment is worded by the controller (${assign && assign.summary})`);
    await request(app).put(`/api/network/versions/${v._id}/areas/${area._id}/assignments`).set(as(mgrT)).send({ driverIds: [String(driver._id)] });
    await tick();
    const re = await rowOf('area.assign');
    assert(re.summary === 'Reassigned area Kew (KEW01) from Dan to drv', `reassigning says from whom to whom (${re.summary})`);
    await request(app).post(`/api/network/versions/${v._id}/areas/${area._id}/clear-coverage`).set(as(mgrT)).send({ confirm: true });
    await tick();
    const cleared = await rowOf('coverage.clear');
    assert(cleared && /^Cleared the driven data in area Kew \(KEW01\)/.test(cleared.summary) && cleared.category === 'Driven data',
      `clearing driven data is logged (${cleared && cleared.summary})`);
    assert(describeAssignment({ added: [{ area: 'A', driver: 'x' }, { area: 'B', driver: 'x' }] }).summary === 'Assigned 2 areas to x',
      'several areas at once read as a count');

    // Drivers' phone traffic is not logged.
    const before = await AuditLog.countDocuments();
    await request(app).post('/api/tracking/ingest').set(as(drvT)).send({ points: [] });
    await request(app).post('/api/app-activity/heartbeat').set(as(drvT)).send({});
    await tick();
    assert((await AuditLog.countDocuments()) === before, 'a driver\'s points and heartbeats add no rows');

    // An export download is a row.
    await request(app).get('/api/reports/custody.csv').set(as(rootT));
    await tick();
    assert((await rowOf('export.download'))?.summary === 'Downloaded the asset history report', 'a download is logged');

    // Reading the log.
    const all = await request(app).get('/api/audit-logs?limit=200').set(as(rootT));
    assert(all.status === 200 && all.body.total === (await AuditLog.countDocuments()), 'an admin reads every row');
    assert(all.body.rows[0].at >= all.body.rows[all.body.rows.length - 1].at, 'newest first');
    assert(all.body.categories.includes('People') && all.body.actors.some((a) => a.name === 'mgr'), 'with the filter lists');
    const byCat = await request(app).get('/api/audit-logs?category=Vehicles').set(as(rootT));
    assert(byCat.body.rows.length && byCat.body.rows.every((r) => r.category === 'Vehicles'), 'filters by category');
    const search = await request(app).get('/api/audit-logs?q=kew').set(as(rootT));
    assert(search.body.rows.length >= 3 && search.body.rows.every((r) => /kew/i.test(r.summary + (r.target?.name || ''))), 'searches the wording');
    const failedOnly = await request(app).get('/api/audit-logs?result=failed').set(as(rootT));
    assert(failedOnly.body.rows.every((r) => !r.ok), 'shows failed actions only when asked');
    const future = await request(app).get(`/api/audit-logs?from=${encodeURIComponent(new Date(Date.now() + 3600e3).toISOString())}`).set(as(rootT));
    assert(future.body.total === 0, 'filters by date');

    const mine = await request(app).get('/api/audit-logs?limit=200').set(as(mgrT));
    assert(mine.status === 200, 'a manager given the Activity Log module can read it');
    assert(mine.body.rows.length && mine.body.rows.every((r) => r.actorRole !== 'superadmin' && r.actorEmail !== 'other@x.com'),
      'but sees neither an admin\'s actions nor a manager\'s on another project');
    assert(mine.body.rows.some((r) => r.actorEmail === 'plain@x.com'), 'and does see a colleague on the same project');
    assert((await request(app).get('/api/audit-logs').set(as(plainT))).status === 403, 'a manager without the module cannot');
    assert((await request(app).get('/api/audit-logs').set(as(otherT))).status === 403, 'nor can one on another project without it');
    assert((await request(app).get('/api/audit-logs').set(as(drvT))).status === 403, 'nor a driver');
    const perms = (await request(app).get('/api/auth/permissions').set(as(plainT))).body.permissions;
    assert(perms.activity_log === 'hidden', 'the module is hidden by default for a manager');

    // One admin account can have the module hidden; every other admin keeps it.
    await mk('boss@x.com', 'superadmin', [], { activity_log: 'hidden', managers: 'hidden' });
    const bossT = await signIn('boss@x.com');
    assert((await request(app).get('/api/audit-logs').set(as(bossT))).status === 403, 'an admin whose account hides the Activity Log cannot read it');
    const bossPerms = (await request(app).get('/api/auth/permissions').set(as(bossT))).body.permissions;
    assert(bossPerms.activity_log === 'hidden', 'and the panel is told the module is hidden for that account');
    assert(bossPerms.managers === 'edit' && bossPerms.coverage === 'edit', 'only the Activity Log can be hidden from an admin, never Users or anything else');
    assert((await request(app).get('/api/audit-logs').set(as(rootT))).status === 200, 'another admin still reads it');
    assert((await request(app).get('/api/auth/permissions').set(as(rootT))).body.permissions.activity_log === 'edit', 'and still has the module');

    const csv = await request(app).get('/api/audit-logs/export.csv?category=People').set(as(rootT));
    assert(csv.status === 200 && /Created driver Sam Driver/.test(csv.text) && !/Created vehicle/.test(csv.text), 'the CSV holds the filtered rows');
    assert(!/secret999|another999|pw123456/.test(csv.text), 'and no passwords');

    console.log(`\n${passed} checks passed`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    await mongod.stop();
  }
})();

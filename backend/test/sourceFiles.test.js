// The customer's original zips, downloadable as uploaded: from the import, and from the delivery
// once the import is deleted (they used to be erased with it); removed only when nothing refers to
// them.
//
// Run: node test/sourceFiles.test.js
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Readable } = require('stream');

let passed = 0;
function assert(cond, msg) {
  if (!cond) { console.error('❌ FAIL:', msg); process.exitCode = 1; throw new Error(msg); }
  passed += 1;
  console.log('✅', msg);
}
const tick = () => new Promise((r) => setTimeout(r, 150));
const binary = (res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); };

(async () => {
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri('source_files_test');
  process.env.JWT_SECRET = 'source_files_test_secret_1234567890';
  const { connectDB } = require('../src/config/db');
  await connectDB();
  const mongoose = require('mongoose');
  const request = require('supertest');
  const { createApp } = require('../src/app');
  const User = require('../src/models/User');
  const Project = require('../src/models/Project');
  const ImportJob = require('../src/models/ImportJob');
  const NetworkVersion = require('../src/models/NetworkVersion');
  const AreaAssignment = require('../src/models/AreaAssignment');
  const AuditLog = require('../src/models/AuditLog');
  const fileStore = require('../src/utils/fileStore');
  const app = createApp();

  try {
    const mk = async (email, role, projectIds = []) => {
      const u = new User({ name: email.split('@')[0], email, role, projectIds });
      await u.setPassword('pw123456'); await u.save();
      return (await request(app).post('/api/auth/login').send({ email, password: 'pw123456' })).body.token;
    };
    const p = await Project.create({ name: 'PRJ-QLD' });
    const other = await Project.create({ name: 'PRJ-OTHER' });
    const adminT = await mk('admin@x.com', 'admin');
    const mgrT = await mk('mgr@x.com', 'manager', [p._id]);
    const strangerT = await mk('far@x.com', 'manager', [other._id]);
    const tlT = await mk('tl@x.com', 'team_lead', [p._id]);
    const driver = await User.create({ name: 'Dan', email: 'dan@x.com', role: 'user', projectIds: [p._id], passwordHash: 'x' });
    const as = (t) => ({ Authorization: `Bearer ${t}` });

    const store = async (name, content) => {
      const buf = Buffer.from(content);
      const s = await fileStore.putStream(Readable.from([buf]), { filename: name, metadata: {} });
      return { name, bytes: s.bytes, fileId: s.id, sha256: s.sha256, uploadedAt: new Date() };
    };
    const stored = async (id) => fileStore.exists(id);
    const get = (fileId, t = adminT) => request(app).get(`/api/network/source-files/${fileId}`).set(as(t)).buffer(true).parse(binary);

    // An import that created a delivery: polygons + roads.
    const polys = await store('Qld boundaries.zip', 'PK-polygons-original-bytes');
    const roads = await store('QLD.zip', 'PK-roads-original-bytes-0123456789');
    const job = await ImportJob.create({ projectId: p._id, requestedBy: driver._id, label: 'QLD-P1 import', status: 'ready', files: { boundary: polys, network: roads } });
    const v = await NetworkVersion.create({ projectId: p._id, label: 'QLD-P1', status: 'superseded', importJobId: job._id, sourceHash: { boundary: polys.sha256, network: roads.sha256 } });
    job.networkVersionId = v._id; await job.save();

    const list = await request(app).get(`/api/network/imports?projectId=${p._id}`).set(as(mgrT));
    const dl = list.body.jobs.find((j) => j._id === String(job._id)).downloads;
    assert(dl.length === 2 && dl.some((d) => d.name === 'Qld boundaries.zip' && d.layer === 'boundary') && dl.some((d) => d.name === 'QLD.zip' && d.layer === 'network'),
      'the imports list offers both original zips, by name');

    const got = await get(roads.fileId, mgrT);
    assert(got.status === 200 && got.body.toString() === 'PK-roads-original-bytes-0123456789', 'the download is the file byte for byte');
    assert(/filename="QLD\.zip"/.test(got.headers['content-disposition']) && got.headers['content-type'] === 'application/zip', 'under the name it was uploaded with');
    await tick();
    const row = await AuditLog.findOne({ action: 'export.source_file' }).lean();
    assert(row && row.summary === 'Downloaded the original road file "QLD.zip" of import "QLD-P1 import"', `the download is in the activity log (${row && row.summary})`);

    assert((await get(roads.fileId, strangerT)).status === 403, 'a manager on another project cannot download it');
    assert((await get(roads.fileId, tlT)).status === 403, 'nor a team lead');
    assert((await get(new mongoose.Types.ObjectId())).status === 404, 'an unknown file is a 404');

    // Work sits on the delivery: deleting the import keeps the delivery AND now its originals.
    await AreaAssignment.create({ projectId: p._id, networkVersionId: v._id, areaId: new mongoose.Types.ObjectId(), driverId: driver._id, areaCode: 'A1', areaName: 'A1' });
    const del = await request(app).delete(`/api/network/imports/${job._id}`).set(as(mgrT));
    assert(del.status === 200 && del.body.delivery.removed === false && del.body.originalsKept === 2, 'deleting the import keeps the delivery and both its originals');
    assert(await stored(roads.fileId) && await stored(polys.fileId), 'the stored zips are still there');
    const vers = await request(app).get(`/api/network/versions?projectId=${p._id}`).set(as(mgrT));
    const vdl = vers.body.versions.find((x) => x._id === String(v._id)).downloads;
    assert(vdl.length === 2 && vdl.every((d) => d.fromJobLabel === 'QLD-P1 import'), 'the delivery now offers them, saying which import they came from');
    assert((await get(polys.fileId, mgrT)).body.toString() === 'PK-polygons-original-bytes', 'and they still download unchanged');

    // A roads-only import that ADDED to the delivery (how QLD-P2 got its roads): its file joins the delivery.
    const extra = await store('QLD_P2_Roads_Nav_new.zip', 'PK-p2-roads');
    const addOn = await ImportJob.create({ projectId: p._id, requestedBy: driver._id, label: 'P2 roads', status: 'ready', networkVersionId: v._id, files: { network: extra } });
    const del2 = await request(app).delete(`/api/network/imports/${addOn._id}`).set(as(adminT));
    assert(del2.body.originalsKept === 1 && await stored(extra.fileId), 'an add-on roads import, deleted, leaves its roads zip on the delivery');
    const v2 = await NetworkVersion.findById(v._id).lean();
    assert(v2.sourceFiles.length === 3, 'the delivery keeps all three originals');

    // An import whose delivery nothing happened on: delivery and files both go.
    const lone = await store('test.zip', 'PK-test');
    const job3 = await ImportJob.create({ projectId: p._id, requestedBy: driver._id, label: 'test upload', status: 'ready', files: { network: lone } });
    const v3 = await NetworkVersion.create({ projectId: p._id, label: 'test', status: 'superseded', importJobId: job3._id });
    job3.networkVersionId = v3._id; await job3.save();
    const del3 = await request(app).delete(`/api/network/imports/${job3._id}`).set(as(adminT));
    assert(del3.body.delivery.removed === true && !(await stored(lone.fileId)), 'an unused delivery goes with its import, and so does its file');

    // A failed import with no delivery: its files go, as before.
    const junk = await store('broken.zip', 'PK-broken');
    const job4 = await ImportJob.create({ projectId: p._id, requestedBy: driver._id, label: 'broken', status: 'failed', files: { network: junk } });
    await request(app).delete(`/api/network/imports/${job4._id}`).set(as(adminT));
    assert(!(await stored(junk.fileId)), 'a failed import with no delivery takes its file with it');

    // Deleting the delivery itself releases what it kept.
    await AreaAssignment.deleteMany({});
    const delV = await request(app).delete(`/api/network/versions/${v._id}`).set(as(adminT));
    assert(delV.status === 200 && !(await stored(roads.fileId)) && !(await stored(extra.fileId)), 'deleting the delivery removes the originals only it referred to');

    console.log(`\n${passed} checks passed`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    await mongod.stop();
  }
})();

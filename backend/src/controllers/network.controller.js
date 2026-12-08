const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');

const ImportJob = require('../models/ImportJob');
const NetworkVersion = require('../models/NetworkVersion');
const { isAdmin } = require('../utils/roles');
const WorkArea = require('../models/WorkArea');
const RoadLink = require('../models/RoadLink');
const LinkCoverage = require('../models/LinkCoverage');
const Project = require('../models/Project');
const AreaAssignment = require('../models/AreaAssignment');
const AreaCompletion = require('../models/AreaCompletion');
const User = require('../models/User');
const Trip = require('../models/Trip');
const { rebuildNetworkCoverage, queueRecomputeForAssignment } = require('../services/linkCoverage');
const { compactLine } = require('../services/driverRoads');
const { sendCompressed } = require('../utils/compressedJson');

const networkImport = require('../services/networkImport');
const workAreaSplit = require('../services/workAreaSplit');
const coverageReset = require('../services/coverageReset');
const driverPositions = require('../services/driverPositions');
const roadBlobs = require('../services/roadBlobs');
const { ensureRegions } = require('../services/deliveryRegions');
const { liveNetworkVersions } = require('../services/liveNetworks');
const { removeUnusedDelivery } = require('../services/deliveryRemoval');
const { sendDrivenRoads } = require('../services/drivenRoadsExport');
const { kickImportRunner } = require('../services/importRunner');
const shapefile = require('../utils/shapefile');
const { simplifyGeometry, bboxUnion } = require('../utils/geo');
const fileStore = require('../utils/fileStore');
const { noteAudit, describeAssignment } = require('../middleware/auditTrail');
const sourceFiles = require('../services/sourceFiles');

/**
 * The customer's target network: uploading a delivery, approving it, and reading coverage against
 * it. See services/networkImport.js for the pipeline and models/LinkCoverage.js for why coverage
 * is a fleet-wide ledger rather than a per-driver one.
 */

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

function asObjectId(value) {
  return /^[a-f\d]{24}$/i.test(String(value || '')) ? String(value) : null;
}

/** Projects the caller may act on. Admins see everything; everyone else only their own. */
function projectScope(user) {
  if (isAdmin(user)) return null;
  return (user.projectIds || []).map(String);
}

function assertProjectAccess(user, projectId) {
  const scope = projectScope(user);
  if (scope && !scope.includes(String(projectId))) {
    const err = new Error('You do not have access to that project');
    err.status = 403;
    throw err;
  }
}

/**
 * Resolve what a read is scoped to: one delivery, or a whole project.
 *
 * `:id` may be a NetworkVersion id — one frozen delivery, the old behaviour — or a Project id,
 * which means "everything this project has". The second exists because a project accumulates
 * deliveries and they are not always re-deliveries of the same ground: PRJ-025 holds Victoria
 * (402 areas) and Queensland (330), with no overlapping area code or link id between them.
 * Under version-scoping, activating Queensland made every kilometre of Victoria's work vanish
 * from the map — not deleted, just unreachable without knowing to pick a superseded snapshot.
 *
 * A project's scope is the ACTIVE version plus any superseded one that still holds coverage or a
 * live assignment. Older re-deliveries of the same ground carry neither, so they drop out and
 * their duplicate areas never double-count.
 */
/** At most this many deliveries in one "v1~v2~…" scope. A project has a handful. */
const MAX_SCOPE_VERSIONS = 20;

/**
 * A scope of several deliveries of one project — "everything in Australia" — written as their
 * ids joined with '~' in the same `:id` position. The panel's region filter sends this, so every
 * read on the page (summary, areas, map, tracks, drivers) narrows to the region with no endpoint
 * having to know about regions. All ids must be versions of the same project; anything else is
 * treated as not found rather than half-answered.
 */
async function resolveVersionSet(raw) {
  const ids = [...new Set(raw.split('~').map(asObjectId))];
  if (!ids.length || ids.length > MAX_SCOPE_VERSIONS || ids.some((id) => !id)) return null;
  const versions = await NetworkVersion.find({ _id: { $in: ids } }).sort({ createdAt: -1 }).lean();
  if (versions.length !== ids.length) return null;
  const projectId = versions[0].projectId;
  if (versions.some((v) => String(v.projectId) !== String(projectId))) return null;
  return {
    projectId,
    versionIds: versions.map((v) => v._id),
    versions,
    primary: versions.find((v) => v.status === 'active') || versions[0],
    isProject: false,
    totals: versions.reduce(
      (acc, v) => ({
        areas: acc.areas + (v.counts?.areas || 0),
        links: acc.links + (v.counts?.links || 0),
        targetMeters: acc.targetMeters + (v.targetMeters || 0),
      }),
      { areas: 0, links: 0, targetMeters: 0 }
    ),
  };
}

const scopeMemo = new Map();

/**
 * A pass over the coverage ledger, shared for a short while. The Coverage summary made two of
 * them (970,000 rows each) on every load, for every manager, for figures that move by a few roads
 * a minute. LEDGER_MEMO_MS = 0 (tests) reads afresh every time.
 */
const ledgerMemo = new Map();
function sharedLedgerRead(key, read) {
  const ttl = Number(process.env.LEDGER_MEMO_MS ?? 30000);
  const hit = ledgerMemo.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = read();
  if (ledgerMemo.size > 200) ledgerMemo.clear();
  ledgerMemo.set(key, { at: Date.now(), value });
  value.catch(() => ledgerMemo.delete(key));
  return value;
}

async function resolveNetworkScope(req) {
  const raw = String(req.params.id || '');
  if (raw.includes('~')) return resolveVersionSet(raw);
  const id = asObjectId(raw);
  if (!id) return null;

  const version = await NetworkVersion.findById(id).select('projectId status label counts targetMeters byPriority byFuncClass activatedAt createdAt');
  if (version) {
    return { projectId: version.projectId, versionIds: [version._id], primary: version, isProject: false };
  }

  const project = await Project.findById(id).select('_id name');
  if (!project) return null;

  const all = await NetworkVersion.find({ projectId: project._id }).sort({ createdAt: -1 }).lean();
  if (!all.length) return null;

  // Which deliveries hold coverage or a live assignment. This was two distinct() calls filtered by
  // projectId, which neither collection indexes — a scan of the whole 970,000-row ledger on every
  // Coverage request. Asked per delivery instead, each is one index lookup that stops at the first
  // row; and the answer is remembered for 20 s, since every panel request on the page asks it.
  const memoKey = String(project._id);
  let inUse = scopeMemo.get(memoKey);
  if (!inUse || Date.now() - inUse.at > 20000) {
    const flags = await Promise.all(all.map(async (v) => {
      // keepLive: imported alongside the others rather than replacing them (NetworkVersion.keepLive).
      if (v.status === 'active' || v.keepLive) return true;
      const [cov, asg] = await Promise.all([
        LinkCoverage.exists({ networkVersionId: v._id }),
        AreaAssignment.exists({ networkVersionId: v._id, releasedAt: null }),
      ]);
      return Boolean(cov || asg);
    }));
    inUse = { at: Date.now(), ids: new Set(all.filter((_, i) => flags[i]).map((v) => String(v._id))) };
    scopeMemo.set(memoKey, inUse);
  }
  const keep = all.filter((v) => v.status === 'active' || inUse.ids.has(String(v._id)));
  const chosen = keep.length ? keep : [all[0]];
  const primary = chosen.find((v) => v.status === 'active') || chosen[0];

  return {
    projectId: project._id,
    versionIds: chosen.map((v) => v._id),
    versions: chosen,
    primary,
    isProject: true,
    // Summed so a project-wide read reports one denominator rather than the active delivery's.
    totals: chosen.reduce(
      (acc, v) => ({
        areas: acc.areas + (v.counts?.areas || 0),
        links: acc.links + (v.counts?.links || 0),
        targetMeters: acc.targetMeters + (v.targetMeters || 0),
      }),
      { areas: 0, links: 0, targetMeters: 0 }
    ),
  };
}

/**
 * Add up a precomputed rollup (byPriority / byFuncClass) across every delivery in scope.
 *
 * Each version stores its own bands. A project spanning two states has the same P1 band in both,
 * and reading only the active delivery's copy would report Queensland's P1 as the whole
 * programme's. Version-scoped reads keep the single delivery's array untouched.
 */
function mergeBands(scope, version, field, key) {
  const sources = scope.versions && scope.versions.length ? scope.versions : [version];
  const merged = new Map();
  for (const v of sources) {
    for (const raw of v[field] || []) {
      const band = raw.toObject ? raw.toObject() : raw;
      const k = band[key];
      const acc = merged.get(k) || { [key]: k, areas: 0, links: 0, meters: 0, areaSqKm: 0 };
      acc.areas += band.areas || 0;
      acc.links += band.links || 0;
      acc.meters += band.meters || 0;
      acc.areaSqKm += band.areaSqKm || 0;
      merged.set(k, acc);
    }
  }
  return [...merged.values()].sort((a, b) => (a[key] ?? 0) - (b[key] ?? 0));
}

/* ------------------------------------------------------------------ import jobs */

async function listJobs(req, res) {
  const scope = projectScope(req.user);
  const filter = {};
  const projectId = asObjectId(req.query.projectId);
  if (projectId) {
    assertProjectAccess(req.user, projectId);
    filter.projectId = projectId;
  } else if (scope) {
    filter.projectId = { $in: scope };
  }

  const jobs = await ImportJob.find(filter)
    .sort({ createdAt: -1 })
    .limit(30)
    .populate('projectId', 'name code')
    .populate('requestedBy', 'name email')
    // The report is tens of kilobytes of field lists and samples; the list view never shows it.
    .select('-report');

  // The customer's zips as uploaded, for the list's download buttons (services/sourceFiles.js).
  const downloads = await sourceFiles.downloadsForJobs(jobs);
  res.json({ jobs: jobs.map((j) => ({ ...j.toObject(), downloads: downloads.get(String(j._id)) || [] })) });
}

/**
 * GET /source-files/:fileId — one of the customer's original zips, byte for byte as uploaded, under
 * the name it was uploaded with. Found through the import or the delivery that keeps it.
 */
async function downloadSourceFile(req, res) {
  const owner = await sourceFiles.ownerOf(req.params.fileId);
  if (!owner) return res.status(404).json({ error: 'That file is not stored any more' });
  assertProjectAccess(req.user, owner.projectId);
  noteAudit(req, {
    summary: `Downloaded the original ${owner.layer === 'boundary' ? 'work-area' : 'road'} file "${owner.name}" of ${owner.kind} "${owner.label}"`,
    target: { kind: owner.kind === 'import' ? 'import' : 'delivery', name: owner.label },
  });

  const safe = owner.name.replace(/[^\w.\- ()]+/g, '_');
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(owner.name)}`);
  if (owner.bytes) res.setHeader('Content-Length', String(owner.bytes));
  const stream = fileStore.openDownload(owner.fileId);
  stream.on('error', (err) => {
    if (!res.headersSent) res.status(404).json({ error: 'That file is not stored any more' });
    else res.destroy(err);
  });
  stream.pipe(res);
  return undefined;
}

async function createJob(req, res) {
  const projectId = asObjectId(req.body.projectId);
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });
  assertProjectAccess(req.user, projectId);

  const project = await Project.findById(projectId).select('name');
  if (!project) return res.status(404).json({ error: 'Project not found' });

  const label = String(req.body.label || '').trim() || `${project.name} network`;
  const job = await ImportJob.create({
    projectId,
    requestedBy: req.user._id,
    label,
    includeOrphanLinks: Boolean(req.body.includeOrphanLinks),
    keepCurrent: Boolean(req.body.keepCurrent),
  });

  return res.status(201).json({ job });
}

async function getJob(req, res) {
  const job = await ImportJob.findById(req.params.id)
    .populate('projectId', 'name code')
    .populate('requestedBy', 'name email');
  if (!job) return res.status(404).json({ error: 'Import job not found' });
  assertProjectAccess(req.user, job.projectId?._id || job.projectId);
  return res.json({ job });
}

/**
 * Receive one layer's zip.
 *
 * Streamed straight to disk rather than parsed as multipart. The first delivery is 87 MB of .dbf
 * inside a zip, and every buffering option — express.raw, an in-memory multipart parser — holds
 * the whole thing in the heap of the process that is also serving the API. The client sends the
 * file as the raw request body with the name in a header, which needs no dependency at all.
 */
async function uploadLayer(req, res) {
  const layer = String(req.query.layer || '').toLowerCase();
  if (!['boundary', 'network'].includes(layer)) {
    return res.status(400).json({ error: 'layer must be "boundary" or "network"' });
  }

  const job = await ImportJob.findById(req.params.id);
  if (!job) return res.status(404).json({ error: 'Import job not found' });
  assertProjectAccess(req.user, job.projectId);
  if (!['draft', 'awaiting_approval', 'failed'].includes(job.status)) {
    return res.status(409).json({ error: `Cannot replace files while the job is "${job.status}"` });
  }

  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_UPLOAD_BYTES) {
    return res.status(413).json({ error: `Archive is larger than ${MAX_UPLOAD_BYTES / 1e6} MB` });
  }

  const name = String(req.headers['x-file-name'] || req.query.name || `${layer}.zip`);

  /**
   * Straight into GridFS, not onto local disk.
   *
   * The container's filesystem does not survive a redeploy or a restart, and a second replica does
   * not see the first one's /tmp. Writing only to disk meant an upload could complete and then be
   * gone before the import runner reached it — after the operator had already spent minutes
   * pushing the file up. The database copy is the one that lasts.
   */
  let stored;
  try {
    stored = await fileStore.putStream(req, {
      filename: name,
      metadata: { jobId: String(job._id), layer, projectId: String(job.projectId) },
    });
  } catch (err) {
    return res.status(400).json({ error: `Upload failed: ${err.message}` });
  }

  if (!stored.bytes) {
    await fileStore.remove(stored.id);
    return res.status(400).json({ error: 'Uploaded archive was empty' });
  }

  // Seed the on-disk cache too, so the very next step does not have to stream it back down.
  networkImport.ensureDir(networkImport.IMPORT_DIR);
  const dest = path.join(networkImport.IMPORT_DIR, `${job._id}-${layer}.zip`);
  try {
    await fileStore.downloadTo(stored.id, dest);
  } catch {
    // Cache miss is survivable — extractLayer re-materialises from GridFS on demand.
  }

  // Replacing a layer: drop the previous stored copy so re-uploads do not accumulate.
  const previousId = job.files?.[layer]?.fileId;
  if (previousId && String(previousId) !== String(stored.id)) {
    await fileStore.remove(previousId);
  }

  job.files[layer] = {
    name,
    bytes: stored.bytes,
    // `path` is deliberately NOT persisted. It is only ever valid on the machine that wrote it,
    // and storing it caused a Linux container's `/tmp/...` to be reopened on Windows as
    // `C:	mp\...`. The cache location is recomputed locally wherever the import actually runs —
    // see networkImport.extractLayer.
    path: null,
    fileId: stored.id,
    sha256: stored.sha256,
    uploadedAt: new Date(),
  };
  // A new file invalidates whatever the previous report said.
  job.report = null;
  job.error = null;

  /**
   * EITHER archive is enough for an import (when it starts is decided just below):
   *
   *  - work areas only  -> a new version with the polygons; roads can follow later
   *  - roads only       -> added in place to the project's ACTIVE version, whose areas already
   *                        exist (see resolveRoadsOnlyTarget). This is the normal second step:
   *                        the customer sends boundaries first and the network afterwards.
   *  - both             -> a complete new version
   *
   * Requiring the boundary unconditionally meant a roads-only upload sat in `draft` forever telling
   * the operator to re-upload polygons that were already in the database.
   */
  /**
   * `?hold=1`: store the file and wait. The panel sends both archives of a delivery this way and
   * then starts the import once (POST …/validate) — starting on the FIRST file loaded Christchurch's
   * work areas as a delivery of their own before its roads had even been picked, and the roads then
   * needed a second import.
   */
  const hold = ['1', 'true'].includes(String(req.query.hold || '').toLowerCase());
  /**
   * An upload starts the import by itself only once BOTH archives are in. With one, the job waits
   * as a draft for the other — or for an explicit start (POST …/validate) when one layer really is
   * the whole delivery: work areas now and roads later, or roads for areas already loaded.
   *
   * Starting on the first archive is what made Christchurch's roads load on their own while the
   * operator was still reaching for the polygon zip, with no way to add it to that import after.
   * This holds for a panel tab still running an older build too, which sends no `hold` at all.
   */
  const ready = !hold && Boolean(job.files.boundary?.name && job.files.network?.name);
  job.status = ready ? 'queued' : 'draft';
  job.claimToken = null; // handed back to whichever runner claims it next
  if (ready) job.progress = { phase: 'queued', done: 0, total: 0 };
  await job.save();

  // Start immediately rather than waiting out a poll interval. The operator has just watched a
  // 33 MB upload finish; a job that then sits visibly idle reads as broken.
  if (ready) kickImportRunner();

  return res.json({ job });
}

/** Column mapping and the orphan-link toggle, editable right up until commit. */
async function updateJob(req, res) {
  const job = await ImportJob.findById(req.params.id);
  if (!job) return res.status(404).json({ error: 'Import job not found' });
  assertProjectAccess(req.user, job.projectId);
  if (['parsing', 'committing', 'ready'].includes(job.status)) {
    return res.status(409).json({ error: `Cannot edit a job that is "${job.status}"` });
  }

  if (req.body.label) job.label = String(req.body.label).trim();
  if (typeof req.body.includeOrphanLinks === 'boolean') {
    job.includeOrphanLinks = req.body.includeOrphanLinks;
  }
  // Only what happens to the delivery active now, at commit — nothing in the report changes.
  if (typeof req.body.keepCurrent === 'boolean') job.keepCurrent = req.body.keepCurrent;
  // Joining pieces changes how many areas the delivery HAS, so the standing report is wrong the
  // moment this flips — re-check rather than let someone approve a stale one.
  if (typeof req.body.joinAreaParts === 'boolean' && (req.body.joinAreaParts !== job.joinAreaParts || !job.joinAreaPartsChosenAt)) {
    job.joinAreaParts = req.body.joinAreaParts;
    job.joinAreaPartsChosenAt = new Date();
    if (job.files?.boundary?.name || job.files?.network?.name) {
      job.status = 'queued';
      job.claimToken = null;
      job.report = null;
      job.error = null;
      job.progress = { phase: 'queued', done: 0, total: 0 };
    }
  }
  // Keeping an earlier split changes how many areas the delivery has, as joining does: re-check.
  if (typeof req.body.keepAreaSplits === 'boolean' && req.body.keepAreaSplits !== job.keepAreaSplits) {
    job.keepAreaSplits = req.body.keepAreaSplits;
    if (job.files?.boundary?.name || job.files?.network?.name) {
      job.status = 'queued';
      job.claimToken = null;
      job.report = null;
      job.error = null;
      job.progress = { phase: 'queued', done: 0, total: 0 };
    }
  }
  /**
   * No polygons: draw zones from the roads, of this size (null = off). Changes what the delivery
   * IS — a new version with drawn zones rather than roads added to the active one — so a standing
   * report is re-checked.
   */
  if ('drawZones' in (req.body || {})) {
    let next = null;
    if (req.body.drawZones) {
      try {
        const opt = workAreaSplit.optionsFrom(req.body.drawZones);
        next = { minKm: opt.minKm, maxKm: opt.maxKm, absorbRemainder: opt.absorbRemainder };
      } catch (err) {
        return res.status(err.status || 400).json({ error: err.message });
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(job.drawZones ? job.drawZones.toObject?.() ?? job.drawZones : null)) {
      job.drawZones = next;
      if (job.status !== 'draft' && job.files?.network?.name) {
        job.status = 'queued';
        job.claimToken = null;
        job.report = null;
        job.error = null;
        job.progress = { phase: 'queued', done: 0, total: 0 };
      }
    }
  }
  if (req.body.mapping && typeof req.body.mapping === 'object') {
    for (const [key, value] of Object.entries(req.body.mapping)) {
      if (key in job.mapping) job.mapping[key] = value ? String(value) : null;
    }
  }
  await job.save();
  return res.json({ job });
}

/** Queue the preflight. Writes nothing to the live collections — see models/ImportJob.js. */
async function validateJob(req, res) {
  const job = await ImportJob.findById(req.params.id);
  if (!job) return res.status(404).json({ error: 'Import job not found' });
  assertProjectAccess(req.user, job.projectId);
  // `path` is only a cache hint and may be null after a redeploy — presence is defined by the
  // durable copy, not by whether this container happens to still have it on disk.
  if (!job.files?.boundary?.name && !job.files?.network?.name) {
    return res.status(400).json({ error: 'Upload at least one archive first' });
  }
  if (['parsing', 'committing'].includes(job.status)) {
    return res.status(409).json({ error: 'That job is already running' });
  }

  job.status = 'queued';
  job.claimToken = null;
  job.error = null;
  job.progress = { phase: 'queued', done: 0, total: 0 };
  await job.save();
  // Start now, not at the next poll — this is also how a held upload of both archives begins.
  kickImportRunner();
  return res.json({ job });
}

/** Approve the report and write the version. Refuses while blocking errors stand. */
async function commitJob(req, res) {
  const job = await ImportJob.findById(req.params.id);
  if (!job) return res.status(404).json({ error: 'Import job not found' });
  assertProjectAccess(req.user, job.projectId);
  if (job.status !== 'awaiting_approval') {
    return res.status(409).json({ error: `Job must be awaiting approval, not "${job.status}"` });
  }
  const blocking = job.report?.errors || [];
  if (blocking.length) {
    return res.status(400).json({
      error: `Fix ${blocking.length} blocking problem(s) first: ${blocking[0].message}`,
    });
  }

  job.status = 'committing';
  job.claimToken = null;
  job.error = null;
  job.progress = { phase: 'queued', done: 0, total: 0 };
  await job.save();
  return res.json({ job });
}

async function deleteJob(req, res) {
  const job = await ImportJob.findById(req.params.id);
  if (!job) return res.status(404).json({ error: 'Import job not found' });
  assertProjectAccess(req.user, job.projectId);
  if (['parsing', 'committing'].includes(job.status)) {
    return res.status(409).json({ error: 'Cannot delete a job while it is running' });
  }

  for (const layer of ['boundary', 'network']) {
    // Derived locally for the same reason extractLayer derives it — a stored path may belong to
    // another machine entirely.
    fs.rmSync(path.join(networkImport.IMPORT_DIR, `${job._id}-${layer}.zip`), { force: true });
  }
  fs.rmSync(networkImport.jobDir(job._id), { recursive: true, force: true });

  // What the import loaded goes with it — its work areas and roads — unless work already sits on
  // them (services/deliveryRemoval.js). Before, only the record went and the map kept the areas.
  const delivery = await removeUnusedDelivery(job);
  if (delivery.removed) scopeMemo.delete(String(job.projectId));

  // The customer's originals: kept with the delivery when it stays (drivers working on it, or the
  // import only added roads to it), removed when nothing refers to them any more. They used to be
  // removed here unconditionally, which is how live deliveries lost the files they were built from.
  const kept = await sourceFiles.keepOnDelivery(job);
  const fileIds = sourceFiles.fileIdsOfJob(job);
  await job.deleteOne();
  await sourceFiles.releaseUnreferenced(fileIds);
  return res.json({ ok: true, delivery, originalsKept: kept.size });
}

/* ------------------------------------------------------------------ versions */

async function listVersions(req, res) {
  const scope = projectScope(req.user);
  const filter = {};
  const projectId = asObjectId(req.query.projectId);
  if (projectId) {
    assertProjectAccess(req.user, projectId);
    filter.projectId = projectId;
  } else if (scope) {
    filter.projectId = { $in: scope };
  }

  const versions = await NetworkVersion.find(filter)
    .sort({ createdAt: -1 })
    .populate('projectId', 'name code')
    .populate('createdBy', 'name')
    .populate('activatedBy', 'name');

  /**
   * `live`: the deliveries the project is working from — the same rule the coverage page and the
   * phones use (services/liveNetworks.js). An older re-delivery of the same ground is not live,
   * and offering it in the region filter would show a copy of Victoria with nothing on it.
   */
  const projectIds = [...new Set(versions.map((v) => String(v.projectId?._id || v.projectId)))];
  const live = new Set((await liveNetworkVersions(projectIds)).map((v) => String(v._id)));
  await ensureRegions(versions.filter((v) => live.has(String(v._id))));

  const downloads = await sourceFiles.downloadsForVersions(versions);
  res.json({
    versions: versions.map((v) => ({
      ...v.toObject(),
      live: live.has(String(v._id)),
      downloads: downloads.get(String(v._id)) || [],
    })),
  });
}

/**
 * PATCH /versions/:id   { label?, region? }
 *
 * Name a delivery, and say where it is. The customer's import name is often the project code
 * repeated (three PRJ-025 deliveries are all "PRJ-025-HE-DRIVE-AUSGNZ network"), which makes
 * the coverage page's delivery filter unreadable until someone calls them Victoria, Queensland.
 * An empty region hands it back to detection.
 */
async function updateVersion(req, res) {
  try {
    const version = await NetworkVersion.findById(asObjectId(req.params.id) || null);
    if (!version) return res.status(404).json({ error: 'Network version not found' });
    assertProjectAccess(req.user, version.projectId);

    const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
    if (req.body.label !== undefined) {
      const label = clean(req.body.label);
      if (!label) return res.status(400).json({ error: 'A delivery needs a name' });
      if (label.length > 120) return res.status(400).json({ error: 'Keep the name under 120 characters' });
      version.label = label;
    }
    if (req.body.region !== undefined) {
      const region = clean(req.body.region);
      if (region.length > 60) return res.status(400).json({ error: 'Keep the region under 60 characters' });
      version.region = region || null;
      version.regionSource = region ? 'manual' : null;
    }
    await version.save();
    if (!version.region) await ensureRegions([version]);
    return res.json({ version });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    // eslint-disable-next-line no-console
    console.error('[update version]', err);
    return res.status(500).json({ error: 'The delivery could not be saved' });
  }
}

/**
 * One version's headline numbers: the target from the version document, the covered side from a
 * single aggregation over the ledger.
 *
 * Two queries total, whatever the size of the network. The rollups were precomputed at import and
 * the coverage side groups on an index that already holds lengthMeters, so neither has to touch
 * the 654k links.
 */
/**
 * The headline's figures for the deliveries in view, each road ONCE.
 *
 * Summed per delivery, a road in two deliveries (QLD-P1 with its P2 top-up and the highways
 * delivery; VIC-P1 and VIC-P2) counted twice, on both sides of the fraction — Australia read
 * "93,469.5 of 327,932.3 km" where its customer road is 241,774 km. Driven counts every claim:
 * trips recorded here, VTS sessions imported as trips, and the VTS coverage floor (vtsfloor-…) —
 * VTS driving whose GPS VTS no longer holds, migrated with the old system. The per-delivery
 * tables keep their own figures.
 *
 * The road side is a $group over every link of the deliveries (2.1 M for Australia, ~5 s), and only
 * changes with an import, a split or a clean-up — so it is kept per set of deliveries, keyed by
 * their link counts and targets. The driven side changes with every trip and is ~2 s; kept 60 s.
 */
const combinedTargetCache = new Map();
const combinedCoveredCache = new Map();
async function combinedCoverage(versionIds) {
  const versions = await NetworkVersion.find({ _id: { $in: versionIds } })
    .select('_id targetMeters orphanMeters byFuncClass counts')
    .lean();
  const ids = versions.map((v) => v._id);
  // A delivery's links outside every area count only where its target counts them (QLD-P1 yes).
  const orphansIn = versions
    .filter((v) => {
      const all = (v.byFuncClass || []).reduce((sum, b) => sum + (b.meters || 0), 0);
      return !(Math.abs((v.targetMeters || 0) - (all - (v.orphanMeters || 0))) < 1);
    })
    .map((v) => v._id);
  const orphansOut = ids.filter((id) => !orphansIn.some((o) => String(o) === String(id)));

  const tKey = versions.map((v) => `${v._id}:${v.counts?.links || 0}:${Math.round(v.targetMeters || 0)}`).sort().join('|');
  let target = combinedTargetCache.get(tKey);
  if (!target) {
    const rows = await RoadLink.aggregate([
      { $match: { $or: [{ networkVersionId: { $in: orphansIn } }, { networkVersionId: { $in: orphansOut }, areaId: { $ne: null } }] } },
      { $group: { _id: '$linkId', m: { $max: '$lengthMeters' }, fc: { $max: '$funcClass' } } },
      // Per functional class, for "Driven by road class"; the total is their sum.
      { $group: { _id: '$fc', meters: { $sum: '$m' }, links: { $sum: 1 } } },
    ]).allowDiskUse(true);
    target = {
      meters: rows.reduce((sum, r) => sum + r.meters, 0),
      links: rows.reduce((sum, r) => sum + r.links, 0),
      byFc: rows.map((r) => ({ fc: r._id ?? null, meters: r.meters, links: r.links })),
    };
    combinedTargetCache.set(tKey, target);
  }

  const cKey = ids.map(String).sort().join('|');
  const hit = combinedCoveredCache.get(cKey);
  let covered = hit && Date.now() - hit.at < 60 * 1000 ? hit.value : null;
  if (!covered) {
    // Each road once; in a work area if it is in one in any delivery that holds it.
    const rows = await LinkCoverage.aggregate([
      { $match: { networkVersionId: { $in: ids } } },
      { $group: { _id: '$linkId', m: { $max: '$lengthMeters' }, fc: { $max: '$funcClass' }, inArea: { $max: { $cond: [{ $ne: [{ $ifNull: ['$areaId', null] }, null] }, 1, 0] } } } },
      { $group: { _id: { inArea: '$inArea', fc: '$fc' }, meters: { $sum: '$m' }, links: { $sum: 1 } } },
    ]).allowDiskUse(true);
    const part = (k) => rows
      .filter((r) => r._id.inArea === k)
      .reduce((acc, r) => ({ meters: acc.meters + r.meters, links: acc.links + r.links }), { meters: 0, links: 0 });
    const byFc = new Map();
    for (const r of rows) {
      const fc = r._id.fc ?? null;
      const acc = byFc.get(fc) || { fc, meters: 0, links: 0 };
      acc.meters += r.meters;
      acc.links += r.links;
      byFc.set(fc, acc);
    }
    covered = {
      meters: part(1).meters + part(0).meters,
      links: part(1).links + part(0).links,
      inAreaMeters: part(1).meters,
      outAreaMeters: part(0).meters,
      byFc: [...byFc.values()],
    };
    combinedCoveredCache.set(cKey, { at: Date.now(), value: covered });
  }
  return {
    coveredMeters: covered.meters,
    coveredLinks: covered.links,
    // Driven inside the customer's work areas, and on links outside every area.
    coveredInAreaMeters: covered.inAreaMeters,
    coveredOutAreaMeters: covered.outAreaMeters,
    targetMeters: target.meters,
    targetLinks: target.links,
    /**
     * Each HERE functional class, each road once: the road network (by the same target rule as
     * targetMeters) and what of it is driven (every driven road, as coveredMeters). null = the
     * delivery gives no class. FC1 first; null last.
     */
    byFuncClass: [...new Set([...target.byFc, ...covered.byFc].map((r) => r.fc))]
      .sort((a, b) => (a ?? 99) - (b ?? 99))
      .map((fc) => {
        const t = target.byFc.find((r) => r.fc === fc);
        const c = covered.byFc.find((r) => r.fc === fc);
        return {
          funcClass: fc,
          targetMeters: t ? t.meters : 0,
          targetLinks: t ? t.links : 0,
          coveredMeters: c ? c.meters : 0,
          coveredLinks: c ? c.links : 0,
        };
      }),
  };
}

async function versionSummary(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = await NetworkVersion.findById(scope.primary._id).populate('projectId', 'name code');

  const scopeKey = scope.versionIds.map(String).sort().join(',');
  const rows = await sharedLedgerRead(`sum:${scopeKey}`, () => LinkCoverage.aggregate([
    { $match: { networkVersionId: { $in: scope.versionIds } } },
    {
      $group: {
        _id: { v: '$networkVersionId', priority: '$priority', funcClass: '$funcClass' },
        meters: { $sum: '$lengthMeters' },
        links: { $sum: 1 },
      },
    },
  ]).exec());
  const coveredByVersion = new Map();

  const coveredByPriority = new Map();
  const coveredByFuncClass = new Map();
  let coveredMeters = 0;
  let coveredLinks = 0;

  for (const row of rows) {
    coveredMeters += row.meters;
    coveredLinks += row.links;
    const v = coveredByVersion.get(String(row._id.v)) || { meters: 0, links: 0 };
    v.meters += row.meters;
    v.links += row.links;
    coveredByVersion.set(String(row._id.v), v);
    const p = coveredByPriority.get(row._id.priority) || { meters: 0, links: 0 };
    p.meters += row.meters;
    p.links += row.links;
    coveredByPriority.set(row._id.priority, p);
    const f = coveredByFuncClass.get(row._id.funcClass) || { meters: 0, links: 0 };
    f.meters += row.meters;
    f.links += row.links;
    coveredByFuncClass.set(row._id.funcClass, f);
  }

  const projectId = version.projectId?._id || version.projectId;
  const cycleId = await cycleIdFor(projectId);
  const sources = scope.versions && scope.versions.length ? scope.versions : [scope.primary];
  const [completedCodes, assignedCodes, codesByVersion] = await Promise.all([
    AreaCompletion.distinct('areaCode', { projectId, coverageCycleId: cycleId, status: 'completed' }),
    // By areaCode, so an area held through an older version's row still counts as assigned.
    AreaAssignment.distinct('areaCode', { projectId, releasedAt: null }),
    // Which areas each delivery in view holds — the counts below are of THESE areas, so a filter
    // to New Zealand does not report Australia's sign-offs.
    Promise.all(sources.map((v) => WorkArea.distinct('areaCode', { networkVersionId: v._id }))),
  ]);
  const completedSet = new Set(completedCodes);
  const assignedSet = new Set(assignedCodes);
  const inView = new Set(codesByVersion.flat());
  const countIn = (codes, set) => codes.reduce((n, c) => n + (set.has(c) ? 1 : 0), 0);
  const completedAreas = countIn([...inView], completedSet);
  const assignedAreaCodes = [...inView].filter((c) => assignedSet.has(c));

  // Driven inside / outside the work areas, per delivery (each road once within its delivery).
  const areaSplit = await sharedLedgerRead(`split:${scopeKey}`, () => LinkCoverage.aggregate([
    { $match: { networkVersionId: { $in: scope.versionIds } } },
    { $group: { _id: { v: '$networkVersionId', inArea: { $ne: [{ $ifNull: ['$areaId', null] }, null] } }, meters: { $sum: '$lengthMeters' } } },
  ]).exec());
  const splitOf = (v, inArea) => areaSplit.find((r) => String(r._id.v) === String(v) && r._id.inArea === inArea)?.meters || 0;

  /** One row per delivery in view, for the page's By-region and By-delivery tables. */
  const byDelivery = sources.map((v, i) => ({
    versionId: String(v._id),
    label: v.label,
    region: v.region || null,
    status: v.status,
    createdAt: v.createdAt,
    areas: v.counts?.areas || 0,
    links: v.counts?.links || 0,
    targetMeters: v.targetMeters || 0,
    coveredMeters: coveredByVersion.get(String(v._id))?.meters || 0,
    coveredLinks: coveredByVersion.get(String(v._id))?.links || 0,
    coveredInAreaMeters: splitOf(v._id, true),
    coveredOutAreaMeters: splitOf(v._id, false),
    completedAreas: countIn(codesByVersion[i], completedSet),
    assignedAreas: countIn(codesByVersion[i], assignedSet),
  }));

  const combined = await combinedCoverage(scope.versionIds);

  return res.json({
    version,
    coverage: {
      coveredMeters,
      coveredLinks,
      // The headline: each road counted once across the deliveries in view (see combinedCoverage).
      combined,
      // Project-wide reads sum every delivery in scope, so the denominator is the whole programme
      // rather than whichever delivery happens to be active.
      targetMeters: scope.totals ? scope.totals.targetMeters : version.targetMeters,
      targetLinks: scope.totals ? scope.totals.links : version.counts.links,
      // Headline counters for the map's stat strip: how many areas are signed off, and how many
      // are currently in somebody's hands.
      completedAreas,
      assignedAreas: assignedAreaCodes.length,
      totalAreas: scope.totals ? scope.totals.areas : version.counts.areas,
      byDelivery,
      byPriority: mergeBands(scope, version, 'byPriority', 'priority').map((band) => ({
        ...(band.toObject ? band.toObject() : band),
        coveredMeters: coveredByPriority.get(band.priority)?.meters || 0,
        coveredLinks: coveredByPriority.get(band.priority)?.links || 0,
      })),
      byFuncClass: mergeBands(scope, version, 'byFuncClass', 'funcClass').map((row) => ({
        ...(row.toObject ? row.toObject() : row),
        coveredMeters: coveredByFuncClass.get(row.funcClass)?.meters || 0,
        coveredLinks: coveredByFuncClass.get(row.funcClass)?.links || 0,
      })),
    },
  });
}

/**
 * The areas table: every work area with its target and how much of it is done.
 *
 * One find for the areas plus one aggregation for coverage, joined in memory — not a lookup per
 * area, which at 402 areas would be 402 round trips for a single page render.
 */
async function versionAreas(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  const filter = { networkVersionId: { $in: scope.versionIds } };
  if (req.query.priority !== undefined && req.query.priority !== '') {
    filter.priority = Number(req.query.priority);
  }
  /**
   * Search by what a dispatcher actually types: the suburb's name, the customer's code for it
   * ("SA2-1", "GHMC-W105"), or the region it sits in. Name alone missed the code, which is what
   * the customer's own paperwork uses.
   *
   * Escaped as a literal: this used to be handed straight to $regex, so typing "(" or "[" into
   * the search box threw a regex error and came back as a 500.
   */
  const q = String(req.query.q || '').trim();
  if (q) {
    const literal = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    // …or a suburb inside a zone: "Ponsonby" finds "Auckland 05 – Newmarket, Grey Lynn, Ponsonby".
    filter.$or = [{ name: literal }, { areaCode: literal }, { parentName: literal }, { 'props.places.name': literal }];
  }

  // A search finds a handful of areas: their coverage is asked for by area, not by adding up the
  // whole ledger on every keystroke.
  const searching = Boolean(q) || filter.priority !== undefined;
  const coverageOf = (areaIds) => LinkCoverage.aggregate([
    { $match: { networkVersionId: { $in: scope.versionIds }, ...(areaIds ? { areaId: { $in: areaIds } } : {}) } },
    { $group: { _id: '$areaId', meters: { $sum: '$lengthMeters' }, links: { $sum: 1 } } },
  ]);
  const [areas, coveredAll] = await Promise.all([
    WorkArea.find(filter)
      .select('areaCode name parentName priority areaSqm targetMeters targetLinks bbox props.splitFrom props.zones')
      .sort({ priority: 1, targetMeters: -1 })
      // A project spanning two states has more areas than one delivery does.
      // 3,000 was below PRJ-025's ~3,900 live areas, so the table silently lost the smallest.
      .limit(scope.isProject ? 20000 : 5000)
      .lean(),
    searching ? null : coverageOf(null),
  ]);
  const covered = coveredAll || (areas.length && areas.length <= 2000 ? await coverageOf(areas.map((a) => a._id)) : await coverageOf(null));

  const byArea = new Map(covered.map((row) => [String(row._id), row]));

  const cycleId = await cycleIdFor(scope.projectId);
  const completions = await completionsByCode(
    version.projectId,
    cycleId,
    areas.map((a) => a.areaCode)
  );

  return res.json({
    areas: areas.map((a) => {
      const hit = byArea.get(String(a._id));
      const done = completions.get(a.areaCode);
      return {
        _id: a._id,
        areaCode: a.areaCode,
        name: a.name,
        parentName: a.parentName,
        priority: a.priority,
        areaSqKm: a.areaSqm ? a.areaSqm / 1e6 : null,
        targetMeters: a.targetMeters,
        targetLinks: a.targetLinks,
        coveredMeters: hit?.meters || 0,
        coveredLinks: hit?.links || 0,
        bbox: a.bbox,
        // Set on a zone: the area it was cut from, and how many zones that area became.
        splitFrom: a.props?.splitFrom
          ? { code: a.props.splitFrom.code, name: a.props.splitFrom.name, zones: a.props.zones || null }
          : null,
        completed: !!done,
        completedAt: done ? done.completedAt : null,
        completedByName: done ? done.completedByName : null,
      };
    }),
  });
}

/**
 * POST /versions/:id/areas/:areaId/split   { minKm, maxKm, absorbRemainder, apply }
 *
 * An area with more road than one driver can cover, cut into zones of the size the manager typed
 * in. `apply: false` (the default) answers with the zones it WOULD make and writes nothing — the
 * panel shows that list and asks; `apply: true` makes them. See services/workAreaSplit.js.
 */
async function splitArea(req, res) {
  try {
    const scope = await resolveNetworkScope(req);
    if (!scope) return res.status(404).json({ error: 'Network version not found' });
    assertProjectAccess(req.user, scope.projectId);
    const area = await WorkArea.findOne({
      _id: asObjectId(req.params.areaId) || null,
      networkVersionId: { $in: scope.versionIds },
    }).select('networkVersionId');
    if (!area) return res.status(404).json({ error: 'Work area not found in this version' });

    const result = await workAreaSplit.splitCommittedArea({
      versionId: area.networkVersionId,
      areaId: area._id,
      options: workAreaSplit.optionsFrom(req.body || {}),
      apply: req.body?.apply === true,
      userId: req.user._id,
      cutAround: Array.isArray(req.body?.cutAround) ? req.body.cutAround : [],
    });
    return res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    // eslint-disable-next-line no-console
    console.error('[split area]', err);
    return res.status(500).json({ error: 'The area could not be split: nothing was changed that a second attempt will not finish' });
  }
}

/**
 * GET /versions/:id/areas/:areaId/overlaps — whose ground this area sits on top of.
 *
 * Answered before anything is cut so the panel can offer "cut around" while the manager is still
 * choosing a zone size. Vietnam: the countrywide FC1-2 area covers all seven FC4-5 TPA sites and
 * both FC3 city polygons, and splitting it drew zones straight across them.
 */
async function areaOverlaps(req, res) {
  try {
    const scope = await resolveNetworkScope(req);
    if (!scope) return res.status(404).json({ error: 'Network version not found' });
    assertProjectAccess(req.user, scope.projectId);
    const area = await WorkArea.findOne({
      _id: asObjectId(req.params.areaId) || null,
      networkVersionId: { $in: scope.versionIds },
    }).select('projectId networkVersionId geometry bbox').lean();
    if (!area) return res.status(404).json({ error: 'Work area not found in this version' });

    const rows = await workAreaSplit.overlappingDeliveries({ versionId: area.networkVersionId, parent: area });
    // Measured shared ground, km², per delivery and per area — outlines that only touch (the edge of
    // a hole already cut around them) are not in it.
    return res.json({
      deliveries: rows.map((row) => ({
        versionId: String(row.versionId),
        label: row.label,
        areas: row.areas.length,
        sqKm: row.sqm / 1e6,
        names: row.areas.slice(0, 6).map((a) => a.name || a.areaCode),
        list: row.areas.slice(0, 12).map((a) => ({ code: a.areaCode, name: a.name || a.areaCode, sqKm: a.sqm / 1e6, share: a.share })),
      })),
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[area overlaps]', err);
    return res.status(500).json({ error: 'Could not work out which deliveries overlap this area' });
  }
}

/**
 * POST /versions/:id/areas/:areaId/cut-around — { cutAround: [versionId], apply }
 *
 * Take the picked deliveries' ground out of this one area, without splitting it
 * (workAreaSplit.cutAreaAround). Preview first (apply false), then apply.
 */
async function cutAreaAround(req, res) {
  try {
    const scope = await resolveNetworkScope(req);
    if (!scope) return res.status(404).json({ error: 'Network version not found' });
    assertProjectAccess(req.user, scope.projectId);
    const area = await WorkArea.findOne({
      _id: asObjectId(req.params.areaId) || null,
      networkVersionId: { $in: scope.versionIds },
    }).select('networkVersionId');
    if (!area) return res.status(404).json({ error: 'Work area not found in this version' });

    const result = await workAreaSplit.cutAreaAround({
      versionId: area.networkVersionId,
      areaId: area._id,
      cutAround: Array.isArray(req.body?.cutAround) ? req.body.cutAround : [],
      apply: req.body?.apply === true,
      userId: req.user._id,
    });
    return res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    // eslint-disable-next-line no-console
    console.error('[cut around]', err);
    return res.status(500).json({ error: 'The area could not be cut around: nothing was changed' });
  }
}

/**
 * POST /versions/:id/areas/:areaId/join — `areaId` is any one zone of a split area.
 *
 * The zones go and the area comes back as it was, so it can be split again at another size.
 */
async function joinArea(req, res) {
  try {
    const scope = await resolveNetworkScope(req);
    if (!scope) return res.status(404).json({ error: 'Network version not found' });
    assertProjectAccess(req.user, scope.projectId);
    const area = await WorkArea.findOne({
      _id: asObjectId(req.params.areaId) || null,
      networkVersionId: { $in: scope.versionIds },
    }).select('networkVersionId');
    if (!area) return res.status(404).json({ error: 'Work area not found in this version' });

    const result = await workAreaSplit.joinSplitArea({
      versionId: area.networkVersionId,
      areaId: area._id,
      userId: req.user._id,
    });
    return res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    // eslint-disable-next-line no-console
    console.error('[join area]', err);
    return res.status(500).json({ error: 'The zones could not be joined: a second attempt will finish it' });
  }
}

/**
 * Make this version the one attribution writes against.
 *
 * Superseding rather than deleting the previous one: numbers already reported to the customer
 * have to stay reproducible, and its coverage ledger is what reproduces them.
 */
async function activateVersion(req, res) {
  const version = await NetworkVersion.findById(req.params.id);
  if (!version) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, version.projectId);
  if (!['ready', 'superseded'].includes(version.status)) {
    return res.status(409).json({ error: `Version is "${version.status}" and cannot be activated` });
  }

  await NetworkVersion.updateMany(
    { projectId: version.projectId, status: 'active', _id: { $ne: version._id } },
    { $set: { status: 'superseded' } }
  );
  version.status = 'active';
  version.activatedAt = new Date();
  version.activatedBy = req.user._id;
  await version.save();

  // Every closed trip on the project was measured against the OLD network, or against none. Their
  // link figures go back to "not established" — a stale number that looks fresh is worse than a
  // pending one — and the new version's ledger is rebuilt in the background right here, not left
  // to the map-match worker (which does not run at all when Valhalla is disabled). The cleared
  // stamp also hands them to that worker's catch-up sweep as a second net if the rebuild dies.
  // Legacy trips with no projectId are the one set this cannot reach; backfill:link-coverage does.
  await Trip.updateMany(
    { projectId: version.projectId, status: { $in: ['completed', 'timed_out'] } },
    [
      {
        $set: {
          linkCoverageStatus: 'pending',
          linkCoverageComputedAt: null,
          assignedNetworkVersionId: null,
          inAreaMeters: null,
          outAreaMeters: null,
          linkUkmMeters: null,
          linkUkmNetworkMeters: null,
          linkCoveredCount: null,
          // The driver-facing figure follows the basis: an assigned driver's number is now
          // unknown; an unassigned driver's global figure is unaffected by a network change.
          effectiveUkmMeters: {
            $cond: [{ $eq: ['$ukmBasis', 'assigned'] }, null, { $ifNull: ['$globalUniqueMeters', null] }],
          },
        },
      },
      { $unset: ['outAreaShapes', 'linkUkmShapes'] },
    ]
  );

  setImmediate(() => {
    rebuildNetworkCoverage(version._id)
      .then((s) => console.log(`network: coverage rebuilt for version ${version._id}: ${s.attributed} trip(s), ${s.coveredLinks} link(s)`))
      .catch((err) => console.error(`network: coverage rebuild for version ${version._id} failed:`, err.message));
  });

  return res.json({ version });
}

async function deleteVersion(req, res) {
  const version = await NetworkVersion.findById(req.params.id);
  if (!version) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, version.projectId);
  if (version.status === 'active') {
    return res.status(409).json({ error: 'Activate another version before deleting this one' });
  }

  const coveredLinks = await LinkCoverage.countDocuments({ networkVersionId: version._id });
  if (coveredLinks && String(req.query.force) !== 'true') {
    return res.status(409).json({
      error: `This version has ${coveredLinks.toLocaleString()} covered link(s) of recorded progress. Re-send with force=true to delete it and that history.`,
    });
  }

  await Promise.all([
    RoadLink.deleteMany({ networkVersionId: version._id }),
    WorkArea.deleteMany({ networkVersionId: version._id }),
    LinkCoverage.deleteMany({ networkVersionId: version._id }),
  ]);
  const fileIds = sourceFiles.fileIdsOfVersion(version);
  await version.deleteOne();
  await sourceFiles.releaseUnreferenced(fileIds);
  return res.json({ ok: true });
}

/**
 * Road links inside a bounding box, for the map overlay.
 *
 * Hard-capped and viewport-scoped on purpose: 654,447 links is not something a browser or a phone
 * can be handed. `covered` marks each link so the overlay can colour done against outstanding.
 */
async function versionLinks(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  const bbox = String(req.query.bbox || '')
    .split(',')
    .map(Number);
  if (bbox.length !== 4 || bbox.some((n) => !Number.isFinite(n))) {
    return res.status(400).json({ error: 'bbox=west,south,east,north is required' });
  }

  const limit = Math.min(Number(req.query.limit) || 4000, 10000);
  const filter = {
    networkVersionId: { $in: scope.versionIds },
    geometry: {
      $geoIntersects: {
        $geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [bbox[0], bbox[1]],
              [bbox[2], bbox[1]],
              [bbox[2], bbox[3]],
              [bbox[0], bbox[3]],
              [bbox[0], bbox[1]],
            ],
          ],
        },
      },
    },
  };
  if (req.query.maxFuncClass) filter.funcClass = { $lte: Number(req.query.maxFuncClass) };
  if (asObjectId(req.query.areaId)) filter.areaId = req.query.areaId;

  const links = await RoadLink.find(filter)
    .select('linkId name funcClass dirTravel geometry lengthMeters areaCode')
    .limit(limit + 1);

  const truncated = links.length > limit;
  const page = truncated ? links.slice(0, limit) : links;
  const signedOff = await completionsByCode(
    scope.projectId,
    await cycleIdFor(scope.projectId),
    page.map((l) => l.areaCode)
  );

  const coveredIds = new Set(
    (
      await LinkCoverage.find({
        networkVersionId: { $in: scope.versionIds },
        linkId: { $in: page.map((l) => l.linkId) },
      }).select('linkId')
    ).map((c) => c.linkId)
  );

  return res.json({
    // Never a silent cap: the client shows that it is looking at part of the picture.
    truncated,
    limit,
    links: page.map((l) => ({
      linkId: l.linkId,
      name: l.name,
      funcClass: l.funcClass,
      dirTravel: l.dirTravel,
      lengthMeters: l.lengthMeters,
      areaCode: l.areaCode,
      coordinates: l.geometry.coordinates,
      covered: coveredIds.has(l.linkId),
      // The area it is in has been marked completed by a manager. Drawn as done (blue) even where
      // no trip was recorded on it — the sign-off is the verdict — while `covered` stays the
      // ledger's truth, so the driven km and percentages are never inflated by it.
      signedOff: signedOff.has(l.areaCode),
    })),
  });
}

/**
 * Give areas imported before `outline` existed one, computed from the geometry already stored.
 *
 * Without this those areas fall back to being drawn as their bounding box, which renders as a grid
 * of rectangles instead of the customer's actual boundaries — correct in the sense that it is
 * honest about not having the real shape, and useless to look at.
 *
 * Self-healing rather than a migration script because the alternative is asking someone to
 * re-import 654,447 road links to fix 402 polygons whose geometry is already correct in the
 * database. It costs one extra query the first time a version is opened and nothing afterwards.
 * Mutates the passed documents in place so this request serves the real shapes too.
 */
async function backfillOutlines(areas) {
  const missing = areas.filter((a) => !a.outline || !a.outline.coordinates);
  if (!missing.length) return 0;

  // .lean() — this is the one place full geometry is loaded (7.4 MB for the first delivery), and
  // it is only ever read, never saved back through a document.
  const full = await WorkArea.find({ _id: { $in: missing.map((a) => a._id) } })
    .select('geometry')
    .lean();
  const geometryById = new Map(full.map((d) => [String(d._id), d.geometry]));

  const ops = [];
  for (const area of missing) {
    const geometry = geometryById.get(String(area._id));
    if (!geometry || !geometry.coordinates) continue;
    const outline = simplifyGeometry(geometry, networkImport.OUTLINE_TOLERANCE_M);
    if (!outline) continue;
    area.outline = outline;
    ops.push({ updateOne: { filter: { _id: area._id }, update: { $set: { outline } } } });
  }

  if (ops.length) {
    // Fire and forget: the response does not depend on the write landing, and a failure here
    // should degrade to "recompute next time", not to a failed map load.
    WorkArea.bulkWrite(ops, { ordered: false }).catch(() => {});
  }
  return ops.length;
}

/**
 * Work areas as GeoJSON for the map, each carrying its own coverage so the choropleth needs no
 * second request.
 *
 * Serves `outline` — the 25 m-simplified copy written at import — never the full geometry. Full
 * geometry is 7.4 MB for the first delivery and the difference is invisible at any zoom where all
 * 402 areas are on screen. Two queries regardless of how many areas there are.
 */
async function versionAreasGeoJson(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  const [areas, covered] = await Promise.all([
    WorkArea.find({ networkVersionId: { $in: scope.versionIds } }).select(
      'areaCode name parentName priority areaSqm targetMeters targetLinks outline bbox networkVersionId'
    ),
    LinkCoverage.aggregate([
      { $match: { networkVersionId: { $in: scope.versionIds } } },
      { $group: { _id: '$areaId', meters: { $sum: '$lengthMeters' }, links: { $sum: 1 } } },
    ]),
  ]);

  await backfillOutlines(areas);

  const byArea = new Map(covered.map((row) => [String(row._id), row]));
  const cycleId = await cycleIdFor(version.projectId);
  const completions = await completionsByCode(
    version.projectId,
    cycleId,
    areas.map((a) => a.areaCode)
  );

  /**
   * Who holds each area, shipped WITH the polygon rather than fetched separately.
   *
   * The map used to learn this from its own call to /assignments, so the two could disagree about
   * the same polygon: click it and the panel (a live read) said "Assigned to Ali Azhar" while
   * hovering it said "Unassigned", because the hover was reading a list fetched when the page
   * loaded. Anything that changed assignments outside the panel — a bulk allocation, another
   * operator — left the map quietly wrong until someone reloaded. One fetch, one answer.
   */
  const liveHolders = await AreaAssignment.find({
    projectId: version.projectId,
    releasedAt: null,
  })
    .select('areaCode driverName driverId')
    .populate('driverId', 'name')
    .lean();
  const holdersByCode = new Map();
  for (const row of liveHolders) {
    if (!row.areaCode) continue;
    const name = row.driverId?.name || row.driverName || 'Unknown driver';
    if (!holdersByCode.has(row.areaCode)) holdersByCode.set(row.areaCode, []);
    if (!holdersByCode.get(row.areaCode).includes(name)) holdersByCode.get(row.areaCode).push(name);
  }
  let bounds = null;
  let approximated = 0;

  const features = areas.map((a) => {
    const hit = byArea.get(String(a._id));
    const coveredMeters = hit?.meters || 0;
    const done = completions.get(a.areaCode);
    bounds = bboxUnion(bounds, a.bbox && a.bbox.length === 4 ? a.bbox : null);

    // An area imported before `outline` existed would otherwise force us to load its full
    // geometry here and blow the payload up. Fall back to its bounding box and say so, rather
    // than quietly shipping 7 MB or quietly drawing nothing.
    let geometry = a.outline && a.outline.coordinates ? a.outline : null;
    if (!geometry && a.bbox && a.bbox.length === 4) {
      const [w, s, e, n] = a.bbox;
      geometry = {
        type: 'Polygon',
        coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]],
      };
      approximated++;
    }

    return {
      type: 'Feature',
      id: String(a._id),
      geometry,
      properties: {
        areaId: String(a._id),
        // Which delivery it belongs to: several on the same ground (Vietnam P1/P2/P3) are told
        // apart on the map by colouring each delivery its own colour.
        versionId: String(a.networkVersionId),
        areaCode: a.areaCode,
        name: a.name,
        parentName: a.parentName,
        priority: a.priority,
        areaSqKm: a.areaSqm ? a.areaSqm / 1e6 : null,
        targetMeters: a.targetMeters,
        targetLinks: a.targetLinks,
        coveredMeters,
        coveredLinks: hit?.links || 0,
        pct: a.targetMeters > 0 ? (coveredMeters / a.targetMeters) * 100 : 0,
        // Carried into the choropleth so a signed-off area reads as finished at a glance, however
        // its percentage happens to look — the two are deliberately independent.
        completed: !!done,
        completedAt: done ? done.completedAt : null,
        completedByName: done ? done.completedByName : null,
        // [] rather than null: the map tests length, and "nobody" is a real answer.
        assignedTo: holdersByCode.get(a.areaCode) || [],
        // Carried so the client can frame a single area without recomputing an extent from its
        // geometry. The work areas are six widely separated clusters across 295 x 263 km, so the
        // whole-extent view is mostly empty space and jumping to one area is the normal action.
        bbox: a.bbox && a.bbox.length === 4 ? a.bbox : null,
      },
    };
  });

  return res.json({
    type: 'FeatureCollection',
    bbox: bounds,
    // Surfaced rather than hidden: a bbox rectangle is not the real boundary, and the map says so.
    approximated,
    features: features.filter((f) => f.geometry),
  });
}

/**
 * Work areas from an import that has NOT been committed yet, straight off the extracted shapefile.
 *
 * The point of a preflight is to catch a wrong delivery before it becomes the denominator, and
 * "are these the right areas, in the right place" is a question no table of counts can answer —
 * only a map can. Nothing here touches the live collections.
 */
async function importPreviewGeoJson(req, res) {
  const job = await ImportJob.findById(req.params.id);
  if (!job) return res.status(404).json({ error: 'Import job not found' });
  assertProjectAccess(req.user, job.projectId);
  // `name`, not `path`: path is the ephemeral local cache and is never persisted.
  if (!job.files?.boundary?.name) {
    return res.status(400).json({ error: 'Upload the work-area archive first' });
  }

  let layer;
  try {
    layer = await networkImport.extractLayer(job, 'boundary', { reuse: true });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const info = shapefile.inspect(layer.chosen);
  const mapping = {
    ...networkImport.sniffBoundaryMapping(info.fields),
    ...Object.fromEntries(Object.entries(job.mapping || {}).filter(([, v]) => v)),
  };

  const features = [];
  let bounds = null;
  shapefile.forEachFeature(layer.chosen, (attrs, parts) => {
    const geometry = networkImport.polygonToGeoJson(parts);
    if (!geometry) return;
    const outer =
      geometry.type === 'Polygon' ? geometry.coordinates[0] : geometry.coordinates[0][0];
    let w = Infinity;
    let s = Infinity;
    let e = -Infinity;
    let n = -Infinity;
    for (const [x, y] of outer) {
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
    }
    bounds = bboxUnion(bounds, [w, s, e, n]);

    features.push({
      type: 'Feature',
      geometry: simplifyGeometry(geometry, networkImport.OUTLINE_TOLERANCE_M),
      properties: {
        areaCode: mapping.areaCode ? String(attrs[mapping.areaCode] ?? '') : '',
        name: mapping.areaName ? String(attrs[mapping.areaName] ?? '') : '',
        parentName: mapping.areaParent ? String(attrs[mapping.areaParent] ?? '') : null,
        priority: mapping.priority ? Number(attrs[mapping.priority] ?? 0) || 0 : 0,
      },
    });
  });

  return res.json({ type: 'FeatureCollection', bbox: bounds, approximated: 0, features });
}

/* ------------------------------------------------------------------ area assignment */

/** Every live area -> driver assignment on a version, for the table and the map colouring. */
async function listAssignments(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  /**
   * Resolved by areaCode, matching what the DRIVER endpoints do.
   *
   * Filtering on networkVersionId alone showed only assignments made against THIS version, while
   * `my-areas` resolves by the customer's stable areaCode. The two disagreed: a driver saw
   * Whittlesea on their phone while the panel showed it unassigned — so a manager would think the
   * area was free and hand it to someone else. Whatever the driver sees, the panel must show.
   */
  const areas = await WorkArea.find({ networkVersionId: { $in: scope.versionIds } })
    .select('_id areaCode')
    .lean();
  const areaIdByCode = new Map(areas.map((a) => [a.areaCode, a._id]));

  const rows = await AreaAssignment.find({
    projectId: version.projectId,
    releasedAt: null,
    $or: [
      { areaCode: { $in: [...areaIdByCode.keys()] } },
      { areaId: { $in: areas.map((a) => a._id) } },
    ],
  })
    .populate('driverId', 'name email driverStatus')
    .populate('assignedBy', 'name')
    .sort({ assignedAt: -1 })
    .lean();

  /**
   * Re-point each row at THIS version's WorkArea _id and drop duplicates.
   *
   * The client keys everything by areaId, and a row recorded against an older version carries that
   * version's id — which matches nothing on screen. Re-importing repeatedly also leaves the same
   * (area, driver) pair recorded once per version; the unique index cannot catch that, because the
   * areaIds genuinely differ. Newest wins, since the sort is descending.
   */
  const seen = new Set();
  const assignments = [];
  for (const row of rows) {
    const areaId = areaIdByCode.get(row.areaCode) || row.areaId;
    if (!areaId) continue;
    const driverId = row.driverId?._id || row.driverId;
    const key = `${areaId}:${driverId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    assignments.push({ ...row, areaId });
  }

  return res.json({ assignments });
}

/**
 * Set exactly which drivers hold an area.
 *
 * A set operation rather than add/remove calls: the UI is a multi-select, so "these are the drivers
 * now" is the thing the operator actually expresses. Drivers dropped from the list are RELEASED —
 * `releasedAt` is stamped and the row is kept — rather than deleted, so who was responsible for an
 * area last month survives this month's reshuffle.
 */
/**
 * Why an area may not take this assignment.
 *
 * Two rules, and the second is narrower than it first looks:
 *
 *  - **completed** — a manager has signed the area off in this cycle. Handing it to anyone else
 *    is re-doing paid work.
 *  - **multiple_drivers** — the save would leave TWO drivers holding one polygon at once. One
 *    polygon belongs to one driver, full stop. It tests the RESULT, not the current state,
 *    precisely so a HANDOVER still works: replacing driver A with driver B ends with one holder
 *    and is allowed — which is what happens when a driver stops driving or leaves the company.
 *    Two at once is the wasteful case, since first-cover-wins means the second crew earns nothing
 *    for streets the first already drove.
 *
 * Only `completed` can be overridden, and only by an admin or manager, because an area signed off
 * in error must not become a dead end. The single-driver rule has no override: it is an
 * invariant, not a preference.
 */
function blockerFor(area, completion, resultingDriverNames) {
  const base = { areaId: String(area._id), areaCode: area.areaCode, name: area.name };
  if (completion) {
    return {
      ...base,
      reason: 'completed',
      completedAt: completion.completedAt,
      completedByName: completion.completedByName || null,
      message: `${area.name} was marked completed${
        completion.completedByName ? ` by ${completion.completedByName}` : ''
      }`,
    };
  }
  if (resultingDriverNames.length > 1) {
    return {
      ...base,
      reason: 'multiple_drivers',
      drivers: resultingDriverNames,
      message: `${area.name} would be held by ${resultingDriverNames.length} drivers at once (${resultingDriverNames.join(', ')})`,
    };
  }
  return null;
}

/** May this caller force past a blocker? Team leads assign; only admins and managers override. */
function mayOverride(user) {
  return isAdmin(user) || user.role === 'manager';
}

/** An override clears a completion, never the one-driver-per-area invariant. */
function clearableByOverride(blocker) {
  return blocker.reason === 'completed';
}

function respondBlocked(res, blockers, user) {
  const overridable = blockers.every(clearableByOverride) && mayOverride(user);
  return res.status(409).json({
    error:
      blockers.length === 1
        ? blockers[0].message
        : `${blockers.length} areas cannot be assigned as requested`,
    blockers,
    canOverride: overridable,
    hint: overridable
      ? 'Send override:true to assign anyway: the reason is recorded on the assignment.'
      : blockers.some((b) => b.reason === 'multiple_drivers')
        ? 'A work area belongs to one driver. Release the current holder first, then assign the new one.'
        : 'Ask an admin or manager to override this.',
  });
}

/**
 * Who holds each of these areas right now, read the way the driver's phone reads it.
 *
 * Entitlement goes by the customer's area CODE (resolveAssignedAreas), so a row recorded against
 * another delivery's copy of the same code holds this polygon too. Looking holders up by _id alone
 * missed those rows: a handover then left the old holder in place and added the new one beside
 * them -- two drivers on one area, which is exactly what the one-driver rule is there to stop.
 *
 * Each row comes back pointed at the selected area (areaId as a string); a second record of the
 * same driver for the same area is marked `duplicate`. `inherited` lists, per selected area, the
 * drivers ({ driverId, name }) who hold it through the area it was CUT from
 * (props.splitFrom.cut): they count as holders for the one-driver rule, but are never released
 * from here -- that would take the whole parent area off them.
 */
async function liveHoldersOf(projectId, areas) {
  const idByCode = new Map();
  const ids = [];
  for (const a of areas) {
    idByCode.set(a.areaCode, String(a._id));
    ids.push(a._id);
  }
  const rows = await AreaAssignment.find({
    projectId,
    releasedAt: null,
    $or: [{ areaId: { $in: ids } }, { areaCode: { $in: [...idByCode.keys()] } }],
  }).select('areaId areaCode driverId driverName');
  const selected = new Set(ids.map(String));
  const seen = new Set();
  const current = [];
  for (const row of rows) {
    const areaId = selected.has(String(row.areaId)) ? String(row.areaId) : idByCode.get(row.areaCode);
    if (!areaId) continue;
    const key = `${areaId}:${row.driverId}`;
    const duplicate = seen.has(key);
    seen.add(key);
    current.push({ _id: row._id, areaId, driverId: row.driverId, driverName: row.driverName, duplicate });
  }

  // Cut zones: the parent's code (and its parent's, for a zone of a zone) holds them too.
  const inherited = new Map(); // areaId -> [driver names]
  const chains = new Map(); // areaId -> [ancestor codes]
  for (const a of areas) {
    const from = a.props && a.props.splitFrom;
    if (from && from.cut && from.code) chains.set(String(a._id), [from.code]);
  }
  if (chains.size) {
    const parentOf = new Map();
    let frontier = [...new Set([...chains.values()].flat())];
    for (let depth = 0; depth < 8 && frontier.length; depth++) {
      // eslint-disable-next-line no-await-in-loop
      const ups = await WorkArea.find({ projectId, areaCode: { $in: frontier }, 'props.splitFrom.cut': true })
        .select('areaCode props.splitFrom')
        .lean();
      frontier = [];
      for (const u of ups) {
        const code = u.props && u.props.splitFrom && u.props.splitFrom.code;
        if (code && !parentOf.has(u.areaCode)) {
          parentOf.set(u.areaCode, code);
          frontier.push(code);
        }
      }
    }
    for (const codes of chains.values()) {
      let up = codes[0];
      for (let depth = 0; depth < 8 && parentOf.has(up); depth++) {
        up = parentOf.get(up);
        codes.push(up);
      }
    }
    const allCodes = [...new Set([...chains.values()].flat())];
    const parentRows = await AreaAssignment.find({ projectId, releasedAt: null, areaCode: { $in: allCodes } })
      .select('areaCode driverId driverName')
      .lean();
    for (const [areaId, codes] of chains) {
      const byDriver = new Map();
      for (const r of parentRows) {
        if (codes.includes(r.areaCode)) byDriver.set(String(r.driverId), r.driverName || 'another driver');
      }
      if (byDriver.size) inherited.set(areaId, [...byDriver].map(([driverId, name]) => ({ driverId, name })));
    }
  }
  return { current, inherited };
}

async function setAreaAssignments(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  const area = await WorkArea.findOne({
    _id: asObjectId(req.params.areaId) || null,
    networkVersionId: { $in: scope.versionIds },
  }).select('name areaCode networkVersionId props.splitFrom');
  if (!area) return res.status(404).json({ error: 'Work area not found in this version' });

  const wanted = Array.isArray(req.body.driverIds)
    ? [...new Set(req.body.driverIds.map(asObjectId).filter(Boolean))]
    : [];

  const drivers = wanted.length
    ? await User.find({ _id: { $in: wanted }, role: 'user' }).select('name')
    : [];
  if (drivers.length !== wanted.length) {
    return res.status(400).json({ error: 'One or more of those drivers do not exist' });
  }

  // By code, as the phone reads it -- see liveHoldersOf.
  const { current, inherited } = await liveHoldersOf(scope.projectId, [area]);
  const currentIds = new Set(current.map((row) => String(row.driverId)));
  const wantedIds = new Set(wanted);

  const toRelease = current.filter((row) => !wantedIds.has(String(row.driverId)) || row.duplicate);
  const toAdd = drivers.filter((driver) => !currentIds.has(String(driver._id)));
  const wantedSet = new Set(wanted.map(String));
  const inheritedNames = (inherited.get(String(area._id)) || [])
    .filter((h) => !wantedSet.has(h.driverId))
    .map((h) => `${h.name} (through the whole area)`);

  // Only a NEW holder can be blocked. Releasing drivers, or re-saving the same set, always goes
  // through — a manager must never be trapped unable to take an area off someone.
  const override = req.body && req.body.override === true && mayOverride(req.user);
  if (toAdd.length) {
    const cycleId = await cycleIdFor(version.projectId);
    const completions = await completionsByCode(version.projectId, cycleId, [area.areaCode]);
    const blocker = blockerFor(
      area,
      completions.get(area.areaCode),
      [...drivers.map((d) => d.name), ...inheritedNames]
    );
    // The override clears a completion; it can never clear the one-driver-per-area invariant.
    if (blocker && !(override && clearableByOverride(blocker))) {
      return respondBlocked(res, [blocker], req.user);
    }
  }

  if (toRelease.length) {
    await AreaAssignment.updateMany(
      { _id: { $in: toRelease.map((row) => row._id) } },
      { $set: { releasedAt: new Date(), releasedBy: req.user._id } }
    );
  }

  if (toAdd.length) {
    await AreaAssignment.insertMany(
      toAdd.map((driver) => ({
        projectId: scope.projectId,
        // The delivery this AREA came from — a filter would be meaningless on a write, and the
        // project's active delivery may not be the one that owns this polygon.
        networkVersionId: area.networkVersionId,
        areaId: area._id,
        driverId: driver._id,
        areaName: area.name,
        areaCode: area.areaCode,
        driverName: driver.name,
        assignedBy: req.user._id,
        assignedAt: new Date(),
        note: req.body.note ? String(req.body.note).trim() : null,
      })),
      { ordered: false }
    );
    // Roads these drivers already drove inside the area become their assigned UKM — queued in the
    // background (one trip at a time), so the save is not held up by re-figuring their history.
    queueRecomputeForAssignment(scope.projectId, toAdd.map((d) => ({ driverId: d._id, areaCode: area.areaCode })));
  }

  const rows = await AreaAssignment.find({
    projectId: scope.projectId,
    releasedAt: null,
    $or: [{ areaId: area._id }, { areaCode: area.areaCode }],
  }).populate('driverId', 'name email');
  // The activity log: "Reassigned area X from A to B".
  const label = area.areaCode && area.areaCode !== area.name ? `${area.name} (${area.areaCode})` : area.name;
  noteAudit(req, describeAssignment({
    added: toAdd.map((d) => ({ area: label, driver: d.name })),
    released: toRelease.filter((r) => !r.duplicate).map((r) => ({ area: label, driver: r.driverName || 'a driver' })),
  }));
  return res.json({ assignments: rows, added: toAdd.length, released: toRelease.length });
}

/**
 * Assign or release drivers across MANY areas at once — what the map's lasso actually needs.
 *
 * Territory is carved geographically ("these six suburbs are Dan's"), so the natural gesture
 * selects a handful of polygons and assigns them together. Doing that through the single-area
 * endpoint would be one HTTP round trip per polygon; this is four queries regardless of how many
 * areas are selected.
 *
 * modes:
 *   set    — these drivers, and only these, hold every selected area
 *   add    — add these drivers, leaving anyone already there
 *   remove — release these drivers from the selected areas
 */
async function bulkAssign(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  const mode = ['set', 'add', 'remove'].includes(req.body.mode) ? req.body.mode : 'set';
  const areaIds = [...new Set((req.body.areaIds || []).map(asObjectId).filter(Boolean))];
  const driverIds = [...new Set((req.body.driverIds || []).map(asObjectId).filter(Boolean))];
  if (!areaIds.length) return res.status(400).json({ error: 'areaIds is required' });

  const areas = await WorkArea.find({
    _id: { $in: areaIds },
    networkVersionId: { $in: scope.versionIds },
  }).select('name areaCode networkVersionId props.splitFrom');
  if (areas.length !== areaIds.length) {
    return res.status(400).json({ error: 'One or more areas do not belong to this network version' });
  }

  /**
   * Drivers must be ON THIS PROJECT. Checking only `role: 'user'` would happily place another
   * customer's crew onto these areas — the assignment would look fine in the UI and be wrong in
   * the field.
   */
  const drivers = driverIds.length
    ? await User.find({
        _id: { $in: driverIds },
        role: 'user',
        projectIds: version.projectId,
      }).select('name')
    : [];
  if (drivers.length !== driverIds.length) {
    return res.status(400).json({
      error: 'One or more of those drivers are not on this project',
    });
  }
  if (mode !== 'set' && !drivers.length) {
    return res.status(400).json({ error: 'driverIds is required for add/remove' });
  }

  const areaById = new Map(areas.map((a) => [String(a._id), a]));
  const wanted = new Set(driverIds);
  const { current, inherited } = await liveHoldersOf(scope.projectId, areas);

  const held = new Map(); // areaId -> Set(driverId)
  for (const row of current) {
    if (row.duplicate) continue;
    const key = String(row.areaId);
    if (!held.has(key)) held.set(key, new Set());
    held.get(key).add(String(row.driverId));
  }

  const releaseIds = [];
  const additions = [];

  for (const areaId of areaIds) {
    const area = areaById.get(areaId);
    const existing = held.get(areaId) || new Set();

    for (const row of current) {
      if (String(row.areaId) !== areaId) continue;
      const driverId = String(row.driverId);
      const shouldRelease =
        // A second record of a driver who keeps the area goes too, so they are held once.
        (row.duplicate && mode !== 'remove' && wanted.has(driverId)) ||
        (mode === 'set' && !wanted.has(driverId)) ||
        (mode === 'remove' && wanted.has(driverId));
      if (shouldRelease) releaseIds.push(row._id);
    }

    if (mode !== 'remove') {
      for (const driver of drivers) {
        if (existing.has(String(driver._id))) continue;
        additions.push({
          projectId: scope.projectId,
          networkVersionId: area.networkVersionId,
          areaId,
          driverId: driver._id,
          areaName: area.name,
          areaCode: area.areaCode,
          driverName: driver.name,
          assignedBy: req.user._id,
          assignedAt: new Date(),
          note: req.body.note ? String(req.body.note).trim() : null,
        });
      }
    }
  }

  // Blockers are checked once, for every area gaining a driver, and the whole save is refused if
  // any single area is blocked. All-or-nothing on purpose: a lasso over twelve suburbs that
  // silently assigned nine and skipped three would be discovered in the field, not on the screen.
  //
  // The one exception is asked for, not silent: `skipCompleted` (the panel sends it for a
  // multi-area save, and lists the areas it leaves out before saving). A selection that takes in a
  // signed-off polygon used to fail as a whole — "12 areas cannot be assigned as requested" —
  // which, with hundreds of areas closed, made assigning several at once nearly impossible. Now
  // the signed-off ones are left exactly as they are (nobody gains them, nobody is released from
  // them), the rest are saved, and the response names what was left out.
  const override = req.body && req.body.override === true && mayOverride(req.user);
  const skipCompleted = req.body && req.body.skipCompleted === true && !override;
  const skipped = [];
  if (additions.length) {
    let gaining = [...new Set(additions.map((a) => String(a.areaId)))];
    const cycleId = await cycleIdFor(version.projectId);
    const completions = await completionsByCode(
      version.projectId,
      cycleId,
      gaining.map((id) => areaById.get(id)).filter(Boolean).map((a) => a.areaCode)
    );

    if (skipCompleted) {
      const leave = new Set();
      for (const areaId of gaining) {
        const area = areaById.get(areaId);
        const done = area && completions.get(area.areaCode);
        if (!done) continue;
        leave.add(areaId);
        skipped.push(blockerFor(area, done, []));
      }
      if (leave.size) {
        for (let i = additions.length - 1; i >= 0; i--) {
          if (leave.has(String(additions[i].areaId))) additions.splice(i, 1);
        }
        const releasable = new Set(
          current.filter((row) => !leave.has(String(row.areaId))).map((row) => String(row._id))
        );
        for (let i = releaseIds.length - 1; i >= 0; i--) {
          if (!releasable.has(String(releaseIds[i]))) releaseIds.splice(i, 1);
        }
        gaining = gaining.filter((id) => !leave.has(id));
      }
    }

    const releasing = new Set(releaseIds.map(String));
    // areaId -> (driverId -> name) still holding it after this save. Keyed by driver, so one
    // person recorded twice -- or holding it both directly and through its parent -- is one holder.
    const holdersAfter = new Map();
    const addHolder = (key, driverId, name) => {
      if (!holdersAfter.has(key)) holdersAfter.set(key, new Map());
      const m = holdersAfter.get(key);
      if (!m.has(String(driverId))) m.set(String(driverId), name);
    };
    for (const row of current) {
      if (releasing.has(String(row._id))) continue;
      addHolder(String(row.areaId), row.driverId, row.driverName || 'another driver');
    }
    for (const add of additions) addHolder(String(add.areaId), add.driverId, add.driverName);
    // Held through the area it was cut from: counts here, and is not released from here.
    for (const [areaId, list] of inherited) {
      for (const h of list) addHolder(areaId, h.driverId, `${h.name} (through the whole area)`);
    }

    const blockers = [];
    for (const areaId of gaining) {
      const area = areaById.get(areaId);
      if (!area) continue;
      const blocker = blockerFor(
        area,
        completions.get(area.areaCode),
        [...(holdersAfter.get(areaId) || new Map()).values()]
      );
      // An override clears completions only — a second driver on a polygon is refused regardless.
      if (blocker && !(override && clearableByOverride(blocker))) blockers.push(blocker);
    }
    if (blockers.length) return respondBlocked(res, blockers, req.user);
  }

  if (releaseIds.length) {
    await AreaAssignment.updateMany(
      { _id: { $in: releaseIds } },
      { $set: { releasedAt: new Date(), releasedBy: req.user._id } }
    );
  }
  if (additions.length) {
    // ordered:false so a racing duplicate (unique on area+driver while live) cannot stop the rest.
    await AreaAssignment.insertMany(additions, { ordered: false }).catch((err) => {
      if (err && err.code !== 11000) throw err;
    });
    // As above: earlier driving inside the newly assigned areas becomes assigned UKM.
    queueRecomputeForAssignment(scope.projectId, additions.map((a) => ({ driverId: a.driverId, areaCode: a.areaCode })));
  }

  const rows = await AreaAssignment.find({
    networkVersionId: { $in: scope.versionIds },
    releasedAt: null,
  }).populate('driverId', 'name email');

  // The activity log: which areas went to whom, and from whom.
  const labelOf = (a) => (a ? (a.areaCode && a.areaCode !== a.name ? `${a.name} (${a.areaCode})` : a.name) : 'an area');
  const releasedSet = new Set(releaseIds.map(String));
  noteAudit(req, describeAssignment({
    added: additions.map((a) => ({ area: labelOf(areaById.get(String(a.areaId))), driver: a.driverName })),
    released: current
      .filter((row) => releasedSet.has(String(row._id)) && !row.duplicate)
      .map((row) => ({ area: labelOf(areaById.get(String(row.areaId))), driver: row.driverName || 'a driver' })),
    skipped: skipped.length,
  }));

  return res.json({
    assignments: rows,
    areas: areaIds.length,
    added: additions.length,
    released: releaseIds.length,
    // Signed-off areas left as they were (skipCompleted) — the panel says which.
    skipped,
  });
}

/** One area's assignment history, including released rows — who held it, when, and who said so. */
async function areaAssignmentHistory(req, res) {
  const area = await WorkArea.findById(asObjectId(req.params.areaId) || null).select(
    'projectId name areaCode'
  );
  if (!area) return res.status(404).json({ error: 'Work area not found' });
  assertProjectAccess(req.user, area.projectId);

  const rows = await AreaAssignment.find({ areaId: area._id })
    .populate('driverId', 'name')
    .populate('assignedBy', 'name')
    .populate('releasedBy', 'name')
    .sort({ assignedAt: -1 });

  return res.json({ area, history: rows });
}

/* ---- assigned routes: every road inside a polygon somebody holds ---- */

/**
 * The whole network is 654,447 links and can only ever be drawn by viewport. The ASSIGNED network
 * is a different animal: it is bounded by how much territory is actually out with crews, which is
 * the set a dispatcher looks at all day. Capped anyway — a project that assigned everything would
 * be back to the whole network.
 */
const ASSIGNED_LINK_LIMIT = 120000;

/**
 * GET /versions/:id/assigned-links — every road inside a currently-held work area, at any zoom.
 *
 * Returned as positional tuples `[linkId, funcClass, covered, coords]` and gzipped, the same
 * shape the phone's my-roads uses and for the same reason: at this size GeoJSON spends more bytes
 * on repeated key names than on coordinates. Geometry is simplified and rounded by the shared
 * `compactLine`, so the two maps draw the same lines from the same arithmetic.
 *
 * Assignments resolve by `areaCode`, so a driver still holding an area through a row written
 * against an earlier import is included — the same rule my-areas and the trip attributor use.
 */
async function versionAssignedLinks(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  /**
   * `assigned` draws the territory that is out with crews — every road in a held area, driven or
   * not, so outstanding work is visible as well as finished work.
   *
   * `covered` draws every road anyone has driven, anywhere in the project. It exists because work
   * outlives an assignment: a bulk import of historical driving, or an area since released, leaves
   * thousands of driven roads in polygons nobody holds today. Those are invisible under `assigned`
   * and would otherwise only show up as a percentage in a polygon's fill.
   */
  const linkScope = req.query.scope === 'covered' ? 'covered' : 'assigned';
  const driverIds = String(req.query.driverIds || '')
    .split(',')
    .map(asObjectId)
    .filter(Boolean);

  let areaIds = null;
  /** Areas marked completed. Completing releases the driver, so they would otherwise drop out of
   *  this layer altogether; they stay, with every road drawn as done. */
  let doneAreaIds = new Set();
  if (linkScope === 'assigned') {
    const assignmentFilter = { projectId: scope.projectId, releasedAt: null };
    if (driverIds.length) assignmentFilter.driverId = { $in: driverIds };
    const held = await AreaAssignment.distinct('areaCode', assignmentFilter);
    // Not when narrowed to particular drivers: a signed-off area is nobody's any more.
    const done = driverIds.length
      ? []
      : await AreaCompletion.distinct('areaCode', {
          projectId: scope.projectId,
          coverageCycleId: await cycleIdFor(scope.projectId),
          status: 'completed',
        });
    const codes = [...new Set([...held, ...done])];
    if (!codes.length) return res.json({ links: [], areas: 0, covered: 0, truncated: false, drivers: [] });
    const areas = await WorkArea.find({ networkVersionId: { $in: scope.versionIds }, areaCode: { $in: codes } })
      .select('_id areaCode')
      .lean();
    areaIds = areas.map((a) => a._id);
    const doneCodes = new Set(done);
    doneAreaIds = new Set(areas.filter((a) => doneCodes.has(a.areaCode)).map((a) => String(a._id)));
    if (!areaIds.length) return res.json({ links: [], areas: 0, covered: 0, truncated: false, drivers: [] });
  }

  const coverFilter = { networkVersionId: { $in: scope.versionIds } };
  if (areaIds) coverFilter.areaId = { $in: areaIds };
  if (linkScope === 'covered' && driverIds.length) coverFilter.firstDriverId = { $in: driverIds };

  // Who first covered each link — this is what lets a road be drawn in its driver's colour, and
  // the reason LinkCoverage.firstDriverId has been indexed since the ledger was built.
  const coverage = await LinkCoverage.find(coverFilter).select('linkId firstDriverId -_id').lean();
  const coverBy = new Map(coverage.map((c) => [c.linkId, c.firstDriverId ? String(c.firstDriverId) : null]));

  const linkFilter = { networkVersionId: { $in: scope.versionIds } };
  if (areaIds) linkFilter.areaId = { $in: areaIds };
  else linkFilter.linkId = { $in: [...coverBy.keys()] };

  const rows = await RoadLink.find(linkFilter)
    .select('linkId funcClass areaId geometry.coordinates -_id')
    .limit(ASSIGNED_LINK_LIMIT + 1)
    .lean();

  const truncated = rows.length > ASSIGNED_LINK_LIMIT;
  const page = truncated ? rows.slice(0, ASSIGNED_LINK_LIMIT) : rows;

  // Driver ids are 24 characters each and would be repeated on tens of thousands of links, so the
  // wire format carries an index into a short list instead.
  const driverIndex = new Map();
  const drivers = [];
  const links = [];
  for (const l of page) {
    const line = compactLine(l.geometry && l.geometry.coordinates);
    if (!line) continue;
    const who = coverBy.get(l.linkId);
    let idx = -1;
    if (who) {
      if (!driverIndex.has(who)) {
        driverIndex.set(who, drivers.length);
        drivers.push(who);
      }
      idx = driverIndex.get(who);
    }
    // 1 driven, 2 not driven but in an area signed off as completed (drawn as done), 0 to drive.
    const state = coverBy.has(l.linkId) ? 1 : doneAreaIds.has(String(l.areaId)) ? 2 : 0;
    links.push([l.linkId, l.funcClass, state, line, idx]);
  }

  const names = drivers.length
    ? await User.find({ _id: { $in: drivers } }).select('name').lean()
    : [];
  const nameById = new Map(names.map((u) => [String(u._id), u.name]));

  return sendCompressed(
    req,
    res,
    {
      scope: linkScope,
      links,
      areas: areaIds ? areaIds.length : null,
      covered: coverBy.size,
      truncated,
      drivers: drivers.map((id) => ({ driverId: id, name: nameById.get(id) || 'Unknown driver' })),
      // Changes whenever the drawn picture could have changed, so the client can cache on it.
      version: `${version._id}:${linkScope}:${links.length}:${coverBy.size}:${doneAreaIds.size}`,
    },
    'assigned-links'
  );
}

/**
 * GET /versions/:id/coverage-drivers — everyone with driven road on this network, and how much.
 *
 * The map's driver legend used to be built from live assignments, which answers "who is holding a
 * polygon" and not "whose work is on this map". Those diverge the moment an area is released or a
 * history import lands: 10,568 km of real driving sat on the map credited to five people whose
 * names were nowhere in the legend, while two test accounts holding empty areas were listed.
 */
async function versionCoverageDrivers(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  const rows = await LinkCoverage.aggregate([
    { $match: { networkVersionId: { $in: scope.versionIds } } },
    { $group: { _id: '$firstDriverId', links: { $sum: 1 }, meters: { $sum: '$lengthMeters' } } },
    { $sort: { meters: -1 } },
  ]);

  const ids = rows.map((r) => r._id).filter(Boolean);
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select('name').lean() : [];
  const nameById = new Map(users.map((u) => [String(u._id), u.name]));

  return res.json({
    drivers: rows.map((r) => ({
      driverId: r._id ? String(r._id) : null,
      name: r._id ? nameById.get(String(r._id)) || 'Unknown driver' : 'Unattributed',
      links: r.links,
      meters: r.meters,
    })),
  });
}

/* ---- driven tracks: where the fleet actually went, on the coverage map ---- */

// A fortnight is the window the coverage map opens on; 90 days is as far back as one request may
// reach. Both exist for payload reasons — a snapped route is a few tens of KB, so "every track
// ever" is tens of megabytes and would arrive long after anyone stopped caring.
const TRACKS_DEFAULT_DAYS = 14;
const TRACKS_MAX_DAYS = 3660; // no practical cap: the panel asks for what it wants
const TRACKS_DEFAULT_LIMIT = 200;
const TRACKS_MAX_LIMIT = 100000;

/**
 * GET /versions/:id/tracks — the snapped routes driven across this PROJECT in a date window.
 *
 * SNAPPED ONLY, deliberately. Raw GPS wanders off the carriageway, doubles back through buildings
 * and is exactly what map-matching exists to fix; drawing it over a road network invites the
 * reader to conclude a street was driven when the ledger says otherwise. A trip still waiting for
 * the matcher is therefore not drawn — it is counted in `pendingSnap`, so the map can say "3 trips
 * still processing" rather than silently under-reporting the day's work.
 *
 * Scoped to the version's project. Optional `driverIds` narrows it to particular crews, and
 * `areaId` to trips recorded while that polygon was assigned (`Trip.assignedAreaIds`), which is
 * the filter a manager wants when verifying one area.
 */
async function versionTracks(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  const to = req.query.to ? new Date(req.query.to) : new Date();
  if (Number.isNaN(to.getTime())) return res.status(400).json({ error: 'to is not a date' });
  // A date picker sends '2026-09-24', which parses to midnight — so the day the user chose as the
  // end of the range would contain none of its own trips. Run it to the end of that day.
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || ''))) {
    to.setUTCHours(23, 59, 59, 999);
  }
  const from = req.query.from
    ? new Date(req.query.from)
    : new Date(to.getTime() - TRACKS_DEFAULT_DAYS * 86400000);
  if (Number.isNaN(from.getTime())) return res.status(400).json({ error: 'from is not a date' });
  if (to.getTime() - from.getTime() > TRACKS_MAX_DAYS * 86400000) {
    return res.status(400).json({ error: `Date range is limited to ${TRACKS_MAX_DAYS} days` });
  }

  const filter = {
    projectId: scope.projectId,
    startedAt: { $gte: from, $lte: to },
    // Parked-GPS-jitter sessions (services/tripNoise.js) are neither drawn nor counted as pending.
    // Not drawn because they are not drives — a small scribble where a vehicle sat. Not counted as
    // pending because they never get snapped geometry, so they would sit in `pendingSnap` forever
    // and have the map claim work is still processing when nothing is.
    parkedJitter: { $ne: true },
  };
  const driverIds = String(req.query.driverIds || '')
    .split(',')
    .map(asObjectId)
    .filter(Boolean);
  if (driverIds.length) filter.driverId = { $in: driverIds };
  const areaId = asObjectId(req.query.areaId);
  if (areaId) filter.assignedAreaIds = areaId;

  const limit = Math.min(Number(req.query.limit) || TRACKS_DEFAULT_LIMIT, TRACKS_MAX_LIMIT);

  /**
   * Narrowed to some of the project's deliveries (the region filter): a drive belongs here when
   * it was measured against one of them. A drive not yet measured — still with the matcher, or
   * never attributed — is placed by where it ended, inside the deliveries' combined extent.
   */
  let drawable = { cleanedRouteShapes: { $exists: true, $ne: [] } };
  let waiting = { cleanedRouteShapes: { $in: [null, []] } };
  if (!scope.isProject) {
    const inBox = await endedWithin(scope);
    drawable = {
      ...drawable,
      $or: [
        { assignedNetworkVersionId: { $in: scope.versionIds } },
        { assignedNetworkVersionId: null, ...inBox },
        // Neither measured nor positioned: nothing says where it was, so it is shown rather than
        // silently dropped. (None in production at the time of writing — every drive has a fix.)
        { assignedNetworkVersionId: null, 'lastLocation.lat': { $not: { $type: 'number' } } },
      ],
    };
    waiting = { ...waiting, $or: [inBox, { 'lastLocation.lat': { $not: { $type: 'number' } } }] };
  }

  const [rows, pendingSnap] = await Promise.all([
    // Any trip that HAS a cleaned route, however it got one: the matcher for recorded drives,
    // the derivation from covered roads for imported days. Both are snapped geometry.
    Trip.find({ ...filter, ...drawable })
      .select('driverId startedAt endedAt cleanedRouteShapes cleanedDistanceMeters effectiveUkmMeters')
      .sort({ startedAt: -1 })
      .limit(limit + 1)
      .lean(),
    // Everything in the window the matcher has not finished with. Counted, never drawn.
    Trip.countDocuments({ ...filter, ...waiting }),
  ]);

  const truncated = rows.length > limit;
  if (truncated) rows.length = limit;

  const names = await User.find({ _id: { $in: [...new Set(rows.map((t) => String(t.driverId)))] } })
    .select('name')
    .lean();
  const nameById = new Map(names.map((u) => [String(u._id), u.name]));

  // gzipped: a busy month of imported days is ~2.3 MB of polyline, and this app has no
  // compression middleware. Same reason the assigned-network layer goes out this way.
  return sendCompressed(req, res, {
    from,
    to,
    truncated,
    pendingSnap,
    tracks: rows.map((t) => ({
      tripId: String(t._id),
      driverId: String(t.driverId),
      driverName: nameById.get(String(t.driverId)) || 'Unknown driver',
      startedAt: t.startedAt,
      endedAt: t.endedAt,
      cleanedMeters: t.cleanedDistanceMeters || 0,
      ukmMeters: t.effectiveUkmMeters || 0,
      // polyline6, exactly as the matcher produced it — the client decodes, never derives.
      shapes: t.cleanedRouteShapes || [],
    })),
  }, 'tracks');
}

/* ---- every road of the network, at full detail, for the coverage map (services/roadBlobs.js) ---- */

/**
 * GET /versions/:id/road-blobs — the road files of the deliveries in this scope: which file each
 * one is (its key goes in the URL, so the browser caches it for good) and whether it is built yet.
 */
async function versionRoadBlobs(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const blobs = [];
  for (const versionId of scope.versionIds) {
    // eslint-disable-next-line no-await-in-loop
    const { key, links } = await roadBlobs.blobKey(versionId);
    if (links) blobs.push({ versionId: String(versionId), key, links });
  }
  res.set('Cache-Control', 'no-store');
  return res.json({ blobs });
}

/**
 * GET /road-blob/:versionId/:key — one delivery's roads, every vertex, gzipped binary. Built on
 * first request (a big delivery takes a minute, once) and served from storage after that.
 */
async function roadBlob(req, res) {
  const version = await NetworkVersion.findById(asObjectId(req.params.versionId) || null).select('projectId');
  if (!version) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, version.projectId);
  const { key } = await roadBlobs.blobKey(version._id);
  // A stale key means the delivery changed (a split, a roads-only import): ask for the list again.
  if (req.params.key !== key) return res.status(410).json({ error: 'This road file has been replaced', key });

  const file = await roadBlobs.ensure(version._id, key);
  res.set({
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'gzip',
    'Content-Length': String(file.length),
    // The key changes whenever the content does, so this URL can be kept for good.
    'Cache-Control': 'private, max-age=31536000, immutable',
    Vary: 'Accept-Encoding',
  });
  const stream = roadBlobs.openFile(file._id);
  stream.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.error('[road blob]', err.message);
    if (!res.headersSent) res.status(500).end();
    else res.destroy(err);
  });
  return stream.pipe(res);
}

/**
 * GET /versions/:id/road-state — what changes between trips, for the road files above: per
 * delivery the indices of its driven links and who drove each; the area codes out with a driver;
 * the area codes signed off. A few hundred KB where the roads themselves are tens of MB.
 */
async function versionRoadState(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);

  const driverIndex = new Map();
  const driverIds = [];
  const versions = [];
  for (const versionId of scope.versionIds) {
    // eslint-disable-next-line no-await-in-loop
    const { key } = await roadBlobs.blobKey(versionId);
    // eslint-disable-next-line no-await-in-loop
    const cov = await roadBlobs.coverageIndices(versionId, key);
    const who = new Uint8Array(cov.indices.length);
    cov.drivers.forEach((d, i) => {
      if (!d) { who[i] = 255; return; }
      if (!driverIndex.has(d) && driverIds.length < 254) {
        driverIndex.set(d, driverIds.length);
        driverIds.push(d);
      }
      who[i] = driverIndex.has(d) ? driverIndex.get(d) : 255;
    });
    versions.push({
      versionId: String(versionId),
      key,
      covered: Buffer.from(cov.indices.buffer, cov.indices.byteOffset, cov.indices.byteLength).toString('base64'),
      coveredBy: Buffer.from(who.buffer).toString('base64'),
    });
  }
  const [held, done, names] = await Promise.all([
    AreaAssignment.distinct('areaCode', { projectId: scope.projectId, releasedAt: null }),
    AreaCompletion.distinct('areaCode', {
      projectId: scope.projectId,
      coverageCycleId: await cycleIdFor(scope.projectId),
      status: 'completed',
    }),
    driverIds.length ? User.find({ _id: { $in: driverIds } }).select('name').lean() : [],
  ]);
  const nameById = new Map(names.map((u) => [String(u._id), u.name]));
  return sendCompressed(req, res, {
    versions,
    drivers: driverIds.map((id) => ({ driverId: id, name: nameById.get(id) || 'Unknown driver' })),
    heldCodes: held.filter(Boolean),
    signedOffCodes: done.filter(Boolean),
  }, 'road-state');
}

/* ---- where each driver left off, on the coverage map ---- */

/**
 * GET /versions/:id/driver-positions[?withinHours=24] — one row per CURRENT driver of the project
 * who stopped recently: where their latest finished drive ended (within the last day by default,
 * at most 7), the work area it falls in, and whether they are on the road again now.
 *
 * The map shows what is driven and who holds what; this adds where the work actually stopped, so
 * tomorrow can be planned from the map instead of from a phone call. See
 * services/driverPositions.js for which trips count and why.
 */
const positionsMemo = new Map();
async function versionDriverPositions(req, res) {
  try {
    const scope = await resolveNetworkScope(req);
    if (!scope) return res.status(404).json({ error: 'Network version not found' });
    assertProjectAccess(req.user, scope.projectId);
    // Every manager's page asks this each minute and the answer is the same for all of them:
    // two trip queries per driver and a geo lookup per pin. Shared for 30 s.
    const pKey = `${scope.versionIds.map(String).sort().join(',')}|${req.query.withinHours || ''}`;
    let hit = positionsMemo.get(pKey);
    if (!hit || Date.now() - hit.at >= Number(process.env.DRIVER_POSITIONS_MEMO_MS ?? 30000)) {
      hit = { at: Date.now(), value: driverPositions.lastPositions(scope, { withinHours: req.query.withinHours }) };
      if (positionsMemo.size > 200) positionsMemo.clear();
      positionsMemo.set(pKey, hit);
      hit.value.catch(() => positionsMemo.delete(pKey));
    }
    const positions = await hit.value;
    // Never cached: the same URL answers differently a minute later, by design.
    res.set('Cache-Control', 'no-store');
    return res.json({ positions, serverTime: new Date().toISOString() });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    // eslint-disable-next-line no-console
    console.error('[driver positions]', err);
    return res.status(500).json({ error: 'Driver positions could not be loaded' });
  }
}

/**
 * GET /versions/:id/driver-positions/route?tripId= — the snapped route of one of those last
 * drives, drawn when a pin is picked so the road leading up to it can be read.
 */
async function versionDriverRoute(req, res) {
  try {
    const scope = await resolveNetworkScope(req);
    if (!scope) return res.status(404).json({ error: 'Network version not found' });
    assertProjectAccess(req.user, scope.projectId);
    const tripId = asObjectId(req.query.tripId);
    if (!tripId) return res.status(400).json({ error: 'tripId is required' });
    return await sendCompressed(req, res, await driverPositions.lastDriveRoute(scope, tripId), 'driver-route');
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    // eslint-disable-next-line no-console
    console.error('[driver route]', err);
    return res.status(500).json({ error: 'That route could not be loaded' });
  }
}

/** Degrees around a scope's extent within which a drive still counts as on its ground. ~25 km. */
const GROUND_PAD_DEG = 0.25;

/**
 * A Trip filter: last fix inside the (padded) extent of the scope's work areas. Matches nothing
 * when the deliveries have no positioned area at all.
 */
async function endedWithin(scope) {
  const [box] = await WorkArea.aggregate([
    { $match: { networkVersionId: { $in: scope.versionIds }, 'bbox.3': { $exists: true } } },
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
  if (!box) return { _id: null };
  return {
    'lastLocation.lat': { $gte: box.s - GROUND_PAD_DEG, $lte: box.n + GROUND_PAD_DEG },
    'lastLocation.lon': { $gte: box.w - GROUND_PAD_DEG, $lte: box.e + GROUND_PAD_DEG },
  };
}

/* ---- completion: a manager's verdict that an area is finished ---- */

/**
 * The project's coverage cycle, normalised the way CoverageSegment stores it: '' means "no
 * cycle", never null. Completions are keyed by it so that starting a new capture cycle reopens
 * every area by itself — that cycle is the customer paying to drive the same streets again.
 */
async function cycleIdFor(projectId) {
  const project = await Project.findById(projectId).select('coverageCycleId').lean();
  return (project && project.coverageCycleId) || '';
}

/** areaCode -> live completion row, for the areas named. */
async function completionsByCode(projectId, cycleId, areaCodes) {
  const codes = [...new Set(areaCodes.filter(Boolean))];
  if (!codes.length) return new Map();
  const rows = await AreaCompletion.find({
    projectId,
    coverageCycleId: cycleId,
    areaCode: { $in: codes },
    status: 'completed',
  }).lean();
  return new Map(rows.map((row) => [row.areaCode, row]));
}

/**
 * Coverage inside one area, split by who got there first.
 *
 * The split is the point. First-cover-wins is fleet-wide, so an area can turn green because a
 * different crew drove it, and a manager cross-verifying "has MY driver finished this?" cannot
 * answer that from the area total alone. `LinkCoverage.firstDriverId` has been indexed since the
 * ledger was built but nothing ever queried it — this is that query.
 */
async function areaCoverageBreakdown(versionId, areaId) {
  const rows = await LinkCoverage.aggregate([
    { $match: { networkVersionId: versionId, areaId } },
    { $group: { _id: '$firstDriverId', meters: { $sum: '$lengthMeters' }, links: { $sum: 1 } } },
    { $sort: { meters: -1 } },
  ]);

  const driverIds = rows.map((r) => r._id).filter(Boolean);
  const drivers = driverIds.length
    ? await User.find({ _id: { $in: driverIds } }).select('name').lean()
    : [];
  const nameById = new Map(drivers.map((d) => [String(d._id), d.name]));

  return {
    coveredMeters: rows.reduce((sum, r) => sum + (r.meters || 0), 0),
    coveredLinks: rows.reduce((sum, r) => sum + (r.links || 0), 0),
    byDriver: rows.map((r) => ({
      driverId: r._id ? String(r._id) : null,
      name: r._id ? nameById.get(String(r._id)) || 'Unknown driver' : 'Unattributed',
      meters: r.meters || 0,
      links: r.links || 0,
    })),
  };
}

/**
 * GET /versions/:id/areas/:areaId/coverage — everything the click-a-polygon panel needs.
 */
async function areaCoverage(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  const area = await WorkArea.findOne({
    _id: asObjectId(req.params.areaId) || null,
    networkVersionId: { $in: scope.versionIds },
  }).select('name parentName areaCode priority targetMeters targetLinks bbox networkVersionId props.splitFrom props.zones');
  if (!area) return res.status(404).json({ error: 'Work area not found in this version' });

  const cycleId = await cycleIdFor(version.projectId);
  const [breakdown, assignments, completion] = await Promise.all([
    areaCoverageBreakdown(area.networkVersionId, area._id),
    // By areaCode, not areaId: a driver assigned before the latest import holds a row pointing at
    // the previous version's polygon, and they are still very much on this area.
    AreaAssignment.find({
      projectId: version.projectId,
      areaCode: area.areaCode,
      releasedAt: null,
    })
      .select('driverId driverName assignedAt')
      .lean(),
    AreaCompletion.findOne({
      projectId: version.projectId,
      coverageCycleId: cycleId,
      areaCode: area.areaCode,
    }).lean(),
  ]);

  const assignedIds = new Set(assignments.map((a) => String(a.driverId)));
  const assignedMeters = breakdown.byDriver
    .filter((d) => d.driverId && assignedIds.has(d.driverId))
    .reduce((sum, d) => sum + d.meters, 0);

  return res.json({
    area: {
      _id: area._id,
      areaCode: area.areaCode,
      name: area.name,
      parentName: area.parentName,
      // Set on a zone: the area it was cut from, and how many zones that area became.
      splitFrom: area.props?.splitFrom
        ? { code: area.props.splitFrom.code, name: area.props.splitFrom.name, zones: area.props.zones || null }
        : null,
      priority: area.priority,
      targetMeters: area.targetMeters,
      targetLinks: area.targetLinks,
      bbox: area.bbox,
    },
    coveredMeters: breakdown.coveredMeters,
    coveredLinks: breakdown.coveredLinks,
    pct: area.targetMeters > 0 ? (breakdown.coveredMeters / area.targetMeters) * 100 : 0,
    // The same roads, but only what the drivers who currently hold this area covered first —
    // "did my crew do this, or did someone else?"
    assignedMeters,
    assignedPct: area.targetMeters > 0 ? (assignedMeters / area.targetMeters) * 100 : 0,
    byDriver: breakdown.byDriver,
    assignments,
    completion: completion || null,
    // When this area's driven data was last wiped, and by whom — null if it never was.
    lastCleared: await coverageReset.lastReset(version.projectId, area.areaCode),
  });
}

/**
 * GET /versions/:id/areas/:areaId/driven-days — the days that added driven road in this area, with
 * each driver's share: what "Clear one day" offers (services/coverageReset.drivenDays).
 */
async function areaDrivenDays(req, res) {
  try {
    const scope = await resolveNetworkScope(req);
    if (!scope) return res.status(404).json({ error: 'Network version not found' });
    assertProjectAccess(req.user, scope.projectId);
    const area = await WorkArea.findOne({
      _id: asObjectId(req.params.areaId) || null,
      networkVersionId: { $in: scope.versionIds },
    }).select('networkVersionId');
    if (!area) return res.status(404).json({ error: 'Work area not found in this version' });
    return res.json(await coverageReset.drivenDays({ versionId: area.networkVersionId, areaId: area._id }));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }
}

/**
 * POST /versions/:id/areas/:areaId/clear-coverage   { confirm: true, note?, driverId?, date? }
 *
 * Wipe the area's driven data: every road goes back to "to drive", here and on the driver's phone.
 * For handing an area to a driver afresh — a trial run, a re-drive — when the fleet-wide ledger
 * would otherwise open it already blue. See services/coverageReset.js for what goes and what stays.
 *
 * `confirm: true` is required in the body: this destroys recorded progress, and a stray POST
 * must not be enough.
 */
async function clearAreaCoverage(req, res) {
  try {
    const scope = await resolveNetworkScope(req);
    if (!scope) return res.status(404).json({ error: 'Network version not found' });
    assertProjectAccess(req.user, scope.projectId);
    if (req.body?.confirm !== true) {
      return res.status(400).json({ error: 'Send confirm: true to clear an area\'s driven data' });
    }
    const area = await WorkArea.findOne({
      _id: asObjectId(req.params.areaId) || null,
      networkVersionId: { $in: scope.versionIds },
    }).select('networkVersionId');
    if (!area) return res.status(404).json({ error: 'Work area not found in this version' });

    const result = await coverageReset.clearAreaCoverage({
      versionId: area.networkVersionId,
      areaId: area._id,
      userId: req.user._id,
      userName: req.user.name,
      note: req.body?.note,
      driverId: req.body?.driverId || null,
      // "YYYY-MM-DD": that one day's driving only, in the area's own time zone.
      date: req.body?.date ? String(req.body.date) : null,
    });
    return res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    // eslint-disable-next-line no-console
    console.error('[clear coverage]', err);
    return res.status(500).json({ error: 'The driven data could not be cleared. Try again' });
  }
}

/**
 * POST /versions/:id/areas/:areaId/complete — the manager signs the area off.
 *
 * Also RELEASES every live assignment on the area, which is the behaviour that makes completion
 * mean something on the ground: the driver's phone stops listing those roads as work to do.
 * Released by `areaCode` rather than `areaId` on purpose — assignments made against an earlier
 * network version point at that version's polygon row and would otherwise survive the sign-off.
 */
async function completeArea(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  const area = await WorkArea.findOne({
    _id: asObjectId(req.params.areaId) || null,
    networkVersionId: { $in: scope.versionIds },
  }).select('name areaCode targetMeters targetLinks networkVersionId');
  if (!area) return res.status(404).json({ error: 'Work area not found in this version' });

  const cycleId = await cycleIdFor(version.projectId);
  const breakdown = await areaCoverageBreakdown(area.networkVersionId, area._id);
  const top = breakdown.byDriver.find((d) => d.driverId) || null;

  const completion = await AreaCompletion.findOneAndUpdate(
    { projectId: version.projectId, coverageCycleId: cycleId, areaCode: area.areaCode },
    {
      $set: {
        status: 'completed',
        areaId: area._id,
        networkVersionId: area.networkVersionId,
        areaName: area.name,
        completedAt: new Date(),
        completedBy: req.user._id,
        completedByName: req.user.name,
        completedByDriverId: top ? top.driverId : null,
        completedByDriverName: top ? top.name : null,
        coveredMeters: breakdown.coveredMeters,
        targetMeters: area.targetMeters,
        pctAtCompletion:
          area.targetMeters > 0 ? (breakdown.coveredMeters / area.targetMeters) * 100 : 0,
        note: req.body && req.body.note ? String(req.body.note).trim() : null,
        reopenedAt: null,
        reopenedBy: null,
        reopenReason: null,
      },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  const released = await AreaAssignment.updateMany(
    { projectId: version.projectId, areaCode: area.areaCode, releasedAt: null },
    { $set: { releasedAt: new Date(), releasedBy: req.user._id } }
  );

  return res.json({ completion, releasedAssignments: released.modifiedCount || 0 });
}

/**
 * POST /versions/:id/areas/:areaId/reopen — the verdict was wrong, or the ground changed.
 *
 * Completion has to be reversible. A re-matched route can release links it no longer covers, and
 * activating a new network version rebuilds the whole ledger, so an area's percentage can fall
 * after it was signed off.
 */
async function reopenArea(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);
  const version = scope.primary;

  const area = await WorkArea.findOne({
    _id: asObjectId(req.params.areaId) || null,
    networkVersionId: { $in: scope.versionIds },
  }).select('areaCode networkVersionId');
  if (!area) return res.status(404).json({ error: 'Work area not found in this version' });

  const cycleId = await cycleIdFor(version.projectId);
  const completion = await AreaCompletion.findOneAndUpdate(
    { projectId: version.projectId, coverageCycleId: cycleId, areaCode: area.areaCode },
    {
      $set: {
        status: 'reopened',
        reopenedAt: new Date(),
        reopenedBy: req.user._id,
        reopenReason: req.body && req.body.reason ? String(req.body.reason).trim() : null,
      },
    },
    { new: true }
  );
  if (!completion) return res.status(404).json({ error: 'That area is not marked completed' });

  return res.json({ completion });
}

/**
 * GET /versions/:id/driven-roads?fc=1..5|none   (admin / manager / team_lead)
 *
 * The customer's roads the fleet has driven, as KML split by functional class (services/
 * drivenRoadsExport.js). `:id` is any Coverage scope: one delivery, a project, or a region's
 * "v1~v2" set, so the file follows the page's region and delivery filter. With `fc` one class as a
 * .kml; without it every class that has driven road, one KML each, in a zip.
 */
async function drivenRoadsExport(req, res) {
  const scope = await resolveNetworkScope(req);
  if (!scope) return res.status(404).json({ error: 'Network version not found' });
  assertProjectAccess(req.user, scope.projectId);

  const raw = String(req.query.fc ?? '').trim().toLowerCase();
  let fc = null;
  if (raw === 'none' || raw === '0') fc = 0;
  else if (/^[1-5]$/.test(raw)) fc = Number(raw);
  else if (raw && raw !== 'all') return res.status(400).json({ error: 'fc must be 1 to 5, none, or all' });

  // Labels for the DELIVERY column; the active delivery first, so a shared road is credited to it.
  const versions = await NetworkVersion.find({ _id: { $in: scope.versionIds } })
    .select('_id label region status createdAt')
    .sort({ createdAt: -1 })
    .lean();
  versions.sort((a, b) => (b.status === 'active') - (a.status === 'active'));

  const regions = [...new Set(versions.map((v) => v.region).filter(Boolean))];
  let title;
  if (versions.length === 1) title = versions[0].label;
  else if (regions.length === 1) title = regions[0];
  else title = (await Project.findById(scope.projectId).select('name').lean())?.name || 'All deliveries';
  const file = String(title).replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'coverage';

  return sendDrivenRoads(res, { versions, fc, baseName: { title, file } });
}

module.exports = {
  listJobs,
  createJob,
  getJob,
  uploadLayer,
  updateJob,
  validateJob,
  commitJob,
  deleteJob,
  importPreviewGeoJson,
  listVersions,
  updateVersion,
  versionSummary,
  versionAreas,
  versionAreasGeoJson,
  versionLinks,
  listAssignments,
  setAreaAssignments,
  bulkAssign,
  downloadSourceFile,
  areaAssignmentHistory,
  areaCoverage,
  completeArea,
  reopenArea,
  splitArea,
  areaOverlaps,
  cutAreaAround,
  joinArea,
  clearAreaCoverage,
  areaDrivenDays,
  versionTracks,
  versionAssignedLinks,
  versionCoverageDrivers,
  versionDriverPositions,
  versionDriverRoute,
  versionRoadBlobs,
  roadBlob,
  versionRoadState,
  drivenRoadsExport,
  activateVersion,
  deleteVersion,
};

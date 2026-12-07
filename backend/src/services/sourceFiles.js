/**
 * The customer's original files, as uploaded: what the panel's "download" buttons hand back.
 *
 * An upload is stored once, in GridFS (utils/fileStore.js), and referenced from the import that
 * received it (ImportJob.files.<layer>.fileId). That reference used to be the only one, so deleting
 * an import erased its zips even when the delivery it loaded stayed on the map with drivers working
 * on it: the QLD highways deliveries and the QLD P2 roads lost their originals that way. Now a
 * delivery also keeps a list of its originals (NetworkVersion.sourceFiles), and deleting an import
 * moves its files onto the delivery that stays instead of removing them.
 *
 * A stored file is removed only when nothing refers to it any more: not an import, not a delivery.
 */
const mongoose = require('mongoose');
const ImportJob = require('../models/ImportJob');
const NetworkVersion = require('../models/NetworkVersion');
const fileStore = require('../utils/fileStore');

const LAYERS = ['boundary', 'network'];
const oid = (v) => (v && mongoose.isValidObjectId(String(v)) ? new mongoose.Types.ObjectId(String(v)) : null);

/** One offered download. */
const entry = (layer, f, extra = {}) => ({
  fileId: String(f.fileId),
  layer,
  name: f.name || `${layer}.zip`,
  bytes: f.bytes || 0,
  sha256: f.sha256 || null,
  uploadedAt: f.uploadedAt || null,
  ...extra,
});

const jobEntries = (job) => LAYERS
  .filter((l) => job.files && job.files[l] && job.files[l].fileId)
  .map((l) => entry(l, job.files[l], { fromJobId: String(job._id), fromJobLabel: job.label }));

const versionEntries = (v) => (v.sourceFiles || [])
  .filter((f) => f && f.fileId)
  .map((f) => entry(f.layer, f, { fromJobId: f.fromJobId ? String(f.fromJobId) : null, fromJobLabel: f.fromJobLabel || null }));

/** Which of these stored-file ids still exist. One query. */
async function stillStored(ids) {
  const list = [...new Set(ids.filter(Boolean).map(String))].map(oid).filter(Boolean);
  if (!list.length) return new Set();
  const found = await fileStore.list({ _id: { $in: list } });
  return new Set(found.map((f) => String(f._id)));
}

function dedupe(entries, stored) {
  const seen = new Set();
  return entries.filter((e) => {
    if (!stored.has(e.fileId) || seen.has(e.fileId)) return false;
    seen.add(e.fileId);
    return true;
  });
}

/**
 * The downloads of each import: its own files, plus files kept on the delivery it CREATED (an
 * add-on roads upload to that delivery whose own import was deleted later). Map jobId -> entries.
 */
async function downloadsForJobs(jobs) {
  const jobIds = jobs.map((j) => j._id);
  const created = await NetworkVersion.find({ importJobId: { $in: jobIds }, 'sourceFiles.0': { $exists: true } })
    .select('importJobId sourceFiles').lean();
  const byJob = new Map(created.map((v) => [String(v.importJobId), v]));
  const all = new Map();
  for (const j of jobs) {
    const v = byJob.get(String(j._id));
    all.set(String(j._id), [...jobEntries(j), ...(v ? versionEntries(v) : [])]);
  }
  const stored = await stillStored([...all.values()].flat().map((e) => e.fileId));
  for (const [k, list] of all) all.set(k, dedupe(list, stored));
  return all;
}

/** The downloads of each delivery: kept on it, plus its creating import's own. Map versionId -> entries. */
async function downloadsForVersions(versions) {
  const jobs = await ImportJob.find({ _id: { $in: versions.map((v) => v.importJobId).filter(Boolean) } })
    .select('label files').lean();
  const jobById = new Map(jobs.map((j) => [String(j._id), j]));
  const all = new Map();
  for (const v of versions) {
    const j = v.importJobId ? jobById.get(String(v.importJobId)) : null;
    all.set(String(v._id), [...versionEntries(v), ...(j ? jobEntries(j) : [])]);
  }
  const stored = await stillStored([...all.values()].flat().map((e) => e.fileId));
  for (const [k, list] of all) all.set(k, dedupe(list, stored));
  return all;
}

/**
 * Who a stored file belongs to, for access checks and the download's name: an import that holds
 * it, else a delivery. Null when nothing refers to it.
 */
async function ownerOf(fileId) {
  const id = oid(fileId);
  if (!id) return null;
  const job = await ImportJob.findOne({ $or: LAYERS.map((l) => ({ [`files.${l}.fileId`]: id })) })
    .select('projectId label files').lean();
  if (job) {
    const layer = LAYERS.find((l) => String(job.files?.[l]?.fileId) === String(id));
    return { kind: 'import', projectId: job.projectId, label: job.label, ...entry(layer, job.files[layer]) };
  }
  const version = await NetworkVersion.findOne({ 'sourceFiles.fileId': id }).select('projectId label sourceFiles').lean();
  if (version) {
    const f = version.sourceFiles.find((x) => String(x.fileId) === String(id));
    return { kind: 'delivery', projectId: version.projectId, label: version.label, ...entry(f.layer, f) };
  }
  return null;
}

/**
 * Deleting an import: its stored files move onto the delivery it loaded or added to, when that
 * delivery is still there. Returns the file ids kept that way.
 */
async function keepOnDelivery(job) {
  const kept = new Set();
  if (!job.networkVersionId) return kept;
  const version = await NetworkVersion.findById(job.networkVersionId).select('sourceFiles');
  if (!version) return kept;
  const have = new Set((version.sourceFiles || []).map((f) => String(f.fileId)));
  for (const layer of LAYERS) {
    const f = job.files && job.files[layer];
    if (!f || !f.fileId) continue;
    kept.add(String(f.fileId));
    if (have.has(String(f.fileId))) continue;
    version.sourceFiles = version.sourceFiles || [];
    version.sourceFiles.push({
      layer, name: f.name, bytes: f.bytes, fileId: f.fileId, sha256: f.sha256, uploadedAt: f.uploadedAt,
      fromJobId: job._id, fromJobLabel: job.label, attachedAt: new Date(),
    });
  }
  if (kept.size) await version.save();
  return kept;
}

/** Remove the stored files among these that no import and no delivery refers to any more. */
async function releaseUnreferenced(fileIds) {
  for (const raw of new Set((fileIds || []).filter(Boolean).map(String))) {
    const id = oid(raw);
    if (!id) continue;
    // eslint-disable-next-line no-await-in-loop
    const [job, version] = await Promise.all([
      ImportJob.exists({ $or: LAYERS.map((l) => ({ [`files.${l}.fileId`]: id })) }),
      NetworkVersion.exists({ 'sourceFiles.fileId': id }),
    ]);
    // eslint-disable-next-line no-await-in-loop
    if (!job && !version) await fileStore.remove(id);
  }
}

const fileIdsOfJob = (job) => LAYERS.map((l) => job.files && job.files[l] && job.files[l].fileId).filter(Boolean).map(String);
const fileIdsOfVersion = (v) => (v.sourceFiles || []).map((f) => f.fileId).filter(Boolean).map(String);

module.exports = {
  downloadsForJobs,
  downloadsForVersions,
  ownerOf,
  keepOnDelivery,
  releaseUnreferenced,
  fileIdsOfJob,
  fileIdsOfVersion,
};

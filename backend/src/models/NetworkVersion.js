const mongoose = require('mongoose');

/**
 * One import of a customer's work areas + target road network, frozen as a version.
 *
 * The customer sends the network as a shapefile ("Updated_P1_VIC" — the name says out loud that
 * there will be another one). Geometry is therefore immutable and versioned, while coverage
 * (see LinkCoverage) is mutable and belongs to a version. Keeping the two apart means a re-drive
 * next year resets progress without touching a single line of geometry, and a corrected boundary
 * file does not silently rewrite what we already reported as done.
 *
 * Exactly one version per project may be `active` at a time — that is the one attribution writes
 * against and every dashboard reads. Older ones become `superseded` but are never deleted on
 * activation, because the numbers we already invoiced against still have to be reproducible.
 */
const networkVersionSchema = new mongoose.Schema(
  {
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    label: { type: String, required: true, trim: true },

    status: {
      type: String,
      enum: ['building', 'ready', 'active', 'superseded', 'failed'],
      default: 'building',
      index: true,
    },

    // The .prj strings exactly as they arrived, per layer. The two files in the first delivery
    // disagreed — boundaries in GDA94, roads in WGS84, ~1.8 m apart in Victoria and widening
    // ~7 cm a year. Everything is normalised to WGS84 on import; this records what it came from
    // so the question can be answered later instead of argued about.
    sourceCRS: {
      boundary: { type: String, default: null },
      network: { type: String, default: null },
    },

    // SHA-256 of each uploaded zip. Re-uploading the same file is then detectable rather than
    // producing a second identical version nobody can tell apart.
    sourceHash: {
      boundary: { type: String, default: null },
      network: { type: String, default: null },
    },

    /**
     * The customer's original zips kept with this delivery (stored once in GridFS; see
     * services/sourceFiles.js). Filled when an import that loaded or added to this delivery is
     * deleted while the delivery stays, so its originals are not erased with it. The panel offers
     * each one for download. The import's own files (ImportJob.files) are offered too while the import exists.
     */
    sourceFiles: {
      type: [{
        _id: false,
        layer: { type: String, enum: ['boundary', 'network'] },
        name: String,
        bytes: Number,
        fileId: mongoose.Schema.Types.ObjectId,
        sha256: String,
        uploadedAt: Date,
        fromJobId: mongoose.Schema.Types.ObjectId,
        fromJobLabel: String,
        attachedAt: Date,
      }],
      default: undefined,
    },

    counts: {
      areas: { type: Number, default: 0 },
      links: { type: Number, default: 0 },
      // Links that fell outside every polygon — boundary-clipping slivers. Counted, never
      // silently dropped: whether they are in scope is the customer's call, not ours.
      orphanLinks: { type: Number, default: 0 },
    },

    // The project denominator. Every "% complete" anywhere in the product divides by this.
    targetMeters: { type: Number, default: 0 },
    orphanMeters: { type: Number, default: 0 },

    // Precomputed rollups so the summary endpoint is a document read, not an aggregation over
    // 654k links.
    byPriority: {
      type: [
        {
          _id: false,
          priority: Number,
          areas: Number,
          links: Number,
          meters: Number,
        },
      ],
      default: [],
    },
    byFuncClass: {
      type: [
        {
          _id: false,
          funcClass: Number,
          links: Number,
          meters: Number,
        },
      ],
      default: [],
    },

    importJobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ImportJob', default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    activatedAt: { type: Date, default: null },
    activatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    notes: { type: String, default: null },

    /**
     * Stays one of the project's live deliveries after a newer import supersedes it, even before
     * anyone is assigned to it or drives it (services/liveNetworks.js).
     *
     * Superseded normally means "re-delivered": the newer copy carries the same roads, so the old
     * one drops off the map unless work already sits on it. That is wrong when the newer import is
     * MORE ground rather than a new copy — Vietnam came as three deliveries by priority (FC3 in
     * Hanoi and Ho Chi Minh, FC4-5 at 7 TPA sites, FC1-2 countrywide), on overlapping ground, and
     * importing the second hid the first before a single driver could be given an area in it. Set
     * when the import that superseded this one was marked "adds to the project"
     * (ImportJob.keepCurrent).
     */
    keepLive: { type: Boolean, default: false },

    /**
     * Where this delivery is — "Australia", "New Zealand" — which the coverage page filters and
     * totals by. Detected from the time zone under its work areas (services/deliveryRegions.js),
     * because the customer's import name cannot be relied on to say: every PRJ-025 delivery was
     * named the same. A manager may rename it (to a state, say); 'manual' is never re-detected.
     */
    region: { type: String, default: null, trim: true },
    regionSource: { type: String, enum: ['auto', 'manual', null], default: null },
  },
  { timestamps: true }
);

networkVersionSchema.index({ projectId: 1, createdAt: -1 });
// Serves "the current target network for this project", which every attribution run asks for.
networkVersionSchema.index({ projectId: 1, status: 1 });

module.exports = mongoose.model('NetworkVersion', networkVersionSchema);

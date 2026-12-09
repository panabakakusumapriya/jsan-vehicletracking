const mongoose = require('mongoose');

const coordSchema = new mongoose.Schema(
  { lat: Number, lon: Number },
  { _id: false }
);

const tripSchema = new mongoose.Schema(
  {
    // uuid generated on the device when a trip starts. Makes offline sync idempotent:
    // re-sending the same clientTripId maps to the same server Trip.
    clientTripId: { type: String, default: null },
    /**
     * Set only on trips created by a bulk import of historical covered-road data, never by the
     * app. It is provenance and it is the undo handle: every row a single import wrote shares one
     * batch id, so the whole thing can be found, audited, and deleted again without guessing
     * which trips were real. Null on everything the fleet actually recorded.
     */
    importBatchId: { type: String, default: null, index: true },
    // The record an imported trip came from in its source system ("vts:<sessionId>"), so a re-run
    // of the import skips it. Null on everything recorded here.
    importSourceId: { type: String, default: null },
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    managerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', default: null },
    // Which project this trip's driving counts toward. Stamped when the trip starts rather than
    // derived later from the driver, because User.projectIds is an ARRAY — a driver can be on
    // several projects at once, so "the driver's project" is not a question with one answer at
    // read time. Without this, a trip's coverage cannot be attributed to a customer's network at
    // all; see models/LinkCoverage.js. Null on trips recorded before this field existed, and on
    // drivers who genuinely have no project.
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
    status: {
      type: String,
      enum: ['active', 'completed', 'timed_out'],
      default: 'active',
      index: true,
    },
    startedAt: { type: Date, required: true },
    endedAt: { type: Date, default: null },
    // Who closed it. 'device' = the phone's end signal; 'dead' = the watchdog after GPS silence;
    // 'superseded' = the same driver started another trip; 'overlong' = force-closed past
    // TRIP_MAX_DURATION_HOURS. Only 'overlong' changes ingest: points the phone keeps sending under
    // that trip's id afterwards open a continuation trip instead of vanishing into the closed one.
    // Null on trips closed before this field existed.
    closeReason: { type: String, enum: ['device', 'dead', 'superseded', 'overlong', null], default: null },
    // How the trip began: 'auto' = the phone's own start rules (a vehicle leaving its rest circle);
    // 'manual' = the driver pressed Start trip, on a project set to manual recording, and may have
    // been on foot. Read from the phone's trip id (`manual-…`, see tripNoise.isManualTrip) when the
    // trip is created. Manual trips are never treated as parked-phone noise.
    startMode: { type: String, enum: ['auto', 'manual'], default: 'auto' },
    startLocation: { type: coordSchema, default: null },
    endLocation: { type: coordSchema, default: null },
    lastLocation: {
      type: new mongoose.Schema(
        {
          lat: Number,
          lon: Number,
          speed: Number,
          heading: Number,
          // The fix's reported error radius, carried so the next batch's first step can be judged
          // against it (utils/rawDistance.js). Absent on trips from before it was recorded.
          accuracy: Number,
          recordedAt: Date,
        },
        { _id: false }
      ),
      default: null,
    },
    timezone: { type: String, default: null },
    distanceMeters: { type: Number, default: 0 },
    // What distanceMeters read before seed/backfillRawDistance.js recomputed it with the anomaly
    // rules; null when it never changed. Kept so the recompute can be undone trip by trip.
    rawDistanceBefore: { type: Number, default: null },
    maxSpeedKmh: { type: Number, default: 0 },
    pointCount: { type: Number, default: 0 },
    // ---- Map-matched ("cleaned") layer — see services/mapMatcher.js + services/valhalla.js ----
    // Additive only: distanceMeters above stays the raw live-accumulated haversine total
    // forever, even once a trip is matched. cleanedDistanceMeters is the Valhalla-snapped
    // total, populated asynchronously after the trip completes; reports/UI fall back to the
    // raw figure when this is still null (pending) or the match failed.
    cleanedDistanceMeters: { type: Number, default: null },
    // Encoded polyline6 per chunk (long traces are matched in pieces — see MAP_MATCH_CHUNK_SIZE).
    // Kept as separate per-chunk strings rather than one merged polyline so the worker never has
    // to decode+re-encode to stitch chunks together; the frontend decodes and concatenates them.
    cleanedRouteShapes: { type: [String], default: undefined },
    /**
     * How many positions the cleaned route holds.
     *
     * Deliberately NOT `pointCount`, which counts GPS fixes a handset actually recorded and stays
     * 0 for an imported day — there were none. A trip rebuilt from the customer's cleaned road
     * geometry still has real positions, just derived from the road centrelines rather than
     * measured, and this is where that count lives so neither number has to lie.
     */
    cleanedPointCount: { type: Number, default: null },
    mapMatchStatus: {
      type: String,
      enum: ['pending', 'matching', 'matched', 'failed', 'skipped'],
      default: 'pending',
    },
    mapMatchedAt: { type: Date, default: null },
    mapMatchError: { type: String, default: null },
    // Fraction of the trace Valhalla actually snapped to roads, 0..1. Below 1 means some stretch
    // could not be matched at any chunk size and kept its raw GPS geometry instead — see
    // matchSegment() in services/valhalla.js. Stored because a partly-raw route is otherwise
    // indistinguishable from a fully-snapped one: both just look like a line on the map.
    cleanedMatchedRatio: { type: Number, default: null },
    /**
     * Live matching while the trip RUNS (services/liveMatcher.js): every ~10 min the newest stretch
     * is snapped and appended to cleanedRouteShapes / cleanedDistanceMeters, and its roads
     * credited. `through` is the last GPS fix included; the next pass starts there. Null on a trip
     * that never had a pass. The full match when the trip ends replaces the provisional figures
     * (mapMatchStatus stays 'pending' until then).
     */
    liveMatch: {
      type: new mongoose.Schema(
        {
          at: { type: Date, default: null },
          through: { type: Date, default: null },
          passes: { type: Number, default: 0 },
          points: { type: Number, default: 0 },
          matchedMeters: { type: Number, default: 0 },
          totalMeters: { type: Number, default: 0 },
        },
        { _id: false }
      ),
      default: null,
    },
    // ---- UKM (unique kilometers) for this trip — see services/roadSegments.js ----
    // Road in this trip that no EARLIER trip by the same driver covered. Drive a route on Monday
    // and it counts here; drive the same route Tuesday and Tuesday's trip earns nothing. Derived
    // from the snapped route, because raw fixes cannot identify "the same road" reliably — GPS
    // error here (~15 m) exceeds the ~11 m grid the fleet /ukm tab buckets raw points into.
    // Independent of that tab's UkmEdge collection: this is per trip, that one is per driver.
    ukmMeters: { type: Number, default: null },
    // UKM counting only this trip against itself, ignoring history: a road driven three times in
    // one trip counts once. Kept alongside the figure above so a trip that only repeated old
    // ground still has something meaningful to show instead of a bare zero.
    ukmWithinTripMeters: { type: Number, default: null },
    // The UKM stretches as encoded polyline6, so the trip map can highlight road that was new to
    // this trip and mute road the driver had already covered. Produced by the same pass that
    // computes ukmMeters, so the colouring and the number can never disagree.
    ukmNewShapes: { type: [String], default: undefined },
    ukmComputedAt: { type: Date, default: null },

    // ---- Global UKM — see services/globalUkm.js and models/CoverageSegment.js ----
    // The four fields above answer "was this road new TO THIS DRIVER". The block below answers the
    // question the business actually asks: was this road new to ANYONE in the coverage programme.
    // Both are kept. The per-driver figures remain useful ("am I repeating myself"), they are what
    // every existing report reads today, and deleting a number that has already been shown to a
    // customer is not something a schema change gets to do quietly.
    //
    // Which dedup universe this trip's coverage belongs to, stamped at trip start from the
    // driver's project exactly like projectId and timezone are, and for the same reason: moving a
    // project into another scope next year must not re-attribute last year's roads.
    coverageScopeId: { type: String, default: null },
    coverageCycleId: { type: String, default: null },
    // computed - a real number, trustworthy.
    // review   - computed, but part of the trace was raw GPS fallback rather than snapped road
    //            (see cleanedMatchedRatio); the figure is indicative, not contractual.
    // pending  - not established yet. NOT the same as zero, and must never be rendered as one:
    //            0 means "processed, and none of it was new", null means "we do not know".
    // failed   - the map match failed, so there is no geometry to reason about.
    // skipped  - a parked-GPS-jitter session (services/tripNoise.js): the vehicle never left a
    //            small area, so there is no drive to measure. A final verdict, not a pending one.
    ukmStatus: {
      type: String,
      enum: ['pending', 'computed', 'review', 'failed', 'skipped'],
      default: 'pending',
    },
    // Road covered by this trip after removing everything it drove twice itself: drive a street
    // three times in one trip and it appears here once. This is the base UKM is measured against.
    distinctRoadMeters: { type: Number, default: null },
    // Physical re-drive inside this trip — cleaned distance minus the distinct figure above.
    // Real kilometres the vehicle travelled that earn nothing.
    sameTripRepeatMeters: { type: Number, default: null },
    // The part of distinctRoadMeters that somebody (possibly this same driver, on any earlier
    // trip, in any project in the scope) had already covered before this trip reached it.
    historicalDuplicateMeters: { type: Number, default: null },
    // THE number. Road this trip covered that nobody in the coverage scope had ever covered
    // before. Equals the length of the CoverageSegment rows whose firstTripId is this trip.
    globalUniqueMeters: { type: Number, default: null },
    // Distance whose road identity could not be established confidently — the raw-GPS fallback
    // portion of a partial match. Held apart from the unique figure rather than silently counted
    // as new road. Derived from cleanedMatchedRatio, so it is a trip-level estimate; isolating the
    // exact unmatched stretches needs per-shape match provenance the matcher does not yet record.
    unmatchedReviewMeters: { type: Number, default: null },
    // Server-decided map geometry. The backend colours the map, the browser only draws it — the
    // old /ukm page re-derived "unique" in React from a different algorithm, so the green line and
    // the headline number could not be reconciled with each other.
    ukmUniqueShapes: { type: [String], default: undefined },
    ukmDuplicateShapes: { type: [String], default: undefined },
    globalUkmComputedAt: { type: Date, default: null },
    // Which build of the engine produced the numbers above. Stamped so a figure can be traced to
    // its code, and so a re-run can target only trips left behind by an older version.
    ukmAlgorithmVersion: { type: String, default: null },

    // ---- Parked-GPS jitter — see services/tripNoise.js ----
    // A closed trip whose fixes never left a small area is the app reporting while the vehicle sat
    // still, not a drive. Flagged once, read everywhere: the coverage engines treat a flagged trip
    // as ineligible, reports exclude it, /parked deliberately still shows it (the vehicle's real
    // position is in there). parkedJitterAt null means "not classified yet" — which is why it is
    // distinct from parkedJitter:false, a deliberate "this was a real drive" verdict.
    parkedJitter: { type: Boolean, default: false },
    parkedJitterAt: { type: Date, default: null },
    // First-to-last-fix displacement, and the widest distance between any two fixes. Stored so a
    // verdict can be audited (and re-tuned) without replaying the points.
    parkedJitterMeters: { type: Number, default: null },
    parkedJitterSpreadMeters: { type: Number, default: null },

    // ---- Assigned-network coverage — see services/linkCoverage.js ----
    // The two blocks above measure road against OTHER DRIVING. This block measures it against the
    // CUSTOMER'S NETWORK: which of the road links they asked for did this trip cover, and how much
    // of the driving happened inside the polygons the driver was actually assigned.
    //
    // What the figures were measured against. The polygons the driver held while this trip was
    // driven (an assignment released the next day still counted on the day), and the network version
    // that was active when it was attributed. Empty assignedAreaIds means "no polygon" — the
    // in/out split is then null, not zero, and UKM falls back to the global figure.
    assignedAreaIds: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'WorkArea' }], default: [] },
    assignedNetworkVersionId: { type: mongoose.Schema.Types.ObjectId, ref: 'NetworkVersion', default: null },
    // Snapped distance driven inside / outside the assigned polygons (physical, repeats included —
    // this is "where did the driving happen", not "how much road was new"). A point within
    // AREA_BOUNDARY_BUFFER_METERS of the boundary is inside.
    inAreaMeters: { type: Number, default: null },
    outAreaMeters: { type: Number, default: null },
    // The out-of-area stretches, polyline6, so the driver's map and the trip page can colour them.
    outAreaShapes: { type: [String], default: undefined },
    // ASSIGNED-ROUTE UKM: length of the customer's links, inside the driver's assigned areas, that
    // this trip was the first in the network to cover. Null when the driver held no polygon.
    linkUkmMeters: { type: Number, default: null },
    // Same, counting links anywhere in the network — a driver who covered a neighbouring area's
    // street still covered it for the project, even if it does not count toward their own patch.
    linkUkmNetworkMeters: { type: Number, default: null },
    // Geometry of the assigned links this trip first-covered (polyline6, one per link).
    linkUkmShapes: { type: [String], default: undefined },
    // Links this trip drove at all, owned or repeat.
    linkCoveredCount: { type: Number, default: null },
    /**
     * How the UKM was kept accurate where road networks overlap (linkCoverage.figuresFromLedger),
     * for the manager's day card. null when the trip's new roads lay in one network only.
     *   networks       labels of the networks the trip's new roads were found in
     *   sharedMeters   new road found in 2+ networks, counted once
     *   copiesMeters   the extra copies of that road, not counted again
     *   earlierMeters  road another network credits to an earlier drive, not new for this trip
     *   areaNetworks   labels of the networks holding the driver's areas used for Assigned UKM
     */
    ukmOverlap: { type: mongoose.Schema.Types.Mixed, default: null },
    // no_network - the trip's project has no active network version, so there is nothing to measure
    //              against. Not an error; not zero either.
    // skipped    - a parked-GPS-jitter session (services/tripNoise.js); nothing to attribute.
    linkCoverageStatus: {
      type: String,
      enum: ['pending', 'computed', 'review', 'no_network', 'failed', 'skipped'],
      default: 'pending',
    },
    linkCoverageComputedAt: { type: Date, default: null },
    // Which UKM the driver is measured on — see services/ukmBasis.js. 'assigned' when polygons were
    // held (and a network existed to measure against), 'global' otherwise. effectiveUkmMeters is
    // the corresponding figure copied into one field so reports, the phone and the trip page all
    // read the same number without re-deciding the rule.
    ukmBasis: { type: String, enum: ['assigned', 'global', null], default: null },
    effectiveUkmMeters: { type: Number, default: null },

    // Set when the watchdog raised a "driver offline" alert for this trip, cleared when the
    // device starts reporting again. Doubles as the de-dupe lock: the watchdog only alerts
    // on a conditional update from null, so a restart (or a second server instance) can
    // never send the same alert twice. See services/driverWatchdog.js.
    offlineNotifiedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// One server-side trip per (clientTripId, driver). Partial so trips without a
// clientTripId (e.g. created server-side) are not forced unique on null.
tripSchema.index(
  { clientTripId: 1, driverId: 1 },
  { unique: true, partialFilterExpression: { clientTripId: { $type: 'string' } } }
);
tripSchema.index({ driverId: 1, startedAt: -1 });
// "This driver's newest trip on this project" — the coverage map's where-they-left-off pins
// (services/driverPositions.js), asked once per driver on every refresh. With only the index above
// that walks back through every trip the driver recorded for OTHER projects, reading each one
// whole, before it reaches the first that belongs here.
tripSchema.index({ driverId: 1, projectId: 1, startedAt: -1 });
// The watchdog sweeps active trips by last-heartbeat every WATCHDOG_INTERVAL_SECONDS.
tripSchema.index({ status: 1, 'lastLocation.recordedAt': 1 });
// The map-matcher worker sweeps completed/timed_out trips awaiting a Valhalla match every
// MAP_MATCH_INTERVAL_SECONDS.
tripSchema.index({ status: 1, mapMatchStatus: 1 });
// Every date-ranged report filters closed trips by startedAt: the Trips list, mergedSummary, the
// bulk export, and buildUkmTripFilter in tracking.controller.js. Without this they scanned the
// whole collection and sorted in memory; { driverId, startedAt } only helped when a driver filter
// happened to be present, which on the fleet-wide views it is not.
tripSchema.index({ status: 1, startedAt: -1 });
// Coverage attribution sweeps matched trips for one project in start order. Partial because the
// overwhelming majority of historical trips have no projectId and would otherwise bloat an index
// that only the coverage pipeline reads.
tripSchema.index(
  { projectId: 1, startedAt: 1 },
  { partialFilterExpression: { projectId: { $type: 'objectId' } } }
);
// The global-UKM engine replays one coverage scope in observation order — every rebuild, every
// reconciliation and every scope-wide report starts with exactly this query. Partial for the same
// reason as the projectId index above: trips predating the feature carry no scope and would
// otherwise bloat an index only the UKM pipeline reads.
tripSchema.index(
  { coverageScopeId: 1, startedAt: 1 },
  { partialFilterExpression: { coverageScopeId: { $type: 'string' } } }
);

module.exports = mongoose.model('Trip', tripSchema);

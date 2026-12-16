const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const env = require('./config/env');

function createApp() {
  const app = express();

  app.use(helmet({
    // This API is consumed cross-origin (the panel is deployed on Vercel, the API on
    // Railway). Helmet's default CORP of `same-origin` is meant for a site serving its own
    // assets and can block cross-origin delivery of responses; `cross-origin` is the correct
    // setting for a public API. CORS itself still decides who is allowed in.
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "unpkg.com", "cdnjs.cloudflare.com", "cdn.jsdelivr.net", "fonts.googleapis.com"],
        styleSrc: ["'self'", "'unsafe-inline'", "unpkg.com", "cdnjs.cloudflare.com", "fonts.googleapis.com"],
        fontSrc: ["'self'", "fonts.gstatic.com", "cdnjs.cloudflare.com"],
        imgSrc: ["'self'", "data:", "*.tile.openstreetmap.org", "unpkg.com"],
        connectSrc: ["'self'", "ws:", "wss:"],
      },
    },
  }));
  // exposedHeaders lets the admin panel read the server-chosen filename off
  // Content-Disposition when it calls the API cross-origin (prod deploys
  // with no dev proxy) -- browsers hide response headers by default in CORS.
  // Wildcard, always. The API is public-by-token: every route is guarded by a Bearer JWT,
  // never by cookies, so the origin is not what protects anything here. Making it a config
  // knob only created a way to deploy a backend the panel could not talk to.
  // NOTE: '*' and credentialed requests are mutually exclusive per the CORS spec — if cookie
  // auth is ever introduced, this has to become an explicit origin list again.
  app.use(cors({ origin: '*', exposedHeaders: ['Content-Disposition'] }));
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use(express.json({ limit: '5mb' })); // offline batches can be large
  app.use(morgan('dev'));
  // The activity log: every change made from the panel, who made it and when (middleware/auditTrail.js).
  app.use(require('./middleware/auditTrail').auditTrail);

  /**
   * Health, plus what this particular build can do.
   *
   * `features` exists because of a genuinely confusing incident: during a rolling deploy the OLD
   * container was still accepting uploads while the NEW one served everything else, so a 36 MB
   * archive was written to a filesystem that was about to be discarded, and the failure only
   * surfaced afterwards. There was no way to ask "which build am I actually talking to". Now there
   * is — check this before starting a long upload after a deploy.
   */
  app.get('/health', (req, res) =>
    res.json({
      ok: true,
      service: 'jsan-tracking-api',
      time: new Date().toISOString(),
      // The token lifetimes actually in force — configuration, not code — so a host variable that
      // quietly overrides a default is visible from outside. See PANEL_JWT_EXPIRES_IN in env.js.
      tokenLifetime: { panel: env.PANEL_JWT_EXPIRES_IN, driver: env.DRIVER_JWT_EXPIRES_IN },
      features: {
        databaseHotels: true,
        // Uploads are stored in MongoDB (GridFS) and survive a redeploy. When false, this build
        // still writes them to the container's ephemeral disk.
        durableUploads: true,
        // Trip export zips are kept in GridFS and built only by the server that queued them.
        durableExports: true,
        // Work areas can be imported without a road-network layer.
        optionalRoadLayer: true,
        // A roads-ONLY upload attaches to the project's active version instead of being rejected,
        // and extractJob decides layer presence by `name` rather than the never-persisted `path`.
        // Kept separate from optionalRoadLayer: that flag shipped earlier and cannot tell the two
        // builds apart, which is exactly how a stale backend went unnoticed.
        roadsOnlyImport: true,
        // Driver entitlement resolves by the customer's stable areaCode instead of the
        // networkVersionId the assignment happened to be recorded against — so re-importing the
        // network no longer silently strands every assignment on a superseded version.
        versionIndependentAssignments: true,
        // Area lists, allowed roads and trip crediting resolve across every delivery that still
        // holds a live assignment or a coverage row, not just the project's active version — so
        // importing (and activating) a newer network for one ground no longer blanks drivers
        // assigned against another. Sibling of versionIndependentAssignments, which fixed the
        // same class of stranding WITHIN one delivery.
        liveNetworkVersions: true,
        // A closed session that never left one spot (parked GPS jitter) is classified as not-a-
        // drive, excluded from coverage attribution and from every report, and answers 'skipped'.
        // See services/tripNoise.js.
        parkedJitter: true,
        // my-roads serves an area's ENTIRE link set — the old 20,000-link cap and its `truncated`
        // flag are gone, and the geometry tag is 'g0full' so phones holding a clipped copy refetch
        // once. A partial network shown as if it were whole is the failure this removes.
        uncappedRoads: true,
        // Hotel stays booked for drivers are recorded (dates, nights, cost, reference,
        // confirmation files) — /api/hotels/bookings. Admin side only.
        hotelBookings: true,
        // Network imports can join rows that share an area code into one MultiPolygon area
        // (ImportJob.joinAreaParts) — HERE Admin4 deliveries split a town into many pieces.
        joinAreaParts: true,
        // An import job is claimed by exactly one runner (ImportJob.claimToken); a deploy's overlapping
        // containers can no longer commit the same delivery several times.
        atomicImportClaims: true,
        // An area with too much road for one driver can be split into zones of a chosen size from
        // the panel, and joined back (POST …/areas/:areaId/split|join; services/workAreaSplit.js).
        // A later delivery of the same ground keeps the zones (ImportJob.keepAreaSplits).
        areaSplit: true,
        // A manager can clear an area's driven data (POST …/areas/:areaId/clear-coverage); driving
        // from before the clear is never counted again, whatever is recalculated later.
        coverageReset: true,
        // The coverage map shows where each driver left off (GET …/driver-positions).
        driverPositions: true,
        // Coverage reads accept several deliveries ('id~id') and deliveries carry a region.
        regionFilter: true,
        // Imports recognise HERE Admin columns (AREA_ID / POLYGON_NM), join a place's pieces by
        // default, and reuse the columns of the project's last successful import.
        hereAdminImport: true,
        // POST /imports/:id/file?hold=1 stores without starting, so both archives go in first.
        heldImportUploads: true,
        // An upload starts an import by itself only once both archives are in.
        importsWaitForBoth: true,
        // The live map draws each driver's assigned areas (GET /api/tracking/live-areas).
        liveAreas: true,
        // The coverage map draws every road at full detail from cached binary files.
        roadBlobs: true,
        workHours: true,
        markersEverywhere: true,
        driverAcademy: true,
        academyPortal: true,
        superadmin: true,
        panelTokenWeek: true,
        analyticsDashboard: true,
        // Every panel change, sign-in and export is recorded; GET /api/audit-logs reads it.
        activityLog: true,
        ukmAcrossNetworks: true,
        batchedRoadQueries: true,
        // Ingest stores a whole upload batch in one database write, not one per point.
        batchIngest: true,
        // Setting an account's password refuses every token issued before the change (REST and
        // socket), so a reset signs that account out everywhere at once. Before this build an old
        // token stayed valid until its JWT expiry. See User.passwordChangedAt.
        passwordChangeSignsOut: true,
        // Drivers report downtime with a reason; approved downtime joins working hours.
        downtime: true,
        // Assigning areas: holders read by area code (as the phone reads them), a multi-area save
        // can skip signed-off areas instead of failing whole (skipCompleted), and the re-figuring
        // of earlier trips runs on one background queue instead of one burst per save.
        assignByCode: true,
        // A driver can take their own marker off the map (DELETE /api/markers/mine/:key).
        markerRemove: true,
        // Coverage driver pins: current drivers only, where they last STOPPED, within ?withinHours
        // (default 24).
        driverStops: true,
        // Reports → Monthly export: a region's month merged into raw-GPS + cleaned-roads KMLs
        // (POST /api/trips/export-jobs { kind: 'month' }).
        monthExport: true,
        // Running trips get cleaned km and assigned UKM every LIVE_MATCH_EVERY_MINUTES (10), not
        // only after they end (services/liveMatcher.js).
        liveMatch: true,
        roadsVersionsBatch: true,
        // Markers carry a reason and photos; photos go straight to the S3 bucket via
        // POST /api/markers/photo-uploads. False here = the S3_* variables are not set on this host.
        markerPhotos: require('./config/s3').isS3Configured(),
      },
    })
  );

  app.use('/api/auth', require('./routes/auth.routes'));
  app.use('/api/users', require('./routes/user.routes'));
  app.use('/api/projects', require('./routes/project.routes'));
  app.use('/api/vehicles', require('./routes/vehicle.routes'));
  app.use('/api/trips', require('./routes/trip.routes'));
  app.use('/api/tracking', require('./routes/tracking.routes'));
  app.use('/api/app', require('./routes/appVersion.routes'));
  app.use('/api/push', require('./routes/push.routes'));
  app.use('/api/mobiles', require('./routes/mobile.routes'));
  app.use('/api/assignments', require('./routes/assignment.routes'));
  app.use('/api/app-activity', require('./routes/appActivity.routes'));
  app.use('/api/reports', require('./routes/report.routes'));
  app.use('/api/weather', require('./routes/weather.routes'));
  app.use('/api/hotels', require('./routes/hotel.routes'));
  app.use('/api/couriers', require('./routes/courier.routes'));
  app.use('/api/network', require('./routes/network.routes'));
  app.use('/api/ssds', require('./routes/ssds.routes'));
  app.use('/api/markers', require('./routes/marker.routes'));
  app.use('/api/downtime', require('./routes/downtime.routes'));
  app.use('/api/academy', require('./routes/academy.routes'));
  app.use('/api/analytics', require('./routes/analytics.routes'));
  app.use('/api/audit-logs', require('./routes/auditLog.routes'));

  // SPA fallback — serve index.html for non-API routes
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/health')) return next();
    res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
  });

  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  app.use(require('./middleware/error'));

  return app;
}

module.exports = { createApp };

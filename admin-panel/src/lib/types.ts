export type Role = 'superadmin' | 'admin' | 'manager' | 'team_lead' | 'user';

/** The admin tier: a superadmin is an admin who may also create and manage admins. */
export const isAdminRole = (role: string | undefined | null) => role === 'admin' || role === 'superadmin';
/** How a role reads on screen. */
export const roleLabel = (role: string | undefined | null) =>
  role === 'superadmin' ? 'Super admin' : role === 'team_lead' ? 'Team Lead' : role === 'user' ? 'Driver' : role ? role[0].toUpperCase() + role.slice(1) : '';
export type TabPermission = 'edit' | 'view' | 'hidden';

/** All tab keys across admin panel and SSDS tool. */
export const ALL_TAB_KEYS = [
  'dashboard', 'live_map', 'trips', 'drivers', 'mobiles', 'vehicles', 'weather', 'hotels',
  'couriers', 'ukm', 'coverage', 'app_health', 'asset_history', 'reports',
  'managers', 'projects', 'app_updates', 'markers',
  'ssds_portal', 'timesheets', 'daily_status_report', 'activity_log',
] as const;

export type TabKey = typeof ALL_TAB_KEYS[number];

export const TAB_LABELS: Record<TabKey, string> = {
  dashboard: 'Dashboard',
  live_map: 'Live Map',
  trips: 'Trips',
  drivers: 'Drivers',
  mobiles: 'Mobiles',
  vehicles: 'Vehicles',
  weather: 'Predictive Weather',
  hotels: 'Hotels',
  couriers: 'Couriers',
  ukm: 'UKM',
  coverage: 'Coverage',
  app_health: 'App Health',
  asset_history: 'Asset History',
  reports: 'Reports',
  managers: 'Users',
  projects: 'Projects',
  app_updates: 'App Updates',
  markers: 'Markers',
  ssds_portal: 'SSDS Portal',
  timesheets: 'Timesheets',
  daily_status_report: 'Daily Status Report',
  activity_log: 'Activity Log',
};

export const ADMIN_PANEL_TABS: TabKey[] = [
  'dashboard', 'live_map', 'trips', 'drivers', 'mobiles', 'vehicles', 'weather', 'hotels',
  'couriers', 'ukm', 'coverage', 'app_health', 'asset_history', 'reports',
  'managers', 'projects', 'app_updates', 'activity_log',
];

export const SSDS_TABS: TabKey[] = ['ssds_portal', 'timesheets', 'daily_status_report'];

/**
 * Hidden for managers and team leads until an admin grants them. Dashboard is here so nobody gains
 * it by surprise; granted, it shows that person's own projects only (backend analytics.routes).
 */
export const ADMIN_ONLY_TABS: TabKey[] = [
  'dashboard', 'managers', 'projects', 'app_updates', 'markers', 'activity_log',
];

/** Modules one admin account can have hidden ('hidden' stored on that account). Mirrors backend utils/roles.js. */
export const ADMIN_HIDEABLE_TABS: TabKey[] = ['activity_log'];

/** A tab's effective permission for an account: the one rule the sidebar, the routes and the pages share. */
export function tabPermissionFor(tabKey: TabKey, role: string | undefined | null, perms?: Partial<Record<TabKey, TabPermission>>): TabPermission {
  if (isAdminRole(role)) return ADMIN_HIDEABLE_TABS.includes(tabKey) && perms?.[tabKey] === 'hidden' ? 'hidden' : 'edit';
  if (perms?.[tabKey]) return perms[tabKey]!;
  if (ADMIN_ONLY_TABS.includes(tabKey)) return 'hidden';
  return 'edit';
}

/** The tenancy boundary managers/team leads/drivers operate inside. Admin-managed. */
export interface Project {
  _id: string;
  name: string;
  code?: string | null;
  country?: string | null;
  active: boolean;
  // Which UKM dedup universe this project's coverage belongs to. Projects sharing a scope share
  // one history: a road first driven under one is not new road again under another. null means
  // the fleet-wide default scope, which is where every project starts — see the backend's
  // services/coverageScope.js for why sharing is the default and separating is the exception.
  coverageScopeId?: string | null;
  // Optional uniqueness reset inside a scope, for a deliberately repeated capture campaign.
  coverageCycleId?: string | null;
  enabledModules?: string[];
  /** Undefined on projects saved before the setting existed, and that means "show it". */
  showLogout?: boolean;
  /**
   * Minutes a vehicle may sit still before the handset ends the trip. null/undefined means the
   * project never set one and the app uses its own default (10 min).
   */
  tripEndAfterMinutes?: number | null;
  /** How trips start and end on the phone; absent (an older project) means 'auto'. */
  tripMode?: 'auto' | 'manual';
  createdAt?: string;
}

export interface User {
  _id: string;
  /** The in-app Driver Academy (how to use the app) — set by the driver app. */
  academy?: { lessons?: string[]; score?: number | null; completedAt?: string | null; skippedAt?: string | null; certificateId?: string | null } | null;
  name: string;
  email: string;
  phone?: string | null;
  country?: string | null;
  timezone?: string | null;
  role: Role;
  managerId?: string | { _id: string; name: string } | null;
  teamLeadId?: string | { _id: string; name: string } | null;
  vehicleId?: { _id: string; plateNumber: string; model?: string; vid?: string | null } | string | null;
  // Cache of the driver's open mobile assignment, set from the Drivers screen.
  mobileDeviceId?: { _id: string; label?: string | null; imei?: string | null; phoneModel?: string | null } | string | null;
  // Required for manager/team_lead/user at creation (see backend user.controller.js). A driver
  // always holds exactly one; a manager/team lead can hold several (one manager can run more
  // than one project at once). A driver creator (manager/team lead) can only ever place a new
  // driver inside one of THEIR OWN projects. `project` below is a denormalized display copy of
  // the name(s), kept in sync by the server.
  projectIds?: (string | { _id: string; name: string; code?: string | null; country?: string | null })[];
  active: boolean;
  createdAt?: string;
  lastLoginAt?: string | null;
  // Driver profile
  driverId?: string | null;
  project?: string | null;
  scope?: string | null;
  region?: string | null;
  drivingLocation?: string | null;
  driverMode?: string | null;
  poc?: string | null;
  contact?: string | null;
  personalMail?: string | null;
  driverAddress?: string | null;
  ctsMail?: string | null;
  driverStatus?: string | null;
  joiningDate?: string | null;
  exitDate?: string | null;
  pricePerHour?: number | null;
  perDiem?: number | null;
  currency?: string | null;
  language?: string | null;
  // Mobile/device
  workPhone?: string | null;
  imei?: string | null;
  secondaryImei?: string | null;
  phoneModel?: string | null;
  androidVersion?: string | null;
  phoneCase?: string | null;
  phoneScreenguard?: string | null;
  tabPermissions?: Partial<Record<TabKey, TabPermission>>;
  enabledModules?: string[];
}

export interface Vehicle {
  _id: string;
  plateNumber: string;
  vid?: string | null;
  model?: string | null;
  country?: string | null;
  managerId?: string | null;
  assignedDriverId?: { _id: string; name: string; email: string; country?: string; project?: string } | string | null;
  active: boolean;
  comments?: string | null;
}

/* ── Driving weather ── */
export type DrivingRisk = 'clear' | 'caution' | 'unsafe';

export interface WeatherSlot {
  dt: number;
  at: string;            // "HH:MM" at the forecast location
  risk: DrivingRisk;
  reasons: string[];
  tempC: number | null;
  feelsLikeC: number | null;
  windKmh: number | null;
  gustKmh: number | null;
  popPct: number;
  visibilityKm: number | null;
  rainMm: number;
  snowMm: number;
  icon: string | null;
  description: string;
}

export interface WeatherGroup {
  key: string;
  lat: number;
  lon: number;
  place: string | null;
  country: string | null;
  localTimeNow: string;
  verdict: DrivingRisk | null;
  headline: string;
  date: string | null;
  slots: WeatherSlot[];
  worstWindowFrom: string | null;
  worstWindowTo: string | null;
  stale: boolean;
  cachedAgeSeconds: number;
  drivers: { _id: string; name: string; country?: string | null; project?: string | null; lastSeenAt?: string }[];
  /** One card per local date, from the same forecast (services/drivingWeather.js daySummary). */
  outlook?: WeatherDayCard[];
  /** Every hour of the picked day, gone hours included (`past`). */
  hours?: WeatherHour[];
}

export interface WeatherHour {
  dt: number;
  at: string;
  past: boolean;
  risk: DrivingRisk;
  reasons: string[];
  tempC: number | null;
  feelsLikeC: number | null;
  windKmh: number | null;
  gustKmh: number | null;
  windDirDeg: number | null;
  visibilityKm: number | null;
  popPct: number;
  precipMm: number;
  cloudPct: number | null;
  description: string;
  icon: string | null;
}

export interface WeatherDayCard {
  dayOffset: number;
  date: string | null;
  verdict: DrivingRisk | null;
  headline?: string;
  tempMinC?: number | null;
  tempMaxC?: number | null;
  precipMm?: number;
  popMaxPct?: number;
  windMaxKmh?: number | null;
  gustMaxKmh?: number | null;
  visibilityMinKm?: number | null;
  icon?: string | null;
  description?: string;
  /** How far independent models agree on this day (services/forecastConfidence.js); null = unknown. */
  confidence?: ForecastConfidence | null;
}

export interface ForecastConfidence {
  score: number; // 0–100
  level: 'high' | 'medium' | 'low';
  reasons: string[];
  models: number;
  tempSpreadC: number;
  windSpreadKmh: number;
  rainRangeMm: [number, number];
}

/** GET /api/weather/trip-route/:id — modelled weather along a trip (services/tripRouteWeather.js). */
export interface TripRouteWeatherSample {
  at: string;
  lat: number;
  lon: number;
  kmFromStart: number;
  risk?: DrivingRisk;
  reasons?: string[];
  tempC?: number | null;
  feelsLikeC?: number | null;
  windKmh?: number | null;
  gustKmh?: number | null;
  windDirDeg?: number | null;
  visibilityKm?: number | null;
  cloudPct?: number | null;
  precipMm?: number;
  description?: string;
  icon?: string | null;
}

export interface TripRouteWeather {
  estimate: true;
  source: string;
  verdict: DrivingRisk;
  samples: TripRouteWeatherSample[];
  summary: {
    tempMinC: number | null; tempMaxC: number | null; wetSamples: number; maxPrecipMm: number;
    gustMaxKmh: number | null; visibilityMinKm: number | null; places: number;
  };
}

export interface DrivingWeather {
  configured: boolean;
  generatedAt?: string;
  dayOffset?: number;
  groups: WeatherGroup[];
  unplaced: { _id: string; name: string; country?: string | null; project?: string | null }[];
  failures?: string[];
  totals: {
    clear: number; caution: number; unsafe: number; unplaced: number;
    locations?: number; apiCalls?: number;
  };
  thresholds?: {
    windCautionKmh: number; gustUnsafeKmh: number; activeDays: number; cacheMinutes: number; forecastDays?: number;
  };
}

export type DeviceStatus = 'in_stock' | 'assigned' | 'repair' | 'lost' | 'retired';

/** A physical handset, tracked as an asset in its own right (not fields on a driver). */
export interface MobileDevice {
  _id: string;
  driverName?: string | null;
  workMail?: string | null;
  imei?: string | null;
  secondaryImei?: string | null;
  serial?: string | null;
  label?: string | null;
  displayLabel?: string;
  phoneModel?: string | null;
  androidVersion?: string | null;
  workPhone?: string | null;
  phoneCase?: string | null;
  phoneScreenguard?: string | null;
  country?: string | null;
  notes?: string | null;
  status: DeviceStatus;
  currentDriverId?: { _id: string; name: string; email: string; country?: string; project?: string } | string | null;
  managerId?: { _id: string; name: string } | string | null;
  active: boolean;
  createdAt?: string;
}

export type AssetKind = 'vehicle' | 'mobile';

/** One stint of custody. `endedAt: null` (open: true) means still held. */
export interface Assignment {
  _id: string;
  assetKind: AssetKind;
  assetId: string;
  driverId: { _id: string; name: string; email: string } | string;
  driverName?: string | null;
  assetLabel?: string | null;
  startedAt: string;
  endedAt: string | null;
  open: boolean;
  country?: string | null;
  project?: string | null;
  backfilled?: boolean;
  note?: string | null;
  assignedBy?: { _id: string; name: string } | string | null;
  releasedBy?: { _id: string; name: string } | string | null;
}

/** One asset held during the reported month, clipped to that month. */
export interface CustodyStint {
  assignmentId: string;
  assetId: string;
  label: string | null;
  from: string;
  to: string;
  days: number;
  startedBefore: boolean;
  stillOpen: boolean;
  backfilled: boolean;
  country?: string | null;
  project?: string | null;
  note?: string | null;
  /**
   * Who made the change and when — the audit trail the ledger has always recorded.
   * `assignedAt`/`releasedAt` are the real moments of the change, unlike `from`/`to` above which
   * are clipped to the reporting month. `releasedBy`/`releasedAt` are null while still held.
   */
  assignedBy?: string | null;
  assignedAt?: string | null;
  releasedBy?: string | null;
  releasedAt?: string | null;
}

export interface CustodyRow {
  driver: { _id: string; name: string; email: string | null; country?: string | null; active: boolean; exitDate?: string | null };
  vehicles: CustodyStint[];
  mobiles: CustodyStint[];
  vehicleDays: number;
  mobileDays: number;
}

export interface CustodyReport {
  month: string;
  tz: string;
  from: string;
  to: string;
  monthDays: number;
  rows: CustodyRow[];
  totals: {
    drivers: number;
    driversWithVehicle: number;
    driversWithMobile: number;
    driversWithNothing: number;
    vehicleStints: number;
    mobileStints: number;
  };
}

export interface Coord {
  lat: number;
  lon: number;
  speed?: number;
  heading?: number | null;
  recordedAt?: string;
}

export type MapMatchStatus = 'pending' | 'matching' | 'matched' | 'failed' | 'skipped';

export interface Trip {
  _id: string;
  /** A running trip's live matching (backend services/liveMatcher.js): figures so far, every ~10 min. */
  liveMatch?: { at: string | null; through: string | null; passes: number } | null;
  driverId: { _id: string; name: string; email: string } | string;
  vehicleId?: { _id: string; plateNumber: string } | string | null;
  status: 'active' | 'completed' | 'timed_out';
  startedAt: string;
  endedAt?: string | null;
  startLocation?: Coord | null;
  endLocation?: Coord | null;
  lastLocation?: Coord | null;
  timezone?: string | null;
  distanceMeters: number;
  maxSpeedKmh: number;
  pointCount: number;
  // Valhalla-matched ("cleaned") layer — additive, populated asynchronously after the trip
  // completes. null/undefined until mapMatchStatus is 'matched'. See backend services/mapMatcher.js.
  cleanedDistanceMeters?: number | null;
  cleanedRouteShapes?: string[] | null;
  mapMatchStatus?: MapMatchStatus;
  // Parked GPS jitter: a closed session that never left one spot — net displacement and spread
  // both tiny — while the handset's fixes wandered. Not a drive, so it is excluded from coverage
  // attribution and from every report; the fields below say why so a detail page can explain
  // itself. See backend services/tripNoise.js.
  parkedJitter?: boolean | null;
  /** Net displacement, first fix to last, in metres. */
  parkedJitterMeters?: number | null;
  /** Largest distance between any two fixes, in metres. */
  parkedJitterSpreadMeters?: number | null;
  /**
   * Set only on trips created by a bulk import of historical covered-road data. Such a trip has a
   * real cleaned distance but no GPS and no route to replay — see the backend's
   * seed/importCoveredRoads.js.
   */
  importBatchId?: string | null;
  // Fraction of the trace (0..1) genuinely snapped to roads. Below 1 means some stretch could not
  // be matched and kept its raw GPS geometry instead, so the "snapped" route is partly raw — see
  // matchSegment() in the backend's services/valhalla.js.
  cleanedMatchedRatio?: number | null;
  // Road in this trip not covered by any EARLIER trip by the same driver — the cross-day "unique
  // KM" figure. Same route driven again tomorrow contributes 0. null until the trip is matched,
  // since it is derived from the snapped route. See backend services/roadSegments.js.
  ukmMeters?: number | null;
  // Distinct road within this trip alone (a road driven 3× in one trip counts once).
  ukmWithinTripMeters?: number | null;
  // The UKM stretches only, as encoded polyline6 — road that was new to this trip. Drawn
  // highlighted over the muted full route so previously-driven road is visually distinct.
  ukmNewShapes?: string[] | null;
  ukmComputedAt?: string | null;

  // ---- Global UKM: road new to the whole coverage programme, not just to this driver ----
  // The four fields above dedupe against this driver's own history only. These dedupe against
  // every driver and every project sharing the trip's coverage scope, which is the figure the
  // customer is billed on. Both are kept — see backend services/globalUkm.js.
  coverageScopeId?: string | null;
  coverageCycleId?: string | null;
  // 'pending' means not established yet, which is NOT 'computed' with a value of 0. A trip that
  // covered no new road and a trip nobody has measured must never render the same way.
  // 'skipped' is the FINAL verdict for a session that was not a drive at all — parked GPS jitter
  // (trip.parkedJitter). Its figures stay null for the same reason: nothing was established.
  ukmStatus?: 'pending' | 'computed' | 'review' | 'failed' | 'skipped';
  // Road covered by this trip once same-trip repeats are removed.
  distinctRoadMeters?: number | null;
  // Real distance re-driven inside this trip: cleaned distance minus the distinct figure.
  sameTripRepeatMeters?: number | null;
  // The part of that distinct road somebody in the scope had already covered.
  historicalDuplicateMeters?: number | null;
  // Road nobody in the scope had ever covered before this trip reached it. The number.
  globalUniqueMeters?: number | null;
  // Distance whose road identity could not be established (raw-GPS fallback in a partial match).
  // Held apart rather than counted as new road.
  unmatchedReviewMeters?: number | null;
  // Server-decided map geometry, encoded polyline6. The client draws these; it never derives them.
  ukmUniqueShapes?: string[] | null;
  ukmDuplicateShapes?: string[] | null;
  globalUkmComputedAt?: string | null;
  ukmAlgorithmVersion?: string | null;

  // ---- Assigned-network coverage: measured against the customer's road links and the polygons
  // the driver held during the trip. See backend services/linkCoverage.js.
  assignedAreaIds?: string[];
  assignedNetworkVersionId?: string | null;
  // Snapped distance inside / outside the assigned polygons. null when no polygon was held.
  inAreaMeters?: number | null;
  outAreaMeters?: number | null;
  outAreaShapes?: string[] | null;
  // Assigned-route UKM: the customer's links inside the driver's areas that this trip covered first.
  linkUkmMeters?: number | null;
  // Same, any area of the network.
  linkUkmNetworkMeters?: number | null;
  linkUkmShapes?: string[] | null;
  linkCoveredCount?: number | null;
  /** How UKM was kept accurate where road networks overlap; null when one network only. */
  ukmOverlap?: {
    networks: string[];
    sharedMeters: number;
    copiesMeters: number;
    earlierMeters: number;
    areaNetworks: string[];
  } | null;
  /** Positions in the cleaned route. Real coordinates; not GPS fixes. See Trip.cleanedPointCount. */
  cleanedPointCount?: number | null;
  // 'skipped' = not a drive (parked GPS jitter), so there is nothing to measure against the
  // network — a final verdict, not a pending one.
  linkCoverageStatus?: 'pending' | 'computed' | 'review' | 'no_network' | 'failed' | 'skipped';
  linkCoverageComputedAt?: string | null;
  // Which UKM the driver is measured on, and that figure — the one every surface should show.
  ukmBasis?: 'assigned' | 'global' | null;
  effectiveUkmMeters?: number | null;
}

export interface LiveDriver {
  tripId: string;
  driver: { _id: string; name: string; email: string; phone?: string; country?: string | null; project?: string | null };
  vehicle?: { _id: string; plateNumber: string; model?: string } | null;
  location?: Coord | null;
  startedAt: string;
  distanceMeters: number;
  maxSpeedKmh: number;
  /**
   * moving  - a GPS fix within STALE_AFTER_SECONDS
   * stopped - no recent fix, but the app is still heartbeating: parked or waiting, not lost
   * stale   - neither; we genuinely cannot account for the driver
   */
  state?: 'moving' | 'stopped' | 'stale';
  appAlive?: boolean;
  /** True only when we cannot account for the driver at all. Kept for older callers. */
  stale: boolean;
}

export interface ParkedDriver {
  /** Seconds since the trip ended — how long the vehicle has been sitting there. */
  parkedForSeconds?: number | null;
  tripId: string;
  driver: { _id: string; name: string; email: string; phone?: string; country?: string | null; project?: string | null };
  vehicle?: { _id: string; plateNumber: string; model?: string } | null;
  location?: Coord | null;
  endedAt?: string | null;
}

// Socket 'alert' event — and the identical JSON body delivered by Web Push when the panel
// is closed. Raised by the backend watchdog (services/driverWatchdog.js).
export interface AlertEvent {
  type: 'driver-offline' | 'driver-online' | 'test';
  title: string;
  body: string;
  driverId: string | null;
  driverName: string | null;
  managerId?: string | null;
  tripId?: string;
  vehiclePlate?: string | null;
  country?: string | null;
  lastSeenAt?: string | null;
  silentMinutes?: number | null;
  tag?: string;
  url?: string;
  ts: string;
}

// Socket 'location' event payload emitted by the backend on each ingest.
export interface LocationEvent {
  driverId: string;
  driverName: string;
  managerId: string | null;
  vehicleId: string | null;
  tripId: string;
  lat: number;
  lon: number;
  speedKmh: number;
  heading: number | null;
  recordedAt: string;
  ended: boolean;
}

/* ---------------------------------------------------------------- Coverage
 * The customer-supplied target network: work areas, road links, and progress
 * against them. See backend/src/models/NetworkVersion.js.
 */

export interface CrsInfo {
  wkt: string | null;
  name: string | null;
  datum: string | null;
  projected: boolean;
  compatible: boolean;
  note: string | null;
}

export interface DbfField {
  name: string;
  type: string;
  length: number;
  decimals: number;
}

export interface ImportIssue {
  code: string;
  message: string;
}

export interface ColumnMapping {
  areaCode: string | null;
  areaName: string | null;
  areaParent: string | null;
  priority: string | null;
  areaSqm: string | null;
  linkId: string | null;
  linkName: string | null;
  funcClass: string | null;
  dirTravel: string | null;
  autoAccess: string | null;
}

/** The preflight — everything we know before a single document is written. */
export interface ImportReport {
  generatedAt: string;
  mapping: ColumnMapping;
  /** Whether pieces sharing an area code were joined — the operator's choice, or the file's default. */
  joinAreaParts?: boolean;
  boundary: {
    file: string;
    otherLayersInZip: string[];
    shapeTypeName: string;
    recordCount: number;
    bbox: number[];
    crs: CrsInfo;
    fields: DbfField[];
    sample: Record<string, unknown>[];
    byPriority: { priority: number; areas: number; areaSqKm: number; links: number; meters: number }[];
  };
  network: {
    file: string;
    /** The road files read together, when the network came as several (one per road class). */
    layers?: { name: string; records: number }[] | null;
    otherLayersInZip: string[];
    shapeTypeName: string;
    recordCount: number;
    bbox: number[];
    crs: CrsInfo;
    fields: DbfField[];
    sample: Record<string, unknown>[];
    totalMeters: number;
    avgMeters: number;
    unnamedLinks: number;
    zeroLengthLinks: number;
    multiPartLinks: number;
    byFuncClass: { funcClass: number | null; links: number; meters: number }[];
    byDirTravel: { dir: string; links: number; meters: number }[];
    lengthBuckets: { bucket: string; links: number }[];
    // Null when no road-network archive was supplied — work areas alone are a valid import, and
    // "no layer given" is a different fact from "a layer with zero roads".
  } | null;
  join: {
    orphanLinks: number;
    orphanMeters: number;
    areasWithoutLinks: number;
    matchedAreas: number;
  };
  totals: { areas: number; links: number; targetMeters: number; orphanMeters: number };
  /** Areas of this delivery that the project had already split into zones. */
  split?: {
    code: string;
    name: string;
    meters: number;
    links: number;
    /** False when the ground changed too much for the old zones to be reused. */
    kept: boolean;
    zones: { code: string; name: string; meters: number; links: number }[];
  }[];
  /** Set when there was no boundary file and the area was drawn round the roads. */
  drawn?: {
    code: string;
    name: string;
    pieces: number;
    cellM: number;
    km: number;
    zones: { minKm: number; maxKm: number; absorbRemainder: boolean } | null;
  } | null;
  errors: ImportIssue[];
  warnings: ImportIssue[];
}

export type ImportStatus =
  | 'draft'
  | 'queued'
  | 'parsing'
  | 'awaiting_approval'
  | 'committing'
  | 'ready'
  | 'failed'
  | 'cancelled';

export interface ImportFileInfo {
  name: string | null;
  bytes: number;
  sha256: string | null;
  uploadedAt: string | null;
}

/** One of the customer's original zips, downloadable as uploaded (backend services/sourceFiles.js). */
export interface SourceFileDownload {
  fileId: string;
  layer: 'boundary' | 'network';
  name: string;
  bytes: number;
  uploadedAt?: string | null;
  /** The import it came from, when it is kept on a delivery after that import was deleted. */
  fromJobLabel?: string | null;
}

export interface ImportJob {
  _id: string;
  /** The original zips this import still has stored (list endpoint only). */
  downloads?: SourceFileDownload[];
  projectId: { _id: string; name: string; code?: string | null } | string;
  requestedBy?: { _id: string; name: string; email?: string } | string;
  label: string;
  status: ImportStatus;
  files: { boundary: ImportFileInfo; network: ImportFileInfo };
  mapping: ColumnMapping;
  includeOrphanLinks: boolean;
  /** Adds to the project: the delivery active at commit stays on the map (backend ImportJob.keepCurrent). */
  keepCurrent?: boolean;
  /** Join rows sharing an area code into one MultiPolygon area — see backend models/ImportJob.js. */
  joinAreaParts?: boolean;
  /** Set once the operator has ticked or unticked joinAreaParts; until then the preflight picks. */
  joinAreaPartsChosenAt?: string | null;
  /** Areas split into zones earlier in this project stay split when the customer re-delivers them. */
  keepAreaSplits?: boolean;
  /** Roads with no polygons: zones drawn from the roads, of this size (null = roads join the active areas). */
  drawZones?: { minKm: number; maxKm: number; absorbRemainder?: boolean } | null;
  /** How the drawn area was cut once loaded — or why it stayed whole. */
  drawZonesResult?: { zones: number; km: number; unplacedKm: number; namesFrom?: string } | { error: string } | null;
  report: ImportReport | null;
  progress: { phase: string | null; done: number; total: number };
  networkVersionId: string | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

export type NetworkVersionStatus = 'building' | 'ready' | 'active' | 'superseded' | 'failed';

export interface NetworkVersion {
  _id: string;
  /** The import that created this delivery (may since have been deleted). */
  importJobId?: string | null;
  /** Original zips kept with this delivery, or its import's (list endpoint only). */
  downloads?: SourceFileDownload[];
  projectId: { _id: string; name: string; code?: string | null } | string;
  label: string;
  status: NetworkVersionStatus;
  sourceCRS: { boundary: string | null; network: string | null };
  counts: { areas: number; links: number; orphanLinks: number };
  targetMeters: number;
  orphanMeters: number;
  byPriority: { priority: number; areas: number; links: number; meters: number }[];
  byFuncClass: { funcClass: number | null; links: number; meters: number }[];
  createdBy?: { _id: string; name: string } | null;
  activatedBy?: { _id: string; name: string } | null;
  activatedAt: string | null;
  createdAt: string;
  /** Where the delivery is ("Australia") — what the coverage page filters by. Null until detected. */
  region?: string | null;
  /** 'auto' was read from the ground; 'manual' was typed by a manager and is never re-detected. */
  regionSource?: 'auto' | 'manual' | null;
  /** The project is working from this delivery (see backend services/liveNetworks.js). */
  live?: boolean;
  /** Kept on the map after a newer import that ADDED to the project superseded it. */
  keepLive?: boolean;
}

/** One delivery's figures, as the summary reports them for the By-region / By-delivery table. */
export interface DeliveryBreakdown {
  versionId: string;
  label: string;
  region: string | null;
  status: NetworkVersionStatus;
  createdAt: string;
  areas: number;
  links: number;
  targetMeters: number;
  coveredMeters: number;
  coveredLinks: number;
  coveredInAreaMeters?: number;
  coveredOutAreaMeters?: number;
  completedAreas: number;
  assignedAreas: number;
}

export interface CoverageBand {
  priority?: number;
  funcClass?: number | null;
  areas?: number;
  links: number;
  meters: number;
  coveredMeters: number;
  coveredLinks: number;
}

export interface CoverageSummary {
  coveredMeters: number;
  coveredLinks: number;
  /** The headline's figures: every delivery in view, each road counted once (Atlas trips and the
   *  migrated VTS data alike). See network.controller combinedCoverage. */
  combined?: {
    coveredMeters: number;
    coveredLinks: number;
    /** Driven inside the customer's work areas / on links outside every area. */
    coveredInAreaMeters?: number;
    coveredOutAreaMeters?: number;
    targetMeters: number;
    targetLinks: number;
    /**
     * Each HERE functional class, each road once: the network (target rule) and what is driven.
     * funcClass null = the delivery gives no class. See network.controller combinedCoverage.
     */
    byFuncClass?: {
      funcClass: number | null;
      targetMeters: number;
      targetLinks: number;
      coveredMeters: number;
      coveredLinks: number;
    }[];
  };
  targetMeters: number;
  targetLinks: number;
  /** Areas a manager has signed off in the project's current coverage cycle. */
  completedAreas?: number;
  /** Areas currently in a driver's hands, counted by areaCode. */
  assignedAreas?: number;
  totalAreas?: number;
  /** One row per delivery in view. */
  byDelivery?: DeliveryBreakdown[];
  byPriority: CoverageBand[];
  byFuncClass: CoverageBand[];
}

/** On a zone: the area it was cut from. See backend/src/services/workAreaSplit.js. */
export interface AreaSplitOrigin {
  code: string;
  name: string;
  zones: number | null;
}

/** What POST …/areas/:id/split answers: the zones it would make (apply false) or made. */
export interface AreaSplitResult {
  parent: { _id: string; code: string; name: string; km: number; links: number };
  options: { minKm: number; maxKm: number; absorbRemainder: boolean };
  /** 'osm', or "none — why" when the zones could only be numbered. */
  namesFrom: string | null;
  /** Roads on a detached scrap of the area too small to be a zone: left outside every area. */
  unplacedLinks: number;
  unplacedKm?: number;
  zones: { _id?: string; code: string; name: string; km: number; links: number }[];
  /**
   * Other deliveries whose ground this area sits on top of — Vietnam's countrywide FC1-2 area
   * covers all seven FC4-5 TPA sites and both FC3 city polygons. `links`/`km` are this area's own
   * road inside them.
   */
  overlaps?: (DeliveryOverlap & { links?: number; km?: number; cutAround?: boolean })[];
  /** How many zones were cut with holes where another delivery's areas are. */
  zonesCutAround?: number;
  /** Road kept in the zone surrounding a hole, per delivery it was cut around. */
  excluded?: { versionId: string; label: string; links: number; km: number }[];
  /** Zones that would STILL sit on a delivery they were cut around — should be none. */
  remaining?: RemainingOverlap[];
  applied: boolean;
  alreadySplit?: boolean;
}

/**
 * Another delivery whose areas share ground with an area — MEASURED shared ground, so outlines
 * that only touch (the edge of a hole already cut around them) are not in it.
 */
export interface DeliveryOverlap {
  versionId: string;
  label: string;
  areas: number;
  /** Shared ground with all of that delivery's areas together, km². */
  sqKm?: number;
  names: string[];
  /** Per area: shared km², and what share of that area it is (0–1). */
  list?: { code: string; name: string; sqKm: number; share: number | null }[];
}

/** Ground that still overlaps after a cut: which piece, how much, and on which deliveries. */
export interface RemainingOverlap {
  code: string;
  name: string;
  sqKm: number;
  with: string[];
}

/** POST …/areas/:id/cut-around — one area cut around other deliveries, not split. */
export interface AreaCutResult {
  area: { _id: string; code: string; name: string; km: number; links: number };
  beforeSqKm: number;
  afterSqKm: number;
  cutSqKm: number;
  overlaps: (DeliveryOverlap & { cutAround?: boolean })[];
  excluded: { versionId: string; label: string; links: number; km: number }[];
  remaining: RemainingOverlap[];
  applied: boolean;
}

export interface CoverageArea {
  _id: string;
  areaCode: string;
  name: string;
  parentName: string | null;
  splitFrom?: AreaSplitOrigin | null;
  priority: number;
  areaSqKm: number | null;
  targetMeters: number;
  targetLinks: number;
  coveredMeters: number;
  coveredLinks: number;
  bbox?: number[];
  /** Signed off by a manager. Independent of the percentage — see AreaCompletion on the backend. */
  completed?: boolean;
  completedAt?: string | null;
  completedByName?: string | null;
}

/**
 * Everything the click-a-polygon panel shows: the area's totals, who holds it, and — the part
 * that makes cross-verification possible — the coverage split by whoever first drove each road.
 */
/**
 * Where a driver left off on a project — the last GPS fix of their last real drive there.
 * GET /api/network/versions/:id/driver-positions; see backend/src/services/driverPositions.js.
 */
export interface DriverPosition {
  driverId: string;
  name: string;
  lat: number;
  lon: number;
  heading: number | null;
  speedKmh: number | null;
  /** The fix's own time — not when the trip was closed, which can be much later. */
  at: string;
  /**
   * moving / stopped / stale are an OPEN drive (under way, standing with the app alive, phone
   * lost) — the live map's vocabulary. ended is a finished drive: this is where it stopped.
   */
  state: 'moving' | 'stopped' | 'stale' | 'ended';
  /**
   * On the road again right now (an open drive with a fresh fix). The pin stays where they last
   * STOPPED; this only says they have moved on since. Servers from 2026-11-05 send it.
   */
  drivingNow?: boolean;
  trip: {
    id: string;
    status: 'active' | 'completed' | 'timed_out';
    startedAt: string;
    endedAt: string | null;
    meters: number;
    /** The matcher has been: the route can be drawn. */
    snapped: boolean;
  };
  /** The work area the fix falls in; null when it is outside all of them. */
  area: { _id: string; areaCode: string; name: string; parentName: string | null; mine: boolean } | null;
}

export interface AreaCoverageDetail {
  area: {
    _id: string;
    areaCode: string;
    name: string;
    parentName: string | null;
    splitFrom?: AreaSplitOrigin | null;
    priority: number;
    targetMeters: number;
    targetLinks: number;
    bbox?: number[] | null;
  };
  coveredMeters: number;
  coveredLinks: number;
  pct: number;
  /** Of the covered roads, how much the drivers currently holding this area got to first. */
  assignedMeters: number;
  assignedPct: number;
  byDriver: { driverId: string | null; name: string; meters: number; links: number }[];
  assignments: { driverId: string; driverName: string | null; assignedAt: string }[];
  /** When this area's driven data was last wiped by a manager; null if never. */
  /** The last clear; `date` (and `driverName`) when it was one day's driving only. */
  lastCleared?: { at: string; byName: string | null; links: number; meters: number; date?: string | null; driverName?: string | null } | null;
  completion: {
    status: 'completed' | 'reopened';
    completedAt: string | null;
    completedByName: string | null;
    completedByDriverName: string | null;
    pctAtCompletion: number | null;
    note: string | null;
  } | null;
}

/** Which driver is responsible for a work area. See backend/src/models/AreaAssignment.js. */
export interface AreaAssignment {
  _id: string;
  projectId: string;
  networkVersionId: string;
  areaId: string;
  driverId: { _id: string; name: string; email?: string; driverStatus?: string } | string;
  areaName: string | null;
  areaCode: string | null;
  driverName: string | null;
  assignedBy?: { _id: string; name: string } | string | null;
  assignedAt: string;
  releasedBy?: { _id: string; name: string } | string | null;
  releasedAt: string | null;
  note: string | null;
}

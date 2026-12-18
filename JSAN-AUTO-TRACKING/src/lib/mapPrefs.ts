import { Directory, File, Paths } from 'expo-file-system';

/**
 * Per-driver map preferences: which basemap, which layers, and where the camera was left.
 *
 * Stored per driver id rather than per device because handsets get shared between shifts — a
 * driver picking up yesterday's phone should get their own view back, not the previous driver's.
 *
 * Uses the expo-file-system v19 object API (`Paths.document` / `File`), the same as roadCache.ts.
 * The legacy `FileSystem.documentDirectory` + `writeAsStringAsync` shape was removed in v19 and
 * silently resolves to `undefined` if you reach for it.
 *
 * SecureStore was the obvious alternative and is the wrong tool: it is for secrets, it is slower,
 * and it has a ~2 KB value ceiling. These are preferences, not credentials.
 */

export type Basemap = 'liberty';

/**
 * One basemap: OpenFreeMap's street style — the same provider the admin panel uses, so no API key,
 * no account, no billing relationship.
 *
 * The Bright and Muted variants were dropped: a driver deciding where to drive is reading street
 * names and the red/blue road overlay, and neither variant helped with either. A picker whose
 * options do not change the answer is just something else to tap.
 *
 * The list, the `basemap` preference and MapGL's `styleUrl` prop all remain, so adding a style back
 * is a one-line change here rather than a re-wiring. Satellite is still deliberately absent: every
 * no-key source (Esri World Imagery, Google tiles) is licensed in a way that does not clearly
 * permit this use.
 */
export const BASEMAPS: { id: Basemap; label: string; url: string }[] = [
  { id: 'liberty', label: 'Streets', url: 'https://tiles.openfreemap.org/styles/liberty' },
];

export const basemapUrl = (id: Basemap): string =>
  (BASEMAPS.find((b) => b.id === id) ?? BASEMAPS[0]).url;

/** How much route history to draw under the current route. 0 = off. */
export type HistoryDays = 0 | 7 | 30 | 90;
export const HISTORY_OPTIONS: HistoryDays[] = [0, 7, 30, 90];

export interface MapPrefs {
  basemap: Basemap;
  showAreas: boolean;
  showRoads: boolean;
  /**
   * The driver's own markers on the map. Display only: hidden markers stay saved, keep uploading,
   * and are still seen by the office. A new drop switches them back on, so the driver sees it land.
   */
  showMarkers: boolean;
  historyDays: HistoryDays;
  /** While following, turn the map so the direction of travel points up the screen. */
  headingUp: boolean;
  /** Follow Me: the camera keeps the vehicle on screen while it drives. Off = pan and zoom freely. */
  followMe: boolean;
  /**
   * Road classes (HERE FC1 to FC5) the driver has switched off, so the map shows only the classes
   * they are covering first. Display only: driving a hidden road still counts. Empty = all shown.
   */
  hiddenFc: number[];
  /** Roads still to drive in their class colour (the admin panel's FC colours); driven stays blue. */
  colorByFc: boolean;
  /** Last camera position, [lon, lat]. Undefined until the driver has moved the map once. */
  center?: [number, number];
  zoom?: number;
}

export const DEFAULT_PREFS: MapPrefs = {
  basemap: 'liberty',
  showAreas: true,
  showRoads: true,
  showMarkers: true,
  historyDays: 30,
  headingUp: true,
  followMe: true,
  hiddenFc: [],
  colorByFc: true,
};

const ROOT_DIR_NAME = 'jsan-map';
const FILE_NAME = (driverId: string) => `prefs-${driverId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;

/** In-memory mirror so a rapid pinch does not hit the filesystem on every frame. */
const memory = new Map<string, MapPrefs>();

function prefsFile(driverId: string): File | null {
  try {
    const root = new Directory(Paths.document, ROOT_DIR_NAME);
    if (!root.exists) root.create({ intermediates: true });
    return new File(root, FILE_NAME(driverId));
  } catch {
    // A device with no writable document directory still gets a working map, just not a
    // remembered one. Never fatal.
    return null;
  }
}

/**
 * Validate on read rather than trusting the file.
 *
 * A half-written file, a downgrade, or a hand-edited value would otherwise put a NaN zoom or a
 * garbage basemap id into the map constructor, where it fails as a blank screen rather than as an
 * obviously bad preference.
 */
function coerce(raw: unknown): MapPrefs {
  const p = (raw ?? {}) as Partial<MapPrefs>;
  const basemap = BASEMAPS.some((b) => b.id === p.basemap) ? (p.basemap as Basemap) : DEFAULT_PREFS.basemap;

  let center: [number, number] | undefined;
  if (
    Array.isArray(p.center) &&
    p.center.length === 2 &&
    Number.isFinite(p.center[0]) &&
    Number.isFinite(p.center[1]) &&
    Math.abs(p.center[0]) <= 180 &&
    Math.abs(p.center[1]) <= 90
  ) {
    center = [p.center[0], p.center[1]];
  }

  const zoom =
    typeof p.zoom === 'number' && Number.isFinite(p.zoom) && p.zoom >= 1 && p.zoom <= 22
      ? p.zoom
      : undefined;

  return {
    basemap,
    showAreas: typeof p.showAreas === 'boolean' ? p.showAreas : DEFAULT_PREFS.showAreas,
    showRoads: typeof p.showRoads === 'boolean' ? p.showRoads : DEFAULT_PREFS.showRoads,
    // Absent in files saved before the setting existed: those drivers keep seeing their markers.
    showMarkers: typeof p.showMarkers === 'boolean' ? p.showMarkers : DEFAULT_PREFS.showMarkers,
    headingUp: typeof p.headingUp === 'boolean' ? p.headingUp : DEFAULT_PREFS.headingUp,
    followMe: typeof p.followMe === 'boolean' ? p.followMe : DEFAULT_PREFS.followMe,
    hiddenFc: Array.isArray(p.hiddenFc)
      ? [...new Set(p.hiddenFc.filter((f) => Number.isInteger(f) && f >= 1 && f <= 5))].sort()
      : [],
    colorByFc: typeof p.colorByFc === 'boolean' ? p.colorByFc : DEFAULT_PREFS.colorByFc,
    historyDays: HISTORY_OPTIONS.includes(p.historyDays as HistoryDays)
      ? (p.historyDays as HistoryDays)
      : DEFAULT_PREFS.historyDays,
    center,
    zoom,
  };
}

export async function loadMapPrefs(driverId: string | null | undefined): Promise<MapPrefs> {
  if (!driverId) return { ...DEFAULT_PREFS };
  const cached = memory.get(driverId);
  if (cached) return cached;

  try {
    const file = prefsFile(driverId);
    if (file && file.exists) {
      const prefs = coerce(JSON.parse(file.textSync()));
      memory.set(driverId, prefs);
      return prefs;
    }
  } catch {
    /* unreadable or corrupt — fall through to defaults rather than blocking the map */
  }
  const fresh = { ...DEFAULT_PREFS };
  memory.set(driverId, fresh);
  return fresh;
}

/**
 * Merge and persist. Returns the merged result so callers can drive state from it directly.
 *
 * Writes are fire-and-forget on purpose: losing the last camera position is a non-event, and
 * making the driver's pan gesture await a disk write is not.
 */
export async function saveMapPrefs(
  driverId: string | null | undefined,
  patch: Partial<MapPrefs>
): Promise<MapPrefs> {
  const current = await loadMapPrefs(driverId);
  const next = coerce({ ...current, ...patch });
  if (!driverId) return next;

  memory.set(driverId, next);
  try {
    const file = prefsFile(driverId);
    if (file) {
      if (!file.exists) file.create();
      file.write(JSON.stringify(next));
    }
  } catch {
    /* preference not remembered this time; the map is unaffected */
  }
  return next;
}

/** Forget one driver's preferences — used on logout so a shared handset does not leak a view. */
export async function clearMapPrefs(driverId: string | null | undefined): Promise<void> {
  if (!driverId) return;
  memory.delete(driverId);
  try {
    const file = prefsFile(driverId);
    if (file && file.exists) file.delete();
  } catch {
    /* nothing to clean up */
  }
}

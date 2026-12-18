import { forwardRef, useCallback, useImperativeHandle, useMemo, useRef } from 'react';
import { View } from 'react-native';
import type { NativeSyntheticEvent } from 'react-native';
import {
  Camera,
  GeoJSONSource,
  Images,
  Layer,
  Map as MLMap,
  type CameraRef,
  type MapRef,
  type ViewStateChangeEvent,
} from '@maplibre/maplibre-react-native';
import type { MapGLArea, MapGLHandle, MapGLProps, MapGLTrail } from './mapTypes';
import { FC_COLORS } from './mapTypes';

/**
 * The vehicle: a car rendered from the 3D model the admin panel replays trips with
 * (scripts/render-car-sprite.mjs — "Car" by Google, via Poly Pizza, CC-BY). MapLibre Native has no
 * 3D-model layer, so the car is pre-rendered top-down with lighting and drawn as a symbol rotated
 * to the vehicle's heading — the same technique every ride-hailing and fleet app uses. The image
 * points north, so icon-rotate is the compass heading as-is. Registered once, at module scope.
 */
const MAP_IMAGES = { 'vehicle-car': require('../../assets/images/vehicle-car.png') };

/**
 * MapNative — the driver map on @maplibre/maplibre-react-native (native MapLibre).
 *
 * The one and only map engine (DriverMap selects it; Expo Go, which cannot load the native
 * module, gets a build-needed notice instead). Sources take GeoJSON straight from props and
 * the library diffs updates natively — no bridge, no injected payloads, no version keys.
 *
 * The colours are the coverage contract shared with the legend in app/map.tsx — if one side
 * ever changes, change both.
 */

const MAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty';

const COLOR_UNCOVERED = '#dc2626';
const COLOR_COVERED = '#2563eb';
const COLOR_TRACE = '#059669';
/**
 * The work-area boundary. Was violet (#7c3aed): at 2 px on a pale basemap it reads as navy blue,
 * right next to the blue driven roads and the cyan history band, so drivers and managers could not
 * tell the boundary from collected road. Black, as on the admin panel's map (AREA_STATUS.held):
 * no road colour comes near it.
 */
const COLOR_AREA = '#111111';
const COLOR_VEHICLE = '#7c3aed';
/**
 * Earlier trips. Was a thin grey line at 55% drawn OVER the roads — drivers could hardly make it
 * out. Now a wide bright-cyan band UNDER the roads, like a highlighter: easy to see at any zoom,
 * and the road on top still shows red (to drive) or blue (driven).
 */
const COLOR_HISTORY = '#00CFFF';
const COLOR_OUTSIDE = '#f59e0b';

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

/** Street level: close enough to read which street the car is on while following it. */
/**
 * Following (and the my-location button) keeps the driver's zoom. It used to lift anything below
 * 15.5 back to street level, so a driver who had zoomed out to see their suburb was pulled back in
 * every time following resumed. Only a view zoomed right out (a whole city) is brought in.
 */
const FOLLOW_MIN_ZOOM = 11.5;
const FOLLOW_LIFT_ZOOM = 14;
const followZoom = (z: number) => (z < FOLLOW_MIN_ZOOM ? FOLLOW_LIFT_ZOOM : z);

function multiLineFC(lines: [number, number][][]): GeoJSON.FeatureCollection {
  if (!lines.length) return EMPTY_FC;
  return {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: lines } },
    ],
  };
}

function pointFC(p: [number, number] | null | undefined): GeoJSON.FeatureCollection {
  if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return EMPTY_FC;
  return {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: p } }],
  };
}

function areasFC(areas: MapGLArea[]): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (const a of areas) {
    const g = a.outline;
    let geometry: GeoJSON.Geometry | null = null;
    if (g && (g.type === 'Polygon' || g.type === 'MultiPolygon') && g.coordinates) {
      geometry = { type: g.type, coordinates: g.coordinates } as GeoJSON.Geometry;
    } else if (a.bbox) {
      const [w, s, e, n] = a.bbox;
      geometry = { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] };
    }
    if (!geometry) continue;
    features.push({ type: 'Feature', properties: { name: a.name }, geometry });
  }
  return { type: 'FeatureCollection', features };
}

type Bounds = [number, number, number, number];

function accumulate(bounds: Bounds | null, lon: number, lat: number): Bounds {
  if (!bounds) return [lon, lat, lon, lat];
  return [
    Math.min(bounds[0], lon), Math.min(bounds[1], lat),
    Math.max(bounds[2], lon), Math.max(bounds[3], lat),
  ];
}

function linesBounds(lines: [number, number][][], start: Bounds | null): Bounds | null {
  let b = start;
  for (const line of lines) for (const [lon, lat] of line) {
    if (Number.isFinite(lon) && Number.isFinite(lat)) b = accumulate(b, lon, lat);
  }
  return b;
}

function fcBounds(fc: GeoJSON.FeatureCollection, start: Bounds | null): Bounds | null {
  let b = start;
  const walk = (coords: unknown) => {
    if (Array.isArray(coords) && coords.length >= 2 && typeof coords[0] === 'number') {
      b = accumulate(b, coords[0] as number, coords[1] as number);
    } else if (Array.isArray(coords)) {
      for (const c of coords) walk(c);
    }
  };
  for (const f of fc.features) walk((f.geometry as { coordinates?: unknown }).coordinates);
  return b;
}

/** Road still to drive, coloured by its feature's class (FC_COLORS); red when it has none. */
const FC_LINE_COLOR = [
  'match', ['get', 'fc'],
  1, FC_COLORS[1], 2, FC_COLORS[2], 3, FC_COLORS[3], 4, FC_COLORS[4], 5, FC_COLORS[5],
  COLOR_UNCOVERED,
] as unknown as string;

const lineWidthByZoom = (a: number, b: number, c: number, d: number) =>
  ['interpolate', ['linear'], ['zoom'], 10, a, 13, b, 16, c, 19, d] as unknown as number;

export const MapNative = forwardRef<MapGLHandle, MapGLProps>(function MapNative(
  {
    roads = [],
    areas = [],
    trace = null,
    vehicle = null,
    vehicleHeading = null,
    history = null,
    showHistory = true,
    style,
    onUnsupported,
    styleUrl = MAP_STYLE,
    initialCamera = null,
    showAreas = true,
    showRoads = true,
    onCamera,
    onUserPan,
    markers = null,
    showMarkers = true,
    onMarkerTap,
    trail = null,
    liveCovered = null,
    hiddenFc,
    colorByFc = false,
  }: MapGLProps,
  ref
) {
  const mapRef = useRef<MapRef>(null);
  const cameraRef = useRef<CameraRef>(null);
  const vehicleRef = useRef(vehicle);
  vehicleRef.current = vehicle;

  /* ── derived GeoJSON (memoised — the library diffs on identity) ── */

  // As a string, so a new array with the same classes does not rebuild the road layers.
  const hiddenKey = (hiddenFc || []).join(',');
  const { coveredFC, uncoveredFC, roadLinesById, hiddenIds } = useMemo(() => {
    const covered: [number, number][][] = [];
    const uncovered: [number, number][][] = [];
    // Roads still to drive, by class, for the class colours: one feature per class, not per road.
    const uncoveredByFc = new Map<number, [number, number][][]>();
    const byId = new Map<string, [number, number][]>();
    const hiddenSet = new Set(hiddenKey ? hiddenKey.split(',').map(Number) : []);
    const hidden = new Set<string>();
    for (const r of roads) {
      const coords = r[3];
      if (!coords || coords.length < 2) continue;
      byId.set(r[0], coords);
      // A class the driver switched off: not drawn, but still in byId, so nothing about matching
      // or the live layer's lookups changes.
      if (hiddenSet.has(r[1])) {
        hidden.add(r[0]);
        continue;
      }
      // Server-confirmed OR seen driven by THIS phone just now — blue either way. The
      // server's post-trip attribution later replaces the live guess with the audited truth.
      if (r[2]) covered.push(coords);
      else if (colorByFc) {
        const fc = r[1] >= 1 && r[1] <= 5 ? r[1] : 0;
        const list = uncoveredByFc.get(fc);
        if (list) list.push(coords);
        else uncoveredByFc.set(fc, [coords]);
      } else uncovered.push(coords);
    }
    const todo: GeoJSON.FeatureCollection = colorByFc
      ? {
          type: 'FeatureCollection',
          features: [...uncoveredByFc.entries()].map(([fc, lines]) => ({
            type: 'Feature' as const,
            properties: { fc },
            geometry: { type: 'MultiLineString' as const, coordinates: lines },
          })),
        }
      : multiLineFC(uncovered);
    return { coveredFC: multiLineFC(covered), uncoveredFC: todo, roadLinesById: byId, hiddenIds: hidden };
  }, [roads, hiddenKey, colorByFc]);
  /**
   * Finished links plus the driven pieces of unfinished ones, in ONE source.
   *
   * One source rather than two on purpose: every GeoJSONSource is a separate upload to the GL
   * context, and this one is rebuilt whenever the driver moves far enough to cover new road —
   * far more often than the road network behind it. Keeping it to a single small collection is
   * what stops the live layer costing anything noticeable while driving.
   */
  const liveCoveredFC = useMemo(() => {
    const lines: [number, number][][] = [];
    for (const id of liveCovered?.ids ?? []) {
      if (hiddenIds.has(id)) continue;
      const line = roadLinesById.get(id);
      if (line) lines.push(line);
    }
    for (const piece of liveCovered?.partials ?? []) {
      if (piece.length >= 2) lines.push(piece);
    }
    return multiLineFC(lines);
  }, [roadLinesById, hiddenIds, liveCovered?.ids, liveCovered?.partials]);

  const areasData = useMemo(() => areasFC(areas), [areas]);
  const historyFC = useMemo(() => multiLineFC(history?.lines ?? []), [history]);
  const traceFC = useMemo(() => multiLineFC(trace?.lines ?? []), [trace]);
  const outsideFC = useMemo(() => multiLineFC(trace?.outsideLines ?? []), [trace]);
  const snapped = trace?.kind === 'snapped';
  // Today's driving: the trip now plus today's earlier ones, so a break (which ends a trip) no
  // longer wipes the green lines the driver was working from.
  const trailFC = useMemo(() => {
    const t = trail as MapGLTrail | null;
    const lines = [...(t?.earlier ?? []), t?.line ?? []].filter((l) => l.length >= 2);
    return multiLineFC(lines);
  }, [trail]);
  // The heading rides on the point as a property, so turning the car is a data change, not a
  // re-styled layer. Rounded to whole degrees: finer turns are invisible, and each change is a
  // new feature collection handed to the native side.
  const headingDeg = typeof vehicleHeading === 'number' && Number.isFinite(vehicleHeading) ? Math.round(vehicleHeading) : 0;
  const vehicleFC = useMemo<GeoJSON.FeatureCollection>(() => {
    const fc = pointFC(vehicle);
    if (fc.features[0]) fc.features[0].properties = { heading: headingDeg };
    return fc;
  }, [vehicle, headingDeg]);
  const markersFC = useMemo<GeoJSON.FeatureCollection>(() => ({
    type: 'FeatureCollection',
    features: (markers?.points ?? [])
      .filter((p) => Number.isFinite(p.lon) && Number.isFinite(p.lat))
      .map((p) => ({
        type: 'Feature' as const,
        properties: { id: p.id, color: p.color },
        geometry: { type: 'Point' as const, coordinates: [p.lon, p.lat] },
      })),
  }), [markers]);

  /* ── camera ── */

  // Framing priority when there is no remembered/current-position camera: the trace, then the
  // allocation, then the roads — once, like the WebView's first-paint framing.
  const framedRef = useRef(false);
  const initialView = useMemo(() => {
    if (initialCamera) {
      framedRef.current = true;
      return { center: initialCamera.center, zoom: initialCamera.zoom };
    }
    let b: Bounds | null = linesBounds(trace?.lines ?? [], null);
    if (!b) b = fcBounds(areasData, null);
    // (roads-extent fallback deliberately omitted: with neither trace nor areas the default view below is honest)
    return b ? { bounds: [b[0], b[1], b[2], b[3]] as [number, number, number, number] } : { center: [78.45, 17.42] as [number, number], zoom: 11 };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // initial only — later framing is the driver's own business

  const armedRef = useRef(false);
  const onUserPanRef = useRef(onUserPan);
  onUserPanRef.current = onUserPan;
  /** The zoom the camera last settled at — by hand or by the app — to tell a pinch from a drag. */
  const zoomRef = useRef<number | null>(null);
  const onRegionDidChange = useCallback(
    (e: NativeSyntheticEvent<ViewStateChangeEvent>) => {
      const v = e.nativeEvent;
      const before = zoomRef.current;
      zoomRef.current = v.zoom;
      // Only after the driver has touched the map: auto-framing at load must not overwrite
      // the remembered camera (same rule as the WebView's cameraArmed gate).
      if (v.userInteraction) {
        armedRef.current = true;
        // Real gesture — follow-mode decides whether it was a pan-away or just a pinch. A pinch
        // shifts the centre too (it zooms about the fingers), so it is told apart by the zoom.
        const pinch = before != null && Math.abs(v.zoom - before) > 0.05;
        onUserPanRef.current?.([v.center[0], v.center[1]], { zoom: v.zoom, pinch });
      }
      if (!armedRef.current) return;
      onCamera?.([v.center[0], v.center[1]], v.zoom);
    },
    [onCamera]
  );

  const loadedRef = useRef(false);
  const pendingFitRef = useRef<[number, number, number, number] | null>(null);
  // Padding keeps the polygon clear of the control stack on the right, the status bar above it,
  // and the stats sheet's collapsed strip at the bottom (80 pt tall; this leaves it 40 to spare).
  const fitNow = useCallback((bbox: [number, number, number, number]) => {
    cameraRef.current?.fitBounds(bbox, {
      padding: { top: 70, right: 70, bottom: 120, left: 30 },
      // The area is read as a plan — north up, whatever way the map was turned while driving.
      bearing: 0,
      duration: 700,
    });
  }, []);
  const onLoaded = useCallback(() => {
    loadedRef.current = true;
    const box = pendingFitRef.current;
    pendingFitRef.current = null;
    if (box) fitNow(box);
  }, [fitNow]);

  useImperativeHandle(ref, () => ({
    zoomIn: () => {
      mapRef.current?.getZoom().then((z) => cameraRef.current?.zoomTo(z + 1, { duration: 220 })).catch(() => {});
    },
    zoomOut: () => {
      mapRef.current?.getZoom().then((z) => cameraRef.current?.zoomTo(z - 1, { duration: 220 })).catch(() => {});
    },
    recenter: () => {
      const v = vehicleRef.current;
      if (v) {
        mapRef.current?.getZoom()
          .then((z) => cameraRef.current?.easeTo({ center: v, zoom: followZoom(z), duration: 500 }))
          .catch(() => cameraRef.current?.easeTo({ center: v, duration: 500 }));
      }
    },
    flyTo: (center: [number, number], zoom?: number) => {
      // No zoom given = the driver's current zoom stays — a recentre must never reset it.
      if (zoom === undefined) cameraRef.current?.easeTo({ center, duration: 500 });
      else cameraRef.current?.easeTo({ center, zoom, duration: 500 });
    },
    panTo: (center: [number, number], bearing?: number) => {
      // Bearing rides in the same ease as the pan, so a turn is one smooth move rather than a
      // slide followed by a spin. MapLibre takes the short way round.
      cameraRef.current?.easeTo(bearing === undefined ? { center, duration: 700 } : { center, bearing, duration: 700 });
    },
    fitArea: (bbox: [number, number, number, number]) => {
      // Asked for before the map has loaded (the usual case on open): held, and applied the
      // moment it has — a camera command sent to a map that is still loading is simply lost.
      if (!loadedRef.current) {
        pendingFitRef.current = bbox;
        return;
      }
      fitNow(bbox);
    },
    followTo: (center: [number, number], bearing?: number) => {
      // Following wins over a frame still waiting for the map to load — applying it afterwards
      // would throw the camera back off the vehicle the driver is now following.
      pendingFitRef.current = null;
      mapRef.current?.getZoom()
        .then((z) => cameraRef.current?.easeTo({ center, zoom: followZoom(z), duration: 600, ...(bearing === undefined ? {} : { bearing }) }))
        .catch(() => cameraRef.current?.easeTo({ center, duration: 600, ...(bearing === undefined ? {} : { bearing }) }));
    },
    rotateTo: (bearing: number) => {
      // easeTo insists on a centre; zoomTo to the zoom we are already at turns the map in place.
      mapRef.current?.getZoom()
        .then((z) => cameraRef.current?.zoomTo(z, { bearing, duration: 500 }))
        .catch(() => {});
    },
  }), [fitNow]);

  const failedRef = useRef(false);
  const onFail = useCallback(() => {
    if (failedRef.current) return;
    failedRef.current = true;
    onUnsupported?.('The map style could not be loaded. Check your connection, then try again.');
  }, [onUnsupported]);

  /* ── render ── */

  return (
    <View style={[{ flex: 1 }, style]}>
      <MLMap
        ref={mapRef}
        style={{ flex: 1 }}
        mapStyle={styleUrl}
        touchPitch={false}
        onRegionDidChange={onRegionDidChange}
        onDidFailLoadingMap={onFail}
        onDidFinishLoadingMap={onLoaded}
        logo={false}
        // The map's own compass sat top-right, under the + / - buttons: drivers reaching for +
        // hit the compass instead and the map spun round. Top-left is clear of every control.
        compass
        compassPosition={{ top: 12, left: 12 }}
        compassHiddenFacingNorth
      >
        <Camera ref={cameraRef} initialViewState={initialView} />

        {/* Allocated polygons under everything */}
        <GeoJSONSource id="areas" data={areasData}>
          <Layer
            type="fill" id="area-fill"
            paint={{ 'fill-color': COLOR_AREA, 'fill-opacity': 0.04 }}
            layout={{ visibility: showAreas ? 'visible' : 'none' }}
          />
          <Layer
            type="line" id="area-outline"
            paint={{ 'line-color': COLOR_AREA, 'line-width': 2.5, 'line-opacity': 0.9, 'line-dasharray': [3, 2] }}
            layout={{ visibility: showAreas ? 'visible' : 'none' }}
          />
        </GeoJSONSource>

        {/* Earlier trips: a wide cyan band UNDER the roads, so each road's own colour stays on
            top — wider than any road, so the band shows either side of it (see COLOR_HISTORY). */}
        <GeoJSONSource id="history" data={historyFC}>
          <Layer
            type="line" id="history-line"
            paint={{ 'line-color': COLOR_HISTORY, 'line-width': lineWidthByZoom(4, 6, 10, 15), 'line-opacity': 0.5 }}
            layout={{ 'line-cap': 'round', 'line-join': 'round', visibility: showHistory ? 'visible' : 'none' }}
          />
        </GeoJSONSource>

        {/* Roads: covered first, remaining work stays on top at junctions */}
        <GeoJSONSource id="roads-covered" data={coveredFC}>
          <Layer
            type="line" id="roads-covered"
            // Driven roads drawn about twice as wide as the red ones still to drive: drivers found
            // the thin blue hard to pick out at a glance.
            paint={{ 'line-color': COLOR_COVERED, 'line-width': lineWidthByZoom(1.6, 3, 5.5, 9), 'line-opacity': 0.95 }}
            layout={{ 'line-cap': 'round', 'line-join': 'round', visibility: showRoads ? 'visible' : 'none' }}
          />
        </GeoJSONSource>
        <GeoJSONSource id="roads-uncovered" data={uncoveredFC}>
          <Layer
            type="line" id="roads-uncovered"
            paint={{
              // By class, the panel's colours (red for a road with no class); a touch wider, as a
              // thin coloured line is harder to tell apart than a thin red one.
              'line-color': colorByFc ? FC_LINE_COLOR : COLOR_UNCOVERED,
              'line-width': colorByFc ? lineWidthByZoom(1, 2.2, 4, 7) : lineWidthByZoom(0.7, 1.6, 3.4, 6),
              'line-opacity': 0.95,
            }}
            layout={{ 'line-cap': 'round', 'line-join': 'round', visibility: showRoads ? 'visible' : 'none' }}
          />
        </GeoJSONSource>
        {/* Small local overlay: changing one link never rebuilds the complete road network. */}
        <GeoJSONSource id="roads-live-covered" data={liveCoveredFC}>
          <Layer
            type="line" id="roads-live-covered"
            paint={{ 'line-color': COLOR_COVERED, 'line-width': lineWidthByZoom(1.6, 3, 5.5, 9), 'line-opacity': 1 }}
            layout={{ 'line-cap': 'round', 'line-join': 'round', visibility: showRoads ? 'visible' : 'none' }}
          />
        </GeoJSONSource>

        {/* Live local breadcrumb — the road as it is driven, before the server hears of it */}
        <GeoJSONSource id="trail" data={trailFC}>
          <Layer
            type="line" id="trail-line"
            paint={{
              'line-color': COLOR_TRACE, 'line-width': lineWidthByZoom(2, 3, 4.5, 5.5),
              'line-opacity': 0.65, 'line-dasharray': [1.6, 1.2],
            }}
            layout={{ 'line-cap': 'round', 'line-join': 'round' }}
          />
        </GeoJSONSource>

        {/* Server trace: dashed while raw, solid once snapped */}
        <GeoJSONSource id="trace" data={traceFC}>
          <Layer
            type="line" id="trace-raw"
            paint={{ 'line-color': COLOR_TRACE, 'line-width': lineWidthByZoom(2.5, 3.5, 5.5, 7), 'line-opacity': 0.9, 'line-dasharray': [2, 1.4] }}
            layout={{ 'line-cap': 'round', 'line-join': 'round', visibility: !snapped ? 'visible' : 'none' }}
          />
          <Layer
            type="line" id="trace-snapped"
            paint={{ 'line-color': COLOR_TRACE, 'line-width': lineWidthByZoom(2.5, 3.5, 5.5, 7), 'line-opacity': 1 }}
            layout={{ 'line-cap': 'round', 'line-join': 'round', visibility: snapped ? 'visible' : 'none' }}
          />
        </GeoJSONSource>
        <GeoJSONSource id="trace-outside" data={snapped ? outsideFC : EMPTY_FC}>
          <Layer
            type="line" id="trace-outside"
            paint={{ 'line-color': COLOR_OUTSIDE, 'line-width': lineWidthByZoom(2.5, 3.5, 5.5, 7), 'line-opacity': 1 }}
            layout={{ 'line-cap': 'round', 'line-join': 'round' }}
          />
        </GeoJSONSource>

        {/* Driver-dropped markers: colour-coded dots with white ring; tap → details card.
            Circle rather than the WebView's canvas pin — no canvas natively; the colour and
            the tap-card carry the meaning, and the size matches the pin's head. */}
        <GeoJSONSource
          id="markers"
          data={markersFC}
          onPress={(e) => {
            const f = e.nativeEvent.features?.[0];
            const id = (f?.properties as { id?: string } | null)?.id;
            if (id) onMarkerTap?.(String(id));
          }}
        >
          <Layer
            type="circle" id="marker-dots"
            paint={{
              'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 5, 13, 9, 17, 12] as unknown as number,
              'circle-color': ['get', 'color'] as unknown as string,
              'circle-stroke-width': 2.5,
              'circle-stroke-color': '#ffffff',
            }}
            // Hidden by visibility, like roads and areas: the data stays loaded, so switching back
            // on is instant, and a hidden layer is not hit by taps.
            layout={{ visibility: showMarkers ? 'visible' : 'none' }}
          />
        </GeoJSONSource>

        {/* The driver — always on top: the car, facing the way it is driving */}
        <Images images={MAP_IMAGES} />
        <GeoJSONSource id="vehicle" data={vehicleFC}>
          {/* A small dot under the car: hidden by its body, and the fallback that keeps the
              vehicle visible should the image ever fail to load. */}
          <Layer
            type="circle" id="vehicle-dot"
            paint={{
              'circle-radius': 4, 'circle-color': COLOR_VEHICLE,
              'circle-stroke-width': 2, 'circle-stroke-color': '#ffffff',
            }}
          />
          <Layer
            type="symbol" id="vehicle-car"
            layout={{
              'icon-image': 'vehicle-car',
              // Bigger as the map zooms in, like every navigation app — legible from a suburb view,
              // never covering the street it is on.
              'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.16, 14, 0.22, 17, 0.3, 20, 0.4] as unknown as number,
              'icon-rotate': ['get', 'heading'] as unknown as number,
              // Rotation and tilt are relative to the MAP, so the car keeps pointing along the road
              // whether the map is north-up or turned with the driving direction.
              'icon-rotation-alignment': 'map',
              'icon-pitch-alignment': 'map',
              'icon-allow-overlap': true,
              'icon-ignore-placement': true,
            }}
          />
        </GeoJSONSource>

        {/* Area names over everything */}
        <GeoJSONSource id="area-labels" data={areasData}>
          <Layer
            type="symbol" id="area-label"
            paint={{ 'text-color': COLOR_AREA, 'text-halo-color': '#ffffff', 'text-halo-width': 1.6 }}
            layout={{
              'text-field': ['get', 'name'] as unknown as string,
              'text-font': ['Noto Sans Bold'],
              'text-size': 12,
              visibility: showAreas ? 'visible' : 'none',
            }}
          />
        </GeoJSONSource>
      </MLMap>
    </View>
  );
});

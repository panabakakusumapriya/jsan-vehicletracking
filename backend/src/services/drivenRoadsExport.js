const { PassThrough } = require('stream');
const archiver = require('archiver');
const LinkCoverage = require('../models/LinkCoverage');
const RoadLink = require('../models/RoadLink');
const { timezoneFromCoords } = require('../utils/tzFromCoords');

/**
 * The customer's roads the fleet has driven, as KML, one file per HERE functional class.
 *
 * Asked for by the customer (2026-11-30): driven data split FC1 to FC5, to open in their own GIS.
 * The ledger (LinkCoverage) says which links are driven and already carries each link's class;
 * the geometry, street name and area come from RoadLink. Each road once: deliveries overlap
 * (Queensland's main delivery, its P2 top-up and the highways delivery share links), and a link in
 * two of them is written one time, the same rule as the Coverage headline.
 *
 * Sizes are real: PRJ-025's Australia holds ~1.3 M driven links of ~10 vertices, several hundred MB
 * of KML. So nothing is held whole: links are read in batches, written as they come, and the
 * response streams (a zip of the classes, or one class's KML on its own).
 */

/** Same colours as the Coverage map (CoverageMap FC_COLORS), so a file reads like the screen. */
const FC_HEX = { 1: '#f97316', 2: '#ca8a04', 3: '#16a34a', 4: '#c026d3', 5: '#64748b', 0: '#2563eb' };
/** FC1 heaviest, as on the map: the network's skeleton reads before its colour does. */
const FC_WIDTH = { 1: 5, 2: 4.5, 3: 4, 4: 3.5, 5: 3, 0: 3 };
const FC_NAME = {
  1: 'FC1 motorways and main highways',
  2: 'FC2 major roads',
  3: 'FC3 secondary roads',
  4: 'FC4 connecting roads',
  5: 'FC5 local streets',
  0: 'Class not given',
};
/** File name piece per class. */
const FC_FILE = { 1: 'FC1', 2: 'FC2', 3: 'FC3', 4: 'FC4', 5: 'FC5', 0: 'no-class' };
const CLASSES = [1, 2, 3, 4, 5, 0];

const BATCH = 1000;

/** The ledger filter for one class. 0 = anything that is not 1-5 (a delivery without FC). */
const classFilter = (fc) => (fc === 0 ? { $nin: [1, 2, 3, 4, 5] } : fc);

/** KML colours are aabbggrr. */
const kmlColor = (hex) => `ff${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}`.toLowerCase();

const esc = (v) =>
  String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Which classes have driven road in these deliveries, with how many links (per delivery, not deduplicated). */
async function drivenClassCounts(versionIds) {
  const rows = await LinkCoverage.aggregate([
    { $match: { networkVersionId: { $in: versionIds } } },
    { $group: { _id: '$funcClass', links: { $sum: 1 } } },
  ]).allowDiskUse(true);
  const counts = new Map();
  for (const r of rows) {
    const fc = [1, 2, 3, 4, 5].includes(r._id) ? r._id : 0;
    counts.set(fc, (counts.get(fc) || 0) + r.links);
  }
  return counts;
}

/**
 * "Driven on" as the date where the road is, not UTC: a Brisbane drive at 8 am is the previous
 * day in UTC. Zones are looked up once per ~1° cell.
 */
function localDater() {
  const zoneByCell = new Map();
  const fmtByZone = new Map();
  return (date, lon, lat) => {
    if (!date) return '';
    const cell = `${Math.round(lat)}:${Math.round(lon)}`;
    let zone = zoneByCell.get(cell);
    if (zone === undefined) {
      zone = timezoneFromCoords(lat, lon) || 'UTC';
      zoneByCell.set(cell, zone);
    }
    let fmt = fmtByZone.get(zone);
    if (!fmt) {
      // en-CA formats as YYYY-MM-DD.
      fmt = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
      fmtByZone.set(zone, fmt);
    }
    return fmt.format(new Date(date));
  };
}

/** Stop flag shared by a request's writers: set when the browser goes away mid-download. */
function abortControl() {
  const waiters = new Set();
  return {
    aborted: false,
    abort() {
      this.aborted = true;
      for (const w of waiters) w();
      waiters.clear();
    },
    waiters,
  };
}

class Aborted extends Error {}

/** Write with backpressure: wait for the reader before the next batch, or stop if it left. */
async function write(out, text, ctl) {
  if (ctl.aborted) throw new Aborted('aborted');
  if (out.write(text)) return;
  await new Promise((resolve) => {
    const done = () => {
      out.off('drain', done);
      ctl.waiters.delete(done);
      resolve();
    };
    out.on('drain', done);
    ctl.waiters.add(done);
  });
  if (ctl.aborted) throw new Aborted('aborted');
}

function kmlHead(fc, title) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>\n' +
    `<name>${esc(title)}</name>\n` +
    '<description>Customer road links driven by the fleet, each road once. LINK_ID is the customer\'s ' +
    'link id; FIRST_DRIVEN is the local date of the first trip on it.</description>\n' +
    '<Schema name="driven" id="driven">' +
    '<SimpleField name="LINK_ID" type="string"/>' +
    '<SimpleField name="ST_NAME" type="string"/>' +
    '<SimpleField name="FUNC_CLASS" type="int"/>' +
    '<SimpleField name="LENGTH_M" type="double"/>' +
    '<SimpleField name="AREA" type="string"/>' +
    '<SimpleField name="FIRST_DRIVEN" type="string"/>' +
    '<SimpleField name="DELIVERY" type="string"/>' +
    '</Schema>\n' +
    `<Style id="fc${fc}"><LineStyle><color>${kmlColor(FC_HEX[fc])}</color><width>${FC_WIDTH[fc]}</width></LineStyle></Style>\n` +
    `<Folder><name>${esc(FC_NAME[fc])}</name>\n`
  );
}
const KML_TAIL = '</Folder>\n</Document></kml>\n';

const sd = (name, value) =>
  value === null || value === undefined || value === '' ? '' : `<SimpleData name="${name}">${esc(value)}</SimpleData>`;

/**
 * One class's driven roads as a whole KML document, written to `out`.
 *
 * @param versions  [{ _id, label }] in the order a shared link is credited (first one wins).
 * @returns {{ links: number, meters: number }}
 */
async function writeClassKml(out, { versions, fc, title, ctl }) {
  const dateOf = localDater();
  // Each road once across deliveries. Only needed with more than one; per class, so it holds one
  // class's ids at most.
  const written = versions.length > 1 ? new Set() : null;
  let links = 0;
  let meters = 0;

  await write(out, kmlHead(fc, title), ctl);

  const flush = async (version, batch) => {
    const found = await RoadLink.find({
      networkVersionId: version._id,
      linkId: { $in: batch.map((r) => r.linkId) },
    })
      .select('linkId name funcClass areaCode lengthMeters geometry.coordinates -_id')
      .lean();
    const byId = new Map(found.map((l) => [l.linkId, l]));
    let text = '';
    for (const row of batch) {
      const link = byId.get(row.linkId);
      const line = link && link.geometry && link.geometry.coordinates;
      // A ledger row for a road the delivery no longer has: nothing to draw.
      if (!Array.isArray(line) || line.length < 2) continue;
      if (written) {
        if (written.has(row.linkId)) continue;
        written.add(row.linkId);
      }
      const [lon, lat] = line[0];
      const length = Number(link.lengthMeters) || 0;
      links += 1;
      meters += length;
      text +=
        `<Placemark><name>${esc(link.name || link.linkId)}</name><styleUrl>#fc${fc}</styleUrl>` +
        '<ExtendedData><SchemaData schemaUrl="#driven">' +
        sd('LINK_ID', link.linkId) +
        sd('ST_NAME', link.name) +
        sd('FUNC_CLASS', [1, 2, 3, 4, 5].includes(link.funcClass) ? link.funcClass : null) +
        sd('LENGTH_M', length.toFixed(1)) +
        sd('AREA', link.areaCode) +
        sd('FIRST_DRIVEN', dateOf(row.firstAt, lon, lat)) +
        sd('DELIVERY', version.label) +
        '</SchemaData></ExtendedData><LineString><coordinates>' +
        line.map((p) => `${Number(p[0]).toFixed(6)},${Number(p[1]).toFixed(6)}`).join(' ') +
        '</coordinates></LineString></Placemark>\n';
    }
    if (text) await write(out, text, ctl);
  };

  for (const version of versions) {
    const cursor = LinkCoverage.find({ networkVersionId: version._id, funcClass: classFilter(fc) })
      .select('linkId firstAt -_id')
      .lean()
      .cursor({ batchSize: 2000 });
    let batch = [];
    try {
      for await (const row of cursor) {
        if (written && written.has(row.linkId)) continue;
        batch.push(row);
        if (batch.length >= BATCH) {
          await flush(version, batch);
          batch = [];
        }
      }
      if (batch.length) await flush(version, batch);
    } finally {
      await cursor.close().catch(() => {});
    }
  }

  await write(out, KML_TAIL, ctl);
  return { links, meters };
}

/**
 * Send the export. `fc` is 1-5, 0 for "class not given", or null for every class (a zip).
 * Responds 404 when there is nothing driven to put in it.
 */
async function sendDrivenRoads(res, { versions, fc, baseName }) {
  const versionIds = versions.map((v) => v._id);
  const counts = await drivenClassCounts(versionIds);
  const classes = fc === null ? CLASSES.filter((c) => counts.get(c)) : [fc].filter((c) => counts.get(c));
  if (!classes.length) {
    return res.status(404).json({
      error: fc === null || fc === 0 ? 'No road has been driven here yet.' : `No FC${fc} road has been driven here yet.`,
    });
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const ctl = abortControl();
  let archive = null;
  // The RESPONSE's close: it fires when the download ends either way, and unfinished means the
  // browser left. (A request's own 'close' fires as soon as its body is read: at once, for a GET.)
  res.on('close', () => {
    if (!res.writableFinished) {
      ctl.abort();
      if (archive) archive.abort();
    }
  });

  const titleOf = (c) => `Driven roads · ${FC_NAME[c]} · ${baseName.title} · ${stamp}`;
  const fileOf = (c) => `driven-roads_${baseName.file}_${FC_FILE[c]}_${stamp}.kml`;

  try {
    if (fc !== null) {
      res.setHeader('Content-Type', 'application/vnd.google-earth.kml+xml; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${fileOf(fc)}"`);
      await writeClassKml(res, { versions, fc, title: titleOf(fc), ctl });
      res.end();
      return undefined;
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="driven-roads_${baseName.file}_FC1-FC5_${stamp}.zip"`);
    archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', (err) => res.destroy(err));
    archive.pipe(res);
    for (const c of classes) {
      const entry = new PassThrough();
      archive.append(entry, { name: fileOf(c) });
      // eslint-disable-next-line no-await-in-loop
      await writeClassKml(entry, { versions, fc: c, title: titleOf(c), ctl });
      entry.end();
    }
    await archive.finalize();
    return undefined;
  } catch (err) {
    if (err instanceof Aborted) return undefined;
    // The file has started, so there is no JSON error to send: cut it, so the browser reports a
    // failed download rather than saving half a file as if it were whole.
    // eslint-disable-next-line no-console
    console.error('driven roads export failed', err);
    res.destroy(err);
    return undefined;
  }
}

module.exports = { sendDrivenRoads, writeClassKml, drivenClassCounts, FC_HEX, FC_NAME, CLASSES };

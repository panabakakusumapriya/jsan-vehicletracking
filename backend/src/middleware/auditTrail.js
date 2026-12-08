/**
 * The activity log recorder. Mounted once in app.js, ahead of every route, it writes one AuditLog
 * row for every change made through the API by a panel account (superadmin, admin, manager, team
 * lead), every panel sign-in and sign-out, failed sign-ins on non-driver accounts, and every export
 * download. Drivers' phone traffic (points, heartbeats, markers) is not logged here: it is not an
 * operation on anyone else's data, and it would bury everything else.
 *
 * How a row gets its sentence: RULES below match a method and path. A rule may read the record
 * BEFORE the change (`before`, so a delete still has a name and an edit has a "from"), then words
 * the row from that, the response and the request. A controller can add what only it knows with
 * noteAudit(req, {...}) (who an area was taken from, for example). Anything with no rule is still
 * logged, worded from its method and path, so nothing that changes data goes unrecorded.
 *
 * Never throws into a request and never delays one by more than the `before` read: the row is
 * written after the response has gone.
 */
const mongoose = require('mongoose');
const AuditLog = require('../models/AuditLog');

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// Panel requests that change nothing anyone would look for.
const IGNORED = [/^\/api\/push\//, /^\/api\/auth\/timezone$/, /^\/api\/app\/report-version$/];
const SECRET = /pass|token|secret|hash|session/i;

const model = (name) => mongoose.model(name);
const oid = (v) => (v && mongoose.isValidObjectId(String(v)) ? String(v) : null);
// A coverage scope can be several deliveries ("id~id"); the first one names it.
const firstId = (v) => oid(String(v || '').split('~')[0]);

async function find(name, id, select) {
  const _id = oid(id);
  if (!_id) return null;
  try {
    return await model(name).findById(_id).select(select).lean();
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------- names ---------------------- */

const ROLE_WORD = {
  user: 'driver', team_lead: 'team lead', manager: 'manager', admin: 'admin', superadmin: 'superadmin',
};
const userName = (u) => (u ? `${u.name || 'unnamed'}${u.email ? ` (${u.email})` : ''}` : null);
const vehicleName = (v) => (v ? [v.plateNumber, v.model].filter(Boolean).join(' · ') || 'a vehicle' : null);
function mobileName(d) {
  if (!d) return null;
  if (d.label) return d.label;
  const tail = d.imei ? `…${String(d.imei).slice(-5)}` : null;
  return [d.phoneModel, tail].filter(Boolean).join(' · ') || `device ${String(d._id).slice(-6)}`;
}
const areaName = (a) => (a ? `${a.name}${a.areaCode && a.areaCode !== a.name ? ` (${a.areaCode})` : ''}` : null);
const q = (s) => (s ? `"${s}"` : '');

/* ---------------------------------------------------------------- the rules ------------------ */

/**
 * p: path with :params. before(c): read what exists before the change. describe(c): the row's
 * summary, target and, for an edit, changes. `diff` lists the model whose fields an edit compares.
 */
const RULES = [
  /* ---- sign-in ---- */
  {
    m: 'POST', p: '/api/auth/login', action: 'auth.login', category: 'Sign-in',
    describe: (c) => (c.ok
      ? { summary: 'Signed in to the panel' }
      : { summary: `Failed sign-in attempt for ${c.req.body?.email || 'an unknown email'}` }),
  },
  { m: 'POST', p: '/api/auth/logout', action: 'auth.logout', category: 'Sign-in', describe: () => ({ summary: 'Signed out' }) },

  /* ---- people: drivers, managers, team leads, admins ---- */
  {
    m: 'POST', p: '/api/users', action: 'user.create', category: 'People',
    describe: (c) => {
      const u = c.res?.user || {};
      const word = ROLE_WORD[u.role || c.req.body?.role || 'user'] || 'user';
      return {
        summary: `Created ${word} ${userName(u) || c.req.body?.name || ''}`.trim(),
        target: { kind: word, id: u._id, name: u.name || c.req.body?.name },
      };
    },
  },
  {
    m: 'PATCH', p: '/api/users/:id', action: 'user.update', category: 'People', diff: 'User',
    before: async (c) => ({ doc: await find('User', c.params.id, '-passwordHash -activeSessionId') }),
    describe: (c) => {
      const u = c.before.doc || c.res?.user || {};
      const word = ROLE_WORD[u.role] || 'user';
      const b = c.req.body || {};
      let verb = 'Changed';
      if (b.active === false) verb = 'Deactivated';
      else if (b.active === true && c.before.doc && c.before.doc.active === false) verb = 'Reactivated';
      else if (b.exitDate && !(c.before.doc && c.before.doc.exitDate)) verb = 'Recorded the exit of';
      else if (b.password && Object.keys(b).length === 1) verb = 'Reset the password of';
      else if (b.tabPermissions && Object.keys(b).length === 1) verb = 'Changed the module permissions of';
      return { summary: `${verb} ${word} ${userName(u)}`, target: { kind: word, id: c.params.id, name: u.name } };
    },
  },
  {
    m: 'DELETE', p: '/api/users/:id', action: 'user.deactivate', category: 'People',
    before: async (c) => ({ doc: await find('User', c.params.id, 'name email role') }),
    describe: (c) => {
      const word = ROLE_WORD[c.before.doc?.role] || 'user';
      return {
        summary: `Deactivated ${word} ${userName(c.before.doc) || ''}`.trim(),
        target: { kind: word, id: c.params.id, name: c.before.doc?.name },
      };
    },
  },

  /* ---- vehicles ---- */
  {
    m: 'POST', p: '/api/vehicles', action: 'vehicle.create', category: 'Vehicles',
    describe: (c) => ({
      summary: `Created vehicle ${vehicleName(c.res?.vehicle) || c.req.body?.plateNumber || ''}`.trim(),
      target: { kind: 'vehicle', id: c.res?.vehicle?._id, name: c.res?.vehicle?.plateNumber || c.req.body?.plateNumber },
    }),
  },
  {
    m: 'PATCH', p: '/api/vehicles/:id', action: 'vehicle.update', category: 'Vehicles', diff: 'Vehicle',
    before: async (c) => ({ doc: await find('Vehicle', c.params.id) }),
    describe: (c) => ({
      summary: `Changed vehicle ${vehicleName(c.before.doc || c.res?.vehicle)}`,
      target: { kind: 'vehicle', id: c.params.id, name: (c.before.doc || c.res?.vehicle)?.plateNumber },
    }),
  },
  {
    m: 'DELETE', p: '/api/vehicles/:id', action: 'vehicle.delete', category: 'Vehicles',
    before: async (c) => ({ doc: await find('Vehicle', c.params.id, 'plateNumber model') }),
    describe: (c) => ({
      summary: `Deleted vehicle ${vehicleName(c.before.doc) || ''}`.trim(),
      target: { kind: 'vehicle', id: c.params.id, name: c.before.doc?.plateNumber },
    }),
  },

  /* ---- mobiles ---- */
  {
    m: 'POST', p: '/api/mobiles', action: 'mobile.create', category: 'Mobiles',
    describe: (c) => ({
      summary: `Created mobile ${mobileName(c.res?.device) || ''}`.trim(),
      target: { kind: 'mobile', id: c.res?.device?._id, name: mobileName(c.res?.device) },
    }),
  },
  {
    m: 'PATCH', p: '/api/mobiles/:id', action: 'mobile.update', category: 'Mobiles', diff: 'MobileDevice',
    before: async (c) => ({ doc: await find('MobileDevice', c.params.id) }),
    describe: (c) => ({
      summary: `Changed mobile ${mobileName(c.before.doc || c.res?.device)}`,
      target: { kind: 'mobile', id: c.params.id, name: mobileName(c.before.doc || c.res?.device) },
    }),
  },
  {
    m: 'DELETE', p: '/api/mobiles/:id', action: 'mobile.delete', category: 'Mobiles',
    before: async (c) => ({ doc: await find('MobileDevice', c.params.id, 'label imei phoneModel') }),
    describe: (c) => ({
      summary: `Deleted mobile ${mobileName(c.before.doc) || ''}`.trim(),
      target: { kind: 'mobile', id: c.params.id, name: mobileName(c.before.doc) },
    }),
  },

  /* ---- who holds which vehicle or phone ---- */
  {
    m: 'POST', p: '/api/assignments', action: 'custody.assign', category: 'Vehicles',
    before: async (c) => {
      const b = c.req.body || {};
      const asset = b.assetKind === 'mobile'
        ? await find('MobileDevice', b.assetId, 'label imei phoneModel')
        : await find('Vehicle', b.assetId, 'plateNumber model');
      return { asset, driver: await find('User', b.driverId, 'name email') };
    },
    describe: (c) => {
      const mobile = c.req.body?.assetKind === 'mobile';
      const what = mobile ? `mobile ${mobileName(c.before.asset) || ''}` : `vehicle ${vehicleName(c.before.asset) || ''}`;
      return {
        category: mobile ? 'Mobiles' : 'Vehicles',
        summary: `Gave ${what.trim()} to ${c.before.driver?.name || 'a driver'}`,
        target: { kind: mobile ? 'mobile' : 'vehicle', id: c.req.body?.assetId, name: mobile ? mobileName(c.before.asset) : c.before.asset?.plateNumber },
      };
    },
  },
  {
    m: 'POST', p: '/api/assignments/:id/return', action: 'custody.return', category: 'Vehicles',
    before: async (c) => {
      const row = await find('Assignment', c.params.id, 'assetKind assetId driverId');
      if (!row) return {};
      const asset = row.assetKind === 'mobile'
        ? await find('MobileDevice', row.assetId, 'label imei phoneModel')
        : await find('Vehicle', row.assetId, 'plateNumber model');
      return { row, asset, driver: await find('User', row.driverId, 'name') };
    },
    describe: (c) => {
      const mobile = c.before.row?.assetKind === 'mobile';
      const what = mobile ? `mobile ${mobileName(c.before.asset) || ''}` : `vehicle ${vehicleName(c.before.asset) || ''}`;
      return {
        category: mobile ? 'Mobiles' : 'Vehicles',
        summary: `Took ${what.trim()} back from ${c.before.driver?.name || 'a driver'}`,
        target: { kind: mobile ? 'mobile' : 'vehicle', id: c.before.row?.assetId, name: mobile ? mobileName(c.before.asset) : c.before.asset?.plateNumber },
      };
    },
  },

  /* ---- projects ---- */
  {
    m: 'POST', p: '/api/projects', action: 'project.create', category: 'Projects',
    describe: (c) => ({
      summary: `Created project ${q(c.res?.project?.name || c.req.body?.name)}`,
      target: { kind: 'project', id: c.res?.project?._id, name: c.res?.project?.name || c.req.body?.name },
    }),
  },
  {
    m: 'PATCH', p: '/api/projects/:id', action: 'project.update', category: 'Projects', diff: 'Project',
    before: async (c) => ({ doc: await find('Project', c.params.id) }),
    describe: (c) => ({
      summary: `Changed project ${q(c.before.doc?.name)}`,
      target: { kind: 'project', id: c.params.id, name: c.before.doc?.name },
    }),
  },
  {
    m: 'DELETE', p: '/api/projects/:id', action: 'project.delete', category: 'Projects',
    before: async (c) => ({ doc: await find('Project', c.params.id, 'name') }),
    describe: (c) => ({
      summary: `Deleted project ${q(c.before.doc?.name)}`,
      target: { kind: 'project', id: c.params.id, name: c.before.doc?.name },
    }),
  },

  /* ---- areas: assigning, signing off, clearing, splitting ---- */
  ...areaRule('PUT', 'assignments', 'area.assign', 'Area assignment', (a) => `Changed who holds area ${a}`),
  ...areaRule('POST', 'complete', 'area.complete', 'Areas', (a) => `Marked area ${a} as completed`),
  ...areaRule('POST', 'reopen', 'area.reopen', 'Areas', (a) => `Reopened area ${a}`),
  ...areaRule('POST', 'clear-coverage', 'coverage.clear', 'Driven data', (a, c) => {
    const r = c.res || {};
    const n = r.tripsAffected || 0;
    const km = r.clearedMeters != null ? `: ${(r.clearedMeters / 1000).toFixed(1)} km, ${n} trip${n === 1 ? '' : 's'}` : '';
    if (c.req.body?.date) {
      const whose = c.before.driver ? `${c.before.driver.name}'s` : "all drivers'";
      return `Cleared ${whose} driving on ${c.req.body.date} in area ${a}${km}`;
    }
    const who = c.before.driver ? ` of ${c.before.driver.name}` : '';
    return `Cleared the driven data${who} in area ${a}${km}`;
  }, async (c) => ({ driver: await find('User', c.req.body?.driverId, 'name') })),
  ...areaRule('POST', 'cut-around', 'area.cut', 'Areas', (a) => `Cut other deliveries' ground out of area ${a}`),
  ...areaRule('POST', 'split', 'area.split', 'Areas', (a, c) => {
    const n = Array.isArray(c.res?.zones) ? c.res.zones.length : null;
    return `Split area ${a}${n ? ` into ${n} zones` : ' into zones'}`;
  }),
  ...areaRule('POST', 'join', 'area.join', 'Areas', (a) => `Joined the zones of area ${a} back together`),
  {
    m: 'PUT', p: '/api/network/versions/:id/assignments', action: 'area.assign', category: 'Area assignment',
    before: async (c) => ({ version: await find('NetworkVersion', firstId(c.params.id), 'label') }),
    describe: (c) => {
      const b = c.req.body || {};
      const n = Array.isArray(b.areaIds) ? b.areaIds.length : 0;
      const verb = { add: 'Added drivers to', remove: 'Took drivers off', set: 'Assigned' }[b.mode] || 'Assigned';
      return {
        summary: `${verb} ${n} area${n === 1 ? '' : 's'} in ${q(c.before.version?.label) || 'a delivery'}`,
        target: { kind: 'delivery', id: firstId(c.params.id), name: c.before.version?.label },
      };
    },
  },

  /* ---- deliveries (network versions) and imports ---- */
  ...versionRule('POST', '/activate', 'delivery.activate', (v) => `Made delivery ${v} the active one`),
  ...versionRule('DELETE', '', 'delivery.delete', (v) => `Deleted delivery ${v}`),
  ...versionRule('PATCH', '', 'delivery.update', (v) => `Changed delivery ${v}`, 'NetworkVersion'),
  {
    m: 'GET', p: '/api/network/versions/:id/driven-roads', action: 'export.driven_roads', category: 'Exports',
    before: async (c) => ({ version: await find('NetworkVersion', firstId(c.params.id), 'label') }),
    describe: (c) => {
      const fc = c.req.query?.fc;
      const cls = fc ? (fc === 'none' || fc === '0' ? ' with no road class' : ` FC${fc}`) : ' by road class (all)';
      return {
        summary: `Downloaded driven roads${cls} KML of ${q(c.before.version?.label) || 'a delivery'}`,
        target: { kind: 'delivery', id: firstId(c.params.id), name: c.before.version?.label },
      };
    },
  },
  {
    m: 'POST', p: '/api/network/imports', action: 'import.create', category: 'Network imports',
    describe: (c) => ({
      summary: `Started network import ${q(c.req.body?.label || c.res?.job?.label)}`,
      target: { kind: 'import', id: c.res?.job?._id, name: c.req.body?.label || c.res?.job?.label },
    }),
  },
  ...importRule('POST', '/file', 'import.upload', (l) => `Uploaded a file to import ${l}`),
  ...importRule('PATCH', '', 'import.update', (l) => `Changed the settings of import ${l}`),
  ...importRule('POST', '/validate', 'import.validate', (l) => `Checked import ${l}`),
  ...importRule('POST', '/commit', 'import.commit', (l) => `Committed import ${l}`),
  ...importRule('DELETE', '', 'import.delete', (l) => `Deleted import ${l}`),

  /* ---- app versions, markers, rebuilds ---- */
  {
    m: 'POST', p: '/api/app/versions', action: 'app_version.create', category: 'App updates',
    describe: (c) => ({
      summary: `Added app version ${c.req.body?.version || ''}`.trim(),
      target: { kind: 'app version', id: c.res?.version?._id, name: c.req.body?.version },
    }),
  },
  {
    m: 'PATCH', p: '/api/app/versions/:id', action: 'app_version.update', category: 'App updates', diff: 'AppVersion',
    before: async (c) => ({ doc: await find('AppVersion', c.params.id) }),
    describe: (c) => {
      const v = c.before.doc?.version;
      const b = c.req.body || {};
      let summary = `Changed app version ${v || ''}`.trim();
      if (b.isActive === true && !c.before.doc?.isActive) summary = `Made app version ${v} the required version`;
      else if (b.isActive === false && c.before.doc?.isActive) summary = `Stopped requiring app version ${v}`;
      return { summary, target: { kind: 'app version', id: c.params.id, name: v } };
    },
  },
  {
    m: 'DELETE', p: '/api/app/versions/:id', action: 'app_version.delete', category: 'App updates',
    before: async (c) => ({ doc: await find('AppVersion', c.params.id, 'version') }),
    describe: (c) => ({
      summary: `Deleted app version ${c.before.doc?.version || ''}`.trim(),
      target: { kind: 'app version', id: c.params.id, name: c.before.doc?.version },
    }),
  },
  {
    m: 'POST', p: '/api/markers/categories', action: 'marker_category.create', category: 'Markers',
    describe: (c) => ({ summary: `Added marker category ${q(c.req.body?.name)}`, target: { kind: 'marker category', name: c.req.body?.name } }),
  },
  {
    m: 'PATCH', p: '/api/markers/categories/:id', action: 'marker_category.update', category: 'Markers', diff: 'MarkerCategory',
    before: async (c) => ({ doc: await find('MarkerCategory', c.params.id) }),
    describe: (c) => ({ summary: `Changed marker category ${q(c.before.doc?.name)}`, target: { kind: 'marker category', id: c.params.id, name: c.before.doc?.name } }),
  },
  {
    m: 'DELETE', p: '/api/markers/categories/:id', action: 'marker_category.delete', category: 'Markers',
    before: async (c) => ({ doc: await find('MarkerCategory', c.params.id, 'name') }),
    describe: (c) => ({ summary: `Deleted marker category ${q(c.before.doc?.name)}`, target: { kind: 'marker category', id: c.params.id, name: c.before.doc?.name } }),
  },
  {
    m: 'DELETE', p: '/api/markers/:id', action: 'marker.delete', category: 'Markers',
    before: async (c) => {
      const doc = await find('Marker', c.params.id, 'driverId categoryName category note');
      return { doc, driver: doc ? await find('User', doc.driverId, 'name') : null };
    },
    describe: (c) => ({
      summary: `Deleted a marker${c.before.driver ? ` dropped by ${c.before.driver.name}` : ''}`,
      target: { kind: 'marker', id: c.params.id },
    }),
  },
  { m: 'POST', p: '/api/tracking/ukm-rebuild', action: 'ukm.rebuild', category: 'Driven data', describe: () => ({ summary: 'Started a UKM rebuild' }) },

  /* ---- hotels ---- */
  {
    m: 'POST', p: '/api/hotels/bookings', action: 'hotel_booking.create', category: 'Hotels',
    before: async (c) => ({ driver: await find('User', c.req.body?.driverId, 'name') }),
    describe: (c) => ({
      summary: `Added a hotel booking${c.before.driver ? ` for ${c.before.driver.name}` : ''}${c.req.body?.hotel?.name ? ` at ${c.req.body.hotel.name}` : ''}`,
      target: { kind: 'hotel booking', id: c.res?.booking?._id },
    }),
  },
  {
    m: 'PATCH', p: '/api/hotels/bookings/:id', action: 'hotel_booking.update', category: 'Hotels', diff: 'HotelBooking',
    before: async (c) => ({ doc: await find('HotelBooking', c.params.id) }),
    describe: (c) => ({ summary: `Changed a hotel booking${c.before.doc?.hotel?.name ? ` at ${c.before.doc.hotel.name}` : ''}`, target: { kind: 'hotel booking', id: c.params.id } }),
  },

  /* ---- exports (downloads) ---- */
  ...[
    ['/api/trips/export', 'Downloaded a trips export'],
    ['/api/trips/export-merged', 'Downloaded a merged trips export'],
    ['/api/trips/export-table', 'Downloaded the trips table'],
    ['/api/trips/export-jobs/:id/download', 'Downloaded a prepared export'],
    ['/api/trips/:id/export', 'Downloaded one trip'],
    ['/api/markers/export', 'Downloaded markers'],
    ['/api/reports/custody.csv', 'Downloaded the asset history report'],
    ['/api/tracking/ukm-export', 'Downloaded the UKM export'],
    ['/api/hotels/bookings/export.csv', 'Downloaded hotel bookings'],
    ['/api/ssds/ssds/export', 'Downloaded SSDs'],
    ['/api/ssds/timesheets/export', 'Downloaded timesheets'],
    ['/api/ssds/daily-reports/export', 'Downloaded daily status reports'],
  ].map(([p, summary]) => ({ m: 'GET', p, action: 'export.download', category: 'Exports', describe: () => ({ summary }) })),
  // Worded by the controller (noteAudit): which file, of which import or delivery.
  { m: 'GET', p: '/api/network/source-files/:fileId', action: 'export.source_file', category: 'Exports', describe: () => ({ summary: 'Downloaded an original network file' }) },
  {
    m: 'POST', p: '/api/trips/export-jobs', action: 'export.prepare', category: 'Exports',
    describe: (c) => ({ summary: `Started preparing a ${c.req.body?.kind === 'month' ? 'monthly' : 'trips'} export` }),
  },
];

function areaRule(m, tail, action, category, text, extraBefore) {
  return [{
    m, p: `/api/network/versions/:id/areas/:areaId/${tail}`, action, category,
    before: async (c) => ({
      area: await find('WorkArea', c.params.areaId, 'name areaCode'),
      ...(extraBefore ? await extraBefore(c) : {}),
    }),
    describe: (c) => ({
      summary: text(areaName(c.before.area) || 'an area', c),
      target: { kind: 'area', id: c.params.areaId, name: areaName(c.before.area) },
    }),
  }];
}

function versionRule(m, tail, action, text, diff) {
  return [{
    m, p: `/api/network/versions/:id${tail}`, action, category: 'Deliveries', diff,
    before: async (c) => ({ doc: await find('NetworkVersion', firstId(c.params.id), diff ? null : 'label') }),
    describe: (c) => ({
      summary: text(q(c.before.doc?.label) || 'a delivery'),
      target: { kind: 'delivery', id: firstId(c.params.id), name: c.before.doc?.label },
    }),
  }];
}

function importRule(m, tail, action, text) {
  return [{
    m, p: `/api/network/imports/:id${tail}`, action, category: 'Network imports',
    before: async (c) => ({ doc: await find('ImportJob', c.params.id, 'label') }),
    describe: (c) => ({
      summary: text(q(c.before.doc?.label) || ''),
      target: { kind: 'import', id: c.params.id, name: c.before.doc?.label },
    }),
  }];
}

// Paths to regexes, once.
for (const r of RULES) {
  const names = [];
  const src = r.p.replace(/[.]/g, '\\.').replace(/:(\w+)/g, (_, n) => { names.push(n); return '([^/]+)'; });
  r.re = new RegExp(`^${src}/?$`);
  r.names = names;
}

function match(method, path) {
  for (const r of RULES) {
    if (r.m !== method) continue;
    const hit = r.re.exec(path);
    if (!hit) continue;
    const params = {};
    r.names.forEach((n, i) => { params[n] = decodeURIComponent(hit[i + 1]); });
    return { rule: r, params };
  }
  return null;
}

/* ---------------------------------------------------------------- values --------------------- */

/** Something small and safe to keep: secrets out, long text cut, long lists shortened. */
function clean(value, depth = 0) {
  if (value == null) return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof mongoose.Types.ObjectId) return String(value);
  if (value instanceof Map) return clean(Object.fromEntries(value), depth);
  if (typeof value === 'string') return value.length > 300 ? `${value.slice(0, 300)}…` : value;
  if (typeof value !== 'object') return value;
  if (depth > 3) return '…';
  if (Array.isArray(value)) {
    const out = value.slice(0, 25).map((v) => clean(v, depth + 1));
    if (value.length > 25) out.push(`+${value.length - 25} more`);
    return out;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET.test(k)) continue;
    if (k === 'geometry' || k === 'coordinates') continue;
    out[k] = clean(v, depth + 1);
  }
  return out;
}

const same = (a, b) => JSON.stringify(clean(a) ?? null) === JSON.stringify(clean(b) ?? null);

// Fields an edit may name by id, and how to put a name to the id.
const ID_FIELDS = {
  vehicleIds: ['Vehicle', 'plateNumber'],
  mobileDeviceIds: ['MobileDevice', 'label imei phoneModel'],
  projectIds: ['Project', 'name'],
  projectId: ['Project', 'name'],
  driverIds: ['User', 'name'],
  driverId: ['User', 'name'],
  managerId: ['User', 'name'],
  teamLeadId: ['User', 'name'],
  assignedDriverId: ['User', 'name'],
  currentDriverId: ['User', 'name'],
};
const NOT_COMPARED = new Set(['confirm', 'override', 'skipCompleted', '_id', 'createdAt', 'updatedAt']);

/** An edit's changes: every field the request set, from what it was to what it is now. */
function diffOf(before, after, body) {
  const changes = [];
  if (!body || typeof body !== 'object') return changes;
  for (const [field, wanted] of Object.entries(body)) {
    if (NOT_COMPARED.has(field)) continue;
    if (SECRET.test(field)) {
      if (wanted) changes.push({ field, from: null, to: '(new password set)' });
      continue;
    }
    if (field === 'tabPermissions' && wanted && typeof wanted === 'object') {
      const was = (before && before.tabPermissions) || {};
      for (const [tab, level] of Object.entries(wanted)) {
        if ((was[tab] || null) !== (level || null)) changes.push({ field: `module: ${tab}`, from: was[tab] || 'default', to: level });
      }
      continue;
    }
    const from = before ? before[field] : undefined;
    const to = after && after[field] !== undefined ? after[field] : wanted;
    if (before && field in before && same(from, to)) continue;
    changes.push({ field, from: clean(from) ?? null, to: clean(to) ?? null });
  }
  return changes;
}

/** Puts names to ids in a row's changes (vehicle plates, driver names, project names). */
async function nameIds(changes) {
  const wanted = new Map(); // model -> Set(id)
  for (const ch of changes) {
    const spec = ID_FIELDS[ch.field];
    if (!spec) continue;
    for (const v of [ch.from, ch.to].flat()) {
      if (oid(v)) {
        if (!wanted.has(spec[0])) wanted.set(spec[0], new Set());
        wanted.get(spec[0]).add(String(v));
      }
    }
  }
  if (!wanted.size) return changes;
  const names = new Map();
  for (const [name, ids] of wanted) {
    const select = Object.values(ID_FIELDS).find((s) => s[0] === name)[1];
    const docs = await model(name).find({ _id: { $in: [...ids] } }).select(select).lean().catch(() => []);
    for (const d of docs) {
      names.set(String(d._id), name === 'Vehicle' ? d.plateNumber : name === 'MobileDevice' ? mobileName(d) : d.name);
    }
  }
  const named = (v) => (Array.isArray(v) ? v.map(named) : oid(v) && names.has(String(v)) ? names.get(String(v)) : v);
  return changes.map((ch) => (ID_FIELDS[ch.field] ? { ...ch, from: named(ch.from), to: named(ch.to) } : ch));
}

/* ---------------------------------------------------------------- the middleware ------------- */

const VERB = { POST: 'Did', PUT: 'Changed', PATCH: 'Changed', DELETE: 'Deleted' };

async function write(req, res, hit, before, resBody) {
  const status = res.statusCode;
  const ok = status < 400;
  const loginUser = hit?.rule.action === 'auth.login' && ok ? resBody?.user : null;
  const actor = req.user || loginUser || null;

  // Drivers are not logged here (see the top of the file).
  if (actor && actor.role === 'user') return;
  if (!actor) {
    // Only a failed panel sign-in is worth a row with nobody behind it: a mistyped password on a
    // driver's phone is not. Unknown emails are kept (someone guessing at accounts).
    if (hit?.rule.action !== 'auth.login') return;
    const email = String(req.body?.email || '').toLowerCase().trim();
    if (!email) return;
    const known = await model('User').findOne({ email }).select('role').lean().catch(() => null);
    if (known && known.role === 'user') return;
  }

  const c = { req, res: resBody, params: hit?.params || {}, before: before || {}, ok };
  let described = {};
  if (hit) {
    try {
      described = hit.rule.describe(c) || {};
    } catch {
      described = {};
    }
  }
  const pathOnly = req.originalUrl.split('?')[0];
  const summary = described.summary || `${VERB[req.method] || req.method} ${pathOnly}`;

  let changes;
  if (hit?.rule.diff && ok) {
    const after = resBody && typeof resBody === 'object'
      ? Object.values(resBody).find((v) => v && typeof v === 'object' && !Array.isArray(v) && v._id) || null
      : null;
    changes = await nameIds(diffOf(before.doc, after, req.body));
  }

  const extra = req.audit || {};
  const target = described.target || extra.target || null;
  const projectIds = (actor && actor.projectIds) || [];

  await AuditLog.create({
    at: new Date(),
    actorId: actor ? actor._id : null,
    actorName: actor ? actor.name : null,
    actorEmail: actor ? actor.email : String(req.body?.email || '').slice(0, 200) || null,
    actorRole: actor ? actor.role : null,
    actorProjectIds: projectIds.length ? projectIds.map((id) => (id && id._id) || id) : undefined,
    action: extra.action || hit?.rule.action || 'other',
    category: extra.category || described.category || hit?.rule.category || 'Other',
    summary: (extra.summary || summary).slice(0, 500),
    target: target
      ? { kind: target.kind || null, id: target.id ? String(target.id) : null, name: target.name || null }
      : undefined,
    changes: changes && changes.length ? changes : extra.changes,
    details: clean(extra.details || (req.method === 'GET' ? req.query : req.body)) || undefined,
    method: req.method,
    path: pathOnly.slice(0, 300),
    status,
    ok,
    error: ok ? null : String((resBody && (resBody.error || resBody.message)) || '').slice(0, 300) || null,
    ip: String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim() || null,
  });
}

function auditTrail(req, res, next) {
  const path = req.originalUrl.split('?')[0];
  if (!path.startsWith('/api/')) return next();
  if (IGNORED.some((re) => re.test(path))) return next();
  const hit = match(req.method, path);
  // Every change is logged; a read only when a rule asks for it (downloads).
  if (!MUTATING.has(req.method) && !hit) return next();

  let resBody = null;
  const json = res.json.bind(res);
  res.json = (body) => {
    resBody = body;
    return json(body);
  };

  const ready = hit && hit.rule.before
    ? hit.rule.before({ req, params: hit.params }).catch(() => ({}))
    : Promise.resolve({});

  ready.then((before) => {
    res.once('finish', () => {
      write(req, res, hit, before, resBody).catch((err) => {
        // eslint-disable-next-line no-console
        console.error('[audit] could not write a log row:', err.message);
      });
    });
    next();
  });
}

/**
 * For a controller: add what only it knows to this request's log row. `summary` replaces the
 * rule's sentence; `details` replaces the request copy; `target`, `changes` likewise.
 */
function noteAudit(req, info) {
  req.audit = { ...(req.audit || {}), ...info };
}

const list = (names) => {
  const u = [...new Set(names.filter(Boolean))];
  if (u.length <= 3) return u.join(', ');
  return `${u.slice(0, 3).join(', ')} and ${u.length - 3} more`;
};

/**
 * The sentence for an area assignment save: added and released are [{ area, driver }] (names).
 * "Reassigned area Kew (KEW01) from Dan to Sam", "Assigned 6 areas to Sam", "Took 2 areas off Dan".
 */
function describeAssignment({ added = [], released = [], skipped = 0 }) {
  const areas = [...new Set([...added, ...released].map((r) => r.area))];
  const where = areas.length === 1 ? `area ${areas[0]}` : `${areas.length} areas`;
  let summary;
  if (added.length && released.length) {
    summary = `Reassigned ${where} from ${list(released.map((r) => r.driver))} to ${list(added.map((r) => r.driver))}`;
  } else if (added.length) {
    summary = `Assigned ${where} to ${list(added.map((r) => r.driver))}`;
  } else if (released.length) {
    summary = `Took ${where} off ${list(released.map((r) => r.driver))}`;
  } else {
    summary = 'Saved an area assignment with no change';
  }
  if (skipped) summary += ` (left ${skipped} signed-off area${skipped === 1 ? '' : 's'} as they were)`;
  return {
    summary,
    details: { assigned: added.slice(0, 200), released: released.slice(0, 200), skipped: skipped || undefined },
  };
}

module.exports = { auditTrail, noteAudit, describeAssignment, _test: { match, diffOf, clean } };

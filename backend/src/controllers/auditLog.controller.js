/**
 * The Activity Log page: GET /api/audit-logs (a page of rows, newest first) and
 * GET /api/audit-logs/export.csv (the same filter, every row, as a spreadsheet).
 *
 * Admins and superadmins see everyone's actions. A manager or team lead given the Activity Log
 * module (Users > Module Permissions) sees their own actions and those of people on their projects;
 * an admin's actions are not theirs to see.
 */
const mongoose = require('mongoose');
const AuditLog = require('../models/AuditLog');
const asyncHandler = require('../utils/asyncHandler');
const { isAdmin } = require('../utils/roles');

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const oid = (v) => (v && mongoose.isValidObjectId(String(v)) ? new mongoose.Types.ObjectId(String(v)) : null);

/** Who this viewer may see: null = everyone. */
function visibleTo(user) {
  if (isAdmin(user)) return null;
  const projects = (user.projectIds || []).map((id) => (id && id._id) || id);
  return {
    $or: [
      { actorId: user._id },
      ...(projects.length
        ? [{ actorProjectIds: { $in: projects }, actorRole: { $nin: ['admin', 'superadmin'] } }]
        : []),
    ],
  };
}

function filterFrom(req) {
  const qy = req.query || {};
  const and = [];
  const scope = visibleTo(req.user);
  if (scope) and.push(scope);

  const at = {};
  const from = qy.from ? new Date(qy.from) : null;
  const to = qy.to ? new Date(qy.to) : null;
  if (from && !Number.isNaN(from.getTime())) at.$gte = from;
  if (to && !Number.isNaN(to.getTime())) at.$lt = to;
  if (Object.keys(at).length) and.push({ at });

  const actor = oid(qy.actorId);
  if (actor) and.push({ actorId: actor });
  if (qy.category) and.push({ category: String(qy.category) });
  if (qy.result === 'failed') and.push({ ok: false });
  if (qy.result === 'ok') and.push({ ok: true });
  if (qy.q && String(qy.q).trim()) {
    const re = new RegExp(escapeRe(String(qy.q).trim().slice(0, 100)), 'i');
    and.push({ $or: [{ summary: re }, { actorName: re }, { actorEmail: re }, { 'target.name': re }, { path: re }] });
  }
  return and.length ? { $and: and } : {};
}

exports.list = asyncHandler(async (req, res) => {
  const filter = filterFrom(req);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

  // The filter lists (people, categories) come from what this viewer may see, not from the filter,
  // so choosing one person does not empty the list of the others.
  const scope = visibleTo(req.user) || {};
  const [rows, total, actors, categories] = await Promise.all([
    AuditLog.find(filter).sort({ at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    AuditLog.countDocuments(filter),
    AuditLog.aggregate([
      { $match: { ...scope, actorId: { $ne: null } } },
      { $sort: { at: -1 } },
      { $group: { _id: '$actorId', name: { $first: '$actorName' }, email: { $first: '$actorEmail' }, role: { $first: '$actorRole' } } },
      { $sort: { name: 1 } },
    ]),
    AuditLog.distinct('category', scope),
  ]);

  res.json({
    rows,
    total,
    page,
    pageSize: limit,
    actors: actors.map((a) => ({ id: a._id, name: a.name, email: a.email, role: a.role })),
    categories: categories.sort(),
  });
});

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  // A leading = + - @ would run as a formula in Excel.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const changeText = (changes) => (changes || [])
  .map((ch) => `${ch.field}: ${JSON.stringify(ch.from ?? null)} -> ${JSON.stringify(ch.to ?? null)}`)
  .join('; ');

exports.exportCsv = asyncHandler(async (req, res) => {
  const filter = filterFrom(req);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="activity-log-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.write('﻿'); // Excel reads UTF-8 names correctly with this
  res.write(['Date and time (UTC)', 'Who', 'Email', 'Role', 'Category', 'What', 'Target', 'Changes', 'Result', 'Error', 'IP'].join(',') + '\n');
  const cursor = AuditLog.find(filter).sort({ at: -1, _id: -1 }).limit(100000).lean().cursor();
  for await (const r of cursor) {
    const line = [
      r.at ? new Date(r.at).toISOString().replace('T', ' ').slice(0, 19) : '',
      r.actorName, r.actorEmail, r.actorRole, r.category, r.summary,
      r.target ? [r.target.kind, r.target.name].filter(Boolean).join(': ') : '',
      changeText(r.changes), r.ok ? 'Done' : `Failed (${r.status})`, r.error, r.ip,
    ].map(csvCell).join(',');
    if (!res.write(line + '\n')) await new Promise((resolve) => res.once('drain', resolve));
  }
  res.end();
});

exports._test = { visibleTo };

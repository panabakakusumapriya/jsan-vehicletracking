const mongoose = require('mongoose');

/**
 * The activity log: one row for every change someone made from the panel (and every panel sign-in
 * and export), who made it, when, and what it was. Written by middleware/auditTrail.js, read by the
 * panel's Activity Log page (GET /api/audit-logs).
 *
 * Rows are never edited or removed by the app. The actor's name, email and role are copied in, so a
 * row still reads correctly after that person is renamed or deactivated; the same for the target.
 */
const auditLogSchema = new mongoose.Schema(
  {
    at: { type: Date, required: true, default: Date.now },

    // Who. Null on a failed sign-in (nobody is known yet); actorEmail then holds what was typed.
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    actorName: { type: String, default: null },
    actorEmail: { type: String, default: null },
    actorRole: { type: String, default: null },
    // The actor's projects at the time, so a manager given this module sees their own projects' people.
    actorProjectIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },

    // What. `action` is a stable key (driver.create, area.assign...); `category` groups it for the
    // filter; `summary` is the sentence the page shows.
    action: { type: String, required: true },
    category: { type: String, required: true },
    summary: { type: String, required: true },

    // What it was done to, as it was called then.
    target: {
      kind: { type: String, default: null },
      id: { type: String, default: null },
      name: { type: String, default: null },
    },
    // An edit: each field that changed, before and after (passwords never; only that one was set).
    changes: {
      type: [{ _id: false, field: String, from: mongoose.Schema.Types.Mixed, to: mongoose.Schema.Types.Mixed }],
      default: undefined,
    },
    // Anything else worth keeping (the request, with secrets removed and long values cut).
    details: { type: mongoose.Schema.Types.Mixed, default: undefined },

    // The request itself.
    method: { type: String, required: true },
    path: { type: String, required: true },
    status: { type: Number, default: null },
    ok: { type: Boolean, default: true },
    error: { type: String, default: null },
    ip: { type: String, default: null },
  },
  { versionKey: false }
);

auditLogSchema.index({ at: -1 });
auditLogSchema.index({ actorId: 1, at: -1 });
auditLogSchema.index({ category: 1, at: -1 });
auditLogSchema.index({ actorProjectIds: 1, at: -1 });
auditLogSchema.index({ 'target.id': 1, at: -1 });

module.exports = mongoose.model('AuditLog', auditLogSchema);

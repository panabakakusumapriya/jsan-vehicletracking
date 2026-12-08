/**
 * The admin tier. 'superadmin' is an admin who may also create and manage other admins; in every
 * other respect the two are the same, so a permission check that says "admin" means both.
 *
 * Use isAdmin() rather than comparing role strings: the one comparison that must NOT treat them
 * alike — who may create or change an admin account — is in user.controller.js, and is explicit.
 */
const ADMIN_ROLES = ['superadmin', 'admin'];

const isAdmin = (user) => Boolean(user && ADMIN_ROLES.includes(user.role));
const isSuperadmin = (user) => Boolean(user && user.role === 'superadmin');

/**
 * Admins see every module, except the ones listed here when their own account stores 'hidden' for
 * it (tabPermissions.<key> = 'hidden', set on the account in the database). Kept to a short list on
 * purpose: hiding Users or Projects from an admin could lock the admin tier out of its own tools.
 */
const ADMIN_HIDEABLE_TABS = ['activity_log'];
function adminHidesTab(user, tab) {
  if (!isAdmin(user) || !ADMIN_HIDEABLE_TABS.includes(tab)) return false;
  const stored = user.tabPermissions instanceof Map ? user.tabPermissions.get(tab) : (user.tabPermissions || {})[tab];
  return stored === 'hidden';
}

module.exports = { ADMIN_ROLES, isAdmin, isSuperadmin, ADMIN_HIDEABLE_TABS, adminHidesTab };

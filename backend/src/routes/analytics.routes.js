const router = require('express').Router();
const ctrl = require('../controllers/analytics.controller');
const { authenticate } = require('../middleware/auth');
const { isAdmin } = require('../utils/roles');

/**
 * Who may open the dashboard: admins and superadmins always; a manager or team lead only when an
 * admin has given them the Dashboard module (Users > Module Permissions, Edit or View). Granted,
 * they see their own projects only (see overview). Drivers never.
 */
function dashboardAccess(req, res, next) {
  if (isAdmin(req.user)) return next();
  const perms = req.user.tabPermissions instanceof Map
    ? Object.fromEntries(req.user.tabPermissions)
    : (req.user.tabPermissions || {});
  const granted = perms.dashboard === 'edit' || perms.dashboard === 'view';
  if ((req.user.role === 'manager' || req.user.role === 'team_lead') && granted) return next();
  return res.status(403).json({ error: 'The dashboard is not part of your access. Ask an admin to give you the Dashboard module.' });
}

router.get('/overview', authenticate, dashboardAccess, ctrl.overview);

module.exports = router;

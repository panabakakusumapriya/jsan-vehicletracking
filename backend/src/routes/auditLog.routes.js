const router = require('express').Router();
const ctrl = require('../controllers/auditLog.controller');
const { authenticate } = require('../middleware/auth');
const { isAdmin, adminHidesTab } = require('../utils/roles');

/**
 * Who may open the Activity Log: admins and superadmins, unless their own account has the module
 * hidden; a manager or team lead only when an admin has given them the Activity Log module (Edit or
 * View). Drivers never.
 */
function logAccess(req, res, next) {
  if (isAdmin(req.user)) {
    if (adminHidesTab(req.user, 'activity_log')) return res.status(403).json({ error: 'The activity log is not part of your access.' });
    return next();
  }
  const perms = req.user.tabPermissions instanceof Map
    ? Object.fromEntries(req.user.tabPermissions)
    : (req.user.tabPermissions || {});
  const granted = perms.activity_log === 'edit' || perms.activity_log === 'view';
  if ((req.user.role === 'manager' || req.user.role === 'team_lead') && granted) return next();
  return res.status(403).json({ error: 'The activity log is not part of your access. Ask an admin to give you the Activity Log module.' });
}

router.use(authenticate, logAccess);
router.get('/', ctrl.list);
router.get('/export.csv', ctrl.exportCsv);

module.exports = router;

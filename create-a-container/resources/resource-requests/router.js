/**
 * /api/v1/resource-requests — container resource requests.
 *
 * GET  /                                     own requests (admins: all)
 * GET  /count                                pending-request count (badge)
 * GET  /effective/:siteId/:hostname/:username defaults + latest approvals
 * POST /                                     request a resource value
 * PUT  /:id/approve                          admin approves a pending request
 * PUT  /:id/deny                             admin denies a pending request
 */

const express = require('express');
const { apiAuth, apiAdmin } = require('../../middlewares/api');
const { validate } = require('../../middlewares/validate');
const { createRequest, reviewRequest, listQuery, idParam, effectiveParams } = require('./validator');
const ctrl = require('./controller');

const router = express.Router();
router.use(apiAuth);

router.get('/', validate({ query: listQuery }), ctrl.list);
router.get('/count', ctrl.count);
router.get('/effective/:siteId/:hostname/:username', validate({ params: effectiveParams }), ctrl.effective);
router.post('/', validate(createRequest), ctrl.create);
router.put('/:id/approve', apiAdmin, validate({ params: idParam, body: reviewRequest }), ctrl.approve);
router.put('/:id/deny', apiAdmin, validate({ params: idParam, body: reviewRequest }), ctrl.deny);

module.exports = router;

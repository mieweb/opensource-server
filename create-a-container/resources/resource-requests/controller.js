const svc = require('./service');
const { serializeResourceRequest } = require('./serializer');
const { asyncHandler, ok, created } = require('../../middlewares/api');

const actorOf = (req) => ({ username: req.session.user, isAdmin: !!req.session.isAdmin });

const list = asyncHandler(async (req, res) => {
  const rows = await svc.list(actorOf(req), req.validated.query);
  return ok(res, rows.map(serializeResourceRequest));
});

const count = asyncHandler(async (_req, res) => {
  return ok(res, { count: await svc.countPending() });
});

const effective = asyncHandler(async (req, res) => {
  return ok(res, await svc.getEffectiveResourcesFor(actorOf(req), req.validated.params));
});

const create = asyncHandler(async (req, res) => {
  const request = await svc.create(actorOf(req), req.validated.body);
  return created(res, serializeResourceRequest(request));
});

const approve = asyncHandler(async (req, res) => {
  const request = await svc.approve(actorOf(req), req.validated.params.id, req.validated.body);
  return ok(res, serializeResourceRequest(request));
});

const deny = asyncHandler(async (req, res) => {
  const request = await svc.deny(actorOf(req), req.validated.params.id, req.validated.body);
  return ok(res, serializeResourceRequest(request));
});

module.exports = { list, count, effective, create, approve, deny };

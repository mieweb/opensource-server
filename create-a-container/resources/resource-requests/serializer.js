/** ResourceRequest row -> API JSON. `site` is included when it was loaded. */
function serializeResourceRequest(r) {
  const out = {
    id: r.id,
    siteId: r.siteId,
    hostname: r.hostname,
    username: r.username,
    resourceType: r.resourceType,
    value: r.value,
    status: r.status,
    comment: r.comment ?? null,
    adminComment: r.adminComment ?? null,
    reviewedBy: r.reviewedBy ?? null,
    reviewedAt: r.reviewedAt ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
  if (r.site) out.site = { id: r.site.id, name: r.site.name };
  return out;
}

module.exports = { serializeResourceRequest };

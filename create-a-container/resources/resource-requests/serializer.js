/** ResourceRequest row -> API JSON. `site` / `mailAccount` are included when
 *  loaded; email account requests set mailAccountId instead of site/hostname. */
function serializeResourceRequest(r) {
  const out = {
    id: r.id,
    siteId: r.siteId,
    hostname: r.hostname,
    mailAccountId: r.mailAccountId ?? null,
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
  if (r.mailAccount) {
    out.mailAccount = {
      id: r.mailAccount.id,
      localPart: r.mailAccount.localPart,
      domain: r.mailAccount.domain ? { name: r.mailAccount.domain.name } : null,
    };
  }
  return out;
}

module.exports = { serializeResourceRequest };

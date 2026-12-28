const { Op } = require('sequelize');
const { ResourceRequest, Container, Site, Job, MailAccount, ExternalDomain } = require('../../models');

async function findAll({ username, statuses, siteId } = {}) {
  const where = {};
  if (username) where.username = username;
  if (statuses) where.status = { [Op.in]: statuses };
  if (siteId) where.siteId = siteId;
  return ResourceRequest.findAll({
    where,
    order: [['createdAt', 'DESC']],
    include: [
      { association: 'site', attributes: ['id', 'name'] },
      // Email account requests: just enough to show the address (history
      // keeps deleted accounts).
      {
        model: MailAccount,
        as: 'mailAccount',
        attributes: ['id', 'localPart'],
        paranoid: false,
        include: [{ model: ExternalDomain, as: 'domain', attributes: ['name'] }],
      },
    ],
  });
}

async function countPending() {
  return ResourceRequest.count({ where: { status: 'pending' } });
}

async function findById(id) {
  return ResourceRequest.findByPk(id);
}

async function create(fields) {
  return ResourceRequest.create(fields);
}

async function findApprovedResources(siteId, hostname, username) {
  return ResourceRequest.getApprovedResources(siteId, hostname, username);
}

async function findSiteById(id) {
  return Site.findByPk(id);
}

// A container is provisioned once it has a hypervisor id (containerId).
async function findProvisionedContainers(siteId, hostname, username) {
  return Container.findAll({
    where: { siteId, hostname, username, containerId: { [Op.ne]: null } },
  });
}

async function createJob(fields) {
  return Job.create(fields);
}

module.exports = {
  findAll,
  countPending,
  findById,
  create,
  findApprovedResources,
  findSiteById,
  findProvisionedContainers,
  createJob,
};

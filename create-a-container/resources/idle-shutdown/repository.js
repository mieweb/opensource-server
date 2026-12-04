const { Op } = require('sequelize');
const { Container, Node, Service, Job, Setting } = require('../../models');
const { computeContainerStatuses } = require('../../utils/container-status');

/** Containers that exist on a hypervisor, with what the idle rule needs. */
async function findProvisionedContainers() {
  return Container.findAll({
    where: { containerId: { [Op.ne]: null } },
    include: [
      { model: Node, as: 'node' },
      { model: Service, as: 'services', attributes: ['id', 'containerId', 'lastAccessedAt'] },
      { association: 'creationJob' },
    ],
    order: [['id', 'ASC']],
  });
}

/** Live status per container id (one hypervisor snapshot per node). */
async function findLiveStatuses(containers) {
  return computeContainerStatuses(containers, Job);
}

async function isIdleShutdownEnabled() {
  return Setting.isIdleShutdownEnabled();
}

async function findActiveJobByCommandPrefix(prefix) {
  return Job.findOne({
    where: {
      command: { [Op.like]: `${prefix}%` },
      status: { [Op.in]: ['pending', 'running'] },
    },
  });
}

async function createJob(fields) {
  return Job.create(fields);
}

module.exports = {
  findProvisionedContainers,
  findLiveStatuses,
  isIdleShutdownEnabled,
  findActiveJobByCommandPrefix,
  createJob,
};

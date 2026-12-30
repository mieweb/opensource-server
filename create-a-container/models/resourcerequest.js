'use strict';

const { Model } = require('sequelize');

/**
 * Default resource values for containers, keyed by resource type. Per-type
 * approval and apply rules live in resources/resource-requests/service.js.
 */
const RESOURCE_DEFAULTS = {
  memory: 8192,   // MB
  swap: 0,        // MB
  cpus: 4,
  rootfs: 50,     // GB
  idleTime: 72,   // hours without proxied access before an idle stop; 0 = never
};

const VALID_RESOURCE_TYPES = Object.keys(RESOURCE_DEFAULTS);

// Email account requests target a MailAccount (mailAccountId) instead of a
// container (siteId + hostname); approval writes the value to the account.
// mail_unsubscribe stores unsubscribe headers as 1 (on) / 0 (off);
// mail_hourly/mail_daily store "unlimited" as 0 (limits are otherwise >= 1).
const MAIL_RESOURCE_TYPES = ['mail_hourly', 'mail_daily', 'mail_unsubscribe'];

module.exports = (sequelize, DataTypes) => {
  class ResourceRequest extends Model {
    static associate(models) {
      ResourceRequest.belongsTo(models.Site, { foreignKey: 'siteId', as: 'site' });
      ResourceRequest.belongsTo(models.MailAccount, {
        foreignKey: 'mailAccountId',
        as: 'mailAccount',
        onDelete: 'CASCADE',
      });
    }

    /**
     * Get the effective approved resources for a given container identity.
     * Returns the most recently approved request per resource type.
     * @param {number} siteId
     * @param {string} hostname
     * @param {string} username
     * @returns {Promise<object>} e.g. { memory: 8192, cpus: 4 }
     */
    static async getApprovedResources(siteId, hostname, username) {
      const rows = await ResourceRequest.findAll({
        where: { siteId, hostname, username, status: 'approved' },
        order: [['reviewedAt', 'DESC']],
      });
      const resources = {};
      for (const row of rows) {
        // Only keep the most recent approval per type
        // Key presence, not truthiness: an approved value of 0 (e.g. swap) is valid.
        if (!Object.prototype.hasOwnProperty.call(resources, row.resourceType)) {
          resources[row.resourceType] = row.value;
        }
      }
      return resources;
    }
  }

  ResourceRequest.init(
    {
      siteId: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      hostname: {
        type: DataTypes.STRING(255),
        allowNull: true,
        validate: {
          notEmpty: true,
        },
      },
      mailAccountId: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      username: {
        type: DataTypes.STRING(255),
        allowNull: false,
        validate: {
          notEmpty: true,
        },
      },
      resourceType: {
        type: DataTypes.STRING(20),
        allowNull: false,
        validate: {
          isIn: [[...VALID_RESOURCE_TYPES, ...MAIL_RESOURCE_TYPES]],
        },
      },
      value: {
        type: DataTypes.INTEGER,
        allowNull: false,
        validate: {
          min: 0,
        },
      },
      status: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'pending',
        validate: {
          isIn: [['pending', 'approved', 'denied']],
        },
      },
      comment: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      adminComment: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      reviewedBy: {
        type: DataTypes.STRING(255),
        allowNull: true,
      },
      reviewedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
    },
    {
      sequelize,
      modelName: 'ResourceRequest',
      tableName: 'ResourceRequests',
      timestamps: true,
      validate: {
        // Exactly one target, matched to the type: container requests need
        // siteId + hostname, email requests need mailAccountId.
        oneTarget() {
          const mail = MAIL_RESOURCE_TYPES.includes(this.resourceType);
          const container = this.siteId != null && this.hostname != null;
          if (mail ? (!this.mailAccountId || container) : (!container || this.mailAccountId)) {
            throw new Error('Container requests need siteId + hostname; email requests need mailAccountId');
          }
        },
      },
    },
  );

  ResourceRequest.RESOURCE_DEFAULTS = RESOURCE_DEFAULTS;
  ResourceRequest.VALID_RESOURCE_TYPES = VALID_RESOURCE_TYPES;
  ResourceRequest.MAIL_RESOURCE_TYPES = MAIL_RESOURCE_TYPES;

  return ResourceRequest;
};

"use strict";
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class HTTPService extends Model {
    static associate(models) {
      HTTPService.belongsTo(models.Service, { foreignKey: 'serviceId', as: 'service' });
      HTTPService.belongsTo(models.ExternalDomain, { foreignKey: 'externalDomainId', as: 'externalDomain' });
    }

    // The agent renders these paths as literal nginx locations. Reject
    // ambiguous input instead of normalizing it into a different public path.
    static authExceptionsError(rules, authRequired) {
      if (!Array.isArray(rules) || rules.length > 32) {
        return 'Authentication exceptions must be a list of at most 32 paths.';
      }
      if (rules.length && !authRequired) return 'Enable authentication before adding exceptions.';
      if (new Set(rules).size !== rules.length) return 'Each authentication exception must be unique.';
      for (const [index, rule] of rules.entries()) {
        const label = `Authentication exception ${index + 1}`;
        if (typeof rule !== 'string' || rule.length > 256 || !rule.startsWith('/')) {
          return `${label} must be an absolute path of at most 256 characters.`;
        }
        if (rule === '/*') return `${label} cannot cover the whole site.`;
        const path = rule.endsWith('/*') ? rule.slice(0, -1) : rule;
        if (/[^A-Za-z0-9._~/-]/.test(path) || path.includes('//') || path.split('/').some((s) => s === '.' || s === '..')) {
          return `${label} must be a literal path such as /health or a prefix such as /webhooks/*.`;
        }
        if (/^\/(oauth2|_osaas_accounting)(\/|$)/.test(path)) {
          return `${label} uses a path reserved by the proxy.`;
        }
      }
      return null;
    }
  }

  HTTPService.init({
    serviceId: {
      type: DataTypes.INTEGER,
      allowNull: false,
      unique: true,
      references: {
        model: 'Services',
        key: 'id'
      },
      onDelete: 'CASCADE'
    },
    externalHostname: {
      type: DataTypes.STRING(255),
      allowNull: false,
      validate: {
        is: {
          args: /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/,
          msg: 'Hostname must be 1–63 characters, only lowercase letters, digits, and hyphens, and must start and end with a letter or digit'
        }
      }
    },
    externalDomainId: {
      type: DataTypes.INTEGER,
      allowNull: false,
      references: {
        model: 'ExternalDomains',
        key: 'id'
      }
    },
    backendProtocol: {
      type: DataTypes.ENUM('http', 'https'),
      allowNull: false,
      defaultValue: 'http'
    },
    authRequired: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false
    },
    authExceptions: {
      type: DataTypes.JSON,
      allowNull: false,
      defaultValue: [],
      validate: {
        validPaths(rules) {
          const error = HTTPService.authExceptionsError(rules, this.authRequired);
          if (error) throw new Error(error);
        }
      }
    }
  }, {
    sequelize,
    modelName: 'HTTPService',
    indexes: [
      {
        name: 'http_services_unique_hostname_domain',
        unique: true,
        fields: ['externalHostname', 'externalDomainId']
      }
    ]
  });

  return HTTPService;
};

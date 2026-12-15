"use strict";
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class TransportService extends Model {
    static associate(models) {
      TransportService.belongsTo(models.Service, { foreignKey: 'serviceId', as: 'service' });
      TransportService.belongsTo(models.Site, { foreignKey: 'siteId', as: 'site' });
    }

    // Find the next available external port for the given protocol in the specified range,
    // scoped to a specific site. Each site has its own proxy and external IP, so the same
    // port may be in use on different sites.
    static async nextAvailablePortInRange(protocol, minPort, maxPort, siteId, transaction = null) {
      if (!Number.isInteger(siteId)) {
        throw new TypeError(`nextAvailablePortInRange requires an integer siteId (got ${siteId})`);
      }
      const queryOptions = {
        where: {
          protocol: protocol,
          siteId: siteId,
          externalPort: {
            [sequelize.Sequelize.Op.between]: [minPort, maxPort]
          }
        },
        attributes: ['externalPort'],
        order: [['externalPort', 'ASC']]
      };

      if (transaction) {
        queryOptions.transaction = transaction;
        queryOptions.lock = sequelize.Sequelize.Transaction.LOCK.UPDATE;
      }
      
      const usedServices = await TransportService.findAll(queryOptions);

      const usedPorts = new Set(usedServices.map(s => s.externalPort));

      for (let port = minPort; port <= maxPort; port++) {
        if (!usedPorts.has(port)) {
          return port;
        }
      }

      throw new Error(`No available ports in range ${minPort}-${maxPort} for protocol ${protocol}`);
    }
  }

  TransportService.init({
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
    // Denormalized from Service -> Container so ports can be unique per site.
    siteId: {
      type: DataTypes.INTEGER,
      allowNull: false,
      references: {
        model: 'Sites',
        key: 'id'
      },
      onUpdate: 'CASCADE',
      onDelete: 'RESTRICT'
    },
    protocol: {
      type: DataTypes.ENUM('tcp', 'udp'),
      allowNull: false,
      validate: {
        isIn: [['tcp', 'udp']]
      }
    },
    externalPort: {
      type: DataTypes.INTEGER.UNSIGNED,
      allowNull: false,
      validate: {
        min: 1,
        max: 65535
      }
    },
    tls: {
      type: DataTypes.BOOLEAN,
      allowNull: true,
      comment: 'Whether to use TLS for TCP connections'
    }
  }, {
    sequelize,
    modelName: 'TransportService',
    indexes: [
      {
        name: 'transport_services_unique_site_protocol_port',
        unique: true,
        fields: ['siteId', 'protocol', 'externalPort']
      }
    ]
  });

  return TransportService;
};

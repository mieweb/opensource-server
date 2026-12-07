'use strict';

/**
 * Scope TCP/UDP external port uniqueness to a site.
 *
 * Each site runs its own proxy on its own external IP, so the same external
 * port can be used once per site. Ports were previously unique across all
 * sites, which made new sites allocate high ports.
 *
 * siteId is denormalized onto TransportServices (from Service -> Container) so
 * the unique index can be (siteId, protocol, externalPort) and port allocation
 * can filter on it without joins. Same pattern as
 * 20260218000001-container-site-scoped-constraints.js.
 *
 * Runs in a transaction so a failure part-way leaves nothing applied and the
 * Manager can retry on its next start.
 */

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const q = (id) => queryInterface.quoteIdentifier(id);
    const dialect = queryInterface.sequelize.getDialect();

    await queryInterface.sequelize.transaction(async (transaction) => {
      // Every row should have a site: TransportServices cascade-delete with
      // their Service, and Services with their Container. Check before changing
      // anything, with a clear message rather than a bare NOT NULL violation.
      const [[{ orphans }]] = await queryInterface.sequelize.query(
        `
        SELECT COUNT(*) AS orphans
        FROM ${q('TransportServices')} ts
        LEFT JOIN ${q('Services')} s ON s.${q('id')} = ts.${q('serviceId')}
        LEFT JOIN ${q('Containers')} c ON c.${q('id')} = s.${q('containerId')}
        WHERE c.${q('siteId')} IS NULL
        `,
        { transaction },
      );
      if (Number(orphans) > 0) {
        throw new Error(
          `${orphans} TransportServices row(s) have no owning container, so their site is unknown. ` +
            'Delete or fix those rows, then rerun the migration.',
        );
      }

      // 1. Add siteId (nullable until backfilled).
      await queryInterface.addColumn(
        'TransportServices',
        'siteId',
        {
          type: Sequelize.INTEGER,
          allowNull: true,
          references: { model: 'Sites', key: 'id' },
          onUpdate: 'CASCADE',
          onDelete: 'RESTRICT',
        },
        { transaction },
      );

      // 2. Backfill from the owning container. A correlated subquery works on
      //    both Postgres and SQLite (UPDATE ... FROM ... JOIN is Postgres-only).
      await queryInterface.sequelize.query(
        `
        UPDATE ${q('TransportServices')}
        SET ${q('siteId')} = (
          SELECT c.${q('siteId')}
          FROM ${q('Services')} s
          JOIN ${q('Containers')} c ON c.${q('id')} = s.${q('containerId')}
          WHERE s.${q('id')} = ${q('TransportServices')}.${q('serviceId')}
        )
        `,
        { transaction },
      );

      // 3. Drop the global (protocol, externalPort) unique index.
      await queryInterface.removeIndex('TransportServices', 'transport_services_unique_protocol_port', {
        transaction,
      });

      // 4. Make siteId NOT NULL. Skipped on SQLite (dev only): it can't add NOT
      //    NULL without rebuilding the table, and Sequelize's rebuild drops the
      //    ON DELETE CASCADE from serviceId. The model's allowNull: false still
      //    applies there.
      if (dialect !== 'sqlite') {
        await queryInterface.changeColumn(
          'TransportServices',
          'siteId',
          { type: Sequelize.INTEGER, allowNull: false },
          { transaction },
        );

        // Remove duplicate FK constraints (Sequelize changeColumn bug, see
        // 20260218000001-container-site-scoped-constraints.js).
        const fks = await queryInterface.getForeignKeyReferencesForTable('TransportServices', { transaction });
        const seen = new Set();
        for (const fk of fks) {
          const key = `${fk.columnName}->${fk.referencedTableName}.${fk.referencedColumnName}`;
          if (seen.has(key) && fk.constraintName) {
            await queryInterface.removeConstraint('TransportServices', fk.constraintName, { transaction });
          }
          seen.add(key);
        }
      }

      // 5. Add the site-scoped unique index.
      await queryInterface.addIndex('TransportServices', ['siteId', 'protocol', 'externalPort'], {
        unique: true,
        name: 'transport_services_unique_site_protocol_port',
        transaction,
      });
    });
  },

  async down(queryInterface) {
    const q = (id) => queryInterface.quoteIdentifier(id);
    const dialect = queryInterface.sequelize.getDialect();

    await queryInterface.sequelize.transaction(async (transaction) => {
      // The global index can't be restored once two sites share a port. Check
      // first so the rollback fails before changing anything.
      const [dupes] = await queryInterface.sequelize.query(
        `
        SELECT ${q('protocol')}, ${q('externalPort')}, COUNT(*) AS n
        FROM ${q('TransportServices')}
        GROUP BY ${q('protocol')}, ${q('externalPort')}
        HAVING COUNT(*) > 1
        `,
        { transaction },
      );
      if (dupes.length > 0) {
        const list = dupes.map((d) => `${d.protocol}/${d.externalPort}`).join(', ');
        throw new Error(
          `Cannot restore the global (protocol, externalPort) unique index: ports are shared across sites (${list}). ` +
            'Reassign those services to unique ports before rolling back.',
        );
      }

      await queryInterface.removeIndex('TransportServices', 'transport_services_unique_site_protocol_port', {
        transaction,
      });
      if (dialect === 'sqlite') {
        // Native DROP COLUMN (SQLite >= 3.35) instead of Sequelize's table
        // rebuild, which would drop the ON DELETE CASCADE from serviceId.
        await queryInterface.sequelize.query(
          `ALTER TABLE ${q('TransportServices')} DROP COLUMN ${q('siteId')}`,
          { transaction },
        );
      } else {
        await queryInterface.removeColumn('TransportServices', 'siteId', { transaction });
      }
      await queryInterface.addIndex('TransportServices', ['protocol', 'externalPort'], {
        unique: true,
        name: 'transport_services_unique_protocol_port',
        transaction,
      });
    });
  },
};

'use strict';

/**
 * Idle shutdown (#527) stop/start bookkeeping on Containers.
 *   stoppedReason/stoppedAt/stoppedBy - why/when/who the manager stopped it;
 *     cleared on start. Wake-on-request only starts stoppedReason = 'idle'.
 *   startedAt - last manager start; counts as activity for the idle rule.
 */

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.addColumn('Containers', 'stoppedReason', {
        type: Sequelize.STRING(20),
        allowNull: true,
      }, { transaction });
      await queryInterface.addColumn('Containers', 'stoppedAt', {
        type: Sequelize.DATE,
        allowNull: true,
      }, { transaction });
      await queryInterface.addColumn('Containers', 'stoppedBy', {
        type: Sequelize.STRING(255),
        allowNull: true,
      }, { transaction });
      await queryInterface.addColumn('Containers', 'startedAt', {
        type: Sequelize.DATE,
        allowNull: true,
      }, { transaction });
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const column of ['startedAt', 'stoppedBy', 'stoppedAt', 'stoppedReason']) {
        await queryInterface.removeColumn('Containers', column, { transaction });
      }
    });
  },
};

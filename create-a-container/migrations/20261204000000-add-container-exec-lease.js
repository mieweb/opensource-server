'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    // Guest exec claims a container by setting this to a near-future time
    // (Container#claimExecLease), so one command runs per container across
    // every Manager process. It expires on its own if a process dies.
    await queryInterface.addColumn('Containers', 'execLeaseUntil', {
      type: Sequelize.DATE,
      allowNull: true,
      defaultValue: null,
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('Containers', 'execLeaseUntil');
  },
};

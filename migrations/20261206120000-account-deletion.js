'use strict';

/**
 * Self-service account deletion.
 *
 * When a customer deletes their account the users row is soft-deleted
 * (deletedAt) and stamped with when it was requested and when it becomes
 * eligible for permanent removal. Until then the account and all its activity
 * stay in the database (visible to admins only); afterwards the purge worker
 * hard-deletes the user and everything that belongs to them.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const { DataTypes } = Sequelize;
    const t = await queryInterface.sequelize.transaction();
    try {
      await queryInterface.addColumn('users', 'deletionRequestedAt', {
        type: DataTypes.DATE,
        allowNull: true
      }, { transaction: t });
      await queryInterface.addColumn('users', 'deletionReason', {
        type: DataTypes.STRING(500),
        allowNull: true
      }, { transaction: t });
      await queryInterface.addColumn('users', 'purgeAfter', {
        type: DataTypes.DATE,
        allowNull: true,
        comment: 'When the deleted account and all of its data are permanently removed'
      }, { transaction: t });
      await queryInterface.addIndex('users', ['purgeAfter'], {
        name: 'users_purge_after',
        where: { purgeAfter: { [Sequelize.Op.ne]: null } },
        transaction: t
      });
      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }

    // ALTER TYPE ... ADD VALUE cannot run inside a transaction block on older Postgres.
    await queryInterface.sequelize.query(
      "ALTER TYPE enum_notifications_type ADD VALUE IF NOT EXISTS 'ACCOUNT_DELETION_REQUESTED'"
    );
  },

  async down(queryInterface) {
    const t = await queryInterface.sequelize.transaction();
    try {
      await queryInterface.removeIndex('users', 'users_purge_after', { transaction: t });
      await queryInterface.removeColumn('users', 'purgeAfter', { transaction: t });
      await queryInterface.removeColumn('users', 'deletionReason', { transaction: t });
      await queryInterface.removeColumn('users', 'deletionRequestedAt', { transaction: t });
      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }
    // Postgres cannot drop a single enum value; ACCOUNT_DELETION_REQUESTED is left in place.
  }
};

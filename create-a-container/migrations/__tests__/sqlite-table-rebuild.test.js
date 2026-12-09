/**
 * Guards for patches/sequelize+6.37.8.patch. Sequelize v6 implements SQLite
 * changeColumn/removeColumn by rebuilding the table from describeTable(), and
 * describeTable() loses information the rebuild needs:
 *
 *  - a composite unique index made each of its columns unique on its own
 *    (sequelize/sequelize#12992, fix #17583, not released);
 *  - foreign keys came back without their ON DELETE / ON UPDATE actions, so
 *    every rebuild reset them to NO ACTION (sequelize/sequelize#12741, fixed
 *    in v7 by #14070, never released for v6).
 *
 * Migrations run these rebuilds against dev SQLite databases. If a Sequelize
 * upgrade drops the patch, these tests fail instead of dev schemas drifting
 * silently from Postgres.
 */

const { sequelize } = require('../../tests/helpers/db');

const qi = sequelize.getQueryInterface();
const { DataTypes } = require('sequelize');

async function fkActions(table) {
  const rows = await sequelize.query(`PRAGMA foreign_key_list(\`${table}\`)`, { type: 'SELECT' });
  return Object.fromEntries(rows.map((r) => [r.from, `${r.on_delete}/${r.on_update}`]));
}

describe('sqlite table rebuilds (sequelize patch)', () => {
  beforeEach(async () => {
    await qi.dropAllTables();
    await qi.createTable('PatchParents', { id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true } });
    await qi.createTable('PatchChildren', {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      cascadeId: {
        type: DataTypes.INTEGER,
        references: { model: 'PatchParents', key: 'id' },
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE',
      },
      restrictId: {
        type: DataTypes.INTEGER,
        references: { model: 'PatchParents', key: 'id' },
        onDelete: 'RESTRICT',
      },
      plainId: { type: DataTypes.INTEGER, references: { model: 'PatchParents', key: 'id' } },
      a: DataTypes.INTEGER,
      b: DataTypes.INTEGER,
      note: DataTypes.STRING,
    });
    await qi.addIndex('PatchChildren', ['a', 'b'], { unique: true, name: 'patch_children_a_b' });
  });

  afterAll(async () => {
    await qi.dropAllTables();
    await sequelize.close();
  });

  const expected = {
    cascadeId: 'CASCADE/CASCADE',
    restrictId: 'RESTRICT/NO ACTION',
    plainId: 'NO ACTION/NO ACTION',
  };

  test('describeTable reports foreign key actions', async () => {
    const desc = await qi.describeTable('PatchChildren');
    expect(desc.cascadeId).toMatchObject({ onDelete: 'CASCADE', onUpdate: 'CASCADE' });
    expect(desc.restrictId).toMatchObject({ onDelete: 'RESTRICT' });
    expect(desc.plainId.onDelete).toBeUndefined();
  });

  test('changeColumn keeps foreign key actions on the other columns', async () => {
    expect(await fkActions('PatchChildren')).toEqual(expected);
    await qi.changeColumn('PatchChildren', 'note', { type: DataTypes.STRING, allowNull: false, defaultValue: '' });
    expect(await fkActions('PatchChildren')).toEqual(expected);
  });

  test('removeColumn keeps foreign key actions on the other columns', async () => {
    await qi.removeColumn('PatchChildren', 'note');
    expect(await fkActions('PatchChildren')).toEqual(expected);
  });

  test('a rebuild does not make columns of a composite unique index unique on their own', async () => {
    await qi.changeColumn('PatchChildren', 'note', { type: DataTypes.STRING, allowNull: true });
    await qi.bulkInsert('PatchChildren', [
      { a: 1, b: 1 },
      { a: 1, b: 2 },
    ]);
    const [{ n }] = await sequelize.query('SELECT COUNT(*) AS n FROM `PatchChildren` WHERE a = 1', { type: 'SELECT' });
    expect(n).toBe(2);
  });
});

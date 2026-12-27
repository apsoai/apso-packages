import { DataSource, LessThan } from 'typeorm';
import { OrganizationDataKey, OrganizationIndexKey } from './organization-key.entities';
import { TypeOrmTenantKeyStore } from './typeorm-tenant-key-store';

interface Call {
  entity: unknown;
  method: string;
  args: unknown[];
}

function fakeDataSource(behavior: {
  findOne?: unknown;
  insertError?: unknown;
  insertErrors?: Map<unknown, unknown>;
} = {}) {
  const calls: Call[] = [];
  let rolledBack = false;
  let committed = false;
  const makeRepo = (entity: unknown) => ({
    async findOne(...args: unknown[]) {
      calls.push({ entity, method: 'findOne', args });
      return behavior.findOne ?? null;
    },
    async insert(...args: unknown[]) {
      calls.push({ entity, method: 'insert', args });
      const entityError = behavior.insertErrors?.get(entity);
      if (entityError) throw entityError;
      if (behavior.insertError) throw behavior.insertError;
      return { identifiers: [] };
    },
  });
  const dataSource = {
    getRepository: makeRepo,
    async transaction<T>(cb: (manager: { getRepository: typeof makeRepo }) => Promise<T>): Promise<T> {
      calls.push({ entity: null, method: 'transaction', args: [] });
      try {
        const result = await cb({ getRepository: makeRepo });
        committed = true;
        return result;
      } catch (err) {
        rolledBack = true;
        throw err;
      }
    },
  };
  return {
    calls,
    get rolledBack() {
      return rolledBack;
    },
    get committed() {
      return committed;
    },
    dataSource: dataSource as unknown as DataSource,
  };
}

describe('TypeOrmTenantKeyStore', () => {
  it('[102.11] queries the entity repositories and maps a unique violation to a conflict', async () => {
    const createdAt = new Date('2026-01-01T00:00:00Z');
    const row = { id: 'x', tenantId: 'tenantA', keyVersion: 3, wrappedKey: 'ldk1:a:b:c', createdAt };
    const { calls, dataSource } = fakeDataSource({ findOne: row });
    const store = new TypeOrmTenantKeyStore(dataSource);

    const latest = await store.findLatest('index', 'tenantA');
    expect(calls[0].entity).toBe(OrganizationIndexKey);
    expect(calls[0].args[0]).toEqual({ where: { tenantId: 'tenantA' }, order: { keyVersion: 'DESC' } });
    expect(latest).toEqual({ tenantId: 'tenantA', keyVersion: 3, wrappedKey: 'ldk1:a:b:c', createdAt });

    await store.findVersion('data', 'tenantA', 2);
    expect(calls[1].entity).toBe(OrganizationDataKey);
    expect(calls[1].args[0]).toEqual({ where: { tenantId: 'tenantA', keyVersion: 2 } });

    const empty = fakeDataSource();
    expect(await new TypeOrmTenantKeyStore(empty.dataSource).findLatest('data', 'tenantA')).toBeUndefined();
    expect(await new TypeOrmTenantKeyStore(empty.dataSource).findVersion('data', 'tenantA', 1)).toBeUndefined();

    const ok = fakeDataSource();
    const insertRow = { tenantId: 'tenantA', keyVersion: 1, wrappedKey: 'ldk1:a:b:c' };
    expect(await new TypeOrmTenantKeyStore(ok.dataSource).insert('data', insertRow)).toBe('inserted');
    expect(ok.calls[0].entity).toBe(OrganizationDataKey);
    expect(ok.calls[0].args[0]).toEqual(insertRow);

    const conflictError = Object.assign(new Error('duplicate key'), {
      driverError: { code: '23505', constraint: 'UQ_organization_data_keys_tenant_version' },
    });
    const conflict = fakeDataSource({ insertError: conflictError });
    expect(await new TypeOrmTenantKeyStore(conflict.dataSource).insert('data', insertRow)).toBe('conflict');

    const topLevel = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'UQ_organization_index_keys_tenant_version',
    });
    const conflictIndex = fakeDataSource({ insertError: topLevel });
    expect(await new TypeOrmTenantKeyStore(conflictIndex.dataSource).insert('index', insertRow)).toBe('conflict');

    const otherError = Object.assign(new Error('duplicate key'), {
      driverError: { code: '23505', constraint: 'PK_something_else' },
    });
    const other = fakeDataSource({ insertError: otherError });
    await expect(new TypeOrmTenantKeyStore(other.dataSource).insert('data', insertRow)).rejects.toBe(otherError);

    // The index constraint name does not count as a conflict on the data table.
    const wrongTable = Object.assign(new Error('duplicate key'), {
      driverError: { code: '23505', constraint: 'UQ_organization_index_keys_tenant_version' },
    });
    const crossed = fakeDataSource({ insertError: wrongTable });
    await expect(new TypeOrmTenantKeyStore(crossed.dataSource).insert('data', insertRow)).rejects.toBe(wrongTable);
  });

  it('finds the previous key version with LessThan and descending order', async () => {
    const createdAt = new Date('2026-01-01T00:00:00Z');
    const row = { id: 'p', tenantId: 'tenantA', keyVersion: 1, wrappedKey: 'ldk1:a:b:c', createdAt };
    const { calls, dataSource } = fakeDataSource({ findOne: row });
    const store = new TypeOrmTenantKeyStore(dataSource);

    const previous = await store.findPrevious('index', 'tenantA', 3);
    expect(calls[0].entity).toBe(OrganizationIndexKey);
    expect(calls[0].args[0]).toEqual({
      where: { tenantId: 'tenantA', keyVersion: LessThan(3) },
      order: { keyVersion: 'DESC' },
    });
    expect(previous).toEqual({ tenantId: 'tenantA', keyVersion: 1, wrappedKey: 'ldk1:a:b:c', createdAt });

    const empty = fakeDataSource();
    expect(await new TypeOrmTenantKeyStore(empty.dataSource).findPrevious('data', 'tenantA', 2)).toBeUndefined();
  });

  it('inserts a key pair in one transaction and maps conflicts after rollback', async () => {
    const pair = {
      data: { tenantId: 'tenantA', keyVersion: 2, wrappedKey: 'ldk1:d:e:f' },
      index: { tenantId: 'tenantA', keyVersion: 2, wrappedKey: 'ldk1:i:j:k' },
    };

    const ok = fakeDataSource();
    expect(await new TypeOrmTenantKeyStore(ok.dataSource).insertPair(pair)).toBe('inserted');
    expect(ok.committed).toBe(true);
    expect(ok.rolledBack).toBe(false);
    expect(ok.calls.map((c) => [c.method, c.entity])).toEqual([
      ['transaction', null],
      ['insert', OrganizationDataKey],
      ['insert', OrganizationIndexKey],
    ]);

    const dataConflictError = Object.assign(new Error('duplicate data key'), {
      driverError: { code: '23505', constraint: 'UQ_organization_data_keys_tenant_version' },
    });
    const dataConflict = fakeDataSource({
      insertErrors: new Map([[OrganizationDataKey, dataConflictError]]),
    });
    expect(await new TypeOrmTenantKeyStore(dataConflict.dataSource).insertPair(pair)).toBe('conflict');
    expect(dataConflict.rolledBack).toBe(true);

    const indexConflictError = Object.assign(new Error('duplicate index key'), {
      code: '23505',
      constraint: 'UQ_organization_index_keys_tenant_version',
    });
    const indexConflict = fakeDataSource({
      insertErrors: new Map([[OrganizationIndexKey, indexConflictError]]),
    });
    expect(await new TypeOrmTenantKeyStore(indexConflict.dataSource).insertPair(pair)).toBe('conflict');
    expect(indexConflict.rolledBack).toBe(true);

    const wrongConstraint = Object.assign(new Error('wrong constraint'), {
      driverError: { code: '23505', constraint: 'UQ_organization_index_keys_tenant_version' },
    });
    const crossed = fakeDataSource({
      insertErrors: new Map([[OrganizationDataKey, wrongConstraint]]),
    });
    await expect(new TypeOrmTenantKeyStore(crossed.dataSource).insertPair(pair)).rejects.toBe(wrongConstraint);
    expect(crossed.rolledBack).toBe(true);

    const dbError = new Error('connection terminated');
    const failed = fakeDataSource({
      insertErrors: new Map([[OrganizationIndexKey, dbError]]),
    });
    await expect(new TypeOrmTenantKeyStore(failed.dataSource).insertPair(pair)).rejects.toBe(dbError);
    expect(failed.rolledBack).toBe(true);
  });
});

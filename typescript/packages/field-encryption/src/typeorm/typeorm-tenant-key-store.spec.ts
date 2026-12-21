import { DataSource } from 'typeorm';
import { OrganizationDataKey, OrganizationIndexKey } from './organization-key.entities';
import { TypeOrmTenantKeyStore } from './typeorm-tenant-key-store';

interface Call {
  entity: unknown;
  method: string;
  args: unknown[];
}

function fakeDataSource(behavior: { findOne?: unknown; insertError?: unknown } = {}) {
  const calls: Call[] = [];
  const dataSource = {
    getRepository(entity: unknown) {
      return {
        async findOne(...args: unknown[]) {
          calls.push({ entity, method: 'findOne', args });
          return behavior.findOne ?? null;
        },
        async insert(...args: unknown[]) {
          calls.push({ entity, method: 'insert', args });
          if (behavior.insertError) throw behavior.insertError;
          return { identifiers: [] };
        },
      };
    },
  };
  return { calls, dataSource: dataSource as unknown as DataSource };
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
});

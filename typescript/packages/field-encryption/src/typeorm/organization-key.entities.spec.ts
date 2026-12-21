import { getMetadataArgsStorage } from 'typeorm';
import { OrganizationDataKey, OrganizationIndexKey, TENANT_KEY_ENTITIES } from './organization-key.entities';

function columnName(target: Function, propertyName: string): string {
  const column = getMetadataArgsStorage().columns.find((c) => c.target === target && c.propertyName === propertyName);
  if (!column) throw new Error(`no column ${propertyName}`);
  return column.options.name ?? column.propertyName;
}

describe('tenant key entities', () => {
  it('[102.11] defines the 2 TypeORM entities with a unique tenant id and key version', () => {
    const storage = getMetadataArgsStorage();
    const cases: Array<[Function, string, string]> = [
      [OrganizationDataKey, 'organization_data_keys', 'UQ_organization_data_keys_tenant_version'],
      [OrganizationIndexKey, 'organization_index_keys', 'UQ_organization_index_keys_tenant_version'],
    ];
    expect(TENANT_KEY_ENTITIES).toEqual([OrganizationDataKey, OrganizationIndexKey]);
    for (const [target, table, indexName] of cases) {
      expect(storage.tables.find((t) => t.target === target)?.name).toBe(table);

      const columns = storage.columns.filter((c) => c.target === target);
      expect(columns.map((c) => c.options.name ?? c.propertyName).sort()).toEqual(
        ['created_at', 'id', 'key_version', 'tenant_id', 'wrapped_key'].sort(),
      );
      const byName = (name: string) => columns.find((c) => (c.options.name ?? c.propertyName) === name)!;
      expect(byName('tenant_id').options.type).toBe('text');
      expect(byName('key_version').options.type).toBe('int');
      expect(byName('wrapped_key').options.type).toBe('text');
      expect(byName('created_at').mode).toBe('createDate');
      expect(byName('created_at').options.type).toBe('timestamptz');
      expect(storage.generations.find((g) => g.target === target && g.propertyName === 'id')?.strategy).toBe('uuid');

      const indices = storage.indices.filter((i) => i.target === target);
      expect(indices).toHaveLength(1);
      expect(indices[0].name).toBe(indexName);
      expect(indices[0].unique).toBe(true);
      const indexColumns = indices[0].columns as string[];
      expect(indexColumns.map((p) => columnName(target, p))).toEqual(['tenant_id', 'key_version']);
    }
  });
});

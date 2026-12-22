import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export const DATA_KEY_UNIQUE_INDEX = 'UQ_organization_data_keys_tenant_version';
export const INDEX_KEY_UNIQUE_INDEX = 'UQ_organization_index_keys_tenant_version';

/**
 * A wrapped data key of a tenant. The consuming service owns the migration.
 * Do not expose this table through a generated CRUD route.
 */
@Index(DATA_KEY_UNIQUE_INDEX, ['tenantId', 'keyVersion'], { unique: true })
@Entity('organization_data_keys')
export class OrganizationDataKey {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'text' })
  tenantId!: string;

  @Column({ name: 'key_version', type: 'int' })
  keyVersion!: number;

  @Column({ name: 'wrapped_key', type: 'text' })
  wrappedKey!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

/**
 * A wrapped index key of a tenant. The consuming service owns the migration.
 * Do not expose this table through a generated CRUD route.
 */
@Index(INDEX_KEY_UNIQUE_INDEX, ['tenantId', 'keyVersion'], { unique: true })
@Entity('organization_index_keys')
export class OrganizationIndexKey {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'text' })
  tenantId!: string;

  @Column({ name: 'key_version', type: 'int' })
  keyVersion!: number;

  @Column({ name: 'wrapped_key', type: 'text' })
  wrappedKey!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

/** Add these to TypeOrmModule.forFeature or to the DataSource entities. */
export const TENANT_KEY_ENTITIES = [OrganizationDataKey, OrganizationIndexKey];

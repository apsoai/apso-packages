import { DynamicModule, Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { FieldEncryptionManifest } from '../manifest';
import { createKmsProvider } from '../kms-provider-factory';
import { TenantKeyService } from '../tenant-key-service';
import { FieldEncryptionSubscriber } from '../typeorm/field-encryption.subscriber';
import { TypeOrmTenantKeyStore } from '../typeorm/typeorm-tenant-key-store';

export { FieldEncryptionSubscriber };
export type { BackfillEntityOptions, BackfillEntityResult } from '../typeorm/backfill';

export interface FieldEncryptionModuleOptions {
  manifest: FieldEncryptionManifest;
  keys?: TenantKeyService;
  dataSourceToken?: string | symbol;
}

@Module({})
export class FieldEncryptionModule {
  static forRoot(options: FieldEncryptionModuleOptions): DynamicModule {
    return {
      module: FieldEncryptionModule,
      providers: [{
        provide: FieldEncryptionSubscriber,
        inject: [options.dataSourceToken ?? DataSource],
        useFactory: (source: DataSource) => {
          const keys = options.keys ?? new TenantKeyService({
            kms: createKmsProvider(),
            store: new TypeOrmTenantKeyStore(source),
          });
          return new FieldEncryptionSubscriber(source, options.manifest, keys);
        },
      }],
      exports: [FieldEncryptionSubscriber],
    };
  }
}

import { readFileSync } from 'fs';
import { join } from 'path';
import * as api from './index';

const pkgDir = join(__dirname, '..');

function readPackage(): Record<string, any> {
  return JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
}

describe('package layout', () => {
  it('[100.15] ships the package with the domain-events layout and no runtime dependencies', () => {
    const pkg = readPackage();
    expect(pkg.name).toBe('@apso/field-encryption');
    expect(pkg.dependencies).toBeUndefined();
    expect(Object.keys(pkg.peerDependencies ?? {}).sort()).toEqual(['@aws-sdk/client-kms', '@google-cloud/kms', '@nestjs/common', 'typeorm']);
    expect(pkg.optionalDependencies).toBeUndefined();
    // Peer dependencies are allowed only when they are optional.
    for (const peer of Object.keys(pkg.peerDependencies ?? {})) {
      expect(pkg.peerDependenciesMeta?.[peer]?.optional).toBe(true);
    }
    expect(pkg.license).toBe('Apache-2.0');

    for (const name of ['encryptValue', 'decryptValue', 'isEncrypted', 'blindIndex', 'LocalDevKmsProvider', 'FieldEncryptionError']) {
      expect(typeof (api as Record<string, unknown>)[name]).toBe('function');
    }

    const root = JSON.parse(readFileSync(join(pkgDir, '..', '..', 'package.json'), 'utf8'));
    expect(root.workspaces).toContain('packages/field-encryption');
    expect(root.scripts.build).toContain('-w @apso/field-encryption');
  });

  it('[102.12] loads the package root without typeorm and documents the tables', () => {
    let loaded: Record<string, unknown> = {};
    jest.isolateModules(() => {
      jest.doMock('typeorm', () => {
        throw new Error('typeorm cannot load');
      });
      jest.doMock('@nestjs/common', () => {
        throw new Error('nestjs cannot load');
      });
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      loaded = require('./index');
    });
    jest.dontMock('typeorm');
    jest.dontMock('@nestjs/common');
    for (const name of ['TenantKeyService', 'InMemoryTenantKeyStore', 'encryptValue', 'decryptValue', 'blindIndex', 'FieldEncryptionError']) {
      expect(typeof loaded[name]).toBe('function');
    }

    const pkg = readPackage();
    expect(pkg.peerDependencies?.typeorm).toBeDefined();
    expect(pkg.peerDependenciesMeta?.typeorm?.optional).toBe(true);
    expect(pkg.exports?.['./typeorm']).toBeDefined();
    expect(JSON.stringify(pkg.exports['./typeorm'])).toContain('dist/typeorm/index.js');
    expect(JSON.stringify(pkg.exports['.'])).toContain('dist/index.js');
    expect(pkg.typesVersions?.['*']?.typeorm).toEqual(['dist/typeorm/index.d.ts']);
    expect(pkg.exports?.['./nestjs']?.default).toBe('./dist/nestjs/index.js');
    expect(pkg.typesVersions?.['*']?.nestjs).toEqual(['dist/nestjs/index.d.ts']);

    const readme = readFileSync(join(pkgDir, 'README.md'), 'utf8');
    for (const table of ['organization_data_keys', 'organization_index_keys']) {
      expect(readme).toContain(table);
    }
    for (const column of ['id', 'tenant_id', 'key_version', 'wrapped_key', 'created_at']) {
      expect(readme).toContain(`\`${column}\``);
    }
    expect(readme).toContain('UQ_organization_data_keys_tenant_version');
    expect(readme).toContain('UQ_organization_index_keys_tenant_version');
    expect(readme).toMatch(/consuming service owns the migration/);
  });
});

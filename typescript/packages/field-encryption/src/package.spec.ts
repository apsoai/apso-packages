import { readFileSync } from 'fs';
import { join } from 'path';
import * as api from './index';

describe('package layout', () => {
  it('[100.15] ships the package with the domain-events layout and no runtime dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
    expect(pkg.name).toBe('@apso/field-encryption');
    expect(pkg.dependencies).toBeUndefined();
    expect(Object.keys(pkg.peerDependencies ?? {}).sort()).toEqual(['@aws-sdk/client-kms', '@google-cloud/kms']);
    for (const name of Object.keys(pkg.peerDependencies)) {
      expect(pkg.peerDependenciesMeta?.[name]).toEqual({ optional: true });
    }
    expect(pkg.optionalDependencies).toBeUndefined();
    expect(pkg.license).toBe('Apache-2.0');

    for (const name of ['encryptValue', 'decryptValue', 'isEncrypted', 'blindIndex', 'LocalDevKmsProvider', 'FieldEncryptionError']) {
      expect(typeof (api as Record<string, unknown>)[name]).toBe('function');
    }

    const root = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
    expect(root.workspaces).toContain('packages/field-encryption');
    expect(root.scripts.build).toContain('-w @apso/field-encryption');
  });
});

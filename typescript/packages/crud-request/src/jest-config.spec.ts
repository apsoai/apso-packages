import * as fs from 'fs';
import * as path from 'path';

// Scenario [112.2] in features/112.feature: npm test passes after a build.
// A build writes dist/ for each package. The jest configs must still load the
// local @apso/* packages from src/index.ts, so a stale or partial dist can not
// change what the suites test (apsoai/apso-packages#112).
const PKGS = path.resolve(__dirname, '..', '..');
const SUITES = ['crud', 'crud-request', 'crud-typeorm', 'postgrest-request'];
const LOCAL = ['crud-core', 'crud-request', 'crud-typeorm', 'postgrest-request'];

describe('[112.2] Pass npm test after a build', () => {
  it('[112.2] resolves @apso/crud-core from src/index.ts in this suite, not from dist', () => {
    const resolved = require.resolve('@apso/crud-core');
    expect(resolved).toBe(path.join(PKGS, 'crud-core', 'src', 'index.ts'));
    expect(resolved).not.toContain(`${path.sep}dist${path.sep}`);
  });

  it.each(SUITES)(
    '[112.2] maps each local @apso package to src/index.ts in the %s jest config',
    (suite) => {
      const config = require(path.join(PKGS, suite, 'jest.config.js'));
      const tsconfig = config.transform['^.+\\.ts$'][1].tsconfig;
      for (const name of LOCAL) {
        const src = path.join(PKGS, name, 'src', 'index.ts');
        expect(fs.existsSync(src)).toBe(true);
        expect(config.moduleNameMapper[`^@apso/${name}$`]).toBe(src);
        expect(tsconfig.paths[`@apso/${name}`]).toEqual([src]);
      }
      expect(tsconfig.isolatedModules).not.toBe(true);
    },
  );
});

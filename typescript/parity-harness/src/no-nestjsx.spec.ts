/**
 * The harness must not depend on the nestjsx packages (apso-packages#153).
 * It reads package.json and the module specifiers of each src file.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const ROOT = path.join(__dirname, '..');
const PREFIX = '@nestjsx/';

describe('no nestjsx dependency', () => {
  it('[153.5] fails the check when the harness package.json lists an @nestjsx/ package', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
    const keys = [...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})];
    expect(keys.filter(k => k.startsWith(PREFIX))).toEqual([]);

    const srcDir = path.join(ROOT, 'src');
    const offenders: string[] = [];
    for (const name of fs.readdirSync(srcDir).filter(f => f.endsWith('.ts'))) {
      const text = fs.readFileSync(path.join(srcDir, name), 'utf-8');
      // preProcessFile lists import, export-from, require() and import() specifiers.
      for (const m of ts.preProcessFile(text, true, true).importedFiles) {
        if (m.fileName.startsWith(PREFIX)) offenders.push(`${name}: ${m.fileName}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

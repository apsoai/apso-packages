import 'reflect-metadata';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { forbiddenDependencies, forbiddenImports, sections } from './reference-checks';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { setAcceptedDialects } from '@apso/crud';
import { buildApsoModule } from '../src/app-apso';
import { createSeededDataSource } from '../src/datasource';

const root = path.resolve(__dirname, '..');
function scan(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? scan(file) : /\.[cm]?[jt]sx?$/.test(entry.name)
      ? forbiddenImports(file, fs.readFileSync(file, 'utf8')).map((name) => `${path.relative(root, file)}: ${name}`) : [];
  });
}
const manifest = () => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
let app: INestApplication;
let ds: DataSource;
beforeAll(async () => {
  ds = await createSeededDataSource('reference_removal');
  const mod = await Test.createTestingModule({ imports: [buildApsoModule(async () => ds)] }).compile();
  app = mod.createNestApplication();
  setAcceptedDialects(['postgrest']);
  await app.listen(0, '127.0.0.1');
});
afterAll(async () => {
  setAcceptedDialects();
  await app?.close();
  if (ds?.isInitialized) await ds.destroy();
});

it('[164.1] runs the PostgREST app without reference packages', async () => {
  expect(forbiddenDependencies(manifest())).toEqual([]);
  for (const file of ['src/app-nestjsx.ts', 'parity-report.json']) expect(fs.existsSync(path.join(root, file))).toBe(false);
  const config = require('../jest.config.js');
  expect(Object.keys(config.moduleNameMapper).filter((name) => name.includes('@nestjsx/'))).toEqual([]);
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  expect(Object.keys(lock.packages).filter((name) => /(?:^|\/)node_modules\/@nestjsx\//.test(name))).toEqual([]);
  const res = await request(app.getHttpServer()).get('/posts?select=id&order=id.asc');
  expect(res.status).toBe(200);
  expect(res.body).toEqual([1, 2, 3, 4, 5, 6].map((id) => ({ id })));
  expect((await request(app.getHttpServer()).get('/posts?fields=id')).status).toBe(400);
});
it('[164.2] rejects forbidden dependencies in every manifest section', () => {
  expect(forbiddenDependencies(manifest())).toEqual([]);
  sections.forEach((section, i) => {
    const name = ['@nestjsx/crud', '@nestjsx/crud-request', '@nestjsx/crud-typeorm', '@nestjsx/util'][i];
    expect(forbiddenDependencies({ ...manifest(), [section]: { [name]: '4.5.0' } })).toEqual([name]);
  });
});
it('[164.3] rejects reference imports and accepts comments and fixture strings', () => {
  expect([...scan(path.join(root, 'src')), ...scan(path.join(root, 'test'))]).toEqual([]);
  for (const source of [
    "import { App } from '../src/app-nestjsx';",
    "export * from './app-nestjsx.js';",
    "require('@nestjsx/crud-typeorm');",
    "import(`@nestjsx/util`);",
    "import type { Crud } from '@nestjsx/crud';",
    "import Crud = require('@nestjsx/crud');",
  ]) expect(forbiddenImports('fixture.ts', source)).toHaveLength(1);
  expect(forbiddenImports('fixture.ts', "// import './app-nestjsx'\nconst text = \"require('@nestjsx/crud')\";\nimport { Crud } from '@apso/crud';")).toEqual([]);
});
it('[164.4] refuses missing and wrong authentication and permits the test caller', async () => {
  for (const header of [undefined, 'wrong']) {
    const req = request(app.getHttpServer()).get('/secure-posts?select=id');
    if (header) req.set('x-test-auth', header);
    expect((await req).status).toBe(401);
  }
  const res = await request(app.getHttpServer()).get('/secure-posts?select=id&order=id.asc').set('x-test-auth', 'letmein');
  expect(res.status).toBe(200);
  expect(res.body).toEqual([1, 2, 3, 4, 5, 6].map((id) => ({ id })));
});

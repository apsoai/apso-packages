#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const removed = path.join(root, 'src/matrix');
const excluded = new Set(['node_modules', 'dist', 'build', 'coverage', 'fixtures', '__fixtures__']);
let scanned = 0;
let violations = 0;

function scan(file) {
  scanned += 1;
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifier = node.moduleReference.expression;
    } else if (ts.isCallExpression(node) && node.arguments.length === 1 &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      [specifier] = node.arguments;
    }
    if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith('.')) {
      const resolved = path.resolve(path.dirname(file), specifier.text).replace(/(?:\.d)?\.[cm]?[jt]sx?$/, '');
      if (resolved === removed) {
        console.error(`${path.relative(root, file).split(path.sep).join('/')}: ${specifier.text}`);
        violations += 1;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && !excluded.has(entry.name)) walk(file);
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)) scan(file);
  }
}

try {
  walk(path.join(root, 'src'));
  walk(path.join(root, 'test'));
  if (!scanned) throw new Error('No source or test files found');
  process.exitCode = violations ? 1 : 0;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

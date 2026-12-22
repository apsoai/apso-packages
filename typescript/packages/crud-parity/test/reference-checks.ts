import * as path from 'node:path';
import ts from 'typescript';

export const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
export function forbiddenDependencies(manifest: Record<string, any>): string[] {
  return sections.flatMap((section) => Object.keys(manifest[section] ?? {}).filter((name) => name.startsWith('@nestjsx/')));
}
export function forbiddenImports(file: string, text: string): string[] {
  const result: string[] = [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node) {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifier = node.moduleReference.expression;
    } else if (ts.isCallExpression(node) && node.arguments.length &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) specifier = node.arguments[0];
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const name = specifier.text;
      if (name.startsWith('@nestjsx/') || (name.startsWith('.') &&
        path.basename(name).replace(/(?:\.d)?\.[cm]?[jt]sx?$/, '') === 'app-nestjsx')) result.push(name);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}

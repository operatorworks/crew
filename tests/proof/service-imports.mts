import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/** Stage service imports discovered from TypeScript syntax so a new contract
 * dependency cannot leave an otherwise complete owned VM fixture unbootable. */
export async function stageServiceImports(input: {repository:URL;paths:string[];stage(path:string,bytes:Buffer):Promise<void>}) {
  const root = fileURLToPath(input.repository), service = resolve(root,"src/service") + sep;
  const seen = new Set(input.paths), pending = input.paths.filter(path => path.startsWith("src/service/"));
  for (let index = 0; index < pending.length; index++) {
    const path = pending[index], source = resolve(root,path);
    assert(source.startsWith(service) && source.endsWith(".ts") && await realpath(source) === source);
    const bytes = await readFile(source), ast = ts.createSourceFile(source,bytes.toString("utf8"),ts.ScriptTarget.Latest,true);
    const dependencies = new Set<string>();
    const edge = (node:ts.Node) => {
      if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly || ts.isExportDeclaration(node) && node.isTypeOnly) return;
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        assert(ts.isStringLiteral(node.moduleSpecifier)); dependencies.add(node.moduleSpecifier.text);
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const argument = node.arguments[0]; assert(node.arguments.length === 1 && argument && ts.isStringLiteral(argument),`Dynamic service import cannot be staged: ${path}`);
        dependencies.add(argument.text);
      }
      ts.forEachChild(node,edge);
    };
    edge(ast);
    for (const specifier of dependencies) if (specifier.startsWith(".")) {
      const target = resolve(dirname(source),specifier); assert(target.startsWith(service) && target.endsWith(".ts") && await realpath(target) === target);
      const path = relative(root,target); if (seen.has(path)) continue;
      seen.add(path); pending.push(path); await input.stage(path,await readFile(target));
    }
  }
  return {path:"tests/proof/service-imports.mts",digest:createHash("sha256").update(await readFile(fileURLToPath(import.meta.url))).digest("hex")};
}

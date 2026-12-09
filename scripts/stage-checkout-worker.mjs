import assert from 'node:assert/strict';
import { builtinModules } from 'node:module';
import { mkdir, readFile, readdir, writeFile, chmod, lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const builtins = new Set(builtinModules.map(value => value.replace(/^node:/, '')));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

/** Build only the trusted entry's module closure and its two pinned packages.
 * Output must be fresh: a previous image context is never silently overlaid. */
export async function stageCheckoutWorker(destination) {
  assert(isAbsolute(destination)); await mkdir(destination, { mode: 0o700 });
  const inputs = [{ path: 'scripts/stage-checkout-worker.mjs', digest: hash(await readFile(fileURLToPath(import.meta.url))) }], seen = new Set();
  async function copyFile(source, target) {
    const metadata = await lstat(source); assert(metadata.isFile() && !metadata.isSymbolicLink());
    const bytes = await readFile(source); await mkdir(dirname(target), { recursive: true, mode: 0o755 });
    await writeFile(target, bytes, { flag: 'wx', mode: 0o444 }); await chmod(target, 0o444);
    inputs.push({ path: relative(root, source), digest: hash(bytes) });
    return bytes;
  }
  async function tree(source, target) {
    assert((await lstat(source)).isDirectory());
    await mkdir(target, { recursive: true, mode: 0o755 });
    for (const entry of await readdir(source, { withFileTypes: true })) {
      assert(!entry.isSymbolicLink());
      if (entry.isDirectory()) await tree(join(source, entry.name), join(target, entry.name));
      else { assert(entry.isFile()); await copyFile(join(source, entry.name), join(target, entry.name)); }
    }
    await chmod(target, 0o755);
  }
  async function module(source) {
    assert(source.startsWith(join(root, 'src/service') + sep) && source.endsWith('.ts') && await realpath(source) === source);
    if (seen.has(source)) return; seen.add(source);
    const bytes = await copyFile(source, join(destination, relative(root, source)));
    const ast = ts.createSourceFile(source, bytes.toString('utf8'), ts.ScriptTarget.Latest, true);
    const dependencies = new Set();
    function edge(node) {
      if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly || ts.isExportDeclaration(node) && node.isTypeOnly) return;
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        assert(ts.isStringLiteral(node.moduleSpecifier)); dependencies.add(node.moduleSpecifier.text);
      }
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === 'require')) throw new Error('Dynamic helper dependency');
      ts.forEachChild(node, edge);
    }
    edge(ast);
    for (const specifier of dependencies) {
      if (specifier.startsWith('node:')) assert(builtins.has(specifier.slice(5)));
      else if (specifier === 'zod' || specifier === '@birbcrew/client/contract') continue;
      else { assert(specifier.startsWith('./') && specifier.endsWith('.ts')); await module(resolve(dirname(source), specifier)); }
    }
  }
  await module(join(root, 'src/service/job-checkout-worker.ts'));
  await module(join(root, 'src/service/job-qualification-worker-contract.ts'));
  await tree(join(root, 'node_modules/zod'), join(destination, 'node_modules/zod'));
  await copyFile(join(root, 'packages/client/package.json'), join(destination, 'node_modules/@birbcrew/client/package.json'));
  await tree(join(root, 'packages/client/dist'), join(destination, 'node_modules/@birbcrew/client/dist'));
  await writeFile(join(destination, 'package.json'), '{"type":"module"}\n', { flag: 'wx', mode: 0o444 });
  await chmod(join(destination, 'package.json'), 0o444);
  // Parent source directories must remain traversable under a restrictive umask.
  await chmod(join(destination, 'src'), 0o755); await chmod(join(destination, 'src/service'), 0o755);
  await chmod(join(destination, 'node_modules/@birbcrew/client'), 0o755); await chmod(join(destination, 'node_modules/@birbcrew'), 0o755);
  await chmod(join(destination, 'node_modules'), 0o755); await chmod(destination, 0o755);
  return inputs.toSorted((a, b) => a.path.localeCompare(b.path));
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  assert.equal(process.argv.length, 3);
  process.stdout.write(JSON.stringify({ inputs: await stageCheckoutWorker(resolve(process.argv[2])) }) + '\n');
}

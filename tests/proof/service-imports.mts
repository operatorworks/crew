import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, realpath, readdir } from "node:fs/promises";
import { dirname, relative, resolve, sep, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findPackageJSON, isBuiltin } from "node:module";
import ts from "typescript";
import { z } from "zod";

export function createProofPackageStager(input:{repository:URL;stage(path:string,bytes:Buffer):Promise<void>}) {
  const root=fileURLToPath(input.repository),seen=new Set<string>();
  const metadataSchema=z.object({name:z.string(),dependencies:z.record(z.string(),z.string()).optional()});
  async function copy(directory:string,destination:string){
    for(const entry of await readdir(directory,{withFileTypes:true})){
      // Published runtime data can be hidden (pi-ai imports .manifest.json).
      // Preserve package bytes; only dependencies and VCS data are separate.
      if(entry.name==='node_modules'||entry.name==='.git')continue;
      const path=join(directory,entry.name),target=destination+'/'+entry.name;
      if(entry.isDirectory())await copy(path,target);
      else {assert(entry.isFile(),'Proof packages cannot contain symbolic links or special entries');await input.stage(target,await readFile(path));}
    }
  }
  async function stagePackage(name:string,parent=new URL('package.json',input.repository)):Promise<void>{
    assert.match(name,/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i);
    const resolved=findPackageJSON(name,parent);assert.ok(resolved,'Resolved dependency must have its own manifest');
    const manifest=await realpath(resolved),directory=dirname(manifest),client=resolve(root,'packages/client');
    if(seen.has(manifest))return;seen.add(manifest);
    const destination=directory===client?'node_modules/@birbcrew/client':directory.startsWith(resolve(root,'node_modules')+sep)
      ?relative(root,directory):directory.startsWith(join(client,'node_modules')+sep)?'node_modules/@birbcrew/client/'+relative(client,directory):null;
    assert.ok(destination,'Proof dependencies must resolve inside the locked repository installation');
    const metadata=metadataSchema.parse(JSON.parse(await readFile(manifest,'utf8')));
    if(directory===client){
      await input.stage(destination+'/package.json',await readFile(manifest));await copy(join(directory,'dist'),destination+'/dist');
    }else await copy(directory,destination);
    for(const child of Object.keys(metadata.dependencies??{}))await stagePackage(child,pathToFileURL(manifest));
  }
  return stagePackage;
}

/** Stage relative runtime imports discovered from TypeScript syntax so a new contract
 * dependency cannot leave an otherwise complete owned VM fixture unbootable. */
export async function stageServiceImports(input: {repository:URL;paths:string[];stage(path:string,bytes:Buffer):Promise<void>;stagePackage(name:string):Promise<void>}) {
  const root = fileURLToPath(input.repository), service = resolve(root,"src/service") + sep, tests = resolve(root,"tests") + sep;
  const allowed=(path:string)=>(path.startsWith(service)||path.startsWith(tests)) && /\.(?:ts|mts|mjs)$/.test(path);
  const seen = new Set(input.paths), pending = input.paths.filter(path => allowed(resolve(root,path)));
  for (let index = 0; index < pending.length; index++) {
    const path = pending[index], source = resolve(root,path);
    assert(allowed(source) && await realpath(source) === source);
    const bytes = await readFile(source), ast = ts.createSourceFile(source,bytes.toString("utf8"),ts.ScriptTarget.Latest,true);
    const dependencies = new Set<string>();
    const edge = (node:ts.Node) => {
      if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly || ts.isExportDeclaration(node) && node.isTypeOnly) return;
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        assert(ts.isStringLiteral(node.moduleSpecifier)); dependencies.add(node.moduleSpecifier.text);
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const argument = node.arguments[0];
        if(argument && ts.isStringLiteral(argument))dependencies.add(argument.text);
        // Test drivers also load explicit, separately staged payloads selected
        // by configuration. Production service imports must stay discoverable.
        else assert(!source.startsWith(service),`Dynamic service import cannot be staged: ${path}`);
      }
      ts.forEachChild(node,edge);
    };
    edge(ast);
    for (const specifier of dependencies) {
      if (specifier.startsWith(".")) {
        const target = resolve(dirname(source),specifier); assert(allowed(target) && await realpath(target) === target);
        const path = relative(root,target); if (seen.has(path)) continue;
        seen.add(path); pending.push(path); await input.stage(path,await readFile(target));
      }else if(!isBuiltin(specifier))await input.stagePackage(specifier.startsWith('@')?specifier.split('/').slice(0,2).join('/'):specifier.split('/')[0]);
    }
  }
  return {path:"tests/proof/service-imports.mts",digest:createHash("sha256").update(await readFile(fileURLToPath(import.meta.url))).digest("hex")};
}

import { parseDocument, visit, isScalar } from "yaml";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { candidatePath } from "./job-candidate-tree.ts";
import { GitTreePaths, type GitTreeResolution } from "./job-git-tree-paths.ts";
import { gitSourceTree } from "./job-git-source-tree.ts";
import { gitConfiguration, verifyGitConfiguration } from "./job-git-configuration.ts";

const step = z.looseObject({ uses: z.string().optional() });
const configurationDocument = z.looseObject({
  jobs: z.record(z.string(),z.looseObject({uses:z.string().optional(),steps:z.array(step).optional()})).optional(),
  runs: z.looseObject({using:z.string(),image:z.string().optional(),steps:z.array(step).optional()}).optional(),
});
type ConfigurationRecord = {kind:"workflow"|"action"|"dockerfile";path:string;resolution:GitTreeResolution};
const logicalPath = (directory: string,name: string) => directory === "." ? name : directory + "/" + name;
const dirname = (path: string) => path.includes("/") ? path.slice(0,path.lastIndexOf("/")) : ".";

function parseConfiguration(bytes: Buffer) {
  if (bytes.length > 1024 ** 2) throw new Error("configuration_analysis_limit");
  const document = parseDocument(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes),
    {version:"1.2",uniqueKeys:true,prettyErrors:false});
  if (document.errors.length || document.warnings.length) throw new Error("configuration_yaml_unproven");
  let nodes = 0, unsupported = false;
  visit(document,{Node() { if (++nodes > 65536) { unsupported = true; return visit.BREAK; } },
    Pair(_key,pair) { if (isScalar(pair.key) && pair.key.value === "<<") unsupported = true; }});
  if (unsupported) throw new Error("configuration_yaml_unproven");
  const value: unknown = document.toJS({maxAliasCount:100});
  return configurationDocument.parse(value);
}

/** Read only repository configuration. Local action references select the
 * Dockerfile fallback; unrelated application Dockerfiles grant no CI authority. */
function configurationView(source: z.infer<typeof gitSourceTree>, snapshot: z.infer<typeof gitConfiguration>) {
  if (snapshot.kind !== "complete") throw new Error("configuration_snapshot_unavailable");
  const paths = new GitTreePaths(source), contents = new Map(snapshot.files.map(file => [file.entry.path,Buffer.from(file.content,"base64")]));
  const records = new Map<string,ConfigurationRecord>(), queued = new Set<string>(), actions: string[] = [];
  let uncertain = false;
  const add = (kind:ConfigurationRecord["kind"],path:string,resolution:GitTreeResolution) => {
    records.set(kind + ":" + path,{kind,path,resolution});
  };
  const action = (path:string) => {
    if (!queued.has(path)) { queued.add(path); actions.push(path); }
  };
  const references = (document:z.infer<typeof configurationDocument>) => {
    const uses = [...Object.values(document.jobs ?? {}).flatMap(job => [job.uses,...(job.steps ?? []).map(step => step.uses)]),
      ...(document.runs?.using.toLowerCase() === "composite" ? document.runs.steps ?? [] : []).map(step => step.uses)];
    for (const use of uses) {
      if (!use) continue;
      if (use.includes("${{")) { uncertain = true; continue; }
      if (!use.startsWith("./")) continue;
      const selected = use.slice(2), parsed = selected === "" || selected === "." ? "." : candidatePath.safeParse(selected);
      if (typeof parsed === "string") action(parsed);
      else if (parsed.success) action(parsed.data);
      else uncertain = true;
    }
  };
  const read = (resolution:GitTreeResolution) => {
    if (resolution.kind !== "file") { uncertain = true; return null; }
    const bytes = contents.get(resolution.entry.path);
    if (!bytes) throw new Error("configuration_snapshot_incomplete");
    try { const document = parseConfiguration(bytes); references(document); return document; }
    catch { uncertain = true; return null; }
  };
  const dockerImage = (document:z.infer<typeof configurationDocument>|null,directory:string) => {
    if (document?.runs?.using.toLowerCase() !== "docker" || !document.runs.image || /^docker:\/\//i.test(document.runs.image)) return;
    try {
      const image = document.runs.image, name = image.slice(image.lastIndexOf("/")+1).toLowerCase();
      if (image.includes("${{")) { uncertain = true; return; }
      if (name.startsWith("dockerfile.") || name.endsWith("dockerfile"))
        add("dockerfile",logicalPath(directory,image),paths.resolveFrom({directory,relative:image}));
    } catch { uncertain = true; }
  };
  const workflows = paths.resolve(".github/workflows");
  if (workflows.kind === "directory") {
    const prefix = workflows.path === "." ? "" : workflows.path + "/";
    for (const entry of source.entries) if (entry.path.startsWith(prefix) && /\.ya?ml$/i.test(entry.path)) {
      const path = ".github/workflows/" + entry.path.slice(prefix.length), resolution = paths.resolve(path);
      add("workflow",path,resolution); read(resolution);
    }
  } else if (workflows.kind !== "missing") uncertain = true;
  for (const entry of source.entries) if (/^action\.ya?ml$/i.test(entry.path.slice(entry.path.lastIndexOf("/")+1))) {
    const resolution = paths.resolve(entry.path); add("action",entry.path,resolution);
    dockerImage(read(resolution),dirname(entry.path));
  }
  for (let offset = 0; offset < actions.length; offset++) {
    if (offset >= 32768) { uncertain = true; break; }
    const directory = actions[offset]; let metadata = false;
    for (const name of ["action.yml","action.yaml"]) {
      const path = logicalPath(directory,name), resolution = paths.resolve(path);
      if (resolution.kind !== "file") continue;
      add("action",path,resolution); metadata = true; dockerImage(read(resolution),directory);
      break;
    }
    if (metadata) continue;
    let found = false;
    for (const name of ["Dockerfile","dockerfile"]) {
      const path = logicalPath(directory,name), resolution = paths.resolve(path);
      if (resolution.kind === "file") { add("dockerfile",path,resolution); found = true; break; }
    }
    if (!found) uncertain = true;
  }
  return {uncertain,records:[...records.values()].sort((a,b) => Buffer.compare(Buffer.from(a.kind+":"+a.path),Buffer.from(b.kind+":"+b.path)))};
}

export function compareWorkflowConfiguration(input: { parent: z.infer<typeof gitSourceTree>; target: z.infer<typeof gitSourceTree>;
  parentConfiguration: unknown; targetConfiguration: unknown }) {
  const before = configurationView(input.parent,verifyGitConfiguration(input.parent,input.parentConfiguration));
  const after = configurationView(input.target,verifyGitConfiguration(input.target,input.targetConfiguration));
  const old = new Map(before.records.map(record => [record.kind+":"+record.path,record]));
  const next = new Map(after.records.map(record => [record.kind+":"+record.path,record]));
  const changes = [...new Set([...old.keys(),...next.keys()])].sort().filter(key => canonicalDigest(old.get(key) ?? null) !== canonicalDigest(next.get(key) ?? null));
  const changedTree = canonicalDigest(input.parent.gitTree) !== canonicalDigest(input.target.gitTree);
  return {version:1,requiresApproval:changes.length > 0 || changedTree && (before.uncertain || after.uncertain),
    analysis:before.uncertain || after.uncertain ? "incomplete" : "complete",
    changes:changes.map(key => ({before:old.get(key) ?? null,after:next.get(key) ?? null})),
    digest:canonicalDigest({parent:input.parent.commit,target:input.target.commit,before,after})};
}

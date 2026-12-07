import type { PoolClient } from "pg";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { publicationPreparationInput } from "./job-publication-preparation.ts";
import { qualifiedPushPrepared } from "./job-broker-contract.ts";
import { watchResolutionSource } from "./job-watch-resolution-contract.ts";
import { z } from "zod";
import type { gitSourceTree } from "./job-git-source-tree.ts";

export function resolutionSourceFromManifests(input:{baseManifest:z.infer<typeof gitSourceTree>;targetManifest:z.infer<typeof gitSourceTree>}){
  const {baseManifest,targetManifest}=input,old=new Map(baseManifest.entries.map(entry=>[entry.path,canonicalDigest(entry)]));
  const changed=new Set<string>();
  for(const entry of targetManifest.entries){if(old.get(entry.path)!==canonicalDigest(entry))changed.add(entry.path);old.delete(entry.path);}
  for(const path of old.keys())changed.add(path);
  return watchResolutionSource.parse({version:1,baseManifestDigest:canonicalDigest(baseManifest),targetManifestDigest:canonicalDigest(targetManifest),changedPaths:[...changed].sort()});
}

/** Retain the path comparison while the service has the verified manifests.
 * Receipts retain digests and counts, rather than the manifest entries. */
export async function recordWatchResolutionSource(db:PoolClient,input:unknown){
  const value=z.strictObject({operationId:z.uuid(),prepared:qualifiedPushPrepared,preparation:publicationPreparationInput}).parse(input);
  if(canonicalDigest(value.prepared.source)!==canonicalDigest(value.preparation.read.selection))throw new Error("repair_source_changed");
  const source=resolutionSourceFromManifests(value.preparation);
  await db.query(`INSERT INTO birbcrew_ts.job_watch_resolution_sources(operation_id,source,source_digest)
    SELECT operation_id,$2::jsonb,$3 FROM birbcrew_ts.job_operations WHERE operation_id=$1 AND watch_cycle_id IS NOT NULL
      AND kind='push_commit' AND state->>'kind'='reserved' AND prepared_json::jsonb=$4::jsonb`,
    [value.operationId,codingJson.stringify(source),canonicalDigest(source),codingJson.stringify(value.prepared)]);
}

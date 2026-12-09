import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerWatchTarget } from "./job-watch-broker-contract.ts";
import { brokerScope } from "./job-broker-process-contract.ts";
import { brokerRemovalDirectory,brokerRemovalResources,brokerReadRemovalPolicy } from "./job-broker-read-removal-contract.ts";

const digest=z.string().regex(/^[a-f0-9]{64}$/);
const child=brokerRemovalDirectory.extend({uid:z.int().nonnegative(),gid:z.int().nonnegative()});
export const brokerWatchUnclaimedExecution=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("absent"),bootId:z.uuid()}),
  z.strictObject({kind:z.literal("dead"),scope:brokerScope,death:brokerRemovalResources.shape.death}),
]);
export const brokerWatchUnclaimedRemovalPlan=z.strictObject({version:z.literal(2),target:brokerWatchTarget,terminalDigest:digest,
  authority:z.strictObject({inspectionDigest:digest,acknowledgmentDigest:digest.nullable(),claimDigest:z.null()}),
  lease:brokerRemovalResources.shape.lease,execution:brokerWatchUnclaimedExecution,
  pins:z.strictObject({root:brokerRemovalDirectory,work:brokerRemovalDirectory,parents:brokerRemovalResources.shape.pins.shape.parents,
    children:z.strictObject({home:child.nullable(),tmp:child.nullable(),output:child.nullable()}),
    cgroupRoot:brokerRemovalDirectory,cgroup:brokerRemovalDirectory.nullable()}),evidenceDigest:digest,
}).refine(({evidenceDigest,...value})=>{
  const {lease,pins,execution,target}=value;
  if(evidenceDigest!==canonicalDigest(value) || Buffer.byteLength(JSON.stringify({...value,evidenceDigest}))>brokerReadRemovalPolicy.planBytes ||
    lease.jobId!==target.jobId || pins.root.device!==lease.device || pins.root.inode!==lease.rootInode || pins.work.device!==lease.device ||
    !(["home","tmp","output"] as const).every(name=>pins.parents[name].device===lease.device && (pins.children[name]===null ||
      pins.children[name].device===lease.device && (pins.children[name].uid===0 && pins.children[name].gid===0 ||
        pins.children[name].uid===lease.credentialUid && pins.children[name].gid===lease.credentialGid))))return false;
  if(execution.kind==="absent")return pins.cgroup===null;
  const {scope,death}=execution;
  return scope.attemptId===target.readId && scope.credentialUid===lease.credentialUid && death.attemptId===scope.attemptId && death.bootId===scope.bootId &&
    death.cgroupInode===scope.cgroupInode && pins.cgroup!==null && pins.cgroup.device===pins.cgroupRoot.device && pins.cgroup.inode===scope.cgroupInode;
});
export const brokerWatchUnclaimedRemovalCertificate=z.strictObject({version:z.literal(2),plan:brokerWatchUnclaimedRemovalPlan,
  absent:z.strictObject({scope:z.literal(true),home:z.literal(true),tmp:z.literal(true),output:z.literal(true)}),evidenceDigest:digest})
  .refine(({evidenceDigest,...value})=>evidenceDigest===canonicalDigest(value));

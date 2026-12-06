import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { brokerRegistryIdentity } from "./job-broker-process-contract.ts";
import { brokerGithubToken } from "./job-broker-credential-contract.ts";
import { githubPullBinding,githubRepositoryName } from "./job-github-contract.ts";
import { githubWatchCollectionInput, jobWatchCollection, jobWatchReadFailure } from "./job-github-watch-contract.ts";

const digest=z.string().regex(/^[a-f0-9]{64}$/),sequence=z.int().positive().max(Number.MAX_SAFE_INTEGER);
export const brokerWatchPolicy=Object.freeze({slots:4,inputBytes:3*1024**2,outputBytes:4*1024**2});
export const brokerWatchTarget=codingJobKey.extend({watchId:z.uuid(),readId:z.uuid(),sequence,requestDigest:digest,registrationDigest:digest});
export const brokerWatchCallScope=brokerWatchTarget.pick({jobId:true,watchId:true,readId:true}).extend({kind:z.literal("watch")});
export const brokerWatchClaim=z.strictObject({version:z.literal(1),target:brokerWatchTarget,identity:brokerRegistryIdentity,
  slot:z.int().min(0).max(brokerWatchPolicy.slots-1),epoch:sequence,nonce:digest,handleDigest:digest});
export const brokerWatchWorkerInput=z.strictObject({claim:brokerWatchClaim,request:githubWatchCollectionInput,
  credentials:z.strictObject({kind:z.literal("https"),token:brokerGithubToken})}).refine(value=>
  value.claim.target.jobId===value.request.binding.jobId && value.claim.target.requestDigest===canonicalDigest(value.request) &&
  (value.request.cache===null || value.request.cache.bindingDigest===canonicalDigest(value.request.binding)) &&
  Buffer.byteLength(JSON.stringify(value))<=brokerWatchPolicy.inputBytes);
export const brokerWatchObservation=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("complete"),collection:jobWatchCollection}),
  z.strictObject({kind:z.literal("deferred"),reason:jobWatchReadFailure,retryAfterMs:z.int().nonnegative().max(7*24*60*60_000)}),
]);
export const brokerWatchWorkerOutput=z.strictObject({claim:brokerWatchClaim,observation:brokerWatchObservation})
  .refine(value=>Buffer.byteLength(JSON.stringify(value))<=brokerWatchPolicy.outputBytes);
export const brokerWatchWorkerDiagnostic=z.strictObject({event:z.literal("crew.broker.watch_worker_refused"),code:z.literal("broker_watch_unproven")});
export function brokerWatchWorkerOutputMatches(input:z.infer<typeof brokerWatchWorkerInput>,output:z.infer<typeof brokerWatchWorkerOutput>) {
  if(canonicalDigest(input.claim)!==canonicalDigest(output.claim))return false;
  if(output.observation.kind==="deferred")return true;
  const {binding}=input.request,{collection}=output.observation,pull=collection.feeds.pull,expected=binding.registration;
  return collection.cache.bindingDigest===canonicalDigest(binding) && githubPullBinding(pull,binding.repository) &&
    pull.id===expected.id && pull.node_id===expected.nodeId && pull.number===expected.number &&
    pull.base.repo?.id===expected.repositoryId && pull.head.repo?.id===expected.repositoryId &&
    pull.head.repo.full_name.toLowerCase()===githubRepositoryName(binding.repository) && pull.head.ref===binding.head && pull.base.ref===binding.base;
}

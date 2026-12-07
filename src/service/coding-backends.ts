import { z } from "zod";
import { JobRuntimeClient,runtimeClientConfiguration } from "./job-runtime-client.ts";
import { JobBrokerClient } from "./job-broker-client.ts";
import { brokerClientConfiguration } from "./job-broker-api-contract.ts";
import { JobCandidateClient } from "./job-candidate-client.ts";
import { JobEffects } from "./job-effects.ts";
import { brokerRegistryIdentity } from "./job-broker-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";

/** Shared by the service and physical fixture. Every client talks to the
 * actual backend; this function supplies no controlled execution evidence. */
export async function openCodingBackends(input:{installationId:string;runtime:z.infer<typeof runtimeClientConfiguration>;broker:z.infer<typeof brokerClientConfiguration>}){
  const installationId=z.uuid().parse(input.installationId),runtime=new JobRuntimeClient(input.runtime),broker=new JobBrokerClient(input.broker);
  const [runtimeInventory,brokerInventory]=await Promise.all([runtime.inventory(),broker.inventory()]);
  if(runtimeInventory.registry.installationId!==installationId || brokerInventory.registry.installationId!==installationId)throw new Error("Coding backend installation mismatch");
  if(canonicalDigest(brokerRegistryIdentity.strip().parse(brokerInventory.registry))!==canonicalDigest(input.broker.identity))throw new Error("Coding broker identity mismatch");
  const identity=await runtime.provisionCandidates({}),allocator=new JobCandidateClient(identity,runtime);
  const effects=new JobEffects({installationId,runtimePolicyDigest:runtimeInventory.registry.policyDigest,broker:input.broker.identity,allocator:identity},
    {runtime,broker,allocator});
  return {runtime,broker,effects,allocator};
}

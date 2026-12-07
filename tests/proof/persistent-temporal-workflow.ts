import { sleep } from "@temporalio/workflow";

export async function persistentDeploymentTimer(marker:string):Promise<string> {
  await sleep("20 seconds");
  return marker;
}

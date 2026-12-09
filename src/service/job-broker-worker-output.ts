import { constants } from "node:fs";
import { open, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { brokerWorkerRoot } from "./job-broker-worker-session.ts";

/** Callers validate their output contract before publishing the immutable file. */
export async function retainBrokerWorkerOutput(output:object) {
  const directory=join(brokerWorkerRoot,"output"),temporary=join(directory,`.result-${randomUUID()}`);
  const file=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o400);
  try {await file.writeFile(JSON.stringify(output));await file.sync();}finally{await file.close();}
  await rename(temporary,join(directory,"result.json"));
  const parent=await open(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try {await parent.sync();}finally{await parent.close();}
}

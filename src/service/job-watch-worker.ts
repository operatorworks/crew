import type { z } from "zod";
import { JobGitHub, GitHubBrokerRefused } from "./job-github.ts";
import { GitHubWatchRefused } from "./job-github-watch-contract.ts";
import { BrokerWireReader } from "./job-broker-wire.ts";
import { brokerWorkerRoot, requireBrokerGitHubProgram } from "./job-broker-worker-session.ts";
import { retainBrokerWorkerOutput } from "./job-broker-worker-output.ts";
import { brokerWatchWorkerInput, brokerWatchWorkerOutput, brokerWatchObservation, brokerWatchPolicy } from "./job-watch-broker-contract.ts";

async function collect(input:z.infer<typeof brokerWatchWorkerInput>):Promise<z.infer<typeof brokerWatchObservation>> {
  await requireBrokerGitHubProgram();
  const github=await JobGitHub.open({directory:brokerWorkerRoot+"/tmp",token:input.credentials.token});
  try {
    try {return brokerWatchObservation.parse({kind:"complete",collection:await github.collectWatch(input.request)});}
    catch(error) {
      const reason=error instanceof GitHubWatchRefused ? error.reason==="read_limit" ? "read_limit" : "binding" :
        error instanceof GitHubBrokerRefused ? error.retryAfterMs!==undefined ? "rate_limited" : error.code==="github_conflict" ? "binding" :
          error.code==="github_read_limit" ? "read_limit" : "github_unavailable" : "malformed_response";
      const parsed=brokerWatchObservation.safeParse({kind:"deferred",reason,retryAfterMs:error instanceof GitHubBrokerRefused ? error.retryAfterMs??0 : 0});
      return parsed.success ? parsed.data : {kind:"deferred",reason:"malformed_response",retryAfterMs:0};
    }
  } finally {await github.close();}
}
if(import.meta.main) {
  try {
    const uid=process.getuid?.();
    if(uid===undefined || uid<1000 || process.geteuid?.()!==uid || process.env.HOME!==brokerWorkerRoot+"/home" || process.env.TMPDIR!==brokerWorkerRoot+"/tmp")throw new Error("broker_watch_unproven");
    const reader=new BrokerWireReader(process.stdin),input=brokerWatchWorkerInput.parse(await reader.jsonHeader(brokerWatchPolicy.inputBytes));await reader.end();
    const observation=await collect(input),output=brokerWatchWorkerOutput.safeParse({claim:input.claim,observation});
    await retainBrokerWorkerOutput(output.success ? output.data : brokerWatchWorkerOutput.parse({claim:input.claim,observation:{kind:"deferred",reason:"read_limit",retryAfterMs:0}}));
  } catch {
    process.stderr.write('{"event":"crew.broker.watch_worker_refused","code":"broker_watch_unproven"}\n');process.exitCode=1;
  }
}

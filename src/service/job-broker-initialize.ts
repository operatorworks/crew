import { parseArgs } from "node:util";
import { openJobBroker, readJobBrokerConfiguration } from "./job-broker-service.ts";

/** Run only through the Root launcher during explicit first provisioning. */
if (import.meta.main) {
  try {
    const args = parseArgs({ options: { config: { type: "string" } }, strict: true, allowPositionals: false }).values;
    if (!args.config) throw new Error("configuration_required");
    const opened = await openJobBroker(await readJobBrokerConfiguration(args.config), "initialize");
    await opened.close();
    process.stdout.write(JSON.stringify({ event: "crew.broker.initialized", identity: opened.api.identity }) + "\n");
  } catch {
    process.stderr.write('{"event":"crew.broker.initialization_refused","code":"broker_recovery_required"}\n'); process.exitCode = 1;
  }
}

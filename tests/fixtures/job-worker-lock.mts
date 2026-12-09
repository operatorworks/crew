import { withJobWorkerLock } from "../../src/service/job-worker-lock.ts";
await withJobWorkerLock({ directory: process.argv[2], helper: process.argv[3] }, async () => {
  process.stdout.write("locked\n");
  const timer = setInterval(() => {}, 1000);
  await new Promise<void>(resolve => process.once("SIGTERM", resolve));
  clearInterval(timer);
});

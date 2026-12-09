import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { canonical } from "./canonical-json.ts";
import { checkoutImport, checkoutWorkerResult } from "./job-checkout-contract.ts";
import { importCheckout } from "./job-checkout-import.ts";

/** Fixed isolated helper entry. The supervisor supplies only read-only inputs
 * and a fresh stage at these mount points, then proves its whole scope dead. */
if (import.meta.main) {
  const cancellation = new AbortController(), abort = () => cancellation.abort();
  process.on("SIGTERM", abort); process.on("SIGINT", abort);
  try {
    if (process.argv.length !== 2 || process.getuid?.() !== 65534 || process.geteuid?.() !== 65534 || process.getgid?.() !== 65534) throw new Error("Invalid helper identity");
    const file = await open("/run/crew-checkout/request.json", constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let request;
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.uid !== 0n || before.nlink !== 1n || (before.mode & 0o7777n) !== 0o444n || before.size < 1n || before.size > 65536n) throw new Error("Invalid input identity");
      const bytes = Buffer.alloc(Number(before.size) + 1); let count = 0;
      while (count < bytes.length) { cancellation.signal.throwIfAborted(); const part = await file.read(bytes, count, bytes.length - count, null); if (!part.bytesRead) break; count += part.bytesRead; }
      request = checkoutImport.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count))));
      const after = await file.stat({ bigint: true });
      if (count !== Number(before.size) || before.size !== after.size || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || after.nlink !== 1n ||
          !bytes.subarray(0, count).equals(Buffer.from(canonical(request)))) throw new Error("Changed input");
    } finally { await file.close(); }
    const receipt = await importCheckout(request, { directory: "/workspace", inputDirectory: "/run/crew-checkout", inputOwnerUid: 0 }, cancellation.signal);
    process.stdout.write(JSON.stringify(checkoutWorkerResult.parse({ kind: "imported", receipt })) + "\n");
  } catch {
    process.stdout.write(JSON.stringify(checkoutWorkerResult.parse({ kind: "refused", code: "checkout_import_unproven" })) + "\n");
    process.exitCode = 1;
  } finally { process.off("SIGTERM", abort); process.off("SIGINT", abort); }
}

import type { InstallationRecovery } from "../../src/service/recovery.ts";

/** Explicit operator declaration for owned fixtures that never configured a
 * coding-publication destination. Do not infer this from restored SQL. */
export function reviewNoRemoteFixture(recovery: InstallationRecovery) {
  return recovery.inventoryRestoredGitHub([], async () => {
    throw new Error("No coding-publication destination exists in this owned fixture");
  });
}

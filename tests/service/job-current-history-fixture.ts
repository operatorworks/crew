import type { JobHistory } from "../../src/service/job-restored-history-contract.ts";

/** Controlled routing for tests without a restored installation. Real backend
 * journeys use their authenticated broker client, including for history. */
export const currentHistoryFixture: JobHistory = { async operation() { return { kind: "current" }; } };

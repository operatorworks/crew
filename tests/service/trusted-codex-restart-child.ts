import { Pool } from "pg";
import { z } from "zod";
import type { TrustedApplication } from "../../src/service/trusted-context.ts";
import { TrustedContextStore } from "../../src/service/trusted-context.ts";
import { runTrustedRequest } from "../../src/service/trusted-runner.ts";

export const coldApplication: TrustedApplication = { id: "codex-cold-fixture-v1", tools: [], authorize: async () => true };

if (import.meta.main) {
  const input = z.strictObject({ ownerId: z.string(), conversationId: z.uuid(), memberId: z.uuid(),
    stateDir: z.string(), baseUrl: z.url() }).parse(JSON.parse(process.argv[2] ?? "null"));
  const pool = new Pool({ connectionString: process.env.BIRBCREW_TEST_DATABASE_URL });
  try {
    const store = new TrustedContextStore(pool, coldApplication);
    // No checkpoint comes from the parent: begin loads it from PostgreSQL in this new process.
    const result = await runTrustedRequest(store, { ownerId: input.ownerId, conversationId: input.conversationId }, { engine: "codex", profile: {
      ownerId: input.ownerId, memberId: input.memberId, stateDir: input.stateDir, model: "gpt-6.2-sol", baseUrl: input.baseUrl,
    } }, AbortSignal.timeout(20_000), null);
    process.send?.({ result });
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : "Cold runner failed" });
    process.exitCode = 1;
  } finally { await pool.end(); }
}

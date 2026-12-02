import { Pool } from "pg";
import { z } from "zod";
import { MemberStore } from "./store.ts";
import { GoCredentialFile, goModelIdSchema } from "./go-models.ts";
import { ModelCatalog } from "./model-catalog.ts";

async function main() {
  const account = z.string().min(1).max(256).parse(process.env.CREW_GO_ACCOUNT);
  const allowlist = z.array(goModelIdSchema).min(1).max(2).parse((process.env.CREW_GO_MODELS ?? "").split(","));
  const pool = new Pool({connectionString:z.string().min(1).parse(process.env.BIRBCREW_DATABASE_URL)});
  try {
    const store = new MemberStore(pool);
    await store.migrate();
    const catalog = new ModelCatalog(store,account,allowlist,new GoCredentialFile(process.env.OPENCODE_GO_API_KEY_FILE));
    process.stdout.write(JSON.stringify({models:await catalog.refresh()})+"\n");
  } finally { await pool.end(); }
}
main().catch(() => { process.stderr.write("Model catalog refresh failed; check private credential-file and account configuration.\n"); process.exitCode=1; });

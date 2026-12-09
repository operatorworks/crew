import { Pool } from "pg";
import { z } from "zod";
import { MemberStore } from "./store.ts";
import { DeviceAuth } from "./device-auth.ts";

async function main() {
  const [command,ownerId] = process.argv.slice(2);
  if (command !== "invite" || !ownerId || process.argv.length !== 4 || !process.env.BIRBCREW_DATABASE_URL) throw new Error("Use device-cli.ts invite OWNER with BIRBCREW_DATABASE_URL");
  z.string().min(1).max(256).parse(ownerId);
  const pool = new Pool({connectionString:process.env.BIRBCREW_DATABASE_URL});
  try {
    const store = new MemberStore(pool);
    await store.migrate();
    const invitation = await store.transaction(db => new DeviceAuth(store).invitation(db,ownerId));
    // This is intentional operator-only credential output, never a service log.
    process.stdout.write(JSON.stringify(invitation)+"\n");
  } finally { await pool.end(); }
}
main().catch(() => { process.stderr.write("Device invitation failed; check local database access and owner argument.\n"); process.exitCode=1; });

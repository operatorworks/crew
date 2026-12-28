import {Pool} from "pg";
import {MemberStore} from "./store.ts";

if (!process.env.BIRBCREW_DATABASE_URL) throw new Error("Migration database is required");
const pool = new Pool({connectionString:process.env.BIRBCREW_DATABASE_URL});
try {
  await new MemberStore(pool).migrate();
} finally { await pool.end(); }

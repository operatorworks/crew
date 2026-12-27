import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Client, type PoolClient } from "pg";
import { deviceSchema, pairDeviceSchema, pairingSecretSchema, pushRegistrationSchema, type Device } from "@birbcrew/client/contract";
import { z } from "zod";
import { canonicalDigest, hasProtoKey } from "./canonical-json.ts";
import type { MemberStore } from "./store.ts";

export class NativeApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) { super(code); this.status=status; this.code=code; }
}
export const sha256 = (text: string) => createHash("sha256").update(text).digest();
const secret = pairingSecretSchema;
const uuid = z.uuid().refine(text => text === text.toLowerCase());
export function parseDeviceBearer(header: string | undefined) {
  const match = /^Bearer crewd\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(header ?? "");
  if (!match || !uuid.safeParse(match[1]).success || !secret.safeParse(match[2]).success) throw new NativeApiError(401, "authentication_required");
  return { deviceId: match[1], digest: sha256(`crewd.${match[1]}.${match[2]}`) };
}
export type DeviceActor = { ownerId: string; deviceId: string };
const deviceColumns = `device_id AS "deviceId",name,platform,
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  to_char(last_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "lastSeenAt",
  to_char(revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "revokedAt"`;
const authRow = z.object({ owner_id: z.string(), bearer_digest: z.instanceof(Buffer), valid: z.boolean() });
const unauthenticated = () => new NativeApiError(401, "authentication_required");

export class DeviceAuth {
  readonly store: MemberStore;
  constructor(store: MemberStore) { this.store=store; }

  async within<T>(authorization: string | undefined, action: (db: PoolClient, actor: DeviceActor) => Promise<T>): Promise<T> {
    return this.authorized(authorization,action,"read committed");
  }
  async withinSnapshot<T>(authorization: string | undefined, action: (db: PoolClient, actor: DeviceActor) => Promise<T>): Promise<T> {
    return this.authorized(authorization,action,"repeatable read");
  }
  private async authorized<T>(authorization:string|undefined,action:(db:PoolClient,actor:DeviceActor)=>Promise<T>,isolation:"read committed"|"repeatable read"):Promise<T> {
    const token = parseDeviceBearer(authorization);
    return this.store.transaction(async db => {
      if(isolation==="repeatable read")await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      // Release waiting pool slots while another request holds this device through admission.
      await db.query("SET LOCAL lock_timeout='2s'");
      if (!(await db.query("SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active' FOR SHARE")).rowCount) throw new NativeApiError(503,"service_held");
      const { rows: [raw] } = await db.query(`SELECT owner_id,bearer_digest,
        revoked_at IS NULL AND last_seen_at > clock_timestamp()-interval '180 days' AS valid
        FROM birbcrew_ts.devices WHERE device_id=$1 FOR UPDATE`, [token.deviceId]);
      if (!raw) throw unauthenticated();
      const row = authRow.parse(raw);
      if (!row.valid || row.bearer_digest.length !== token.digest.length || !timingSafeEqual(row.bearer_digest, token.digest)) throw unauthenticated();
      await db.query(`UPDATE birbcrew_ts.devices SET last_seen_at=clock_timestamp()
        WHERE device_id=$1 AND last_seen_at < clock_timestamp()-interval '1 hour'`, [token.deviceId]);
      await db.query("SET LOCAL lock_timeout TO DEFAULT");
      return action(db, { ownerId: row.owner_id, deviceId: token.deviceId });
    });
  }

  async invitation(db: PoolClient, ownerId: string) {
    z.string().min(1).max(256).parse(ownerId);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["device-limit:" + ownerId]);
    const { rows: [count] } = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM birbcrew_ts.device_pairings
      WHERE owner_id=$1 AND consumed_at IS NULL AND expires_at>clock_timestamp()`, [ownerId]);
    if (count.count >= 8) throw new NativeApiError(429, "pairing_limit");
    const invitation = randomBytes(32).toString("base64url");
    const { rows: [row] } = await db.query<{ expiresAt: Date }>(`INSERT INTO birbcrew_ts.device_pairings(invitation_digest,owner_id,expires_at)
      VALUES($1,$2,clock_timestamp()+interval '10 minutes') RETURNING expires_at AS "expiresAt"`, [sha256(invitation), ownerId]);
    return { invitation, expiresAt: row.expiresAt.toISOString() };
  }

  async redeem(input: unknown, source: string) {
    // Rate accounting commits even when redemption fails. Source is the actual socket peer, never a forwarded header.
    const permitted = await this.store.transaction(async db => {
      const buckets = ["global", "source:" + sha256(source).toString("hex")];
      let allowed = true;
      for (const bucket of buckets) {
        const { rows: [row] } = await db.query<{ attempts: number }>(`INSERT INTO birbcrew_ts.pairing_rate_limits VALUES($1,clock_timestamp(),1)
          ON CONFLICT(bucket) DO UPDATE SET
            attempts=CASE WHEN pairing_rate_limits.starts_at<clock_timestamp()-interval '1 minute' THEN 1 ELSE pairing_rate_limits.attempts+1 END,
            starts_at=CASE WHEN pairing_rate_limits.starts_at<clock_timestamp()-interval '1 minute' THEN clock_timestamp() ELSE pairing_rate_limits.starts_at END
          RETURNING attempts`, [bucket]);
        if (row.attempts > (bucket === "global" ? 60 : 10)) allowed = false;
      }
      await db.query("DELETE FROM birbcrew_ts.pairing_rate_limits WHERE starts_at<clock_timestamp()-interval '2 minutes'");
      return allowed;
    });
    if (!permitted) throw new NativeApiError(429, "pairing_rate_limited");
    if (hasProtoKey(input)) throw new NativeApiError(400, "invalid_input");
    const value = pairDeviceSchema.parse(input);
    return this.store.transaction(async db => {
      const { rows: [invite] } = await db.query<{ owner_id: string; consumed_at: Date | null; device_id: string | null;
        redemption_digest: string | null; redemption_receipt: unknown; valid: boolean; recoverable: boolean }>(`SELECT *,expires_at>clock_timestamp() AS valid,
        consumed_at>clock_timestamp()-interval '24 hours' AS recoverable
        FROM birbcrew_ts.device_pairings WHERE invitation_digest=$1 FOR UPDATE`, [sha256(value.invitation)]);
      if (!invite) throw new NativeApiError(401, "invalid_invitation");
      const digest = canonicalDigest({ deviceId: value.deviceId.toLowerCase(), bearerDigest: value.bearerDigest, name: value.name, platform: value.platform });
      if (invite.consumed_at) {
        if (!invite.recoverable || invite.redemption_digest !== digest) throw new NativeApiError(409, "invitation_consumed");
        return deviceSchema.parse(invite.redemption_receipt);
      }
      if (!invite.valid) throw new NativeApiError(401, "invitation_expired");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["device-limit:" + invite.owner_id]);
      const { rows: [count] } = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM birbcrew_ts.devices
        WHERE owner_id=$1 AND revoked_at IS NULL AND last_seen_at>clock_timestamp()-interval '180 days'`, [invite.owner_id]);
      if (count.count >= 32) throw new NativeApiError(429, "device_limit");
      const inserted = await db.query(`INSERT INTO birbcrew_ts.devices(device_id,owner_id,bearer_digest,name,platform)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(device_id) DO NOTHING`, [value.deviceId, invite.owner_id, Buffer.from(value.bearerDigest, "hex"), value.name, value.platform]);
      if (!inserted.rowCount) throw new NativeApiError(409, "device_conflict");
      const receipt = await this.get(db,invite.owner_id,value.deviceId);
      await db.query(`UPDATE birbcrew_ts.device_pairings SET consumed_at=clock_timestamp(),device_id=$2,redemption_digest=$3,redemption_receipt=$4
        WHERE invitation_digest=$1`, [sha256(value.invitation), value.deviceId, digest,JSON.stringify(receipt)]);
      return receipt;
    });
  }

  async get(db: PoolClient, ownerId: string, deviceId: string): Promise<Device> {
    const { rows: [row] } = await db.query(`SELECT ${deviceColumns} FROM birbcrew_ts.devices WHERE owner_id=$1 AND device_id=$2`, [ownerId, deviceId]);
    if (!row) throw new NativeApiError(404, "not_found");
    return deviceSchema.parse(row);
  }
  async list(db: PoolClient, ownerId: string) {
    const { rows } = await db.query(`SELECT ${deviceColumns} FROM birbcrew_ts.devices
      WHERE owner_id=$1 ORDER BY (revoked_at IS NULL AND last_seen_at>clock_timestamp()-interval '180 days') DESC,created_at DESC LIMIT 32`, [ownerId]);
    return { devices: rows.map(row => deviceSchema.parse(row)) };
  }
  async revoke(db: PoolClient, ownerId: string, deviceId: string) {
    const changed = await db.query(`UPDATE birbcrew_ts.devices SET revoked_at=coalesce(revoked_at,clock_timestamp())
      WHERE owner_id=$1 AND device_id=$2`, [ownerId, deviceId]);
    if (!changed.rowCount) throw new NativeApiError(404, "not_found");
    await this.unregisterPush(db,{ownerId,deviceId});
    return this.get(db, ownerId, deviceId);
  }
  async registerPush(db:PoolClient,actor:DeviceActor,input:unknown){
    const registration=pushRegistrationSchema.parse(input),device=await this.get(db,actor.ownerId,actor.deviceId);
    if(device.revokedAt!==null)throw unauthenticated();
    if(registration.topic!==(device.platform==="macos"?"com.birbcrew.CrewMac":"com.birbcrew.CrewIOS"))throw new NativeApiError(400,"invalid_input");
    // Every fresh confirmation supersedes earlier APNs responses, including
    // confirmation of the same token. Opt-out keeps the generation tombstone.
    await db.query(`INSERT INTO birbcrew_ts.device_push_registrations(owner_id,device_id,token,topic,environment) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(device_id) DO UPDATE SET generation=device_push_registrations.generation+1,token=excluded.token,
        topic=excluded.topic,environment=excluded.environment,active=true,registered_at=clock_timestamp(),disabled_at=NULL
      WHERE device_push_registrations.owner_id=excluded.owner_id`,[actor.ownerId,actor.deviceId,registration.token,registration.topic,registration.environment]);
    return {registered:true as const};
  }
  async unregisterPush(db:PoolClient,actor:DeviceActor){
    await db.query(`UPDATE birbcrew_ts.device_push_registrations SET active=false,token=NULL,disabled_at=clock_timestamp()
      WHERE owner_id=$1 AND device_id=$2 AND active`,[actor.ownerId,actor.deviceId]);
    return {registered:false as const};
  }

  /** One private connection bounds acquisition and read together; a failing DB closes observation. */
  async validForStream(authorization: string | undefined): Promise<boolean> {
    const token = parseDeviceBearer(authorization);
    const client = new Client({ ...this.store.pool.options, password: this.store.pool.options.password,
      connectionTimeoutMillis: 900, statement_timeout: 900, query_timeout: 900 });
    client.on("error", () => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      await client.connect();
      const { rows: [raw] } = await client.query(`SELECT owner_id,bearer_digest,
        revoked_at IS NULL AND last_seen_at>clock_timestamp()-interval '180 days'
        AND EXISTS(SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active') AS valid
        FROM birbcrew_ts.devices WHERE device_id=$1`, [token.deviceId]);
      if (!raw) return false;
      const row = authRow.parse(raw);
      return row.valid && row.bearer_digest.length === token.digest.length && timingSafeEqual(row.bearer_digest, token.digest);
    };
    try {
      return await Promise.race([read(), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 1000); })]);
    } catch { return false; }
    finally { clearTimeout(timer); client.connection.stream.destroy(); void client.end().catch(() => {}); }
  }
}

/** Observation alone owns this timer. Disconnecting stops auth checks, never the owner's job. */
export function watchDeviceAuthorization(auth: DeviceAuth, authorization: string | undefined, close: () => void) {
  let stopped=false,busy=false;
  const timer=setInterval(() => {
    if (stopped || busy) return;
    busy=true;
    void auth.validForStream(authorization).catch(() => false).then(valid => {
      busy=false;
      if (!stopped && !valid) { stopped=true;clearInterval(timer);close(); }
    });
  },2000);
  timer.unref();
  return () => {stopped=true;clearInterval(timer);};
}

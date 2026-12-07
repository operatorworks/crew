import { z } from "zod";
import { digestSchema, utf8Text } from "./jobs.ts";

export const deviceIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"DeviceId">();
export const pairingSecretSchema = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
export const deviceSchema = z.strictObject({ deviceId: deviceIdSchema, name: utf8Text(200).min(1),
  platform: z.enum(["macos", "ios", "ipados"]), createdAt: z.iso.datetime(), lastSeenAt: z.iso.datetime(), revokedAt: z.iso.datetime().nullable() });
export const revokedDeviceSchema = deviceSchema.extend({revokedAt:z.iso.datetime()});
export const pairDeviceSchema = z.strictObject({ invitation: pairingSecretSchema, deviceId: deviceIdSchema,
  bearerDigest: digestSchema, name: utf8Text(200).min(1), platform: deviceSchema.shape.platform });
export const pushRegistrationSchema = z.strictObject({ token: z.string().regex(/^(?:[a-f0-9]{2}){32,100}$/),
  topic: z.enum(["com.birbcrew.CrewMac", "com.birbcrew.CrewIOS"]), environment: z.enum(["sandbox", "production"]) });
export const deviceRoutes = {
  pairDevice: { method: "POST", path: "/v1/devices/pair", public: true, body: pairDeviceSchema, response: deviceSchema, statuses: [201], command: true, native: true },
  createPairing: { method: "POST", path: "/v1/devices/pairings", body: z.strictObject({}),
    response: z.strictObject({ invitation: pairingSecretSchema, expiresAt: z.iso.datetime() }), statuses: [201], command: true, native: true },
  listDevices: { method: "GET", path: "/v1/devices", response: z.strictObject({ devices: z.array(deviceSchema).max(32) }), statuses: [200], command: false, native: true },
  revokeDevice: { method: "POST", path: "/v1/devices/{deviceId}/revoke", body: z.strictObject({}), response: revokedDeviceSchema, statuses: [200], command: true, native: true },
  registerPush: { method: "PUT", path: "/v1/devices/current/push", body: pushRegistrationSchema,
    response: z.strictObject({ registered: z.literal(true) }), statuses: [200], command: true, native: true },
  unregisterPush: { method: "DELETE", path: "/v1/devices/current/push",
    response: z.strictObject({ registered: z.literal(false) }), statuses: [200], command: true, native: true },
} as const;
export type Device = z.infer<typeof deviceSchema>;
export type PairDevice = z.infer<typeof pairDeviceSchema>;

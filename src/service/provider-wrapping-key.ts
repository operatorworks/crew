import {openProviderSecret,type ProviderBinding} from "./provider-secrets.ts";
import {constants} from "node:fs";
import {open} from "node:fs/promises";
import {join} from "node:path";

export async function installationKey(version = Number(process.env.CREW_PROVIDER_KEY_VERSION ?? 1)) {
  const directory = process.env.CREDENTIALS_DIRECTORY;
  if (!directory) throw new Error("provider_configuration_unavailable");
  if (!Number.isSafeInteger(version) || version < 1 || version > 2147483647)
    throw new Error("provider_configuration_unavailable");
  let file;
  try {
    file = await open(join(directory,"crew-provider-key-v"+version),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== 32 || (stat.mode & 0o077) !== 0 ||
        (stat.uid !== 0 && stat.uid !== process.getuid?.())) throw new Error("provider_configuration_unavailable");
    return {key:await file.readFile(),version};
  } catch { throw new Error("provider_configuration_unavailable"); }
  finally { await file?.close(); }
}

type EncryptedSlot = ProviderBinding & Parameters<typeof openProviderSecret>[1];

export async function scopedSecretFields(row:EncryptedSlot, names:readonly string[]) {
  const {key} = await installationKey(row.version);
  try {
    const plain = openProviderSecret(row,row,new Map([[row.version,key]]));
    try {
      const parsed = JSON.parse(plain.toString());
      return Object.fromEntries(names.map(name => {
        if (typeof parsed[name] !== "string" || !parsed[name]) throw new Error("provider_secret_unavailable");
        return [name,parsed[name] as string];
      }));
    } finally { plain.fill(0); }
  } finally { key.fill(0); }
}

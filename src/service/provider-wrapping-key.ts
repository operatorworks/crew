import {constants} from "node:fs";
import {open} from "node:fs/promises";
import {join} from "node:path";

export async function installationKey(version:number) {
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

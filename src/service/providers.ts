import { readLiveProfiles } from "./accounts.ts";
import { claudeBindings } from "./claude-catalog.ts";
import { configureLiveAccounts } from "./live-profiles.ts";
import type { MemberProfile } from "./profiles.ts";

/** Validate the configuration once, then prepare each credential-owning route independently. */
const accounts = readLiveProfiles(process.env);
export const profiles = new Map<string, MemberProfile>();
for (const [engine, account] of Object.entries(accounts)) {
  try {
    const bindings = await configureLiveAccounts({[engine]:account}, process.env);
    for (const [name, profile] of bindings) profiles.set(name, profile);
  } catch {
    console.error(`Configured ${engine} account unavailable`);
  }
}
if (!profiles.size) throw new Error("No configured account is available");
export const discovery = claudeBindings(profiles);

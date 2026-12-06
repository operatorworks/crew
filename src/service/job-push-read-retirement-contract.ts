import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { pushReadPermissionTarget, pushReadTarget, publicationReadTerminal, publicationReconciledCompletion, publicationReconciledRetirement } from "./job-publication-readback-contract.ts";

const terminal = z.strictObject({ target: pushReadTarget, terminal: publicationReadTerminal });
/** Private committed facts, never caller-supplied physical deletion authority.
 * An immutable settled nonselection differs from a selected, unacknowledged read. */
export const pushReadRetirementInspection = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("held"), target: pushReadTarget, reason: z.literal("not_terminal") }),
  terminal.extend({ kind: z.literal("nonselected") }),
  terminal.extend({ kind: z.literal("selected") }),
  terminal.extend({ kind: z.literal("acknowledged"), completion: publicationReconciledCompletion, acknowledgment: publicationReconciledRetirement }),
]).refine(value => {
  if (value.kind === "held") return true;
  if (canonicalDigest(pushReadPermissionTarget(value.terminal.receipt.permission)) !== canonicalDigest(value.target)) return false;
  if (value.kind === "nonselected") return true;
  if (value.terminal.kind !== "read" || value.terminal.receipt.observation.kind !== "verified") return false;
  return value.kind === "selected" ||
    canonicalDigest(value.completion.evidence.read) === canonicalDigest(value.terminal.receipt) &&
    canonicalDigest(value.acknowledgment.retired.receipt.completion) === canonicalDigest(value.completion);
});

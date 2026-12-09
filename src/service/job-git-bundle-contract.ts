import { z } from "zod";
import { gitObjectId } from "./job-git-objects.ts";

export const gitBundleRequest = z.strictObject({ bundleId: z.uuid().overwrite(value => value.toLowerCase()), commit: gitObjectId });
export const gitBundleReceipt = gitBundleRequest.extend({ version: z.literal(1), bytes: z.int().positive().max(5 * 1024 ** 3),
  digest: z.string().regex(/^[a-f0-9]{64}$/) });

export const gitBundleRef = (request: z.infer<typeof gitBundleRequest>) => `refs/crew/export/${request.bundleId}`;

/** Only a complete v3 bundle with one pinned tip and no prerequisites or
 * optional capabilities can cross into the runtime. Git checks the pack too. */
export function gitBundleHeader(request: z.infer<typeof gitBundleRequest>) {
  return Buffer.from(`# v3 git bundle\n@object-format=${request.commit.format}\n${request.commit.hex} ${gitBundleRef(request)}\n\n`);
}

import { githubRepositorySchema, utf8Text } from "@birbcrew/client/contract";
import { z } from "zod";

const input = z.strictObject({ repository: githubRepositorySchema, text: utf8Text(65536) });
export const repositoryMentionSchema = z.strictObject({ kind: z.enum(["github_url", "repository_name"]), offsetUtf16: z.int().nonnegative(), text: z.string().min(1).max(2048) });

/** Select only an exact name in owner text, never a query in another URL. The
 * returned span addresses the original, unnormalized UTF-16 string. */
export function ownerRepositoryMention(value: unknown) {
  const { repository, text } = input.parse(value), links = [...text.matchAll(/(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:[^\s<>"`]+|git@[^\s<>"`]+/gu)];
  const matches: z.infer<typeof repositoryMentionSchema>[] = [];
  for (const link of links) {
    const raw = /^https:\/\/github\.com(?::443)?\/([^/?#]+)\/([^/?#]+)/i.exec(link[0]);
    if (!raw) continue;
    const rawName = raw[2].replace(/[)\]},;]+$/, "");
    const name = githubRepositorySchema.safeParse({ host: "github.com", owner: raw[1], name: rawName });
    if (!name.success || name.data.owner !== repository.owner || name.data.name !== repository.name) continue;
    const url = new URL(link[0].replace(/[)\]},;]+$/, ""));
    const [, owner = "", repo = ""] = url.pathname.split("/");
    if (url.protocol !== "https:" || url.hostname !== repository.host || url.port || url.username || url.password ||
        owner.toLowerCase() !== repository.owner || repo.toLowerCase() !== repository.name) continue;
    const prefix = raw[0].length - raw[1].length - raw[2].length - 1;
    matches.push(repositoryMentionSchema.parse({ kind: "github_url", offsetUtf16: link.index + prefix, text: `${raw[1]}/${rawName}` }));
  }
  let linkIndex = 0;
  for (const token of text.matchAll(/(?<![A-Za-z0-9_./:@%+-])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/gu)) {
    while (links[linkIndex] && links[linkIndex].index + links[linkIndex][0].length <= token.index) linkIndex++;
    const link = links[linkIndex];
    if (link && token.index >= link.index && token.index < link.index + link[0].length) continue;
    const before = text[token.index - 1] ?? "", after = text[token.index + token[0].length] ?? "";
    if (/[A-Za-z0-9_./:@%+-]/.test(before) || /[A-Za-z0-9_./:@%+-]/.test(after)) continue;
    const [owner, name] = token[0].split("/"), parsed = githubRepositorySchema.safeParse({ host: "github.com", owner, name });
    if (parsed.success && parsed.data.owner === repository.owner && parsed.data.name === repository.name) {
      matches.push(repositoryMentionSchema.parse({ kind: "repository_name", offsetUtf16: token.index, text: token[0] }));
    }
  }
  return matches.sort((a, b) => a.offsetUtf16 - b.offsetUtf16)[0] ?? null;
}

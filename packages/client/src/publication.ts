import { z } from "zod";
import { utf8Text } from "./text.ts";

const component = z.string().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/).refine(value => value !== "." && value !== "..")
  .overwrite(value => value.toLowerCase());
export const githubRepositorySchema = z.strictObject({ host: z.literal("github.com"), owner: component, name: component }).brand<"GitHubRepository">();
export type GitHubRepository = z.infer<typeof githubRepositorySchema>;

export const githubBranchSchema = utf8Text(240).min(1).refine(value => !/[\p{Cc}\s~^:?*\[\\]/u.test(value) &&
  !value.startsWith("-") && !value.includes("..") && !value.includes("@{") && value !== "@" &&
  value.split("/").every(part => part.length > 0 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock")));

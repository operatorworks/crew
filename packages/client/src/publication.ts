import { z } from "zod";

const component = z.string().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/).refine(value => value !== "." && value !== "..")
  .overwrite(value => value.toLowerCase());
export const githubRepositorySchema = z.strictObject({ host: z.literal("github.com"), owner: component, name: component }).brand<"GitHubRepository">();
export type GitHubRepository = z.infer<typeof githubRepositorySchema>;

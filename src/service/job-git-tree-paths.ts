import { z } from "zod";
import { utf8Text } from "@birbcrew/client/contract";
import { candidateEntry, candidatePath } from "./job-candidate-tree.ts";
import { gitSourceTree } from "./job-git-source-tree.ts";

type Entry = z.infer<typeof candidateEntry>;
type File = Readonly<Extract<Entry,{ kind: "file" }>>;
export type GitTreeResolution = { kind: "file"; entry: File } | { kind: "directory"; path: string } |
  { kind: "missing"; path: string } | { kind: "not_directory"; entry: File };
const path = z.union([z.literal("."),candidatePath]);
const relativePath = z.strictObject({ directory: path, relative: utf8Text(4096).min(1)
  .refine(value => !value.startsWith("/") && !value.includes("\\") && !value.includes("\0")) });

/** Resolve only the verified tree's entries. Host files, checkout contents and
 * Git configuration cannot contribute a target or change a symlink's meaning. */
export class GitTreePaths {
  private readonly entries = new Map<string,Readonly<Entry>>();
  private readonly paths: Array<{ text: string; bytes: Buffer }>;
  constructor(input: unknown) {
    const source = gitSourceTree.parse(input);
    for (const entry of source.entries) { Object.freeze(entry.gitBlob); this.entries.set(entry.path,Object.freeze(entry)); }
    this.paths = source.entries.map(entry => ({ text: entry.path, bytes: Buffer.from(entry.path) }));
  }
  private directory(path: string) {
    const prefix = path + "/", bytes = Buffer.from(prefix); let low = 0, high = this.paths.length;
    while (low < high) {
      const middle = Math.floor((low+high)/2);
      if (Buffer.compare(this.paths[middle].bytes,bytes) < 0) low = middle+1; else high = middle;
    }
    return this.paths[low]?.text.startsWith(prefix) ?? false;
  }
  resolve(input: unknown): GitTreeResolution {
    const requested = path.parse(input);
    return this.walk(requested === "." ? [] : requested.split("/").reverse());
  }
  resolveFrom(input: unknown): GitTreeResolution {
    const value = relativePath.parse(input);
    return this.walk((value.directory === "." ? value.relative : value.directory + "/" + value.relative).split("/").reverse());
  }
  private walk(pending: string[]): GitTreeResolution {
    const resolved: string[] = [];
    let expansions = 0, steps = 0;
    while (pending.length) {
      if (++steps > 65536) throw new Error("repository_path_unproven");
      const part = pending.pop(); if (!part || part === ".") continue;
      if (part === "..") { if (!resolved.length) throw new Error("repository_path_unproven"); resolved.pop(); continue; }
      const full = [...resolved,part].join("/"), entry = this.entries.get(full);
      if (entry?.kind === "symlink") {
        if (++expansions > 64) throw new Error("repository_path_unproven");
        pending.push(...entry.target.split("/").reverse()); continue;
      }
      if (entry?.kind === "file") return pending.length ? { kind: "not_directory", entry } : { kind: "file", entry };
      if (!this.directory(full)) return { kind: "missing", path: full };
      resolved.push(part);
    }
    return { kind: "directory", path: resolved.join("/") || "." };
  }
}

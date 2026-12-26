import { Octokit } from "@octokit/rest";
import * as core from "@actions/core";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

// Each `git grep` over a large checkout can take hundreds of megabytes. Model
// tool calls fan out searches concurrently, so run only a couple at a time.
export const MAX_CONCURRENT_WORKSPACE_GREPS = 2;

let grepsInFlight = 0;
const grepWaiters: Array<() => void> = [];

async function withGrepSlot<T>(run: () => Promise<T>): Promise<T> {
  if (grepsInFlight < MAX_CONCURRENT_WORKSPACE_GREPS) grepsInFlight++;
  else await new Promise<void>((resolve) => grepWaiters.push(resolve));
  try {
    return await run();
  } finally {
    // Hand the slot straight to the next waiter so the count never drifts.
    const next = grepWaiters.shift();
    if (next) next();
    else grepsInFlight--;
  }
}

export class GitUtils {
  private octokit: Octokit;
  private contents = new Map<string, Promise<string>>();
  private treePaths = new Map<string, Promise<string[]>>();
  private searches = new Map<string, Promise<string[]>>();
  private workspace: string;

  constructor(octokit: Octokit, workspace = process.env.GITHUB_WORKSPACE) {
    if (!workspace || !existsSync(join(workspace, ".git"))) {
      throw new Error("Robin repository search requires actions/checkout");
    }
    this.octokit = octokit;
    this.workspace = workspace;
  }

  async getPullRequestDiff(baseRef: string, headRef: string): Promise<string> {
    try {
      await exec("git", ["-C", this.workspace, "merge-base", baseRef, headRef]);
    } catch {
      throw new Error("Robin requires the complete pull request history; configure actions/checkout with fetch-depth: 0");
    }
    // `--no-ext-diff` covers external diff drivers; `--no-textconv` covers the
    // separate textconv mechanism, which a `diff=<driver>` attribute in the
    // checked-out tree can otherwise reach. Reading the diff must never execute
    // anything the pull request brought with it.
    const {stdout} = await exec("git", ["-C", this.workspace, "diff", "--no-ext-diff", "--no-textconv", "--no-color", `${baseRef}...${headRef}`, "--"], {
      encoding: "utf8",
      maxBuffer: 100 * 1024 * 1024,
    });
    return stdout;
  }

  /**
   * Compute the incremental diff between a previously reviewed commit and the
   * current PR head. Tries local git first, then GitHub's compare API; falls
   * back gracefully with a reason if the prior commit was force-pushed away.
   */
  async getIncrementalDiff(
    owner: string,
    repo: string,
    fromSha: string,
    toSha: string
  ): Promise<{diff: string; unavailableReason?: string}> {
    if (fromSha === toSha) {
      return {diff: "", unavailableReason: `Head commit ${toSha.slice(0, 7)} is unchanged since the previous Robin review.`};
    }
    if (/^[0-9a-f]{40}$/i.test(fromSha) && /^[0-9a-f]{40}$/i.test(toSha)) {
      try {
        const {stdout} = await exec(
          "git",
          ["-C", this.workspace, "diff", "--no-ext-diff", "--no-textconv", "--no-color", `${fromSha}..${toSha}`, "--"],
          {encoding: "utf8", maxBuffer: 50 * 1024 * 1024}
        );
        return {diff: stdout};
      } catch {
        // Prior commit may not exist locally (e.g. force-push); fall back to GitHub compare API.
      }
    }
    try {
      const response = await this.octokit.rest.repos.compareCommitsWithBasehead({
        owner,
        repo,
        basehead: `${fromSha}...${toSha}`,
        mediaType: {format: "diff"},
      });
      const diff = typeof response.data === "string" ? response.data : "";
      return {diff};
    } catch (error) {
      core.warning(`Could not compute incremental diff (${fromSha.slice(0, 7)}..${toSha.slice(0, 7)}): ${error}`);
      return {
        diff: "",
        unavailableReason: `Incremental diff from ${fromSha.slice(0, 7)} to ${toSha.slice(0, 7)} is unavailable (branch may have been force-pushed or rewritten).`,
      };
    }
  }

  async getFileContent(owner: string, repo: string, path: string, ref: string): Promise<string> {
    const key = `${owner}/${repo}@${ref}:${path}`;
    if (!this.contents.has(key)) this.contents.set(key, this.fetchFileContent(owner, repo, path, ref));
    return this.contents.get(key) as Promise<string>;
  }

  async getTreePaths(owner: string, repo: string, ref: string): Promise<string[]> {
    const key = `${owner}/${repo}@${ref}`;
    if (!this.treePaths.has(key)) {
      const pending = this.fetchTreePaths(owner, repo, ref).catch((error) => {
        this.treePaths.delete(key);
        core.warning(`Tree listing failed for ${owner}/${repo}@${ref}; later chunks will retry: ${error}`);
        return [];
      });
      this.treePaths.set(key, pending);
    }
    return this.treePaths.get(key) as Promise<string[]>;
  }

  async searchPaths(owner: string, repo: string, query: string): Promise<string[]> {
    const key = `${owner}/${repo}:${query}`;
    if (!this.searches.has(key)) this.searches.set(key, this.searchWorkspace(query));
    return this.searches.get(key) as Promise<string[]>;
  }

  private async fetchFileContent(owner: string, repo: string, path: string, ref: string): Promise<string> {
    // Only immutable object IDs are eligible: a same-named local branch need
    // not belong to the repository/ref requested through the API.
    if (/^[0-9a-f]{40}$/i.test(ref)) {
      try {
        const {stdout: entry} = await exec("git", ["-C", this.workspace, "ls-tree", "-z", ref, "--", `:(literal)${path}`], {
          encoding: "utf8", maxBuffer: 1024 * 1024,
        });
        const match = /^(100644|100755) blob ([0-9a-f]{40})\t([^\0]*)\0$/.exec(entry);
        // GitHub follows symlinks. Read only regular blobs locally, leaving
        // symlinks, submodules and missing objects on the existing API path.
        if (match && match[3] === path) {
          const {stdout} = await exec("git", ["-C", this.workspace, "cat-file", "blob", match[2]], {
            encoding: "utf8", maxBuffer: 1024 * 1024,
          });
          return stdout;
        }
      } catch {
        // An API-only ref or oversized blob retains the previous behavior.
      }
    }
    try {
      const {data} = await this.octokit.rest.repos.getContent({owner, repo, path, ref});
      return "content" in data ? Buffer.from(data.content, "base64").toString("utf-8") : "";
    } catch {
      return "";
    }
  }

  private async searchWorkspace(query: string): Promise<string[]> {
    try {
      const {stdout} = await withGrepSlot(() => exec("git", ["-C", this.workspace, "grep", "-l", "-z", "-F", "-e", query, "HEAD", "--"], {
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      }));
      return stdout.split("\0").filter(Boolean).map((path) => path.replace(/^HEAD:/, ""));
    } catch (error) {
      if ((error as {code?: number}).code === 1) return [];
      throw new Error(`Local repository search failed: ${error}`);
    }
  }

  private async fetchTreePaths(owner: string, repo: string, ref: string): Promise<string[]> {
    if (/^[0-9a-f]{40}$/i.test(ref)) {
      try {
        const {stdout} = await exec("git", ["-C", this.workspace, "ls-tree", "-r", "-z", "--full-tree", ref], {
          encoding: "utf8", maxBuffer: 10 * 1024 * 1024,
        });
        return stdout.split("\0").filter(Boolean).flatMap((entry) => {
          const match = /^\d+ blob [0-9a-f]{40}\t([\s\S]*)$/.exec(entry);
          return match ? [match[1]] : [];
        });
      } catch {
        // A shallow/API-only checkout still uses the existing remote reader.
      }
    }
    const { data } = await this.octokit.rest.git.getTree({owner, repo, tree_sha: ref, recursive: "true"});
    if (data.truncated) core.warning(`Tree listing for ${owner}/${repo}@${ref} was truncated`);
    return data.tree.filter((item) => item.type === "blob" && item.path).map((item) => item.path as string);
  }
}

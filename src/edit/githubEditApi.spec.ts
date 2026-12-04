import { afterEach, describe, expect, it, vi } from "vitest";
import { setTestLocale, chineseBundle } from "../core/localizationTestUtils";
import {
  commitFilesToPrBranch,
  encodeRefPath,
  fetchPrEditHead,
  fetchRepoFileTree,
  PrEditConflictError,
  PrEditPermissionError,
} from "./githubEditApi";

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("githubEditApi", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setTestLocale();
  });

  it("encodes branch segments cleanly without turning / into %2F and rejects unsafe paths", () => {
    expect(encodeRefPath("feat/inline-edit/part #1")).toBe("feat/inline-edit/part%20%231");
    expect(() => encodeRefPath("")).toThrow();
    expect(() => encodeRefPath("feat/../main")).toThrow();
    expect(() => encodeRefPath("feat//main")).toThrow();
  });

  it("fetches PR edit head metadata including cross-fork info and throws when fork repo is deleted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            node: {
              number: 18,
              state: "OPEN",
              headRefName: "feat/slash/branch",
              headRefOid: "abc123",
              isCrossRepository: true,
              maintainerCanModify: true,
              viewerDidAuthor: false,
              repository: { nameWithOwner: "upstream/repo" },
              headRepository: { nameWithOwner: "fork-user/repo" },
            },
          },
        }),
      }),
    );

    const head = await fetchPrEditHead("tok", "PR_18");
    expect(head).toEqual({
      number: 18,
      state: "OPEN",
      repo: "upstream/repo",
      headRepo: "fork-user/repo",
      headRefName: "feat/slash/branch",
      headRefOid: "abc123",
      isCrossRepository: true,
      maintainerCanModify: true,
      viewerDidAuthor: false,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            node: {
              number: 19,
              state: "OPEN",
              headRefName: "gone",
              headRefOid: "def",
              isCrossRepository: true,
              maintainerCanModify: false,
              viewerDidAuthor: false,
              repository: { nameWithOwner: "upstream/repo" },
              headRepository: null,
            },
          },
        }),
      }),
    );
    await expect(fetchPrEditHead("tok", "PR_19")).rejects.toThrow("head repository no longer exists");
  });

  it("fetches repository blob paths and preserves truncated flag", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          truncated: true,
          tree: [
            { path: "src", type: "tree" },
            { path: "src/a.ts", type: "blob" },
            { path: "README.md", type: "blob" },
          ],
        }),
      }),
    );

    const result = await fetchRepoFileTree("tok", "fork/repo", "head-oid");
    expect(result).toEqual({ paths: ["src/a.ts", "README.md"], truncated: true });
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(
      "https://api.github.com/repos/fork/repo/git/trees/head-oid?recursive=1",
    );
  });

  it("pushes multi-file single commit via Git Data API to cross-fork headRepo with encoded slash branch and force:false", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/git/commits/head-oid")) {
        return { ok: true, status: 200, json: async () => ({ tree: { sha: "base-tree-sha" } }) } as Response;
      }
      if (url.endsWith("/git/blobs")) {
        const idx = fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/git/blobs")).length;
        return { ok: true, status: 201, json: async () => ({ sha: `blob-${idx}` }) } as Response;
      }
      if (url.endsWith("/git/trees")) {
        return { ok: true, status: 201, json: async () => ({ sha: "new-tree-sha" }) } as Response;
      }
      if (url.endsWith("/git/commits")) {
        return { ok: true, status: 201, json: async () => ({ sha: "new-commit-sha" }) } as Response;
      }
      if (url.includes("/git/refs/heads/")) {
        return { ok: true, status: 200, json: async () => ({ ref: "refs/heads/feat/sub/branch" }) } as Response;
      }
      throw new Error(`Unexpected url: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await commitFilesToPrBranch("tok", {
      headRepo: "contributor/fork",
      headRefName: "feat/sub/branch",
      baseHeadOid: "head-oid",
      message: "Edit PR #12",
      files: [
        { path: "src/a.ts", content: enc("hello A") },
        { path: "README.md", content: enc("hello B") },
      ],
      isCrossRepository: true,
      maintainerCanModify: true,
      viewerDidAuthor: false,
    });

    expect(res).toEqual({ commitSha: "new-commit-sha" });
    const calls = fetchMock.mock.calls.map(([u, init]) => [String(u), init?.method, init?.body]);
    expect(calls[0]).toEqual(["https://api.github.com/repos/contributor/fork/git/commits/head-oid", "GET", undefined]);
    expect(JSON.parse(String(calls[3][2]))).toEqual({
      base_tree: "base-tree-sha",
      tree: [
        { path: "src/a.ts", mode: "100644", type: "blob", sha: "blob-1" },
        { path: "README.md", mode: "100644", type: "blob", sha: "blob-2" },
      ],
    });
    expect(JSON.parse(String(calls[4][2]))).toEqual({
      message: "Edit PR #12",
      tree: "new-tree-sha",
      parents: ["head-oid"],
    });
    expect(calls[5][0]).toBe("https://api.github.com/repos/contributor/fork/git/refs/heads/feat/sub/branch");
    expect(calls[5][1]).toBe("PATCH");
    expect(JSON.parse(String(calls[5][2]))).toEqual({ sha: "new-commit-sha", force: false });
  });

  it("throws PrEditConflictError on non-fast-forward 422 and never retries with force:true", async () => {
    setTestLocale("zh-cn", chineseBundle());
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/git/commits/head-oid")) {
        return { ok: true, status: 200, json: async () => ({ tree: { sha: "base-tree" } }) } as Response;
      }
      if (url.endsWith("/git/blobs")) {
        return { ok: true, status: 201, json: async () => ({ sha: "blob-1" }) } as Response;
      }
      if (url.endsWith("/git/trees")) {
        return { ok: true, status: 201, json: async () => ({ sha: "tree-1" }) } as Response;
      }
      if (url.endsWith("/git/commits")) {
        return { ok: true, status: 201, json: async () => ({ sha: "commit-1" }) } as Response;
      }
      return {
        ok: false,
        status: 422,
        json: async () => ({ message: "Update is not a fast forward" }),
      } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      commitFilesToPrBranch("tok", {
        headRepo: "acme/repo",
        headRefName: "feat/x",
        baseHeadOid: "head-oid",
        message: "Edit",
        files: [{ path: "a.ts", content: enc("x") }],
        isCrossRepository: false,
        maintainerCanModify: true,
        viewerDidAuthor: true,
      }),
    ).rejects.toBeInstanceOf(PrEditConflictError);

    const patchCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
    expect(patchCalls).toHaveLength(1);
    expect(JSON.parse(String(patchCalls[0][1]?.body)).force).toBe(false);
  });

  it("preserves GitHub branch-protection 422 error detail instead of reporting a fast-forward conflict", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/git/commits/head-oid")) {
        return { ok: true, status: 200, json: async () => ({ tree: { sha: "base-tree" } }) } as Response;
      }
      if (url.endsWith("/git/blobs")) {
        return { ok: true, status: 201, json: async () => ({ sha: "blob-1" }) } as Response;
      }
      if (url.endsWith("/git/trees")) {
        return { ok: true, status: 201, json: async () => ({ sha: "tree-1" }) } as Response;
      }
      if (url.endsWith("/git/commits")) {
        return { ok: true, status: 201, json: async () => ({ sha: "commit-1" }) } as Response;
      }
      return {
        ok: false,
        status: 422,
        json: async () => ({ message: "Protected branch update failed" }),
      } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const err = await commitFilesToPrBranch("tok", {
      headRepo: "acme/repo",
      headRefName: "feat/x",
      baseHeadOid: "head-oid",
      message: "Edit",
      files: [{ path: "a.ts", content: enc("x") }],
      isCrossRepository: false,
      maintainerCanModify: true,
      viewerDidAuthor: true,
    }).catch((e: unknown) => e);

    expect(err).not.toBeInstanceOf(PrEditConflictError);
    expect((err as Error).message).toContain("Protected branch update failed");
  });

  it("throws PrEditPermissionError with clear message when fork maintainerCanModify is false", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/git/commits/head-oid")) {
          return { ok: true, status: 200, json: async () => ({ tree: { sha: "base-tree" } }) };
        }
        return { ok: false, status: 403, json: async () => ({ message: "Resource not accessible by integration" }) };
      }),
    );

    await expect(
      commitFilesToPrBranch("tok", {
        headRepo: "fork/repo",
        headRefName: "main",
        baseHeadOid: "head-oid",
        message: "Edit",
        files: [{ path: "a.ts", content: enc("x") }],
        isCrossRepository: true,
        maintainerCanModify: false,
        viewerDidAuthor: false,
      }),
    ).rejects.toBeInstanceOf(PrEditPermissionError);
  });
});

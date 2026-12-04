import { afterEach, describe, expect, it, vi } from "vitest";
import { chineseBundle, setTestLocale } from "../core/localizationTestUtils";
import { FileTooLargeError } from "../github/github";
import {
  commitFilesToPrBranch,
  encodeRefPath,
  fetchEditableFile,
  fetchPrEditHead,
  fetchRepoFileTree,
  PrEditConflictError,
  PrEditPermissionError,
  PrEditSymlinkError,
} from "./githubEditApi";

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const toUrl = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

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

  it("fetches repository 100644/100755 blobs, filters out 120000 symlinks, and preserves truncated flag", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          truncated: true,
          tree: [
            { path: "src", type: "tree", mode: "040000" },
            { path: "src/a.ts", type: "blob", mode: "100644" },
            { path: "scripts/build.sh", type: "blob", mode: "100755" },
            { path: "current-link", type: "blob", mode: "120000" },
            { path: "README.md", type: "blob", mode: "100644" },
          ],
        }),
      }),
    );

    const result = await fetchRepoFileTree("tok", "fork/repo", "head-oid");
    expect(result).toEqual({ paths: ["src/a.ts", "scripts/build.sh", "README.md"], truncated: true });
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(
      "https://api.github.com/repos/fork/repo/git/trees/head-oid?recursive=1",
    );
  });

  it("fetchEditableFile decodes base64 files, rejects symlinks/non-files/oversize, and falls back on 403 too_large", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            type: "file",
            size: 5,
            encoding: "base64",
            content: Buffer.from("hello").toString("base64"),
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ type: "symlink", target: "real.ts" }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ type: "submodule" }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ type: "file", size: 3_000_000 }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 403,
          json: async () => ({ message: "too_large: exceeds 1MB" }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ "content-length": "4", "content-type": "text/plain" }),
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(enc("1.5m"));
              controller.close();
            },
          }),
        }),
    );

    const small = await fetchEditableFile("tok", "acme/repo", "a.ts", "head-1", 2_000_000);
    expect(new TextDecoder().decode(small.bytes)).toBe("hello");

    await expect(fetchEditableFile("tok", "acme/repo", "link", "head-1", 2_000_000)).rejects.toBeInstanceOf(PrEditSymlinkError);
    await expect(fetchEditableFile("tok", "acme/repo", "sub", "head-1", 2_000_000)).rejects.toThrow("not a regular file");
    await expect(fetchEditableFile("tok", "acme/repo", "big.txt", "head-1", 2_000_000)).rejects.toBeInstanceOf(FileTooLargeError);

    const largeText = await fetchEditableFile("tok", "acme/repo", "medium.txt", "head-1", 2_000_000);
    expect(new TextDecoder().decode(largeText.bytes)).toBe("1.5m");
  });

  it("preserves 100755 executable mode and pushes multi-file single commit to cross-fork headRepo", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = toUrl(input);
      if (url.endsWith("/git/commits/head-oid")) {
        return { ok: true, status: 200, json: async () => ({ tree: { sha: "base-tree-sha" } }) } as Response;
      }
      if (url.endsWith("/git/trees/base-tree-sha")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tree: [
              { path: "scripts", type: "tree", mode: "040000", sha: "scripts-tree-sha" },
              { path: "README.md", type: "blob", mode: "100644", sha: "readme-sha" },
            ],
          }),
        } as Response;
      }
      if (url.endsWith("/git/trees/scripts-tree-sha")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tree: [{ path: "run.sh", type: "blob", mode: "100755", sha: "run-sha" }],
          }),
        } as Response;
      }
      if (url.endsWith("/git/blobs")) {
        const idx = fetchMock.mock.calls.filter(([u]) => toUrl(u).endsWith("/git/blobs")).length;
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
        { path: "scripts/run.sh", content: enc("#!/bin/sh\necho hi\n") },
        { path: "README.md", content: enc("hello B") },
      ],
      isCrossRepository: true,
      maintainerCanModify: true,
      viewerDidAuthor: false,
    });

    expect(res).toEqual({ commitSha: "new-commit-sha" });
    const createTreeCall = fetchMock.mock.calls.find(([u, init]) => toUrl(u).endsWith("/git/trees") && init?.method === "POST");
    expect(JSON.parse(String(createTreeCall![1]!.body))).toEqual({
      base_tree: "base-tree-sha",
      tree: [
        { path: "scripts/run.sh", mode: "100755", type: "blob", sha: "blob-1" },
        { path: "README.md", mode: "100644", type: "blob", sha: "blob-2" },
      ],
    });
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(toUrl(patchCall![0])).toBe("https://api.github.com/repos/contributor/fork/git/refs/heads/feat/sub/branch");
    expect(JSON.parse(String(patchCall![1]!.body))).toEqual({ sha: "new-commit-sha", force: false });
  });

  it("rejects remote 120000 symlink during commit before creating blobs", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = toUrl(input);
      if (url.endsWith("/git/commits/head-oid")) {
        return { ok: true, status: 200, json: async () => ({ tree: { sha: "base-tree" } }) } as Response;
      }
      if (url.endsWith("/git/trees/base-tree")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ tree: [{ path: "link.txt", type: "blob", mode: "120000", sha: "link-sha" }] }),
        } as Response;
      }
      throw new Error(`Unexpected url: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      commitFilesToPrBranch("tok", {
        headRepo: "acme/repo",
        headRefName: "feat/x",
        baseHeadOid: "head-oid",
        message: "Edit",
        files: [{ path: "link.txt", content: enc("x") }],
        isCrossRepository: false,
        maintainerCanModify: true,
        viewerDidAuthor: true,
      }),
    ).rejects.toBeInstanceOf(PrEditSymlinkError);
    expect(fetchMock.mock.calls.some(([u]) => toUrl(u).endsWith("/git/blobs"))).toBe(false);
  });

  it("throws PrEditConflictError on non-fast-forward 422, preserves 422 protection message, and throws PrEditPermissionError on 403", async () => {
    setTestLocale("zh-cn", chineseBundle());
    const makeMock = (patchStatus: number, patchDetail: string) =>
      vi.fn<typeof fetch>(async (input) => {
        const url = toUrl(input);
        if (url.endsWith("/git/commits/head-oid")) {
          return { ok: true, status: 200, json: async () => ({ tree: { sha: "base-tree" } }) } as Response;
        }
        if (url.endsWith("/git/trees/base-tree")) {
          return { ok: true, status: 200, json: async () => ({ tree: [] }) } as Response;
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
        return { ok: false, status: patchStatus, json: async () => ({ message: patchDetail }) } as Response;
      });

    const inputPayload = {
      headRepo: "acme/repo",
      headRefName: "feat/x",
      baseHeadOid: "head-oid",
      message: "Edit",
      files: [{ path: "a.ts", content: enc("x") }],
      isCrossRepository: false,
      maintainerCanModify: true,
      viewerDidAuthor: true,
    };

    const conflictMock = makeMock(422, "Update is not a fast forward");
    vi.stubGlobal("fetch", conflictMock);
    await expect(commitFilesToPrBranch("tok", inputPayload)).rejects.toBeInstanceOf(PrEditConflictError);
    const patchCalls = conflictMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
    expect(patchCalls).toHaveLength(1);
    expect(JSON.parse(String(patchCalls[0][1]?.body)).force).toBe(false);

    vi.stubGlobal("fetch", makeMock(422, "Protected branch update failed"));
    const protectionErr = await commitFilesToPrBranch("tok", inputPayload).catch((e: unknown) => e);
    expect(protectionErr).not.toBeInstanceOf(PrEditConflictError);
    expect((protectionErr as Error).message).toContain("Protected branch update failed");

    vi.stubGlobal("fetch", makeMock(403, "Resource not accessible by integration"));
    await expect(
      commitFilesToPrBranch("tok", {
        ...inputPayload,
        headRepo: "fork/repo",
        isCrossRepository: true,
        maintainerCanModify: false,
        viewerDidAuthor: false,
      }),
    ).rejects.toBeInstanceOf(PrEditPermissionError);
  });
});

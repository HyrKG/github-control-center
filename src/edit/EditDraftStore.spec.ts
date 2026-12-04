import { describe, expect, it } from "vitest";
import { EditDraftStore } from "./EditDraftStore";
import { decodeEditUriParts, EDIT_URI_SCHEME, encodeEditUriParts, normalizeEditPath } from "./editUri";

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("editUri", () => {
  it("normalizes and round-trips ghcc-edit URIs, rejecting path traversal", () => {
    const parts = encodeEditUriParts({
      prId: "PR_1",
      repo: "owner/repo",
      headRepo: "fork/repo",
      prNumber: 7,
      path: "/src/feature/file.ts",
    });
    expect(parts.path).toBe("/src/feature/file.ts");
    expect(decodeEditUriParts(parts.path, parts.query)).toEqual({
      prId: "PR_1",
      repo: "owner/repo",
      headRepo: "fork/repo",
      prNumber: 7,
      path: "src/feature/file.ts",
    });

    expect(() => normalizeEditPath("../secret.ts")).toThrow();
    expect(() => normalizeEditPath("src/../secret.ts")).toThrow();
    expect(() => decodeEditUriParts("/a.ts", `prId=1`)).toThrow(EDIT_URI_SCHEME);
  });
});

describe("EditDraftStore", () => {
  it("tracks multi-file drafts and auto-clears dirty flag when reverted to baseline", () => {
    const store = new EditDraftStore();
    store.seedBaseline({
      prId: "PR_1",
      repo: "acme/repo",
      headRepo: "acme/repo",
      prNumber: 12,
      headRefName: "feat/x",
      baseHeadOid: "head-1",
      path: "src/a.ts",
      content: enc("original A"),
    });
    store.seedBaseline({
      prId: "PR_1",
      repo: "acme/repo",
      headRepo: "acme/repo",
      prNumber: 12,
      headRefName: "feat/x",
      baseHeadOid: "head-1",
      path: "README.md",
      content: enc("original readme"),
      isExtraFile: true,
    });

    expect(store.getDirtyCount("PR_1")).toBe(0);

    expect(store.writeDraft("PR_1", "src/a.ts", enc("edited A"))?.isDirty).toBe(true);
    expect(store.writeDraft("PR_1", "README.md", enc("edited readme"))?.isDirty).toBe(true);
    expect(store.getDirtyCount("PR_1")).toBe(2);
    expect([...store.getDirtyPaths("PR_1")].sort()).toEqual(["README.md", "src/a.ts"]);

    // Reverting back to exact original bytes auto-clears the dirty flag
    const reverted = store.writeDraft("PR_1", "src/a.ts", enc("original A"));
    expect(reverted?.isDirty).toBe(false);
    expect(store.hasDirtyFile("PR_1", "src/a.ts")).toBe(false);
    expect(store.getDirtyCount("PR_1")).toBe(1);
  });

  it("preserves dirty drafts when seedBaseline is called again and updates clean baselines", () => {
    const store = new EditDraftStore();
    store.seedBaseline({
      prId: "PR_1",
      repo: "acme/repo",
      headRepo: "acme/repo",
      prNumber: 1,
      headRefName: "feat/x",
      baseHeadOid: "oid-1",
      path: "src/dirty.ts",
      content: enc("v1"),
    });
    store.writeDraft("PR_1", "src/dirty.ts", enc("local edit"));

    const preserved = store.seedBaseline({
      prId: "PR_1",
      repo: "acme/repo",
      headRepo: "acme/repo",
      prNumber: 1,
      headRefName: "feat/x",
      baseHeadOid: "oid-2",
      path: "src/dirty.ts",
      content: enc("v2"),
    });
    expect(preserved.baseHeadOid).toBe("oid-1");
    expect(dec(store.getCurrentBytes(preserved))).toBe("local edit");
  });

  it("supports discarding single files, discarding an entire PR, and partial or full markCommitted", () => {
    const store = new EditDraftStore();
    for (const [path, text] of [["a.ts", "A0"], ["b.ts", "B0"]] as const) {
      store.seedBaseline({
        prId: "PR_1",
        repo: "acme/repo",
        headRepo: "acme/repo",
        prNumber: 1,
        headRefName: "feat/x",
        baseHeadOid: "oid-1",
        path,
        content: enc(text),
        isExtraFile: path === "b.ts",
      });
    }
    store.writeDraft("PR_1", "a.ts", enc("A1"));
    store.writeDraft("PR_1", "b.ts", enc("B1"));

    // Partial commit: a.ts committed, b.ts kept dirty and advanced to oid-2
    const updated = store.markCommitted("PR_1", new Set(["a.ts"]), "oid-1", "oid-2");
    expect(updated.map((e) => e.path)).toEqual(["a.ts"]);
    expect(store.hasDirtyFile("PR_1", "a.ts")).toBe(false);
    expect(dec(store.getEntry("PR_1", "a.ts")!.originalBytes)).toBe("A1");
    expect(store.getEntry("PR_1", "a.ts")!.baseHeadOid).toBe("oid-2");
    expect(store.hasDirtyFile("PR_1", "b.ts")).toBe(true);
    expect(store.getEntry("PR_1", "b.ts")!.baseHeadOid).toBe("oid-2");

    // Discard single file vs PR
    store.writeDraft("PR_1", "a.ts", enc("A2"));
    expect(store.discardFile("PR_1", "a.ts")?.path).toBe("a.ts");
    expect(store.hasDirtyFile("PR_1", "a.ts")).toBe(false);

    expect(store.discardPr("PR_1").map((e) => e.path)).toEqual(["b.ts"]);
    expect(store.getDirtyCount("PR_1")).toBe(0);

    expect(store.clear()).toHaveLength(2);
    expect(store.getEntry("PR_1", "a.ts")).toBeUndefined();
  });
});

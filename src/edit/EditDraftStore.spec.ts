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
    expect(() => decodeEditUriParts("/a.ts", "prId=1")).toThrow(EDIT_URI_SCHEME);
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

    expect(store.getDirtyFiles("PR_1")).toHaveLength(0);

    expect(store.writeDraft("PR_1", "src/a.ts", enc("edited A"))?.isDirty).toBe(true);
    expect(store.writeDraft("PR_1", "README.md", enc("edited readme"))?.isDirty).toBe(true);
    expect([...store.getDirtyPaths("PR_1")].sort()).toEqual(["README.md", "src/a.ts"]);

    // Reverting back to exact original bytes auto-clears the dirty flag
    const reverted = store.writeDraft("PR_1", "src/a.ts", enc("original A"));
    expect(reverted?.isDirty).toBe(false);
    expect(store.hasDirtyFile("PR_1", "src/a.ts")).toBe(false);
    expect(store.getDirtyFiles("PR_1").map((e) => e.path)).toEqual(["README.md"]);
  });

  it("preserves dirty drafts and newer committed baselines when seedBaseline receives superseded SHAs", () => {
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

    // Commit advances oid-1 -> oid-2; stale oid-1 cannot overwrite oid-2 baseline or head resolution
    store.markCommitted("PR_1", new Map([["src/dirty.ts", enc("local edit")]]), "oid-1", "oid-2");
    expect(store.resolveHeadOid("PR_1", "oid-1")).toBe("oid-2");
    expect(store.resolveHeadOid("PR_1", "oid-2")).toBe("oid-2");

    const keptNewer = store.seedBaseline({
      prId: "PR_1",
      repo: "acme/repo",
      headRepo: "acme/repo",
      prNumber: 1,
      headRefName: "feat/x",
      baseHeadOid: "oid-1",
      path: "src/dirty.ts",
      content: enc("stale v1"),
    });
    expect(keptNewer.baseHeadOid).toBe("oid-2");
    expect(dec(keptNewer.originalBytes)).toBe("local edit");

    // Genuinely new remote head oid-3 retires the overlay
    expect(store.resolveHeadOid("PR_1", "oid-3")).toBe("oid-3");
    expect(store.resolveHeadOid("PR_1", "oid-1")).toBe("oid-1");
  });

  it("preserves concurrent in-flight edits in markCommitted while advancing baseline to committed bytes and newHeadOid", () => {
    const store = new EditDraftStore();
    store.seedBaseline({
      prId: "PR_1",
      repo: "acme/repo",
      headRepo: "acme/repo",
      prNumber: 1,
      headRefName: "feat/x",
      baseHeadOid: "oid-1",
      path: "a.ts",
      content: enc("A0"),
    });
    store.writeDraft("PR_1", "a.ts", enc("A1-committed"));
    const snapshot = new Map([["a.ts", enc("A1-committed")]]);

    // User saves A2 while the commit request for A1 is still in flight
    store.writeDraft("PR_1", "a.ts", enc("A2-in-flight"));

    const updated = store.markCommitted("PR_1", snapshot, "oid-1", "oid-2");
    expect(updated).toHaveLength(1);
    const entry = store.getEntry("PR_1", "a.ts")!;
    expect(dec(entry.originalBytes)).toBe("A1-committed");
    expect(dec(entry.draftBytes!)).toBe("A2-in-flight");
    expect(entry.baseHeadOid).toBe("oid-2");
    expect(store.hasDirtyFile("PR_1", "a.ts")).toBe(true);
  });

  it("supports discarding single files, discarding an entire PR, partial markCommitted, and clear()", () => {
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
    const updated = store.markCommitted("PR_1", new Map([["a.ts", enc("A1")]]), "oid-1", "oid-2");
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
    expect(store.getDirtyFiles("PR_1")).toHaveLength(0);

    expect(store.clear()).toHaveLength(2);
    expect(store.getEntry("PR_1", "a.ts")).toBeUndefined();
    expect(store.resolveHeadOid("PR_1", "oid-1")).toBe("oid-1");
  });
});

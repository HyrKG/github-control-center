import type * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IPullRequest } from "../core/types";
import { toPrUri } from "../review/PrContentProvider";
import { EditDraftStore } from "./EditDraftStore";
import * as githubEditApi from "./githubEditApi";
import { PrEditController } from "./PrEditController";
import { PrEditBaseContentProvider, PrEditFileSystem, toEditBaseUri, toEditUri } from "./PrEditFileSystem";

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const host = vi.hoisted(() => ({
  activeTextEditor: undefined as { document: { uri: vscode.Uri } } | undefined,
  textDocuments: [] as Array<{ uri: vscode.Uri; isDirty: boolean; save: () => Promise<boolean> }>,
  tabGroupsAll: [] as Array<{ tabs: Array<{ input: unknown }> }>,
  tabGroupsClose: vi.fn(async () => true),
  showTextDocument: vi.fn(),
  showWarningMessage: vi.fn(),
  showInformationMessage: vi.fn(),
  showErrorMessage: vi.fn(),
  showQuickPick: vi.fn(),
  showInputBox: vi.fn(),
  executeCommand: vi.fn(),
  withProgress: vi.fn(async (_opts: unknown, task: () => Promise<unknown>) => task()),
}));

vi.mock("vscode", async (importOriginal) => {
  const original = await importOriginal<typeof vscode>();
  return {
    ...original,
    window: {
      get activeTextEditor() { return host.activeTextEditor; },
      tabGroups: {
        get all() { return host.tabGroupsAll; },
        close: host.tabGroupsClose,
      },
      showTextDocument: host.showTextDocument,
      showWarningMessage: host.showWarningMessage,
      showInformationMessage: host.showInformationMessage,
      showErrorMessage: host.showErrorMessage,
      showQuickPick: host.showQuickPick,
      showInputBox: host.showInputBox,
      withProgress: host.withProgress,
    },
    workspace: {
      get textDocuments() { return host.textDocuments; },
    },
    commands: {
      executeCommand: host.executeCommand,
    },
  };
});

const basePr: IPullRequest = {
  id: "PR_42",
  number: 42,
  title: "Fix bug",
  url: "https://github.com/acme/repo/pull/42",
  repo: "acme/repo",
  headRepo: "fork/repo",
  author: "octocat",
  isDraft: false,
  createdAt: "2026-07-01T00:00:00Z",
  ciState: "SUCCESS",
  reviewDecision: null,
  viewerReviewState: null,
  headRefName: "feat/fix",
  baseRefOid: "base-oid",
  headRefOid: "head-1",
  additions: 5,
  deletions: 2,
};

function createHarness() {
  const store = new EditDraftStore();
  const onDraftsChanged = vi.fn();
  const onPrCommitted = vi.fn();
  const fileSystem = new PrEditFileSystem(store, onDraftsChanged);
  const baseContentProvider = new PrEditBaseContentProvider(store);
  const fetchFileSpy = vi.spyOn(githubEditApi, "fetchEditableFile").mockResolvedValue({
    bytes: enc("remote content"),
    contentType: "text/plain",
  });
  const findPatch = vi.fn(async () => ({ path: "src/new.ts", previousPath: "src/old.ts" }));
  const controller = new PrEditController({
    store,
    fileSystem,
    baseContentProvider,
    requireToken: async () => "tok",
    findPr: (id) => (id === basePr.id ? basePr : undefined),
    findFileNode: (_id, filePath) =>
      filePath === "src/deleted.ts"
        ? { kind: "file", pr: basePr, file: { path: filePath, changeType: "DELETED", additions: 0, deletions: 4, viewedState: "UNVIEWED" } }
        : filePath === "src/app.ts"
          ? { kind: "file", pr: basePr, file: { path: filePath, changeType: "MODIFIED", additions: 2, deletions: 1, viewedState: "UNVIEWED" } }
          : undefined,
    findPatch,
    onDraftsChanged,
    onPrCommitted,
  });
  return { store, fileSystem, baseContentProvider, controller, fetchFileSpy, onDraftsChanged, onPrCommitted };
}

describe("PrEditController", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    host.activeTextEditor = undefined;
    host.textDocuments.length = 0;
    host.tabGroupsAll.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks deleted, binary/image, and symlink files before opening an editor", async () => {
    const { controller, fetchFileSpy } = createHarness();

    await controller.openPrFile({
      kind: "file",
      pr: basePr,
      file: { path: "src/deleted.ts", changeType: "DELETED", additions: 0, deletions: 4, viewedState: "UNVIEWED" },
    });
    await controller.openPrFile({
      kind: "file",
      pr: basePr,
      file: { path: "assets/icon.png", changeType: "MODIFIED", additions: 0, deletions: 0, viewedState: "UNVIEWED" },
    });
    await controller.openPrFile({
      kind: "file",
      pr: basePr,
      file: { path: "sounds/hit.ogg", changeType: "MODIFIED", additions: 0, deletions: 0, viewedState: "UNVIEWED" },
    });
    expect(fetchFileSpy).not.toHaveBeenCalled();

    fetchFileSpy.mockResolvedValueOnce({ bytes: Uint8Array.of(0x00, 0x01, 0x02), contentType: "application/octet-stream" });
    await controller.openPrFile({
      kind: "file",
      pr: basePr,
      file: { path: "data/blob", changeType: "MODIFIED", additions: 1, deletions: 0, viewedState: "UNVIEWED" },
    });

    fetchFileSpy.mockResolvedValueOnce({ bytes: Uint8Array.of(0x4f, 0x67, 0x67, 0x53), contentType: "audio/ogg" });
    await controller.openPrFile({
      kind: "file",
      pr: basePr,
      file: { path: "data/audio-blob", changeType: "MODIFIED", additions: 1, deletions: 0, viewedState: "UNVIEWED" },
    });

    fetchFileSpy.mockRejectedValueOnce(new githubEditApi.PrEditSymlinkError("link.ts", false));
    await controller.openPrFile({
      kind: "file",
      pr: basePr,
      file: { path: "link.ts", changeType: "MODIFIED", additions: 1, deletions: 0, viewedState: "UNVIEWED" },
    });

    expect(host.showTextDocument).not.toHaveBeenCalled();
    expect(host.showWarningMessage).toHaveBeenCalledTimes(6);
  });

  it("opens editable doc from LEFT renamed ghcc-pr URI using head path and fork headRepo", async () => {
    const { controller, fetchFileSpy } = createHarness();
    const leftUri = toPrUri({
      prId: basePr.id,
      repo: basePr.repo,
      prNumber: basePr.number,
      path: "src/old.ts",
      sha: basePr.baseRefOid,
      headOid: basePr.headRefOid,
      side: "LEFT",
      isEmpty: false,
    });

    await controller.openFromPrUri(leftUri);

    expect(fetchFileSpy).toHaveBeenCalledWith("tok", "fork/repo", "src/new.ts", "head-1", 2 * 1024 * 1024);
    expect(host.showTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({ scheme: "ghcc-edit", path: "/src/new.ts" }),
      { preview: false },
    );
  });

  it("browses truncated repo file tree, opens extra file as draft, and views current baseline diff", async () => {
    const { controller, store } = createHarness();
    vi.spyOn(githubEditApi, "fetchPrEditHead").mockResolvedValue({
      number: 42,
      state: "OPEN",
      repo: "acme/repo",
      headRepo: "fork/repo",
      headRefName: "feat/fix",
      headRefOid: "head-1",
      isCrossRepository: true,
      maintainerCanModify: true,
      viewerDidAuthor: false,
    });
    vi.spyOn(githubEditApi, "fetchRepoFileTree").mockResolvedValue({
      paths: ["src/app.ts", "docs/notes.md"],
      truncated: true,
    });
    host.showQuickPick.mockResolvedValueOnce({ label: "docs/notes.md" });

    await controller.openRepoFile(basePr);

    expect(host.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("truncated"));
    const entry = store.getEntry(basePr.id, "docs/notes.md");
    expect(entry?.isExtraFile).toBe(true);

    const editUri = toEditUri(entry!);
    await controller.viewCurrentDiff(editUri);
    expect(host.executeCommand).toHaveBeenCalledWith(
      "vscode.diff",
      toEditBaseUri(entry!),
      editUri,
      "notes.md (Working Draft · PR #42)",
      { preview: true },
    );
  });

  it("commits multi-file drafts in one commit, uses committed head overlay for stale sidebar polls, and saves dirty tabs first", async () => {
    const { controller, store, fileSystem, fetchFileSpy, onPrCommitted } = createHarness();
    store.seedBaseline({
      prId: basePr.id,
      repo: basePr.repo,
      headRepo: "fork/repo",
      prNumber: basePr.number,
      headRefName: "feat/fix",
      baseHeadOid: "head-1",
      path: "src/app.ts",
      content: enc("old app"),
    });
    store.seedBaseline({
      prId: basePr.id,
      repo: basePr.repo,
      headRepo: "fork/repo",
      prNumber: basePr.number,
      headRefName: "feat/fix",
      baseHeadOid: "head-1",
      path: "README.md",
      content: enc("old readme"),
      isExtraFile: true,
    });
    const appUri = toEditUri(store.getEntry(basePr.id, "src/app.ts")!);
    fileSystem.writeFile(appUri, enc("unsaved edit"));
    fileSystem.writeFile(toEditUri(store.getEntry(basePr.id, "README.md")!), enc("new readme"));

    host.textDocuments.push({
      uri: appUri,
      isDirty: true,
      save: vi.fn(async () => {
        fileSystem.writeFile(appUri, enc("new app"));
        return true;
      }),
    });

    host.showQuickPick.mockImplementationOnce(async (items: Array<{ entry: unknown }>) => items);
    host.showInputBox.mockResolvedValueOnce("  Apply review fixes  ");
    vi.spyOn(githubEditApi, "fetchPrEditHead").mockResolvedValueOnce({
      number: 42,
      state: "OPEN",
      repo: "acme/repo",
      headRepo: "fork/repo",
      headRefName: "feat/fix",
      headRefOid: "head-1",
      isCrossRepository: true,
      maintainerCanModify: true,
      viewerDidAuthor: false,
    });
    const commitSpy = vi.spyOn(githubEditApi, "commitFilesToPrBranch").mockResolvedValueOnce({
      commitSha: "head-2",
    });

    await controller.commitPr(basePr);

    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(commitSpy.mock.calls[0][1]).toMatchObject({
      headRepo: "fork/repo",
      headRefName: "feat/fix",
      baseHeadOid: "head-1",
      message: "Apply review fixes",
      files: [
        { path: "README.md", content: enc("new readme") },
        { path: "src/app.ts", content: enc("new app") },
      ],
    });
    expect(store.getDirtyFiles(basePr.id)).toHaveLength(0);
    expect(dec(store.getEntry(basePr.id, "src/app.ts")!.originalBytes)).toBe("new app");
    expect(onPrCommitted).toHaveBeenCalledWith(basePr.id, "head-2");

    // Re-open same file while sidebar still carries stale head-1 -> never rolls back to head-1!
    fetchFileSpy.mockClear();
    await controller.openPrFile({
      kind: "file",
      pr: basePr, // still headRefOid: "head-1"
      file: { path: "src/app.ts", changeType: "MODIFIED", additions: 2, deletions: 1, viewedState: "UNVIEWED" },
    });
    expect(fetchFileSpy).not.toHaveBeenCalled();
    expect(dec(fileSystem.readFile(appUri))).toBe("new app");

    // Open a different file while sidebar still carries stale head-1 -> fetches at head-2 and commits cleanly!
    fetchFileSpy.mockResolvedValueOnce({ bytes: enc("other at head-2"), contentType: "text/plain" });
    await controller.openPrFile({
      kind: "file",
      pr: basePr,
      file: { path: "src/other.ts", changeType: "MODIFIED", additions: 1, deletions: 0, viewedState: "UNVIEWED" },
    });
    expect(fetchFileSpy).toHaveBeenCalledWith("tok", "fork/repo", "src/other.ts", "head-2", 2 * 1024 * 1024);
    expect(store.getEntry(basePr.id, "src/other.ts")?.baseHeadOid).toBe("head-2");
  });

  it("preserves concurrent in-flight edits saved while network commit is running", async () => {
    const { controller, store, fileSystem } = createHarness();
    const entry = store.seedBaseline({
      prId: basePr.id, repo: basePr.repo, headRepo: "fork/repo", prNumber: 42,
      headRefName: "feat/fix", baseHeadOid: "head-1", path: "src/app.ts", content: enc("v0"),
    });
    const uri = toEditUri(entry);
    fileSystem.writeFile(uri, enc("v1"));

    host.showInputBox.mockResolvedValueOnce("Commit v1");
    vi.spyOn(githubEditApi, "fetchPrEditHead").mockResolvedValueOnce({
      number: 42, state: "OPEN", repo: "acme/repo", headRepo: "fork/repo",
      headRefName: "feat/fix", headRefOid: "head-1", isCrossRepository: false, maintainerCanModify: true, viewerDidAuthor: true,
    });
    let resolveCommit!: (result: githubEditApi.ICommitFilesResult) => void;
    vi.spyOn(githubEditApi, "commitFilesToPrBranch").mockImplementationOnce(
      () => new Promise((resolve) => { resolveCommit = resolve; }),
    );

    const commitPromise = controller.commitPr(basePr);
    await vi.waitFor(() => expect(resolveCommit).toBeTypeOf("function"));

    // User saves v2 while commit v1 is in flight
    fileSystem.writeFile(uri, enc("v2"));
    resolveCommit({ commitSha: "head-2" });
    await commitPromise;

    expect(store.hasDirtyFile(basePr.id, "src/app.ts")).toBe(true);
    expect(dec(fileSystem.readFile(uri))).toBe("v2");
    expect(dec(store.getEntry(basePr.id, "src/app.ts")!.originalBytes)).toBe("v1");
    expect(store.getEntry(basePr.id, "src/app.ts")!.baseHeadOid).toBe("head-2");
  });

  it("preserves all drafts on closed/merged PRs, remote head conflicts, and commit API errors (422/403)", async () => {
    const { controller, store, fileSystem, onPrCommitted } = createHarness();
    const entry = store.seedBaseline({
      prId: basePr.id,
      repo: basePr.repo,
      headRepo: "fork/repo",
      prNumber: basePr.number,
      headRefName: "feat/fix",
      baseHeadOid: "head-1",
      path: "src/app.ts",
      content: enc("old app"),
    });
    fileSystem.writeFile(toEditUri(entry), enc("new app"));

    // 1. Empty commit message blocked
    host.showInputBox.mockResolvedValueOnce("   ");
    await controller.commitPr(basePr);
    expect(store.getDirtyFiles(basePr.id)).toHaveLength(1);

    // 2. Merged PR blocked with drafts preserved
    host.showInputBox.mockResolvedValueOnce("Fix");
    vi.spyOn(githubEditApi, "fetchPrEditHead").mockResolvedValueOnce({
      number: 42,
      state: "MERGED",
      repo: "acme/repo",
      headRepo: "fork/repo",
      headRefName: "feat/fix",
      headRefOid: "head-1",
      isCrossRepository: false,
      maintainerCanModify: true,
      viewerDidAuthor: true,
    });
    await controller.commitPr(basePr);
    expect(host.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("Your local drafts were kept"));
    expect(store.getDirtyFiles(basePr.id)).toHaveLength(1);

    // 3. Remote head moved since edit began -> conflict preserves drafts
    host.showInputBox.mockResolvedValueOnce("Fix");
    vi.spyOn(githubEditApi, "fetchPrEditHead").mockResolvedValueOnce({
      number: 42,
      state: "OPEN",
      repo: "acme/repo",
      headRepo: "fork/repo",
      headRefName: "feat/fix",
      headRefOid: "head-2",
      isCrossRepository: false,
      maintainerCanModify: true,
      viewerDidAuthor: true,
    });
    await controller.commitPr(basePr);
    expect(host.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("newer commits on GitHub"));
    expect(store.getDirtyFiles(basePr.id)).toHaveLength(1);

    // 4. API throws PrEditConflictError (422) / PrEditPermissionError (403) -> preserves drafts
    for (const err of [new githubEditApi.PrEditConflictError("feat/fix"), new githubEditApi.PrEditPermissionError("denied", "denied")]) {
      host.showInputBox.mockResolvedValueOnce("Fix");
      vi.spyOn(githubEditApi, "fetchPrEditHead").mockResolvedValueOnce({
        number: 42, state: "OPEN", repo: "acme/repo", headRepo: "fork/repo",
        headRefName: "feat/fix", headRefOid: "head-1", isCrossRepository: false, maintainerCanModify: true, viewerDidAuthor: true,
      });
      vi.spyOn(githubEditApi, "commitFilesToPrBranch").mockRejectedValueOnce(err);
      await controller.commitPr(basePr);
      expect(store.getDirtyFiles(basePr.id)).toHaveLength(1);
    }
    expect(onPrCommitted).not.toHaveBeenCalled();
  });

  it("reverts dirty open editor docs on discard and closes ghcc-edit tabs on clear()", async () => {
    const { controller, store, fileSystem } = createHarness();
    const entryA = store.seedBaseline({
      prId: basePr.id, repo: basePr.repo, headRepo: basePr.repo, prNumber: 42,
      headRefName: "feat/fix", baseHeadOid: "head-1", path: "a.ts", content: enc("a0"),
    });
    const entryB = store.seedBaseline({
      prId: basePr.id, repo: basePr.repo, headRepo: basePr.repo, prNumber: 42,
      headRefName: "feat/fix", baseHeadOid: "head-1", path: "b.ts", content: enc("b0"),
    });
    const uriA = toEditUri(entryA);
    const uriB = toEditUri(entryB);
    fileSystem.writeFile(uriA, enc("a1"));
    fileSystem.writeFile(uriB, enc("b1"));

    const docA = { uri: uriA, isDirty: true, save: vi.fn(async () => true) };
    const docB = { uri: uriB, isDirty: true, save: vi.fn(async () => true) };
    host.textDocuments.push(docA, docB);

    host.showWarningMessage.mockImplementationOnce(async (_msg: string, _opts: unknown, action: string) => action);
    await controller.discardFile({ prId: basePr.id, path: "a.ts" });
    expect(store.getDirtyFiles(basePr.id).map((e) => e.path)).toEqual(["b.ts"]);
    expect(host.showTextDocument).toHaveBeenCalledWith(docA, { preview: false, preserveFocus: false });
    expect(host.executeCommand).toHaveBeenCalledWith("workbench.action.files.revert");

    host.showTextDocument.mockClear();
    host.executeCommand.mockClear();
    host.showWarningMessage.mockImplementationOnce(async (_msg: string, _opts: unknown, action: string) => action);
    await controller.discardPr(basePr);
    expect(store.getDirtyFiles(basePr.id)).toHaveLength(0);
    expect(host.showTextDocument).toHaveBeenCalledWith(docB, { preview: false, preserveFocus: false });
    expect(host.executeCommand).toHaveBeenCalledWith("workbench.action.files.revert");

    const editTab = { input: { uri: uriA } };
    const diffTab = { input: { original: toEditBaseUri(entryA), modified: uriA } };
    const unrelatedTab = { input: { uri: { scheme: "file", path: "/local.ts" } } };
    host.tabGroupsAll.push({ tabs: [editTab, diffTab, unrelatedTab] });

    fileSystem.writeFile(uriA, enc("a2"));
    controller.clear();
    expect(store.getEntry(basePr.id, "a.ts")).toBeUndefined();
    expect(host.tabGroupsClose).toHaveBeenCalledExactlyOnceWith([editTab, diffTab], true);
  });
});

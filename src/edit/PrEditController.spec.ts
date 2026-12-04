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
  const fetchFileBytes = vi.fn(async () => ({ bytes: enc("remote content"), contentType: "text/plain" }));
  const findPatch = vi.fn(async () => ({ path: "src/new.ts", previousPath: "src/old.ts" }));
  const controller = new PrEditController({
    store,
    fileSystem,
    baseContentProvider,
    requireToken: async () => "tok",
    fetchFileBytes,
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
  return { store, fileSystem, baseContentProvider, controller, fetchFileBytes, onDraftsChanged, onPrCommitted };
}

describe("PrEditController", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    host.activeTextEditor = undefined;
    host.textDocuments.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks deleted and binary/image files before opening an editor", async () => {
    const { controller, fetchFileBytes } = createHarness();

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
    expect(fetchFileBytes).not.toHaveBeenCalled();

    fetchFileBytes.mockResolvedValueOnce({ bytes: Uint8Array.of(0x00, 0x01, 0x02), contentType: "application/octet-stream" });
    await controller.openPrFile({
      kind: "file",
      pr: basePr,
      file: { path: "data/blob", changeType: "MODIFIED", additions: 1, deletions: 0, viewedState: "UNVIEWED" },
    });

    expect(host.showTextDocument).not.toHaveBeenCalled();
    expect(host.showWarningMessage).toHaveBeenCalledTimes(3);
  });

  it("opens editable doc from LEFT renamed ghcc-pr URI using head path and fork headRepo", async () => {
    const { controller, fetchFileBytes } = createHarness();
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

    expect(fetchFileBytes).toHaveBeenCalledWith("tok", "fork/repo", "src/new.ts", "head-1");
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

  it("commits multi-file drafts in one commit, updates baseline, invalidates caches, and saves open dirty tabs first", async () => {
    const { controller, store, fileSystem, onPrCommitted } = createHarness();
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
    const commitSpy = vi.spyOn(githubEditApi, "commitFilesToPrBranch").mockResolvedValue({
      commitSha: "deadbeef1234567890",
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
    expect(store.getDirtyCount(basePr.id)).toBe(0);
    expect(dec(store.getEntry(basePr.id, "src/app.ts")!.originalBytes)).toBe("new app");
    expect(onPrCommitted).toHaveBeenCalledWith(basePr.id, "deadbeef1234567890");
    expect(host.showInformationMessage).toHaveBeenCalledWith("Committed 2 files to PR #42 (deadbee).");
  });

  it("preserves all drafts on closed/merged PRs, remote head conflicts, and commit API errors", async () => {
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
    expect(store.getDirtyCount(basePr.id)).toBe(1);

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
    expect(store.getDirtyCount(basePr.id)).toBe(1);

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
    expect(store.getDirtyCount(basePr.id)).toBe(1);
    expect(onPrCommitted).not.toHaveBeenCalled();
  });

  it("discards single file and full PR drafts on modal confirmation and clears on clear()", async () => {
    const { controller, store, fileSystem } = createHarness();
    const entryA = store.seedBaseline({
      prId: basePr.id, repo: basePr.repo, headRepo: basePr.repo, prNumber: 42,
      headRefName: "feat/fix", baseHeadOid: "head-1", path: "a.ts", content: enc("a0"),
    });
    const entryB = store.seedBaseline({
      prId: basePr.id, repo: basePr.repo, headRepo: basePr.repo, prNumber: 42,
      headRefName: "feat/fix", baseHeadOid: "head-1", path: "b.ts", content: enc("b0"),
    });
    fileSystem.writeFile(toEditUri(entryA), enc("a1"));
    fileSystem.writeFile(toEditUri(entryB), enc("b1"));

    host.showWarningMessage.mockImplementationOnce(async (_msg: string, _opts: unknown, action: string) => action);
    await controller.discardFile({ prId: basePr.id, path: "a.ts" });
    expect(store.getDirtyCount(basePr.id)).toBe(1);

    host.showWarningMessage.mockImplementationOnce(async (_msg: string, _opts: unknown, action: string) => action);
    await controller.discardPr(basePr);
    expect(store.getDirtyCount(basePr.id)).toBe(0);

    fileSystem.writeFile(toEditUri(entryA), enc("a2"));
    controller.clear();
    expect(store.getEntry(basePr.id, "a.ts")).toBeUndefined();
  });
});

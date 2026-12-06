import * as vscode from "vscode";
import { audioMimeType } from "../core/audioMedia";
import { toErrorMessage } from "../core/errors";
import type { IPrFilePatch, IPullRequest } from "../core/types";
import { FileTooLargeError } from "../github/github";
import { fromPrUri } from "../review/PrContentProvider";
import { PR_URI_SCHEME } from "../review/prUri";
import { imageMimeType } from "../review/PrImagePreview";
import type { IFileNode } from "../tree/PrSidebarViewProvider";
import type { EditDraftStore } from "./EditDraftStore";
import { EDIT_URI_SCHEME } from "./editUri";
import {
  fetchEditableFile,
  fetchPrEditHead,
  fetchRepoFileTree,
  PrEditSymlinkError,
  type IPrEditHead,
} from "./githubEditApi";
import { runCommitWorkflow, warnClosedPr } from "./prCommitFlow";
import {
  closeAllEditTabs,
  findDirtyDraftDocs,
  fromEditUri,
  isBinaryContent,
  isBinaryOrImagePath,
  MAX_EDIT_FILE_BYTES,
  revertDirtyDraftDocs,
  type PrEditBaseContentProvider,
  type PrEditFileSystem,
  toEditBaseUri,
  toEditUri,
} from "./PrEditFileSystem";

export interface IPrEditControllerDeps {
  store: EditDraftStore;
  fileSystem: PrEditFileSystem;
  baseContentProvider: PrEditBaseContentProvider;
  requireToken(): Promise<string>;
  findPr(prId: string): IPullRequest | undefined;
  findFileNode(prId: string, filePath: string): IFileNode | undefined;
  findPatch(key: { id: string; repo: string; number: number; headRefOid: string }, path: string): Promise<IPrFilePatch | undefined>;
  onDraftsChanged(): void;
  onPrCommitted(prId: string, newHeadOid: string): void;
}

type PrLike = Pick<IPullRequest, "id" | "number" | "repo" | "headRepo" | "headRefName" | "headRefOid">;

export function asUri(target: unknown): vscode.Uri | undefined {
  return target && typeof target === "object" && "scheme" in target ? (target as vscode.Uri) : undefined;
}

export class PrEditController {
  private readonly inFlightPrIds = new Set<string>();

  constructor(private readonly deps: IPrEditControllerDeps) {}

  async openPrFile(node: IFileNode): Promise<void> {
    if (node.file.changeType === "DELETED") {
      void vscode.window.showWarningMessage(vscode.l10n.t("Cannot edit \"{0}\" because it was deleted in this PR.", node.file.path));
      return;
    }
    await this.openEditablePath(node.pr, node.file.path, undefined, false);
  }

  async openFromPrUri(uri: vscode.Uri): Promise<void> {
    const ref = fromPrUri(uri);
    if ((ref.side === "RIGHT" && ref.isEmpty) || this.deps.findFileNode(ref.prId, ref.path)?.file.changeType === "DELETED") {
      void vscode.window.showWarningMessage(vscode.l10n.t("Cannot edit \"{0}\" because it was deleted in this PR.", ref.path));
      return;
    }
    let targetPath = ref.path;
    try {
      if (ref.side === "LEFT") {
        const patch = await this.deps.findPatch({ id: ref.prId, repo: ref.repo, number: ref.prNumber, headRefOid: ref.headOid }, ref.path);
        targetPath = patch?.path ?? ref.path;
        if (this.deps.findFileNode(ref.prId, targetPath)?.file.changeType === "DELETED") {
          void vscode.window.showWarningMessage(vscode.l10n.t("Cannot edit \"{0}\" because it was deleted in this PR.", targetPath));
          return;
        }
      }
      const pr = this.deps.findPr(ref.prId);
      if (pr) {
        await this.openEditablePath(pr, targetPath, undefined, false);
        return;
      }
      const head = await fetchPrEditHead(await this.deps.requireToken(), ref.prId);
      if (!warnClosedPr(head)) {
        return;
      }
      await this.openEditablePath({ id: ref.prId, ...head }, targetPath, head, false);
    } catch (error) {
      void vscode.window.showErrorMessage(vscode.l10n.t("Failed to open \"{0}\" for editing: {1}", targetPath, toErrorMessage(error)));
    }
  }

  openExtraDraftFile(pr: IPullRequest, path: string): Promise<void> {
    return this.openEditablePath(pr, path, undefined, true);
  }

  async openRepoFile(pr: IPullRequest): Promise<void> {
    try {
      const token = await this.deps.requireToken();
      const head = await fetchPrEditHead(token, pr.id);
      if (!warnClosedPr(head)) {
        return;
      }
      const tree = await fetchRepoFileTree(token, head.headRepo, head.headRefOid);
      if (!tree.paths.length) {
        void vscode.window.showInformationMessage(vscode.l10n.t("No files found on branch \"{0}\".", head.headRefName));
        return;
      }
      if (tree.truncated) {
        void vscode.window.showWarningMessage(vscode.l10n.t("The repository file tree was truncated by GitHub; some deep files may be missing."));
      }
      const dirtyPaths = this.deps.store.getDirtyPaths(pr.id);
      const picked = await vscode.window.showQuickPick(
        tree.paths.map((filePath) => ({ label: filePath, ...(dirtyPaths.has(filePath) ? { description: vscode.l10n.t("unsaved PR draft") } : {}) })),
        {
          placeHolder: vscode.l10n.t("Pick a file in {0} ({1}) to edit…", head.headRepo, head.headRefName),
          title: tree.truncated
            ? vscode.l10n.t("Edit repository file — PR #{0} (list truncated)", pr.number)
            : vscode.l10n.t("Edit repository file — PR #{0}", pr.number),
          matchOnDescription: true,
        },
      );
      if (picked) {
        await this.openEditablePath(pr, picked.label, head, !this.deps.findFileNode(pr.id, picked.label));
      }
    } catch (error) {
      void vscode.window.showErrorMessage(vscode.l10n.t("Failed to browse repository files: {0}", toErrorMessage(error)));
    }
  }

  async viewCurrentDiff(target?: vscode.Uri): Promise<void> {
    const editUri = this.resolveEditUri(target);
    if (!editUri) {
      return;
    }
    const ref = fromEditUri(editUri);
    if (!this.deps.store.getEntry(ref.prId, ref.path)) {
      void vscode.window.showInformationMessage(vscode.l10n.t("Open the PR file again to view its baseline diff."));
      return;
    }
    const basename = ref.path.slice(ref.path.lastIndexOf("/") + 1);
    const title = vscode.l10n.t("{0} (Working Draft · PR #{1})", basename, ref.prNumber);
    await vscode.commands.executeCommand("vscode.diff", toEditBaseUri(ref), editUri, title, { preview: true });
  }

  async discardFile(target?: vscode.Uri | { prId: string; path: string }): Promise<void> {
    const resolved = this.resolveFileTarget(target);
    if (!resolved) {
      return;
    }
    const hasDirtyDoc = findDirtyDraftDocs(resolved.prId, resolved.path).length > 0;
    if (!this.deps.store.hasDirtyFile(resolved.prId, resolved.path) && !hasDirtyDoc) {
      void vscode.window.showInformationMessage(vscode.l10n.t("No uncommitted draft changes for \"{0}\".", resolved.path));
      return;
    }
    const discard = vscode.l10n.t("Discard");
    const choice = await vscode.window.showWarningMessage(vscode.l10n.t("Discard uncommitted changes to \"{0}\"?", resolved.path), { modal: true }, discard);
    if (choice !== discard) {
      return;
    }
    const reverted = this.deps.store.discardFile(resolved.prId, resolved.path);
    if (reverted) {
      this.deps.fileSystem.notifyChanged([reverted]);
    }
    await revertDirtyDraftDocs(resolved.prId, resolved.path);
    this.deps.onDraftsChanged();
  }

  async discardPr(target: IPullRequest | { id: string; repo: string; number: number }): Promise<void> {
    const dirtyFiles = this.deps.store.getDirtyFiles(target.id);
    const dirtyDocs = findDirtyDraftDocs(target.id);
    const dirtyCount = new Set([...dirtyFiles.map((file) => file.path), ...dirtyDocs.map((doc) => fromEditUri(doc.uri).path)]).size;
    if (!dirtyCount) {
      void vscode.window.showInformationMessage(vscode.l10n.t("No pending edits to discard."));
      return;
    }
    const discardAll = vscode.l10n.t("Discard All");
    const prompt = dirtyCount === 1
      ? vscode.l10n.t("Discard 1 uncommitted file edit on PR #{0}?", target.number)
      : vscode.l10n.t("Discard {0} uncommitted file edits on PR #{1}?", dirtyCount, target.number);
    if ((await vscode.window.showWarningMessage(prompt, { modal: true }, discardAll)) !== discardAll) {
      return;
    }
    this.deps.fileSystem.notifyChanged(this.deps.store.discardPr(target.id));
    await revertDirtyDraftDocs(target.id);
    this.deps.onDraftsChanged();
  }

  async commitPr(target?: IPullRequest | vscode.Uri): Promise<void> {
    const prTarget = this.resolvePrTarget(target);
    if (!prTarget || this.inFlightPrIds.has(prTarget.prId)) {
      return;
    }
    this.inFlightPrIds.add(prTarget.prId);
    try {
      await runCommitWorkflow(this.deps, prTarget.prId, prTarget.prNumber);
    } finally {
      this.inFlightPrIds.delete(prTarget.prId);
    }
  }

  clear(): void {
    this.deps.fileSystem.notifyDeleted(this.deps.store.clear());
    this.deps.onDraftsChanged();
    void closeAllEditTabs();
  }

  private async openEditablePath(pr: PrLike, path: string, liveHead: IPrEditHead | undefined, isExtraFile: boolean): Promise<void> {
    if (isBinaryOrImagePath(path)) {
      void vscode.window.showWarningMessage(vscode.l10n.t("Cannot edit binary or image file \"{0}\" inline.", path));
      return;
    }
    try {
      const targetHeadRepo = liveHead?.headRepo ?? pr.headRepo ?? pr.repo;
      const targetHeadRefName = liveHead?.headRefName ?? pr.headRefName;
      const targetHeadOid = liveHead?.headRefOid ?? this.deps.store.resolveHeadOid(pr.id, pr.headRefOid);
      const existing = this.deps.store.getEntry(pr.id, path);
      if (existing && (existing.draftBytes !== undefined || existing.baseHeadOid === targetHeadOid)) {
        await vscode.window.showTextDocument(toEditUri(existing), { preview: false });
        return;
      }
      const file = await fetchEditableFile(await this.deps.requireToken(), targetHeadRepo, path, targetHeadOid, MAX_EDIT_FILE_BYTES);
      if (file.bytes.byteLength > MAX_EDIT_FILE_BYTES) {
        void vscode.window.showWarningMessage(vscode.l10n.t("File \"{0}\" exceeds the 2 MB inline edit limit.", path));
        return;
      }
      if (imageMimeType(path, file.contentType) || audioMimeType(path, file.contentType) || isBinaryContent(file.bytes)) {
        void vscode.window.showWarningMessage(vscode.l10n.t("Cannot edit binary or image file \"{0}\" inline.", path));
        return;
      }
      const entry = this.deps.store.seedBaseline({
        prId: pr.id, repo: pr.repo, headRepo: targetHeadRepo, prNumber: pr.number,
        headRefName: targetHeadRefName, baseHeadOid: targetHeadOid, path, content: file.bytes, isExtraFile,
      });
      if (existing) {
        this.deps.fileSystem.notifyChanged([entry]);
        this.deps.baseContentProvider.notifyChanged([entry]);
      }
      await vscode.window.showTextDocument(toEditUri(entry), { preview: false });
    } catch (error) {
      if (error instanceof FileTooLargeError) {
        void vscode.window.showWarningMessage(vscode.l10n.t("File \"{0}\" exceeds the 2 MB inline edit limit.", path));
      } else if (error instanceof PrEditSymlinkError) {
        void vscode.window.showWarningMessage(toErrorMessage(error));
      } else {
        void vscode.window.showErrorMessage(vscode.l10n.t("Failed to open \"{0}\" for editing: {1}", path, toErrorMessage(error)));
      }
    }
  }

  private resolveEditUri(target?: unknown): vscode.Uri | undefined {
    const candidate = asUri(target) ?? vscode.window.activeTextEditor?.document.uri;
    return candidate?.scheme === EDIT_URI_SCHEME ? candidate : undefined;
  }

  private resolveFileTarget(target?: vscode.Uri | { prId: string; path: string }): { prId: string; path: string } | undefined {
    if (target && "prId" in target && "path" in target) {
      return { prId: target.prId, path: target.path };
    }
    const uri = this.resolveEditUri(target);
    if (!uri) {
      return undefined;
    }
    const ref = fromEditUri(uri);
    return { prId: ref.prId, path: ref.path };
  }

  private resolvePrTarget(target?: IPullRequest | vscode.Uri): { prId: string; prNumber: number } | undefined {
    if (target && "id" in target && "number" in target) {
      return { prId: target.id, prNumber: target.number };
    }
    const uri = asUri(target) ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri || (uri.scheme !== EDIT_URI_SCHEME && uri.scheme !== PR_URI_SCHEME)) {
      return undefined;
    }
    const ref = uri.scheme === EDIT_URI_SCHEME ? fromEditUri(uri) : fromPrUri(uri);
    return { prId: ref.prId, prNumber: ref.prNumber };
  }
}

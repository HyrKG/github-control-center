import * as vscode from "vscode";
import { toErrorMessage } from "../core/errors";
import type { IEditFileEntry } from "./EditDraftStore";
import { EDIT_URI_SCHEME } from "./editUri";
import { commitFilesToPrBranch, fetchPrEditHead, PrEditConflictError, type IPrEditHead } from "./githubEditApi";
import { fromEditUri } from "./PrEditFileSystem";
import type { EditDraftStore } from "./EditDraftStore";
import type { PrEditBaseContentProvider, PrEditFileSystem } from "./PrEditFileSystem";

export interface ICommitWorkflowDeps {
  store: EditDraftStore;
  fileSystem: PrEditFileSystem;
  baseContentProvider: PrEditBaseContentProvider;
  requireToken(): Promise<string>;
  onDraftsChanged(): void;
  onPrCommitted(prId: string, newHeadOid: string): void;
}

export function warnClosedPr(head: Pick<IPrEditHead, "number" | "state">, keepDraftsNote = false): boolean {
  if (head.state === "OPEN") {
    return true;
  }
  const stateText = head.state === "MERGED" ? vscode.l10n.t("merged") : vscode.l10n.t("closed");
  void vscode.window.showWarningMessage(
    keepDraftsNote
      ? vscode.l10n.t("PR #{0} is already {1}. Your local drafts were kept.", head.number, stateText)
      : vscode.l10n.t("PR #{0} is already {1}.", head.number, stateText),
  );
  return false;
}

async function saveOpenDraftDocuments(prId: string): Promise<void> {
  for (const doc of vscode.workspace.textDocuments ?? []) {
    if (doc.uri.scheme === EDIT_URI_SCHEME && doc.isDirty) {
      try {
        if (fromEditUri(doc.uri).prId === prId) {
          await doc.save();
        }
      } catch {
        // ignore malformed editor URIs
      }
    }
  }
}

async function pickFilesToCommit(prNumber: number, dirtyFiles: IEditFileEntry[]): Promise<IEditFileEntry[] | undefined> {
  if (dirtyFiles.length === 1) {
    return dirtyFiles;
  }
  const picked = await vscode.window.showQuickPick(
    dirtyFiles.map((entry) => ({
      label: entry.path,
      description: entry.isExtraFile ? vscode.l10n.t("repository file") : undefined,
      picked: true,
      entry,
    })),
    {
      canPickMany: true,
      title: vscode.l10n.t("Commit changes to PR #{0}", prNumber),
      placeHolder: vscode.l10n.t("Select edited files to include in this commit ({0} pending)", dirtyFiles.length),
    },
  );
  return picked?.map((item) => item.entry);
}

async function promptCommitMessage(prNumber: number, files: readonly IEditFileEntry[]): Promise<string | undefined> {
  const fileList = files.length <= 3
    ? files.map((file) => file.path).join(", ")
    : `${files.slice(0, 2).map((file) => file.path).join(", ")} (+${files.length - 2})`;
  const input = await vscode.window.showInputBox({
    title: vscode.l10n.t("Commit message for PR #{0}", prNumber),
    prompt: files.length === 1
      ? vscode.l10n.t("Commit 1 file ({0}) to PR #{1}", fileList, prNumber)
      : vscode.l10n.t("Commit {0} files ({1}) to PR #{2}", files.length, fileList, prNumber),
    value: `Edit PR #${prNumber}`,
    validateInput: (value) => (value.trim() ? undefined : vscode.l10n.t("Commit message cannot be empty.")),
  });
  const trimmed = input?.trim();
  if (input !== undefined && !trimmed) {
    void vscode.window.showWarningMessage(vscode.l10n.t("Commit message cannot be empty."));
    return undefined;
  }
  return trimmed;
}

export async function runCommitWorkflow(deps: ICommitWorkflowDeps, prId: string, prNumber: number): Promise<void> {
  try {
    await saveOpenDraftDocuments(prId);
    const dirtyFiles = deps.store.getDirtyFiles(prId);
    if (!dirtyFiles.length) {
      void vscode.window.showInformationMessage(vscode.l10n.t("No pending edits to commit."));
      return;
    }
    const selectedFiles = await pickFilesToCommit(prNumber, dirtyFiles);
    const message = selectedFiles?.length ? await promptCommitMessage(prNumber, selectedFiles) : undefined;
    if (!selectedFiles?.length || !message) {
      return;
    }
    const title = selectedFiles.length === 1
      ? vscode.l10n.t("Committing 1 edited file to PR #{0}…", prNumber)
      : vscode.l10n.t("Committing {0} edited files to PR #{1}…", selectedFiles.length, prNumber);
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, async () => {
      const token = await deps.requireToken();
      const liveHead = await fetchPrEditHead(token, prId);
      if (!warnClosedPr(liveHead, true)) {
        return;
      }
      if (selectedFiles.some((file) => file.baseHeadOid !== liveHead.headRefOid)) {
        throw new PrEditConflictError(liveHead.headRefName);
      }
      const result = await commitFilesToPrBranch(token, {
        ...liveHead,
        baseHeadOid: liveHead.headRefOid,
        message,
        files: selectedFiles.map((file) => ({ path: file.path, content: deps.store.getCurrentBytes(file) })),
      });
      const updated = deps.store.markCommitted(
        prId,
        new Set(selectedFiles.map((file) => file.path)),
        liveHead.headRefOid,
        result.commitSha,
      );
      deps.fileSystem.notifyChanged(updated);
      deps.baseContentProvider.notifyChanged(updated);
      deps.onDraftsChanged();
      deps.onPrCommitted(prId, result.commitSha);
      const shortSha = result.commitSha.slice(0, 7);
      void vscode.window.showInformationMessage(
        selectedFiles.length === 1
          ? vscode.l10n.t("Committed 1 file to PR #{0} ({1}).", prNumber, shortSha)
          : vscode.l10n.t("Committed {0} files to PR #{1} ({2}).", selectedFiles.length, prNumber, shortSha),
      );
    });
  } catch (error) {
    void vscode.window.showErrorMessage(vscode.l10n.t("Commit failed: {0}", toErrorMessage(error)));
  }
}

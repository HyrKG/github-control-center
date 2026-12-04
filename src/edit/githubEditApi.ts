import * as vscode from "vscode";
import { LocalizedError } from "../core/errors";
import type { PrState } from "../core/types";
import { encodeRepoPath, fetchFileBytes, fileContentsPath, FileTooLargeError, postGraphQl, type IFileBytes } from "../github/github";

const REST_ENDPOINT = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 30_000;
const BLOB_CONCURRENCY = 4;

const PR_EDIT_HEAD_QUERY = `
  query ($id: ID!) {
    node(id: $id) {
      ... on PullRequest {
        number state headRefName headRefOid isCrossRepository maintainerCanModify viewerDidAuthor
        repository { nameWithOwner }
        headRepository { nameWithOwner }
      }
    }
  }
`;

export interface IPrEditHead {
  number: number;
  state: PrState;
  repo: string;
  headRepo: string;
  headRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
  maintainerCanModify: boolean;
  viewerDidAuthor: boolean;
}

export interface IRepoFileTree {
  paths: string[];
  truncated: boolean;
}

export interface ICommitFileChange {
  path: string;
  content: Uint8Array;
}

export interface ICommitFilesInput {
  headRepo: string;
  headRefName: string;
  baseHeadOid: string;
  message: string;
  files: readonly ICommitFileChange[];
  isCrossRepository: boolean;
  maintainerCanModify: boolean;
  viewerDidAuthor: boolean;
}

export interface ICommitFilesResult {
  commitSha: string;
}

export class PrEditConflictError extends LocalizedError {
  constructor(branch: string) {
    super(
      `Branch "${branch}" has newer commits on GitHub. Your local drafts were kept.`,
      vscode.l10n.t("Branch \"{0}\" has newer commits on GitHub. Your local drafts were kept.", branch),
    );
  }
}

export class PrEditPermissionError extends LocalizedError {}

export class PrEditSymlinkError extends LocalizedError {
  constructor(path: string, keepDraftsNote: boolean) {
    super(
      keepDraftsNote ? `Cannot commit symbolic link "${path}". Your local drafts were kept.` : `Cannot edit symbolic link "${path}" inline.`,
      keepDraftsNote
        ? vscode.l10n.t("Cannot commit symbolic link \"{0}\". Your local drafts were kept.", path)
        : vscode.l10n.t("Cannot edit symbolic link \"{0}\" inline.", path),
    );
  }
}

export function encodeRefPath(branch: string): string {
  const segments = branch.split("/");
  if (!branch || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Invalid branch name: ${branch}`);
  }
  return segments.map(encodeURIComponent).join("/");
}

async function requestRest<T>(token: string, method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${REST_ENDPOINT}${path}`, {
    method,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const detail = await response.json().then(
      (payload) => (payload && typeof (payload as { message?: unknown }).message === "string" ? String((payload as { message: string }).message).trim() : ""),
      () => "",
    );
    throw Object.assign(
      new LocalizedError(
        detail ? `GitHub REST request failed (${response.status}): ${detail}` : `GitHub REST request failed with status ${response.status}`,
        detail
          ? vscode.l10n.t("GitHub REST request failed ({0}): {1}", response.status, detail)
          : vscode.l10n.t("GitHub REST request failed with status {0}", response.status),
      ),
      { status: response.status, detail },
    );
  }
  return (await response.json()) as T;
}

interface IGraphQlHeadNode {
  number: number;
  state: string;
  headRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
  maintainerCanModify: boolean;
  viewerDidAuthor: boolean;
  repository: { nameWithOwner: string };
  headRepository: { nameWithOwner: string } | null;
}

export async function fetchPrEditHead(token: string, prId: string): Promise<IPrEditHead> {
  const { node } = await postGraphQl<{ node: IGraphQlHeadNode | null }>(token, PR_EDIT_HEAD_QUERY, { id: prId });
  if (!node) {
    throw new LocalizedError("Pull request not found", vscode.l10n.t("Pull request not found"));
  }
  if (!node.headRepository?.nameWithOwner) {
    throw new LocalizedError("The pull request head repository no longer exists.", vscode.l10n.t("The pull request head repository no longer exists."));
  }
  const state: PrState = node.state === "MERGED" || node.state === "CLOSED" ? node.state : "OPEN";
  return {
    number: node.number,
    state,
    repo: node.repository.nameWithOwner,
    headRepo: node.headRepository.nameWithOwner,
    headRefName: node.headRefName,
    headRefOid: node.headRefOid,
    isCrossRepository: node.isCrossRepository,
    maintainerCanModify: node.maintainerCanModify,
    viewerDidAuthor: node.viewerDidAuthor,
  };
}

interface IGitTreeEntry {
  path?: string;
  type?: string;
  mode?: string;
  sha?: string;
}

export async function fetchRepoFileTree(token: string, headRepo: string, headOid: string): Promise<IRepoFileTree> {
  const data = await requestRest<{ truncated?: boolean; tree?: IGitTreeEntry[] }>(
    token,
    "GET",
    `/repos/${encodeRepoPath(headRepo)}/git/trees/${encodeURIComponent(headOid)}?recursive=1`,
  );
  const paths = (data.tree ?? [])
    .filter((entry): entry is { path: string; type: string; mode: string } =>
      entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755") && typeof entry.path === "string")
    .map((entry) => entry.path);
  return { paths, truncated: Boolean(data.truncated) };
}

function getHttpFailure(error: unknown): { status: number; detail: string } | undefined {
  if (!error || typeof error !== "object" || !("status" in error)) {
    return undefined;
  }
  const record = error as { status?: unknown; detail?: unknown };
  return typeof record.status === "number" ? { status: record.status, detail: typeof record.detail === "string" ? record.detail : "" } : undefined;
}

export async function fetchEditableFile(token: string, headRepo: string, path: string, headOid: string, maxBytes: number): Promise<IFileBytes> {
  try {
    const data = await requestRest<{ type?: string; size?: number; encoding?: string; content?: string }>(token, "GET", fileContentsPath(headRepo, path, headOid));
    if (data.type === "symlink") {
      throw new PrEditSymlinkError(path, false);
    }
    if (data.type !== "file") {
      throw new LocalizedError(`Cannot edit "${path}" because it is not a regular file.`, vscode.l10n.t("Cannot edit \"{0}\" because it is not a regular file.", path));
    }
    if (typeof data.size === "number" && data.size > maxBytes) {
      throw new FileTooLargeError();
    }
    if (data.encoding === "base64" && typeof data.content === "string") {
      return { bytes: Uint8Array.from(Buffer.from(data.content, "base64")), contentType: null };
    }
  } catch (error) {
    const failure = getHttpFailure(error);
    if (!(failure?.status === 403 && /too[_ ]large/i.test(failure.detail))) {
      throw error;
    }
  }
  return fetchFileBytes(token, headRepo, path, headOid);
}

async function resolveTreeFileModes(token: string, repoPath: string, baseTreeSha: string, paths: readonly string[]): Promise<Map<string, "100644" | "100755">> {
  const treeCache = new Map<string, IGitTreeEntry[]>();
  const loadTree = async (sha: string): Promise<IGitTreeEntry[]> => {
    const cached = treeCache.get(sha);
    if (cached) {
      return cached;
    }
    const entries = (await requestRest<{ tree?: IGitTreeEntry[] }>(token, "GET", `/repos/${repoPath}/git/trees/${encodeURIComponent(sha)}`)).tree ?? [];
    treeCache.set(sha, entries);
    return entries;
  };
  const modes = new Map<string, "100644" | "100755">();
  for (const filePath of paths) {
    const segments = filePath.split("/");
    let currentSha = baseTreeSha;
    let resolved: "100644" | "100755" = "100644";
    for (let i = 0; i < segments.length; i++) {
      const match = (await loadTree(currentSha)).find((entry) => entry.path === segments[i]);
      if (!match) {
        break;
      }
      if (i === segments.length - 1) {
        if (match.mode === "120000") {
          throw new PrEditSymlinkError(filePath, true);
        }
        resolved = match.mode === "100755" ? "100755" : "100644";
      } else if (match.type === "tree" && match.sha) {
        currentSha = match.sha;
      } else {
        break;
      }
    }
    modes.set(filePath, resolved);
  }
  return modes;
}

function toPermissionError(input: ICommitFilesInput, detail: string): PrEditPermissionError {
  if (input.isCrossRepository && !input.maintainerCanModify && !input.viewerDidAuthor) {
    return new PrEditPermissionError(
      `Maintainer edits are disabled on fork repository "${input.headRepo}". Your local drafts were kept.`,
      vscode.l10n.t("Maintainer edits are disabled on fork repository \"{0}\". Your local drafts were kept.", input.headRepo),
    );
  }
  return new PrEditPermissionError(
    detail ? `Cannot push to "${input.headRepo}": ${detail}. Your local drafts were kept.` : `You do not have permission to push to "${input.headRepo}". Your local drafts were kept.`,
    detail
      ? vscode.l10n.t("Cannot push to \"{0}\": {1}. Your local drafts were kept.", input.headRepo, detail)
      : vscode.l10n.t("You do not have permission to push to \"{0}\". Your local drafts were kept.", input.headRepo),
  );
}

export async function commitFilesToPrBranch(token: string, input: ICommitFilesInput): Promise<ICommitFilesResult> {
  const repoPath = encodeRepoPath(input.headRepo);
  const refPath = encodeRefPath(input.headRefName);
  try {
    const baseCommit = await requestRest<{ tree: { sha: string } }>(token, "GET", `/repos/${repoPath}/git/commits/${encodeURIComponent(input.baseHeadOid)}`);
    const modes = await resolveTreeFileModes(token, repoPath, baseCommit.tree.sha, input.files.map((file) => file.path));
    const blobs: Array<{ path: string; sha: string }> = [];
    for (let i = 0; i < input.files.length; i += BLOB_CONCURRENCY) {
      const created = await Promise.all(
        input.files.slice(i, i + BLOB_CONCURRENCY).map(async (file) => {
          const blob = await requestRest<{ sha: string }>(token, "POST", `/repos/${repoPath}/git/blobs`, {
            content: Buffer.from(file.content).toString("base64"),
            encoding: "base64",
          });
          return { path: file.path, sha: blob.sha };
        }),
      );
      blobs.push(...created);
    }
    const newTree = await requestRest<{ sha: string }>(token, "POST", `/repos/${repoPath}/git/trees`, {
      base_tree: baseCommit.tree.sha,
      tree: blobs.map((blob) => ({ path: blob.path, mode: modes.get(blob.path) ?? "100644", type: "blob", sha: blob.sha })),
    });
    const newCommit = await requestRest<{ sha: string }>(token, "POST", `/repos/${repoPath}/git/commits`, {
      message: input.message, tree: newTree.sha, parents: [input.baseHeadOid],
    });
    try {
      await requestRest<unknown>(token, "PATCH", `/repos/${repoPath}/git/refs/heads/${refPath}`, { sha: newCommit.sha, force: false });
    } catch (error) {
      const failure = getHttpFailure(error);
      if (failure?.status === 409 || (failure?.status === 422 && (!failure.detail || /fast[- ]forward|already exists/i.test(failure.detail)))) {
        throw new PrEditConflictError(input.headRefName);
      }
      throw error;
    }
    return { commitSha: newCommit.sha };
  } catch (error) {
    const failure = getHttpFailure(error);
    if (failure?.status === 403 || failure?.status === 404) {
      throw toPermissionError(input, failure.detail);
    }
    throw error;
  }
}

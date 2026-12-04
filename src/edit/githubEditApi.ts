import * as vscode from "vscode";
import { LocalizedError } from "../core/errors";
import type { PrState } from "../core/types";

const GRAPHQL_ENDPOINT = "https://api.github.com/graphql";
const REST_ENDPOINT = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 30_000;
const BLOB_CONCURRENCY = 4;

const PR_EDIT_HEAD_QUERY = `
  query ($id: ID!) {
    node(id: $id) {
      ... on PullRequest {
        number
        state
        headRefName
        headRefOid
        isCrossRepository
        maintainerCanModify
        viewerDidAuthor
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

export function encodeRepoPath(repo: string): string {
  const parts = repo.split("/");
  if (parts.length !== 2 || parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Invalid repository name: ${repo}`);
  }
  return parts.map(encodeURIComponent).join("/");
}

export function encodeRefPath(branch: string): string {
  const segments = branch.split("/");
  if (!branch || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Invalid branch name: ${branch}`);
  }
  return segments.map(encodeURIComponent).join("/");
}

async function readRestErrorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown } | null;
    if (typeof body?.message === "string" && body.message.trim()) {
      return body.message.trim();
    }
  } catch {
    // ignore non-JSON error payloads
  }
  return "";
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
    const detail = await readRestErrorMessage(response);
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
  const response = await fetch(GRAPHQL_ENDPOINT, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: PR_EDIT_HEAD_QUERY, variables: { id: prId } }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new LocalizedError(
      `GitHub GraphQL request failed with status ${response.status}`,
      vscode.l10n.t("GitHub GraphQL request failed with status {0}", response.status),
    );
  }
  const payload = (await response.json()) as { data?: { node: IGraphQlHeadNode | null }; errors?: Array<{ message: string }> };
  if (payload.errors?.length) {
    throw new Error(payload.errors[0].message);
  }
  const node = payload.data?.node;
  if (!node) {
    throw new LocalizedError("Pull request not found", vscode.l10n.t("Pull request not found"));
  }
  if (!node.headRepository?.nameWithOwner) {
    throw new LocalizedError(
      "The pull request head repository no longer exists.",
      vscode.l10n.t("The pull request head repository no longer exists."),
    );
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

export async function fetchRepoFileTree(token: string, headRepo: string, headOid: string): Promise<IRepoFileTree> {
  const data = await requestRest<{ truncated?: boolean; tree?: Array<{ path?: string; type?: string }> }>(
    token,
    "GET",
    `/repos/${encodeRepoPath(headRepo)}/git/trees/${encodeURIComponent(headOid)}?recursive=1`,
  );
  const paths = (data.tree ?? [])
    .filter((entry): entry is { path: string; type: string } => entry.type === "blob" && typeof entry.path === "string")
    .map((entry) => entry.path);
  return { paths, truncated: Boolean(data.truncated) };
}

function toPermissionError(input: ICommitFilesInput, detail: string): PrEditPermissionError {
  if (input.isCrossRepository && !input.maintainerCanModify && !input.viewerDidAuthor) {
    return new PrEditPermissionError(
      `Maintainer edits are disabled on fork repository "${input.headRepo}". Your local drafts were kept.`,
      vscode.l10n.t("Maintainer edits are disabled on fork repository \"{0}\". Your local drafts were kept.", input.headRepo),
    );
  }
  return new PrEditPermissionError(
    detail
      ? `Cannot push to "${input.headRepo}": ${detail}. Your local drafts were kept.`
      : `You do not have permission to push to "${input.headRepo}". Your local drafts were kept.`,
    detail
      ? vscode.l10n.t("Cannot push to \"{0}\": {1}. Your local drafts were kept.", input.headRepo, detail)
      : vscode.l10n.t("You do not have permission to push to \"{0}\". Your local drafts were kept.", input.headRepo),
  );
}

function getHttpFailure(error: unknown): { status: number; detail: string } | undefined {
  if (!error || typeof error !== "object" || !("status" in error)) {
    return undefined;
  }
  const record = error as { status?: unknown; detail?: unknown };
  if (typeof record.status !== "number") {
    return undefined;
  }
  return { status: record.status, detail: typeof record.detail === "string" ? record.detail : "" };
}

export async function commitFilesToPrBranch(token: string, input: ICommitFilesInput): Promise<ICommitFilesResult> {
  const repoPath = encodeRepoPath(input.headRepo);
  const refPath = encodeRefPath(input.headRefName);
  try {
    const baseCommit = await requestRest<{ tree: { sha: string } }>(
      token,
      "GET",
      `/repos/${repoPath}/git/commits/${encodeURIComponent(input.baseHeadOid)}`,
    );
    const blobs: Array<{ path: string; sha: string }> = [];
    for (let i = 0; i < input.files.length; i += BLOB_CONCURRENCY) {
      const chunk = input.files.slice(i, i + BLOB_CONCURRENCY);
      const created = await Promise.all(
        chunk.map(async (file) => {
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
      tree: blobs.map((blob) => ({ path: blob.path, mode: "100644", type: "blob", sha: blob.sha })),
    });
    const newCommit = await requestRest<{ sha: string }>(token, "POST", `/repos/${repoPath}/git/commits`, {
      message: input.message,
      tree: newTree.sha,
      parents: [input.baseHeadOid],
    });
    try {
      await requestRest<unknown>(token, "PATCH", `/repos/${repoPath}/git/refs/heads/${refPath}`, {
        sha: newCommit.sha,
        force: false,
      });
    } catch (error) {
      const failure = getHttpFailure(error);
      if (
        failure?.status === 409 ||
        (failure?.status === 422 && (!failure.detail || /fast[- ]forward|already exists/i.test(failure.detail)))
      ) {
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

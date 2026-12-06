import * as vscode from "vscode";
import { LocalizedError } from "../core/errors";
import { MAX_IMAGE_BYTES } from "../core/types";
import type {
  CiState,
  DiffSide,
  FileChangeType,
  FileViewedState,
  IPrCheck,
  IPrDetails,
  IPrFile,
  IPrFilePatch,
  IPrReviewer,
  IPrSnapshot,
  IPrTimelineItem,
  IPullRequest,
  IReviewThreadsSnapshot,
  MergeMethod,
  MergeableState,
  PrState,
  UpdateBranchMethod,
} from "../core/types";

const GITHUB_AUTH_PROVIDER = "github";
// "repo" is required, otherwise PRs in private repositories are silently missing;
// "read:org" is required by Team.name in the details query (team review requests)
const GITHUB_SCOPES = ["repo", "read:org"];
const GRAPHQL_ENDPOINT = "https://api.github.com/graphql";
// ponytail: hard cap at 100 PRs per section, no pagination — plenty for personal use
const SEARCH_PAGE_SIZE = 100;

const PR_FIELDS = `
  ... on PullRequest {
    id
    number
    title
    url
    isDraft
    createdAt
    reviewDecision
    headRefName
    baseRefOid
    headRefOid
    additions
    deletions
    headRepository { nameWithOwner }
    author { login }
    repository { nameWithOwner }
    viewerLatestReview { state commit { oid } submittedAt }
    commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
  }
`;

const SEARCH_QUERY = `
  query {
    toReview: search(query: "is:pr is:open archived:false review-requested:@me", type: ISSUE, first: ${SEARCH_PAGE_SIZE}) {
      nodes { ${PR_FIELDS} }
    }
    mine: search(query: "is:pr is:open archived:false author:@me", type: ISSUE, first: ${SEARCH_PAGE_SIZE}) {
      nodes { ${PR_FIELDS} }
    }
    reviewed: search(query: "is:pr is:open archived:false reviewed-by:@me -author:@me", type: ISSUE, first: ${SEARCH_PAGE_SIZE}) {
      nodes { ${PR_FIELDS} }
    }
  }
`;

interface IGraphQlPrNode {
  id?: string;
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  createdAt: string;
  reviewDecision: string | null;
  headRefName: string;
  baseRefOid: string;
  headRefOid: string;
  additions?: number;
  deletions?: number;
  headRepository?: { nameWithOwner: string } | null;
  author: { login: string } | null;
  repository: { nameWithOwner: string };
  viewerLatestReview: { state: string; commit: { oid: string } | null; submittedAt: string } | null;
  commits: { nodes: Array<{ commit: { committedDate: string; statusCheckRollup: { state: string } | null } }> };
}

const DETAILS_QUERY = `
  query ($id: ID!, $headRef: String!) {
    viewer { login }
    node(id: $id) {
      ... on PullRequest {
        number
        title
        url
        state
        isDraft
        createdAt
        author { login avatarUrl }
        repository { nameWithOwner mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed }
        bodyHTML
        baseRefName
        headRefName
        headRefOid
        headRepository { nameWithOwner }
        baseRef { compare(headRef: $headRef) { behindBy } }
        changedFiles
        additions
        deletions
        labels(first: 10) { nodes { name color } }
        mergeable
        reviewDecision
        viewerDidAuthor
        reviewRequests(first: 20) {
          nodes { requestedReviewer { ... on User { login } ... on Team { name } } }
        }
        latestReviews(first: 30) {
          nodes { author { login } state commit { oid } submittedAt }
        }
        comments(last: 30) {
          totalCount
          nodes { author { login avatarUrl } bodyHTML createdAt }
        }
        reviews(last: 30) {
          totalCount
          nodes { author { login avatarUrl } state bodyHTML createdAt comments { totalCount } }
        }
        pendingReviews: reviews(states: [PENDING], first: 10) {
          nodes { author { login } comments { totalCount } }
        }
        historyCommits: commits(last: 30) {
          totalCount
          nodes {
            commit {
              abbreviatedOid
              messageHeadline
              committedDate
              url
              author { name avatarUrl user { login } }
            }
          }
        }
        commits(last: 1) {
          totalCount
          nodes {
            commit {
              statusCheckRollup {
                contexts(first: 50) {
                  totalCount
                  nodes {
                    ... on CheckRun { name status conclusion detailsUrl }
                    ... on StatusContext { context state targetUrl }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const ADD_COMMENT_MUTATION = `
  mutation ($id: ID!, $body: String!) {
    addComment(input: { subjectId: $id, body: $body }) {
      clientMutationId
    }
  }
`;

const SUBMIT_REVIEW_MUTATION = `
  mutation ($id: ID!, $event: PullRequestReviewEvent!, $body: String) {
    addPullRequestReview(input: { pullRequestId: $id, event: $event, body: $body }) {
      clientMutationId
    }
  }
`;

const READY_FOR_REVIEW_MUTATION = `
  mutation ($id: ID!) {
    markPullRequestReadyForReview(input: { pullRequestId: $id }) {
      clientMutationId
    }
  }
`;

const MERGE_MUTATION = `
  mutation ($id: ID!, $method: PullRequestMergeMethod!) {
    mergePullRequest(input: { pullRequestId: $id, mergeMethod: $method }) {
      clientMutationId
    }
  }
`;

interface IGraphQlCheckNode {
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string | null;
  context?: string;
  state?: string;
  targetUrl?: string | null;
}

interface IGraphQlActor {
  login: string;
  avatarUrl?: string;
}

interface IGraphQlDetailsNode {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  createdAt: string;
  author: IGraphQlActor | null;
  repository: {
    nameWithOwner: string;
    mergeCommitAllowed: boolean;
    squashMergeAllowed: boolean;
    rebaseMergeAllowed: boolean;
  };
  bodyHTML: string;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  headRepository: { nameWithOwner: string } | null;
  baseRef: { compare: { behindBy: number } | null } | null;
  changedFiles: number;
  additions: number;
  deletions: number;
  labels: { nodes: Array<{ name: string; color: string }> };
  mergeable: string;
  reviewDecision: string | null;
  viewerDidAuthor: boolean;
  reviewRequests: { nodes: Array<{ requestedReviewer: { login?: string; name?: string } | null }> };
  latestReviews: { nodes: Array<{ author: { login: string } | null; state: string; commit: { oid: string } | null; submittedAt: string }> };
  historyCommits: {
    totalCount: number;
    nodes: Array<{
      commit: {
        abbreviatedOid: string;
        messageHeadline: string;
        committedDate: string;
        url: string;
        author: { name: string | null; avatarUrl: string; user: { login: string } | null } | null;
      };
    }>;
  };
  comments: {
    totalCount: number;
    nodes: Array<{ author: IGraphQlActor | null; bodyHTML: string; createdAt: string }>;
  };
  reviews: {
    totalCount: number;
    nodes: Array<{
      author: IGraphQlActor | null;
      state: string;
      bodyHTML: string;
      createdAt: string;
      comments: { totalCount: number };
    }>;
  };
  pendingReviews: { nodes: Array<{ author: { login: string } | null; comments: { totalCount: number } }> };
  commits: {
    totalCount: number;
    nodes: Array<{
      commit: { statusCheckRollup: { contexts: { totalCount: number; nodes: IGraphQlCheckNode[] } } | null };
    }>;
  };
}

interface IGraphQlError {
  message: string;
  type?: string;
  path?: ReadonlyArray<string | number>;
}

interface IGraphQlPayload<TData> {
  data?: TData;
  errors?: IGraphQlError[];
}

interface IGraphQlIgnorableError {
  path: ReadonlyArray<string | number>;
  type: string;
}

interface IGraphQlOptions<TData> {
  ignorableErrors?: ReadonlyArray<IGraphQlIgnorableError>;
  canIgnorePartialErrors?: (data: TData) => boolean;
}

function isIgnorableGraphQlError(
  error: IGraphQlError,
  ignorableErrors: ReadonlyArray<IGraphQlIgnorableError>,
): boolean {
  const { path, type } = error;
  if (!path?.length || !type) {
    return false;
  }
  return ignorableErrors.some(
    (allowed) =>
      allowed.type === type &&
      path.length === allowed.path.length &&
      allowed.path.every((segment, index) => path[index] === segment),
  );
}

export function getSession(createIfNone: boolean): Thenable<vscode.AuthenticationSession | undefined> {
  return vscode.authentication.getSession(GITHUB_AUTH_PROVIDER, GITHUB_SCOPES, { createIfNone });
}

const REQUEST_TIMEOUT_MS = 30_000;

export async function postGraphQl<TData>(
  token: string,
  query: string,
  variables?: Record<string, unknown>,
  options?: IGraphQlOptions<TData>,
): Promise<TData> {
  let payload: IGraphQlPayload<TData>;
  try {
    const response = await fetch(GRAPHQL_ENDPOINT, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new LocalizedError(
        `GitHub GraphQL request failed with status ${response.status}`,
        vscode.l10n.t("GitHub GraphQL request failed with status {0}", response.status),
      );
    }
    payload = (await response.json()) as IGraphQlPayload<TData>;
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new LocalizedError(
        "GitHub GraphQL request timed out",
        vscode.l10n.t("GitHub GraphQL request timed out"),
      );
    }
    throw error;
  }

  if (payload.errors?.length) {
    const ignorableErrors = options?.ignorableErrors;
    const canIgnore =
      Boolean(payload.data) &&
      Boolean(ignorableErrors?.length) &&
      (options?.canIgnorePartialErrors ? options.canIgnorePartialErrors(payload.data as TData) : true);
    const firstBlockingError = canIgnore
      ? payload.errors.find((error) => !isIgnorableGraphQlError(error, ignorableErrors!))
      : payload.errors[0];
    if (firstBlockingError) {
      throw new Error(firstBlockingError.message);
    }
  }
  if (!payload.data) {
    throw new LocalizedError("GitHub GraphQL response has no data", vscode.l10n.t("GitHub GraphQL response has no data"));
  }
  return payload.data;
}

const REST_ENDPOINT = "https://api.github.com";
// GitHub lists at most 3000 files per PR: 30 pages of 100
const MAX_FILE_PAGES = 30;

async function getRest(token: string, path: string, accept: string, redirect?: RequestRedirect, signal?: AbortSignal): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(`${REST_ENDPOINT}${path}`, {
    ...(redirect && { redirect }),
    signal: requestSignal,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: accept,
    },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new LocalizedError(
      `GitHub REST request failed with status ${response.status}`,
      vscode.l10n.t("GitHub REST request failed with status {0}", response.status),
    );
  }
  return response;
}

interface IRestPrFile {
  filename: string;
  previous_filename?: string;
  patch?: string;
}

export async function fetchPrFilePatches(token: string, repo: string, prNumber: number): Promise<IPrFilePatch[]> {
  const patches: IPrFilePatch[] = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const response = await getRest(token, `/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`, "application/vnd.github+json");
    const files = (await response.json()) as IRestPrFile[];
    patches.push(...files.map((file) => ({ path: file.filename, previousPath: file.previous_filename, patch: file.patch })));
    if (files.length < 100) {
      break;
    }
  }
  return patches;
}

export async function fetchFileContent(token: string, repo: string, path: string, sha: string): Promise<string> {
  // the raw media type streams the blob directly, avoiding the 1MB base64 JSON cap
  const response = await getRest(token, fileContentsPath(repo, path, sha), "application/vnd.github.raw+json");
  return response.text();
}

export function encodeRepoPath(repo: string): string {
  const repoParts = repo.split("/");
  if (repoParts.length !== 2 || repoParts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Invalid repository name: ${repo}`);
  }
  return repoParts.map(encodeURIComponent).join("/");
}

export function fileContentsPath(repo: string, path: string, ref: string): string {
  const pathSegments = path.split("/");
  if (pathSegments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Invalid repository file path: ${path}`);
  }
  const encodedPath = pathSegments.map(encodeURIComponent).join("/");
  return `/repos/${encodeRepoPath(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`;
}

export class FileTooLargeError extends LocalizedError {
  readonly maxBytes: number;
  constructor(maxBytes: number = MAX_IMAGE_BYTES) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    const isDefaultImageLimit = maxBytes === MAX_IMAGE_BYTES;
    super(
      isDefaultImageLimit
        ? "The image exceeds the 10 MB preview limit."
        : `The file exceeds the ${limitMb} MB preview limit.`,
      isDefaultImageLimit
        ? vscode.l10n.t("The image exceeds the 10 MB preview limit.")
        : vscode.l10n.t("The file exceeds the {0} MB preview limit.", limitMb),
    );
    this.maxBytes = maxBytes;
  }
}

export interface IFileBytes {
  bytes: Uint8Array;
  contentType: string | null;
}

export async function fetchFileBytes(
  token: string,
  repo: string,
  path: string,
  ref: string,
  signal?: AbortSignal,
  maxBytes: number = MAX_IMAGE_BYTES,
): Promise<IFileBytes> {
  const response = await getRest(token, fileContentsPath(repo, path, ref), "application/vnd.github.raw+json", "error", signal);
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new FileTooLargeError(maxBytes);
  }
  // Bound the actual stream too: the length header can be absent or describe compressed bytes.
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new FileTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    } catch (error) {
      if (!(error instanceof FileTooLargeError)) {
        await reader.cancel().catch(() => {});
      }
      throw error;
    } finally {
      reader.releaseLock();
    }
  }
  return { bytes: Buffer.concat(chunks, size), contentType: response.headers.get("content-type") };
}

export async function fetchPullRequests(token: string): Promise<IPrSnapshot> {
  const data = await postGraphQl<{ toReview: { nodes: IGraphQlPrNode[] }; mine: { nodes: IGraphQlPrNode[] }; reviewed: { nodes: IGraphQlPrNode[] } }>(token, SEARCH_QUERY);
  const toReview = toPullRequests(data.toReview.nodes);
  const toReviewIds = new Set(toReview.map((pr) => pr.id));
  return {
    toReview,
    mine: toPullRequests(data.mine.nodes),
    // a re-requested PR matches both searches: the active request wins
    reviewed: toPullRequests(data.reviewed.nodes)
      .filter((pr) => !toReviewIds.has(pr.id))
      .map((pr) => ({ ...pr, isReviewedByMe: true })),
  };
}

export async function fetchPrDetails(token: string, prId: string, headRef: string): Promise<IPrDetails> {
  const data = await postGraphQl<{ viewer: { login: string }; node: IGraphQlDetailsNode | null }>(
    token,
    DETAILS_QUERY,
    {
      id: prId,
      headRef,
    },
    {
      ignorableErrors: [{ path: ["node", "baseRef", "compare"], type: "NOT_FOUND" }],
      canIgnorePartialErrors: (payloadData) => Boolean(payloadData.node),
    },
  );
  if (!data.node) {
    throw new LocalizedError("Pull request not found", vscode.l10n.t("Pull request not found"));
  }
  return toPrDetails(data.node, data.viewer.login);
}

export async function addPrComment(token: string, prId: string, body: string): Promise<void> {
  await postGraphQl(token, ADD_COMMENT_MUTATION, { id: prId, body });
}

export async function submitPrReview(token: string, prId: string, event: "APPROVE" | "REQUEST_CHANGES", body: string): Promise<void> {
  await postGraphQl(token, SUBMIT_REVIEW_MUTATION, { id: prId, event, body: body || null });
}

export async function mergePr(token: string, prId: string, method: MergeMethod): Promise<void> {
  await postGraphQl(token, MERGE_MUTATION, { id: prId, method });
}

export async function markPrReadyForReview(token: string, prId: string): Promise<void> {
  await postGraphQl(token, READY_FOR_REVIEW_MUTATION, { id: prId });
}

const UPDATE_BRANCH_MUTATION = `
  mutation ($id: ID!, $method: PullRequestBranchUpdateMethod!) {
    updatePullRequestBranch(input: { pullRequestId: $id, updateMethod: $method }) {
      clientMutationId
    }
  }
`;

export async function updatePrBranch(token: string, prId: string, method: UpdateBranchMethod): Promise<void> {
  await postGraphQl(token, UPDATE_BRANCH_MUTATION, { id: prId, method });
}

const PR_FILES_QUERY = `
  query ($id: ID!, $after: String) {
    node(id: $id) {
      ... on PullRequest {
        files(first: 100, after: $after) {
          nodes { path additions deletions changeType viewerViewedState }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

interface IGraphQlFileNode {
  path: string;
  additions: number;
  deletions: number;
  changeType: FileChangeType;
  viewerViewedState: FileViewedState;
}

interface IGraphQlFilesPage {
  node: {
    files: {
      nodes: IGraphQlFileNode[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
}

export async function fetchPrFiles(token: string, prId: string): Promise<IPrFile[]> {
  const files: IPrFile[] = [];
  let after: string | null = null;
  do {
    const data: IGraphQlFilesPage = await postGraphQl<IGraphQlFilesPage>(token, PR_FILES_QUERY, { id: prId, after });
    if (!data.node) {
      throw new LocalizedError("Pull request not found", vscode.l10n.t("Pull request not found"));
    }
    const page = data.node.files;
    files.push(
      ...page.nodes.map((node) => ({
        path: node.path,
        changeType: node.changeType,
        additions: node.additions,
        deletions: node.deletions,
        viewedState: node.viewerViewedState,
      })),
    );
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return files;
}

const REVIEW_THREADS_QUERY = `
  query ($id: ID!) {
    viewer { login }
    node(id: $id) {
      ... on PullRequest {
        reviewThreads(first: 100) {
          nodes {
            id
            path
            line
            startLine
            diffSide
            startDiffSide
            isResolved
            isOutdated
            subjectType
            comments(first: 50) {
              nodes { id author { login } body createdAt state }
            }
          }
        }
        reviews(states: [PENDING], first: 10) {
          nodes { id author { login } comments { totalCount } }
        }
      }
    }
  }
`;

interface IGraphQlThreadCommentNode {
  id: string;
  author: { login: string } | null;
  body: string;
  createdAt: string;
  state: string;
}

interface IGraphQlThreadNode {
  id: string;
  path: string;
  line: number | null;
  startLine: number | null;
  diffSide: DiffSide;
  startDiffSide: DiffSide | null;
  isResolved: boolean;
  isOutdated: boolean;
  subjectType: "LINE" | "FILE";
  comments: { nodes: IGraphQlThreadCommentNode[] };
}

interface IGraphQlThreadsPayload {
  viewer: { login: string };
  node: {
    // ponytail: first 100 threads / 50 comments each — matches the SEARCH_PAGE_SIZE cap philosophy
    reviewThreads: { nodes: IGraphQlThreadNode[] };
    reviews: { nodes: Array<{ id: string; author: { login: string } | null; comments: { totalCount: number } }> };
  } | null;
}

export async function fetchReviewThreads(token: string, prId: string): Promise<IReviewThreadsSnapshot> {
  const data = await postGraphQl<IGraphQlThreadsPayload>(token, REVIEW_THREADS_QUERY, { id: prId });
  if (!data.node) {
    throw new LocalizedError("Pull request not found", vscode.l10n.t("Pull request not found"));
  }
  const pendingReview = data.node.reviews.nodes.find((review) => review.author?.login === data.viewer.login);
  return {
    threads: data.node.reviewThreads.nodes.map((thread) => ({
      id: thread.id,
      path: thread.path,
      line: thread.line,
      startLine: thread.startLine,
      side: thread.diffSide,
      startSide: thread.startDiffSide,
      isResolved: thread.isResolved,
      isOutdated: thread.isOutdated,
      subjectType: thread.subjectType,
      comments: thread.comments.nodes.map((comment) => ({
        id: comment.id,
        author: comment.author?.login ?? vscode.l10n.t("unknown"),
        bodyMarkdown: comment.body,
        createdAt: comment.createdAt,
        isPending: comment.state === "PENDING",
      })),
    })),
    pendingReviewId: pendingReview?.id ?? null,
    pendingCommentCount: pendingReview?.comments.totalCount ?? 0,
  };
}

const ADD_PENDING_REVIEW_MUTATION = `
  mutation ($id: ID!) {
    addPullRequestReview(input: { pullRequestId: $id }) {
      pullRequestReview { id }
    }
  }
`;

/** Creates the viewer's PENDING review (no event) and returns its id. */
export async function addPendingReview(token: string, prId: string): Promise<string> {
  const data = await postGraphQl<{ addPullRequestReview: { pullRequestReview: { id: string } } }>(token, ADD_PENDING_REVIEW_MUTATION, { id: prId });
  return data.addPullRequestReview.pullRequestReview.id;
}

const ADD_REVIEW_THREAD_MUTATION = `
  mutation ($input: AddPullRequestReviewThreadInput!) {
    addPullRequestReviewThread(input: $input) {
      clientMutationId
    }
  }
`;

export interface IAddReviewThreadInput {
  prId: string;
  body: string;
  path: string;
  subjectType: "LINE" | "FILE";
  line?: number;
  startLine?: number;
  side?: DiffSide;
  startSide?: DiffSide;
}

/** Adds a draft thread; with pullRequestId GitHub attaches it to (or creates) the viewer's pending review. */
export async function addReviewThread(token: string, input: IAddReviewThreadInput): Promise<void> {
  const { prId, ...thread } = input;
  await postGraphQl(token, ADD_REVIEW_THREAD_MUTATION, { input: { pullRequestId: prId, ...thread } });
}

const ADD_THREAD_REPLY_MUTATION = `
  mutation ($threadId: ID!, $body: String!) {
    addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
      clientMutationId
    }
  }
`;

export async function addReviewThreadReply(token: string, threadId: string, body: string): Promise<void> {
  await postGraphQl(token, ADD_THREAD_REPLY_MUTATION, { threadId, body });
}

const SUBMIT_PENDING_REVIEW_MUTATION = `
  mutation ($id: ID!, $event: PullRequestReviewEvent!, $body: String) {
    submitPullRequestReview(input: { pullRequestId: $id, event: $event, body: $body }) {
      clientMutationId
    }
  }
`;

export async function submitPendingReview(token: string, prId: string, event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES", body: string): Promise<void> {
  await postGraphQl(token, SUBMIT_PENDING_REVIEW_MUTATION, { id: prId, event, body: body || null });
}

const DISCARD_PENDING_REVIEW_MUTATION = `
  mutation ($reviewId: ID!) {
    deletePullRequestReview(input: { pullRequestReviewId: $reviewId }) {
      clientMutationId
    }
  }
`;

export async function discardPendingReview(token: string, reviewId: string): Promise<void> {
  await postGraphQl(token, DISCARD_PENDING_REVIEW_MUTATION, { reviewId });
}

const MARK_VIEWED_MUTATION = `
  mutation ($id: ID!, $path: String!) {
    markFileAsViewed(input: { pullRequestId: $id, path: $path }) {
      clientMutationId
    }
  }
`;

const UNMARK_VIEWED_MUTATION = `
  mutation ($id: ID!, $path: String!) {
    unmarkFileAsViewed(input: { pullRequestId: $id, path: $path }) {
      clientMutationId
    }
  }
`;

export async function setFileViewed(token: string, prId: string, path: string, viewed: boolean): Promise<void> {
  await postGraphQl(token, viewed ? MARK_VIEWED_MUTATION : UNMARK_VIEWED_MUTATION, { id: prId, path });
}

const RESOLVE_THREAD_MUTATION = `
  mutation ($id: ID!) {
    resolveReviewThread(input: { threadId: $id }) {
      clientMutationId
    }
  }
`;

const UNRESOLVE_THREAD_MUTATION = `
  mutation ($id: ID!) {
    unresolveReviewThread(input: { threadId: $id }) {
      clientMutationId
    }
  }
`;

export async function resolveThread(token: string, threadId: string): Promise<void> {
  await postGraphQl(token, RESOLVE_THREAD_MUTATION, { id: threadId });
}

export async function unresolveThread(token: string, threadId: string): Promise<void> {
  await postGraphQl(token, UNRESOLVE_THREAD_MUTATION, { id: threadId });
}

const REPO_SEARCH_QUERY = `
  query ($text: String!) {
    search(query: $text, type: REPOSITORY, first: 15) {
      nodes { ... on Repository { nameWithOwner } }
    }
  }
`;

export async function searchRepositories(token: string, text: string): Promise<string[]> {
  const data = await postGraphQl<{ search: { nodes: Array<{ nameWithOwner?: string }> } }>(token, REPO_SEARCH_QUERY, { text });
  return data.search.nodes.map((node) => node.nameWithOwner).filter((name): name is string => Boolean(name));
}

function toPullRequests(nodes: IGraphQlPrNode[]): IPullRequest[] {
  return nodes.filter((node): node is IGraphQlPrNode & { id: string } => Boolean(node?.id)).map(toPullRequest);
}

function toPullRequest(node: IGraphQlPrNode & { id: string }): IPullRequest {
  return {
    id: node.id,
    number: node.number,
    title: node.title,
    url: node.url,
    repo: node.repository.nameWithOwner,
    headRepo: node.headRepository?.nameWithOwner,
    author: node.author?.login ?? vscode.l10n.t("unknown"),
    isDraft: node.isDraft,
    createdAt: node.createdAt,
    ciState: toCiState(node.commits.nodes[0]?.commit.statusCheckRollup?.state),
    reviewDecision: node.reviewDecision,
    viewerReviewState: node.viewerLatestReview?.state ?? null,
    // ponytail: the head commit's committedDate stands in for the details query's max-over-30 —
    // 30 commits × up to 300 PRs would blow the GraphQL node budget; rare divergence accepted
    isViewerApprovalStale: node.viewerLatestReview
      ? isStaleApproval(node.viewerLatestReview, node.headRefOid, node.commits.nodes[0]?.commit.committedDate ?? "")
      : false,
    headRefName: node.headRefName,
    baseRefOid: node.baseRefOid,
    headRefOid: node.headRefOid,
    additions: node.additions ?? 0,
    deletions: node.deletions ?? 0,
  };
}

function isSameRepoPr(node: IGraphQlDetailsNode): boolean {
  return !node.headRepository || node.headRepository.nameWithOwner === node.repository.nameWithOwner;
}

function toCanApprove(node: IGraphQlDetailsNode, viewerLogin: string): boolean {
  // ponytail: re-request detection only covers individual reviewRequests entries (toReviewers'
  // REQUESTED override) — a re-request routed through the viewer's team instead of them by name
  // won't be picked up here; team-membership resolution would need extra API calls.
  const viewerAsReviewer = toReviewers(node).find((reviewer) => reviewer.name === viewerLogin);
  if (viewerAsReviewer?.state !== "APPROVED") {
    return true;
  }
  return viewerAsReviewer.isStale === true;
}

function toPrDetails(node: IGraphQlDetailsNode, viewerLogin: string): IPrDetails {
  const contexts = node.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
  // GitHub attaches one CheckRun per workflow run, so re-triggered workflows (e.g. pull_request_target
  // on edited) duplicate same-named checks on the same commit. Like the GitHub UI, keep only the
  // latest run per name (nodes arrive in creation order).
  const latestCheckByName = new Map<string, IPrCheck>();
  const rawChecks = (contexts?.nodes ?? []).map(toCheck).filter((check): check is IPrCheck => Boolean(check));
  for (const check of rawChecks) {
    latestCheckByName.set(check.name, check);
  }
  const checks = [...latestCheckByName.values()];
  // the API only exposes the viewer's own PENDING reviews; the author filter mirrors fetchReviewThreads
  const pendingReview = node.pendingReviews.nodes.find((review) => review.author?.login === viewerLogin);
  return {
    number: node.number,
    title: node.title,
    url: node.url,
    repo: node.repository.nameWithOwner,
    author: node.author?.login ?? vscode.l10n.t("unknown"),
    authorAvatarUrl: node.author?.avatarUrl ?? "",
    state: toPrState(node.state),
    isDraft: node.isDraft,
    createdAt: node.createdAt,
    bodyHtml: node.bodyHTML,
    baseRefName: node.baseRefName,
    headRefName: node.headRefName,
    headRepo: node.headRepository?.nameWithOwner ?? node.repository.nameWithOwner,
    headRefOid: node.headRefOid,
    // Ref.compare works without branch protection; mergeStateStatus only reports BEHIND with strict protection.
    // The query passes refs/pull/<number>/head (present on the base repo for both same-repo and fork PRs,
    // without colliding with same-named base branches or lagging behind cached list SHAs). Still gate on
    // isSameRepoPr so external reviewers without push access don't see an unusable Update branch button on forks.
    isBehindBase: isSameRepoPr(node) && (node.baseRef?.compare?.behindBy ?? 0) > 0,
    commitsCount: node.commits.totalCount,
    changedFiles: node.changedFiles,
    additions: node.additions,
    deletions: node.deletions,
    labels: node.labels.nodes,
    mergeable: toMergeableState(node.mergeable),
    mergeMethods: toMergeMethods(node.repository),
    reviewDecision: node.reviewDecision,
    viewerDidAuthor: node.viewerDidAuthor,
    canApprove: toCanApprove(node, viewerLogin),
    pendingReviewCommentCount: pendingReview ? pendingReview.comments.totalCount : null,
    reviewers: toReviewers(node),
    checks,
    // Subtract the collapsed duplicates so the "N more checks" hint only counts nodes beyond the fetch cap.
    checksTotal: (contexts?.totalCount ?? 0) - (rawChecks.length - checks.length),
    timeline: toTimeline(node),
    timelineTruncated:
      node.comments.totalCount > node.comments.nodes.length ||
      node.reviews.totalCount > node.reviews.nodes.length ||
      node.historyCommits.totalCount > node.historyCommits.nodes.length,
  };
}

function toPrState(state: string): PrState {
  if (state === "MERGED" || state === "CLOSED") {
    return state;
  }
  return "OPEN";
}

function toMergeMethods(repository: IGraphQlDetailsNode["repository"]): MergeMethod[] {
  const methods: MergeMethod[] = [];
  // squash first: it is the preferred default when allowed
  if (repository.squashMergeAllowed) {
    methods.push("SQUASH");
  }
  if (repository.mergeCommitAllowed) {
    methods.push("MERGE");
  }
  if (repository.rebaseMergeAllowed) {
    methods.push("REBASE");
  }
  return methods;
}

function toTimeline(node: IGraphQlDetailsNode): IPrTimelineItem[] {
  const comments: IPrTimelineItem[] = node.comments.nodes.map((comment) => ({
    kind: "comment",
    author: comment.author?.login ?? vscode.l10n.t("unknown"),
    avatarUrl: comment.author?.avatarUrl ?? "",
    bodyHtml: comment.bodyHTML,
    createdAt: comment.createdAt,
  }));
  const reviews: IPrTimelineItem[] = node.reviews.nodes
    // hide empty COMMENTED shells; state-bearing reviews always show
    .filter((review) => review.state !== "COMMENTED" || review.bodyHTML !== "" || review.comments.totalCount > 0)
    .map((review) => ({
      kind: "review",
      author: review.author?.login ?? vscode.l10n.t("unknown"),
      avatarUrl: review.author?.avatarUrl ?? "",
      bodyHtml: review.bodyHTML,
      createdAt: review.createdAt,
      reviewState: review.state,
      codeCommentsCount: review.comments.totalCount,
    }));
  const commits: IPrTimelineItem[] = node.historyCommits.nodes.map(({ commit }) => ({
    kind: "commit",
    author: commit.author?.user?.login ?? commit.author?.name ?? vscode.l10n.t("unknown"),
    avatarUrl: commit.author?.avatarUrl ?? "",
    bodyHtml: "",
    createdAt: commit.committedDate,
    commitMessage: commit.messageHeadline,
    commitSha: commit.abbreviatedOid,
    commitUrl: commit.url,
  }));
  return [...comments, ...reviews, ...commits].sort((first, second) => first.createdAt.localeCompare(second.createdAt));
}

function toReviewers(node: IGraphQlDetailsNode): IPrReviewer[] {
  const newestCommittedDate = node.historyCommits.nodes.reduce(
    (newest, { commit }) => (commit.committedDate > newest ? commit.committedDate : newest),
    "",
  );
  const reviewByReviewer = new Map<string, { state: string; isStale: boolean }>();
  for (const review of node.latestReviews.nodes) {
    const login = review.author?.login;
    if (login) {
      reviewByReviewer.set(login, { state: review.state, isStale: isStaleApproval(review, node.headRefOid, newestCommittedDate) });
    }
  }
  // a re-requested reviewer appears in both lists: the pending request wins
  for (const request of node.reviewRequests.nodes) {
    const name = request.requestedReviewer?.login ?? request.requestedReviewer?.name;
    if (name) {
      reviewByReviewer.set(name, { state: "REQUESTED", isStale: false });
    }
  }
  return [...reviewByReviewer.entries()].map(([name, review]) => ({ name, state: review.state, isStale: review.isStale }));
}

interface IStaleCheckReview {
  state: string;
  commit: { oid: string } | null;
  submittedAt: string;
}

// the single staleness rule, shared by the reviewers sidebar, the Approve-button guard and the
// poll mapping. The oid comparison alone is not enough: after a force-push GitHub re-pins the
// review's commit to the new head, so an approval that predates the newest commit still reports
// the head oid — committedDate survives the rewrite, submittedAt catches that case.
function isStaleApproval(review: IStaleCheckReview, headRefOid: string, newestCommittedDate: string): boolean {
  if (review.state !== "APPROVED") {
    return false;
  }
  if (review.commit?.oid !== headRefOid) {
    return true;
  }
  return newestCommittedDate > review.submittedAt;
}

function toCheck(checkNode: IGraphQlCheckNode): IPrCheck | undefined {
  if (checkNode.context) {
    return { name: checkNode.context, status: checkNode.state ?? "PENDING", url: checkNode.targetUrl ?? undefined };
  }
  if (checkNode.name) {
    const isCompleted = checkNode.status === "COMPLETED";
    return {
      name: checkNode.name,
      status: isCompleted ? (checkNode.conclusion ?? "PENDING") : "PENDING",
      url: checkNode.detailsUrl ?? undefined,
    };
  }
  return undefined;
}

function toMergeableState(mergeable: string): MergeableState {
  if (mergeable === "MERGEABLE" || mergeable === "CONFLICTING") {
    return mergeable;
  }
  return "UNKNOWN";
}

function toCiState(rollupState: string | undefined): CiState {
  if (rollupState === "SUCCESS") {
    return "SUCCESS";
  }
  if (rollupState === "FAILURE" || rollupState === "ERROR") {
    return "FAILURE";
  }
  if (rollupState === "PENDING" || rollupState === "EXPECTED") {
    return "PENDING";
  }
  return "NONE";
}

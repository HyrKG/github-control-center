import { chineseBundle, setTestLocale } from "../core/localizationTestUtils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileTooLargeError } from "../github/github";
import { BriefStore } from "../brief/briefState";
import { MAX_AUDIO_BYTES, type IPrDetails, type IPullRequest, type UpdateBranchMethod } from "../core/types";
import { DetailsSession } from "./DetailsSession";

/** flushes pending microtasks (promise chains) via a real macrotask tick */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function buildPr(overrides: Partial<IPullRequest> = {}): IPullRequest {
  return {
    id: "pr1",
    number: 1,
    title: "A title",
    url: "https://github.com/acme/repo/pull/1",
    repo: "acme/repo",
    author: "octocat",
    isDraft: false,
    createdAt: "2026-01-01T00:00:00Z",
    ciState: "NONE",
    reviewDecision: null,
    viewerReviewState: null,
    headRefName: "feature",
    baseRefOid: "base-oid",
    headRefOid: "head-oid",
    additions: 10,
    deletions: 2,
    ...overrides,
  };
}

function buildDetails(overrides: Partial<IPrDetails> = {}): IPrDetails {
  return {
    number: 1,
    title: "A title",
    url: "https://github.com/acme/repo/pull/1",
    repo: "acme/repo",
    author: "octocat",
    authorAvatarUrl: "",
    state: "OPEN",
    isDraft: false,
    createdAt: "2026-01-01T00:00:00Z",
    bodyHtml: "<p>body</p>",
    baseRefName: "main",
    headRefName: "feature",
    headRepo: "acme/repo",
    headRefOid: "head-oid",
    isBehindBase: false,
    commitsCount: 1,
    changedFiles: 1,
    additions: 1,
    deletions: 0,
    labels: [],
    mergeable: "MERGEABLE",
    mergeMethods: ["SQUASH", "MERGE", "REBASE"],
    reviewDecision: null,
    viewerDidAuthor: false,
    canApprove: true,
    reviewers: [],
    checks: [],
    checksTotal: 0,
    timeline: [],
    timelineTruncated: false,
    pendingReviewCommentCount: null,
    ...overrides,
  };
}

function buildPanel() {
  return {
    showLoading: vi.fn(),
    showMessage: vi.fn(),
    showDetails: vi.fn(),
    updateDetails: vi.fn(),
    isVisible: true,
    reenableActions: vi.fn(),
    postImageResolution: vi.fn(),
    postAudioResolution: vi.fn(),
  };
}

/** every dep defaults to a harmless resolved mock; tests override only what they exercise. AI
 * detection defaults to unavailable so tests that don't care about the brief feature never race
 * the detectAi microtask against their own assertions. */
function buildDeps() {
  return {
    panel: buildPanel(),
    getSession: vi.fn().mockResolvedValue({ accessToken: "token" }),
    fetchPrDetails: vi.fn().mockResolvedValue(buildDetails()),
    fetchFileBytes: vi.fn(),
    loadPrFiles: vi.fn().mockResolvedValue([]),
    ensurePatches: vi.fn().mockResolvedValue(new Map()),
    briefStore: new BriefStore(),
    persistBriefs: vi.fn(),
    aiConfig: vi.fn().mockReturnValue({ backend: "claude-code", command: "claude", model: "sonnet", language: "English" }),
    detectAi: vi.fn().mockResolvedValue(false),
    runAiPrompt: vi.fn().mockResolvedValue("## What changed\n- did stuff"),
    addPrComment: vi.fn().mockResolvedValue(undefined),
    submitPrReview: vi.fn().mockResolvedValue(undefined),
    submitPendingReview: vi.fn().mockResolvedValue(undefined),
    getPendingReviewId: vi.fn().mockReturnValue(undefined),
    mergePr: vi.fn().mockResolvedValue(undefined),
    markPrReadyForReview: vi.fn().mockResolvedValue(undefined),
    updatePrBranch: vi.fn().mockResolvedValue(undefined),
    checkout: vi.fn().mockResolvedValue(undefined),
    recordApproval: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    notify: { info: vi.fn(), warning: vi.fn(), error: vi.fn() },
    promptModal: vi.fn().mockResolvedValue(true),
    log: vi.fn(),
    setImagePixelated: vi.fn(),
  };
}

/** same as buildDeps but with AI detection resolving available, for brief-lifecycle tests */
function buildAiDeps() {
  const deps = buildDeps();
  deps.detectAi = vi.fn().mockResolvedValue(true);
  return deps;
}

describe("DetailsSession", () => {
  afterEach(() => setTestLocale());

  it("localizes confirmation and success while keeping the merge method stable", async () => {
    setTestLocale("zh-cn", chineseBundle());
    const deps = buildDeps();
    const session = new DetailsSession(deps);
    const pr = buildPr();
    try {
      await session.openPrDetails(pr);
      deps.promptModal.mockResolvedValueOnce(false);
      session.handleMessage({ command: "merge", method: "SQUASH" });
      await flush();
      expect(deps.promptModal).toHaveBeenCalledWith("要通过“压缩提交并合并”将“A title”合入 main 吗？", "合并");
      expect(deps.mergePr).not.toHaveBeenCalled();

      session.handleMessage({ command: "merge", method: "SQUASH" });
      await flush();
      expect(deps.mergePr).toHaveBeenCalledWith("token", pr.id, "SQUASH");
      expect(deps.notify.info).toHaveBeenCalledWith("已合并“A title”");
    } finally {
      session.dispose();
    }
  });

  it("localizes the error wrapper and preserves the upstream detail", async () => {
    setTestLocale("zh-cn", chineseBundle());
    const deps = buildDeps();
    deps.fetchPrDetails.mockRejectedValueOnce(new Error("Resource not accessible"));
    const session = new DetailsSession(deps);
    await session.openPrDetails(buildPr());
    expect(deps.panel.showMessage).toHaveBeenCalledWith(
      "acme/repo · A title #1",
      "加载拉取请求详情失败：Resource not accessible",
    );
  });

  it("passes refs/pull/<number>/head rather than headRefName or stale headRefOid on open, refresh, and post-updateBranch reopen", async () => {
    const pr = buildPr({
      id: "PR_FORK",
      number: 17101,
      headRefName: "fix-virtualizer-detached-row-leak",
      headRefOid: "0123456789abcdef0123456789abcdef01234567",
    });
    const deps = buildDeps();
    const session = new DetailsSession(deps);
    try {
      await session.openPrDetails(pr);
      expect(deps.fetchPrDetails).toHaveBeenCalledExactlyOnceWith("token", pr.id, "refs/pull/17101/head");

      deps.fetchPrDetails.mockClear();
      await session.refreshOpenDetails();
      expect(deps.fetchPrDetails).toHaveBeenCalledExactlyOnceWith("token", pr.id, "refs/pull/17101/head");

      // After updateBranch, runPrMutation immediately reopens details using the same `pr` object
      // whose headRefOid is still stale until the background search refresh catches up.
      deps.fetchPrDetails.mockClear();
      session.handleMessage({ command: "updateBranch", method: "REBASE" });
      await flush();
      expect(deps.updatePrBranch).toHaveBeenCalledExactlyOnceWith("token", pr.id, "REBASE");
      expect(deps.fetchPrDetails).toHaveBeenCalledExactlyOnceWith("token", pr.id, "refs/pull/17101/head");
    } finally {
      session.dispose();
    }
  });

  describe("openPrDetails — stale-response guard", () => {
    it("keeps only the latest click's details, dropping a slower earlier fetch", async () => {
      const prA = buildPr({ id: "A" });
      const prB = buildPr({ id: "B" });
      const detailsB = buildDetails({ title: "B details" });
      let resolveA: (details: IPrDetails) => void = () => {};
      const deps = buildDeps();
      deps.fetchPrDetails = vi
        .fn()
        .mockImplementationOnce(() => new Promise<IPrDetails>((resolve) => { resolveA = resolve; }))
        .mockResolvedValueOnce(detailsB);
      const session = new DetailsSession(deps);

      const openA = session.openPrDetails(prA);
      await flush(); // let A's chain reach (and hang inside) fetchPrDetails while it's still request id 1
      await session.openPrDetails(prB); // request id becomes 2, resolves immediately
      resolveA(buildDetails({ title: "A details" })); // late arrival for the now-stale request id 1
      await openA;

      expect(deps.panel.showDetails).toHaveBeenCalledTimes(1);
      expect(deps.panel.showDetails.mock.calls[0][0]).toBe(detailsB);
    });
  });

  describe("openPrDetails — stale-while-revalidate cache", () => {
    it("renders cached details immediately without showLoading and skips redraw when unchanged", async () => {
      const pr = buildPr({ id: "A" });
      const cached = buildDetails({ title: "Cached" });
      let resolveRevalidate!: (details: IPrDetails) => void;
      const deps = buildDeps();
      deps.fetchPrDetails = vi
        .fn()
        .mockResolvedValueOnce(cached)
        .mockImplementationOnce(() => new Promise<IPrDetails>((resolve) => { resolveRevalidate = resolve; }));
      const session = new DetailsSession(deps);

      await session.openPrDetails(pr);
      deps.panel.showLoading.mockClear();
      deps.panel.showDetails.mockClear();
      deps.panel.updateDetails.mockClear();

      const reopen = session.openPrDetails(pr);
      await flush(); // getSession resolves first; cached details reveal immediately while fetchPrDetails is still pending
      expect(deps.panel.showLoading).not.toHaveBeenCalled();
      expect(deps.panel.showDetails).toHaveBeenCalledExactlyOnceWith(cached, undefined);

      resolveRevalidate(buildDetails({ title: "Cached" }));
      await reopen;

      expect(deps.panel.updateDetails).not.toHaveBeenCalled();
    });

    it("silently updates when revalidation returns changed details and respects composer/modal guards", async () => {
      const pr = buildPr({ id: "A" });
      const initial = buildDetails({ title: "Initial" });
      const updated = buildDetails({ title: "Updated" });
      const third = buildDetails({ title: "Third" });
      let resolveSecond!: (details: IPrDetails) => void;
      const deps = buildDeps();
      deps.fetchPrDetails = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockImplementationOnce(() => new Promise<IPrDetails>((resolve) => { resolveSecond = resolve; }))
        .mockResolvedValueOnce(third);
      const session = new DetailsSession(deps);

      await session.openPrDetails(pr);
      deps.panel.updateDetails.mockClear();

      // Reopen while user begins typing in the composer during revalidation
      const reopenWithDraft = session.openPrDetails(pr);
      await flush();
      session.handleMessage({ command: "composerState", hasText: true });
      resolveSecond(updated);
      await reopenWithDraft;

      // Must not overwrite active draft, but cache is updated with `updated`
      expect(deps.panel.updateDetails).not.toHaveBeenCalled();

      // Next open starts with `updated` immediately, then silently redraws with `third`
      deps.panel.showDetails.mockClear();
      await session.openPrDetails(pr);
      expect(deps.panel.showDetails).toHaveBeenCalledExactlyOnceWith(updated, undefined);
      expect(deps.panel.updateDetails).toHaveBeenCalledExactlyOnceWith(third, undefined);
    });

    it("keeps cached content and logs when background revalidation fails", async () => {
      const pr = buildPr({ id: "A" });
      const cached = buildDetails({ title: "Cached" });
      const deps = buildDeps();
      deps.fetchPrDetails = vi
        .fn()
        .mockResolvedValueOnce(cached)
        .mockRejectedValueOnce(new Error("offline"));
      const session = new DetailsSession(deps);

      await session.openPrDetails(pr);
      deps.panel.showDetails.mockClear();
      deps.panel.showMessage.mockClear();

      await session.openPrDetails(pr);

      expect(deps.panel.showDetails).toHaveBeenCalledExactlyOnceWith(cached, undefined);
      expect(deps.panel.showMessage).not.toHaveBeenCalled();
      expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("offline"));
    });

    it("clears cached details without flashing old PR details when session disappears", async () => {
      const pr = buildPr({ id: "A" });
      const deps = buildDeps();
      deps.getSession = vi
        .fn()
        .mockResolvedValueOnce({ accessToken: "token" })
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ accessToken: "token" });
      const session = new DetailsSession(deps);

      await session.openPrDetails(pr);
      deps.panel.showLoading.mockClear();
      deps.panel.showDetails.mockClear();
      deps.panel.showMessage.mockClear();

      await session.openPrDetails(pr);
      expect(deps.panel.showDetails).not.toHaveBeenCalled();
      expect(deps.panel.showMessage).toHaveBeenCalledWith(expect.any(String), "Sign in to GitHub to load pull request details.");

      // Cache was cleared on sign-out, so the next open after signing back in shows loading
      await session.openPrDetails(pr);
      expect(deps.panel.showLoading).toHaveBeenCalledTimes(1);
    });

    it("clears cached details without flashing old account data when switching accounts and blocks stale backfill", async () => {
      const pr = buildPr({ id: "A" });
      const accountADetails = buildDetails({ title: "Private PR A" });
      const accountBDetails = buildDetails({ title: "Private PR B" });
      let resolveInFlightA!: (details: IPrDetails) => void;
      const deps = buildDeps();
      deps.getSession = vi
        .fn()
        .mockResolvedValueOnce({ id: "s1", accessToken: "token-a" })
        .mockResolvedValueOnce({ id: "s1", accessToken: "token-a" })
        .mockResolvedValueOnce({ id: "s2", accessToken: "token-b" });
      deps.fetchPrDetails = vi
        .fn()
        .mockResolvedValueOnce(accountADetails)
        .mockImplementationOnce(() => new Promise<IPrDetails>((resolve) => { resolveInFlightA = resolve; }))
        .mockResolvedValueOnce(accountBDetails);
      const session = new DetailsSession(deps);

      // Account A loads and caches PR A
      await session.openPrDetails(pr);
      // Account A starts a revalidation that hangs
      const inflightRevalidate = session.openPrDetails(pr);
      await flush();

      // Explicit cache clear (e.g. session change) invalidates in-flight A request
      session.clearDetailsCache();
      deps.panel.showLoading.mockClear();
      deps.panel.showDetails.mockClear();
      deps.panel.updateDetails.mockClear();

      // Stale A response arrives after clearDetailsCache -> must neither render nor backfill cache
      resolveInFlightA(buildDetails({ title: "Stale A Backfill" }));
      await inflightRevalidate;
      expect(deps.panel.updateDetails).not.toHaveBeenCalled();

      // Account B opens the same PR id -> must NOT flash Account A's details; shows loading then loads B
      await session.openPrDetails(pr);
      expect(deps.panel.showLoading).toHaveBeenCalledTimes(1);
      expect(deps.panel.showDetails).toHaveBeenCalledExactlyOnceWith(accountBDetails, undefined);
    });

    it("drops an out-of-order slower revalidation so it never overwrites a newer refreshOpenDetails snapshot", async () => {
      const pr = buildPr({ id: "A" });
      const cached = buildDetails({ title: "v0 cached" });
      const slowRevalidate = buildDetails({ title: "v1 slow" });
      const fastPoll = buildDetails({ title: "v2 fresh" });
      let resolveSlow!: (details: IPrDetails) => void;
      const deps = buildDeps();
      deps.fetchPrDetails = vi
        .fn()
        .mockResolvedValueOnce(cached)
        .mockImplementationOnce(() => new Promise<IPrDetails>((resolve) => { resolveSlow = resolve; }))
        .mockResolvedValueOnce(fastPoll);
      const session = new DetailsSession(deps);

      await session.openPrDetails(pr);
      deps.panel.updateDetails.mockClear();

      // Start SWR revalidation (call 2, slow)
      const reopen = session.openPrDetails(pr);
      await flush();

      // Newer poll refreshOpenDetails (call 3, fast) completes first with v2
      await session.refreshOpenDetails();
      expect(deps.panel.updateDetails).toHaveBeenCalledExactlyOnceWith(fastPoll, undefined);

      // Slow SWR revalidation (v1) finishes later -> must be dropped and must not overwrite panel or cache
      deps.panel.updateDetails.mockClear();
      resolveSlow(slowRevalidate);
      await reopen;
      expect(deps.panel.updateDetails).not.toHaveBeenCalled();

      // Re-opening proves the cache still holds v2, not v1
      deps.panel.showDetails.mockClear();
      deps.fetchPrDetails.mockResolvedValueOnce(fastPoll);
      await session.openPrDetails(pr);
      expect(deps.panel.showDetails).toHaveBeenCalledExactlyOnceWith(fastPoll, undefined);
    });

    it("ignores late async responses after dispose()", async () => {
      const pr = buildPr({ id: "A" });
      let resolveFetch!: (details: IPrDetails) => void;
      const deps = buildDeps();
      deps.fetchPrDetails = vi.fn(() => new Promise<IPrDetails>((resolve) => { resolveFetch = resolve; }));
      const session = new DetailsSession(deps);

      const opening = session.openPrDetails(pr);
      await flush();
      session.dispose();

      resolveFetch(buildDetails({ title: "After dispose" }));
      await opening;

      expect(deps.panel.showDetails).not.toHaveBeenCalled();
      expect(deps.panel.updateDetails).not.toHaveBeenCalled();
    });

    it("does not allow refreshOpenDetails to preempt an in-flight cold open and leave it stuck on Loading", async () => {
      const pr = buildPr({ id: "COLD_1" });
      const coldDetails = buildDetails({ title: "Cold loaded" });
      let resolveCold!: (details: IPrDetails) => void;
      const deps = buildDeps();
      deps.fetchPrDetails = vi
        .fn()
        .mockImplementationOnce(() => new Promise<IPrDetails>((resolve) => { resolveCold = resolve; }))
        .mockRejectedValueOnce(new Error("poll network blip"));
      const session = new DetailsSession(deps);

      const opening = session.openPrDetails(pr);
      await flush();
      expect(deps.panel.showLoading).toHaveBeenCalledTimes(1);

      // Periodic poll triggers refreshOpenDetails while cold open is in flight -> must be skipped
      await session.refreshOpenDetails();
      expect(deps.fetchPrDetails).toHaveBeenCalledTimes(1);

      resolveCold(coldDetails);
      await opening;
      expect(deps.panel.showDetails).toHaveBeenCalledExactlyOnceWith(coldDetails, undefined);
    });

    it("ignores a stale signed-out refreshOpenDetails callback so it cannot clear a newer signed-in session cache", async () => {
      const prA = buildPr({ id: "A" });
      const prB = buildPr({ id: "B" });
      const detailsA = buildDetails({ title: "A" });
      const detailsB = buildDetails({ title: "B" });
      let resolveStaleRefreshSession!: (session: { accessToken: string } | undefined) => void;
      const deps = buildDeps();
      deps.getSession = vi
        .fn()
        .mockResolvedValueOnce({ id: "s1", accessToken: "t1" }) // openPrDetails(prA)
        .mockImplementationOnce(() => new Promise<{ accessToken: string } | undefined>((resolve) => {
          resolveStaleRefreshSession = resolve;
        })) // refreshOpenDetails() hangs on getSession
        .mockResolvedValue({ id: "s2", accessToken: "t2" }); // openPrDetails(prB) + reopen prB
      deps.fetchPrDetails = vi
        .fn()
        .mockResolvedValueOnce(detailsA)
        .mockResolvedValueOnce(detailsB)
        .mockResolvedValueOnce(detailsB);
      const session = new DetailsSession(deps);

      await session.openPrDetails(prA);
      const staleRefresh = session.refreshOpenDetails();
      await flush();

      // Newer signed-in openPrDetails(prB) completes and caches prB
      await session.openPrDetails(prB);
      // Now the stale refreshOpenDetails resolves getSession as undefined -> must be dropped by sequence check
      resolveStaleRefreshSession(undefined);
      await staleRefresh;

      // prB must still be cached (skips showLoading)
      deps.panel.showLoading.mockClear();
      deps.panel.showDetails.mockClear();
      await session.openPrDetails(prB);
      expect(deps.panel.showLoading).not.toHaveBeenCalled();
      expect(deps.panel.showDetails).toHaveBeenCalledExactlyOnceWith(detailsB, undefined);
    });

    it("updates cache on refreshOpenDetails and evicts least-recently-used PRs past 30 entries", async () => {
      const deps = buildDeps();
      const session = new DetailsSession(deps);

      const pr0 = buildPr({ id: "PR_0", number: 100 });
      const pr1 = buildPr({ id: "PR_1", number: 101 });
      const pr0Updated = buildDetails({ number: 100, title: "Refreshed PR 0" });
      deps.fetchPrDetails = vi.fn().mockImplementation(async (_token: string, id: string) => buildDetails({ title: `Details ${id}` }));

      await session.openPrDetails(pr0);
      deps.fetchPrDetails.mockResolvedValueOnce(pr0Updated);
      await session.refreshOpenDetails();

      // Open 30 more PRs (PR_1..PR_30), touching PR_0 right before PR_30 so PR_1 is evicted instead of PR_0
      for (let i = 1; i <= 29; i += 1) {
        await session.openPrDetails(buildPr({ id: `PR_${i}`, number: 100 + i }));
      }
      // Re-open PR_0 (still cached, with pr0Updated from refreshOpenDetails) to refresh its recency
      deps.panel.showLoading.mockClear();
      deps.panel.showDetails.mockClear();
      await session.openPrDetails(pr0);
      expect(deps.panel.showLoading).not.toHaveBeenCalled();
      expect(deps.panel.showDetails).toHaveBeenCalledWith(pr0Updated, undefined);

      // PR_30 pushes cache over 30, evicting PR_1 (LRU) while keeping PR_0
      await session.openPrDetails(buildPr({ id: "PR_30", number: 130 }));

      deps.panel.showLoading.mockClear();
      await session.openPrDetails(pr1);
      expect(deps.panel.showLoading).toHaveBeenCalledTimes(1);
    });
  });

  describe("refreshOpenDetails — canSilentlyUpdatePanel guards", () => {
    it("does nothing when no PR is open", async () => {
      const deps = buildDeps();
      const session = new DetailsSession(deps);

      await session.refreshOpenDetails();

      expect(deps.fetchPrDetails).not.toHaveBeenCalled();
    });

    it("skips when the panel is hidden", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      deps.panel.isVisible = false;

      await session.refreshOpenDetails();

      expect(deps.fetchPrDetails).toHaveBeenCalledTimes(1); // only the initial open, none for refresh
    });

    it("skips while a mutation is in flight", async () => {
      const pr = buildPr();
      let resolveMutation: () => void = () => {};
      const deps = buildDeps();
      deps.addPrComment = vi.fn(() => new Promise<void>((resolve) => { resolveMutation = resolve; }));
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      deps.panel.isVisible = true;

      session.handleMessage({ command: "comment", text: "hello" });
      await flush(); // runPrMutation reaches its pending mutate() await; mutationInFlight is now true

      deps.fetchPrDetails.mockClear();
      await session.refreshOpenDetails();
      expect(deps.fetchPrDetails).not.toHaveBeenCalled();

      resolveMutation();
      await flush();
    });

    it("skips while a confirmation modal is open", async () => {
      const pr = buildPr();
      let resolveModal: (choice: boolean) => void = () => {};
      const deps = buildDeps();
      deps.promptModal = vi.fn(() => new Promise<boolean>((resolve) => { resolveModal = resolve; }));
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      deps.panel.isVisible = true;

      session.handleMessage({ command: "review", event: "APPROVE", text: "" });
      await flush(); // confirmAction is awaiting the pending modal; confirmModalOpen is now true

      deps.fetchPrDetails.mockClear();
      await session.refreshOpenDetails();
      expect(deps.fetchPrDetails).not.toHaveBeenCalled();

      resolveModal(false);
      await flush();
    });

    it("skips while the composer holds a draft", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      deps.panel.isVisible = true;
      session.handleMessage({ command: "composerState", hasText: true });

      deps.fetchPrDetails.mockClear();
      await session.refreshOpenDetails();
      expect(deps.fetchPrDetails).not.toHaveBeenCalled();
    });

    it("renders when the fetched details changed", async () => {
      const pr = buildPr();
      const updated = buildDetails({ title: "New" });
      const deps = buildDeps();
      deps.fetchPrDetails = vi.fn().mockResolvedValueOnce(buildDetails()).mockResolvedValueOnce(updated);
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      deps.panel.isVisible = true;

      await session.refreshOpenDetails();

      expect(deps.panel.updateDetails).toHaveBeenCalledWith(updated, undefined);
    });

    it("skips the re-render when the fetched snapshot is unchanged", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.fetchPrDetails = vi.fn().mockResolvedValueOnce(buildDetails()).mockResolvedValueOnce(buildDetails());
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      deps.panel.isVisible = true;

      await session.refreshOpenDetails();

      expect(deps.panel.updateDetails).not.toHaveBeenCalled();
    });
  });

  describe("handleMessage — composerState bypass (redteam High-1)", () => {
    it("still tracks composerState while a mutation is in flight, unblocking once it fails", async () => {
      const pr = buildPr();
      let rejectMutation: (error: Error) => void = () => {};
      const deps = buildDeps();
      deps.addPrComment = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectMutation = reject; }));
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      deps.panel.isVisible = true;

      session.handleMessage({ command: "comment", text: "hello" });
      await flush(); // mutationInFlight is now true, addPrComment is pending

      // typing arrives mid-mutation — must still be tracked despite the mutationInFlight guard
      session.handleMessage({ command: "composerState", hasText: true });

      rejectMutation(new Error("network error"));
      await flush(); // failure path: no auto re-open, so composerHasText isn't reset by anything else

      // composerHasText is now the ONLY guard that could block a refresh; if composerState had
      // been dropped by the mutationInFlight gate, it would still be false and this would proceed
      deps.fetchPrDetails.mockClear();
      await session.refreshOpenDetails();
      expect(deps.fetchPrDetails).not.toHaveBeenCalled();
    });
  });

  describe("handleMessage — merge/update method allowlist (redteam High-2)", () => {
    it("rejects a merge method the repo doesn't allow", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.fetchPrDetails = vi.fn().mockResolvedValue(buildDetails({ mergeMethods: ["SQUASH"] }));
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "merge", method: "REBASE" });
      await flush();

      expect(deps.mergePr).not.toHaveBeenCalled();
      expect(deps.panel.reenableActions).toHaveBeenCalled();
    });

    it("rejects an update-branch method outside the known set", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      // an out-of-enum value, mirroring an untrusted/buggy webview payload
      session.handleMessage({ command: "updateBranch", method: "SQUASH" as unknown as UpdateBranchMethod });
      await flush();

      expect(deps.updatePrBranch).not.toHaveBeenCalled();
      expect(deps.panel.reenableActions).toHaveBeenCalled();
    });
  });

  describe("handleMessage — approval overlay recording", () => {
    it("records the approval with the PR's head oid after a successful APPROVE", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "APPROVE", text: "" });
      await flush();

      expect(deps.recordApproval).toHaveBeenCalledWith(pr.id, pr.headRefOid);
    });

    it("does not record when requesting changes", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "REQUEST_CHANGES", text: "needs work" });
      await flush();

      expect(deps.recordApproval).not.toHaveBeenCalled();
    });

    it("does not record when the confirmation modal is declined", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.promptModal = vi.fn().mockResolvedValue(false);
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "APPROVE", text: "" });
      await flush();

      expect(deps.recordApproval).not.toHaveBeenCalled();
    });

    it("does not record when the review mutation fails", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.submitPrReview = vi.fn().mockRejectedValue(new Error("boom"));
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "APPROVE", text: "" });
      await flush();

      expect(deps.recordApproval).not.toHaveBeenCalled();
    });
  });

  describe("handleMessage — pending review submission", () => {
    it("submits the pending review instead of creating a new one when the registry reports it", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.getPendingReviewId = vi.fn().mockReturnValue("REV_1");
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "REQUEST_CHANGES", text: "needs work" });
      await flush();

      expect(deps.submitPendingReview).toHaveBeenCalledWith("token", pr.id, "REQUEST_CHANGES", "needs work");
      expect(deps.submitPrReview).not.toHaveBeenCalled();
    });

    it("falls back to the details snapshot when the registry has never loaded the PR", async () => {
      const pr = buildPr();
      const deps = buildDeps(); // getPendingReviewId defaults to undefined (registry unknown)
      deps.fetchPrDetails = vi.fn().mockResolvedValue(buildDetails({ pendingReviewCommentCount: 2 }));
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "APPROVE", text: "lgtm" });
      await flush();

      expect(deps.submitPendingReview).toHaveBeenCalledWith("token", pr.id, "APPROVE", "lgtm");
      expect(deps.submitPrReview).not.toHaveBeenCalled();
    });

    it("trusts the registry's known-none over stale details claiming a pending review", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.getPendingReviewId = vi.fn().mockReturnValue(null); // registry: loaded, no pending (e.g. just discarded)
      deps.fetchPrDetails = vi.fn().mockResolvedValue(buildDetails({ pendingReviewCommentCount: 2 }));
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "APPROVE", text: "" });
      await flush();

      expect(deps.submitPrReview).toHaveBeenCalledWith("token", pr.id, "APPROVE", "");
      expect(deps.submitPendingReview).not.toHaveBeenCalled();
    });

    it("warns in the confirmation that approving publishes the draft comments", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.getPendingReviewId = vi.fn().mockReturnValue("REV_1");
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "APPROVE", text: "" });
      await flush();

      expect(deps.promptModal).toHaveBeenCalledWith(`Approve and submit your draft comments: "${pr.title}"?`, "Approve");
    });

    it("keeps the plain confirmation when no pending review exists", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "APPROVE", text: "" });
      await flush();

      expect(deps.promptModal).toHaveBeenCalledWith(`Approve: "${pr.title}"?`, "Approve");
    });

    it("records the approval when an APPROVE goes through the pending review path", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.getPendingReviewId = vi.fn().mockReturnValue("REV_1");
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "APPROVE", text: "" });
      await flush();

      expect(deps.recordApproval).toHaveBeenCalledWith(pr.id, pr.headRefOid);
    });

    it("surfaces a failed pending submit as an error toast and re-enables the buttons", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.getPendingReviewId = vi.fn().mockReturnValue("REV_1");
      deps.submitPendingReview = vi.fn().mockRejectedValue(new Error("boom"));
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "APPROVE", text: "" });
      await flush();

      expect(deps.notify.error).toHaveBeenCalledWith("Approve failed: boom");
      expect(deps.panel.reenableActions).toHaveBeenCalled();
      expect(deps.recordApproval).not.toHaveBeenCalled();
    });

    it("routes a comment through the pending review as a COMMENT submit, after confirmation", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.getPendingReviewId = vi.fn().mockReturnValue("REV_1");
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "comment", text: "overall looks fine" });
      await flush();

      expect(deps.promptModal).toHaveBeenCalledWith(`Submit review with your draft comments: "${pr.title}"?`, "Submit review");
      expect(deps.submitPendingReview).toHaveBeenCalledWith("token", pr.id, "COMMENT", "overall looks fine");
      expect(deps.addPrComment).not.toHaveBeenCalled();
    });

    it("does not submit the pending review when the comment confirmation is declined", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.getPendingReviewId = vi.fn().mockReturnValue("REV_1");
      deps.promptModal = vi.fn().mockResolvedValue(false);
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "comment", text: "overall looks fine" });
      await flush();

      expect(deps.submitPendingReview).not.toHaveBeenCalled();
      expect(deps.panel.reenableActions).toHaveBeenCalled();
    });

    it("allows an empty comment to submit the pending review (drafts carry the content)", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.getPendingReviewId = vi.fn().mockReturnValue("REV_1");
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "comment", text: "" });
      await flush();

      expect(deps.submitPendingReview).toHaveBeenCalledWith("token", pr.id, "COMMENT", "");
    });

    it("still requires a body to request changes on the pending review path", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.getPendingReviewId = vi.fn().mockReturnValue("REV_1");
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "review", event: "REQUEST_CHANGES", text: "" });
      await flush();

      expect(deps.notify.warning).toHaveBeenCalled();
      expect(deps.submitPendingReview).not.toHaveBeenCalled();
    });
  });

  describe("AI brief lifecycle", () => {
    it("does nothing when AI is unavailable", async () => {
      const pr = buildPr();
      const deps = buildDeps(); // detectAi defaults to unavailable
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "brief" });
      await flush();

      expect(deps.runAiPrompt).not.toHaveBeenCalled();
    });

    it("refuses a brief click racing a PR switch", async () => {
      const prA = buildPr({ id: "A" });
      const prB = buildPr({ id: "B" });
      let resolveB: (details: IPrDetails) => void = () => {};
      const deps = buildAiDeps();
      deps.fetchPrDetails = vi
        .fn()
        .mockResolvedValueOnce(buildDetails())
        .mockImplementationOnce(() => new Promise<IPrDetails>((resolve) => { resolveB = resolve; }));
      const session = new DetailsSession(deps);

      await session.openPrDetails(prA); // currentDetails now paired with "A"
      await flush(); // aiAvailable settles true

      void session.openPrDetails(prB); // currentDetailsPr moves to "B"; its fetch is still pending
      await flush();

      session.handleMessage({ command: "brief" }); // resolves pr internally to "B"
      await flush();

      expect(deps.runAiPrompt).not.toHaveBeenCalled();

      resolveB(buildDetails());
      await flush();
    });

    it("does not start a second brief run while one is pending", async () => {
      const pr = buildPr();
      let resolveRun: (text: string) => void = () => {};
      const deps = buildAiDeps();
      deps.runAiPrompt = vi.fn(() => new Promise<string>((resolve) => { resolveRun = resolve; }));
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      await flush();

      session.handleMessage({ command: "brief" });
      await flush();
      session.handleMessage({ command: "brief" }); // second click while pending
      await flush();

      expect(deps.runAiPrompt).toHaveBeenCalledTimes(1);

      resolveRun("## What changed\n- x");
      await flush();
    });

    it("reuses an existing summary for the same head oid without calling the CLI again", async () => {
      const pr = buildPr();
      const deps = buildAiDeps();
      deps.briefStore.complete(pr.id, pr.headRefOid, "cached summary");
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      await flush();

      session.handleMessage({ command: "brief" });
      await flush();

      expect(deps.runAiPrompt).not.toHaveBeenCalled();
    });

    it("persists the brief only after it completes, not after it fails", async () => {
      const pr = buildPr();
      const deps = buildAiDeps();
      deps.runAiPrompt = vi.fn().mockRejectedValue(new Error("cli failed"));
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      await flush();

      session.handleMessage({ command: "brief" });
      await flush();

      expect(deps.persistBriefs).not.toHaveBeenCalled();
      expect(deps.briefStore.getState(pr.id, pr.headRefOid).status).toBe("error");
    });

    it("persists the brief after a successful run", async () => {
      const pr = buildPr();
      const deps = buildAiDeps();
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      await flush();

      session.handleMessage({ command: "brief" });
      await flush();

      expect(deps.persistBriefs).toHaveBeenCalledTimes(1);
      expect(deps.briefStore.getState(pr.id, pr.headRefOid)).toEqual({ status: "done", text: "## What changed\n- did stuff" });
    });
  });

  describe("openPrDetails / runPrMutation — composer flag resets (redteam Medium-1/3)", () => {
    it("drops a leftover composer flag from a previous PR when a new PR opens", async () => {
      const prA = buildPr({ id: "A" });
      const prB = buildPr({ id: "B" });
      const deps = buildDeps();
      const session = new DetailsSession(deps);
      await session.openPrDetails(prA);
      deps.panel.isVisible = true;
      session.handleMessage({ command: "composerState", hasText: true });

      await session.openPrDetails(prB);
      deps.panel.isVisible = true;

      deps.fetchPrDetails.mockClear();
      await session.refreshOpenDetails();
      expect(deps.fetchPrDetails).toHaveBeenCalled(); // proves composerHasText was reset, not leaked from A
    });

    it("resets the composer flag when a mutation is attempted while signed out", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      deps.getSession = vi
        .fn()
        .mockResolvedValueOnce({ accessToken: "token" }) // for openPrDetails
        .mockResolvedValueOnce(undefined) // for the mutation attempt: signed out
        .mockResolvedValue({ accessToken: "token" }); // back to normal for the verification refresh
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      deps.panel.isVisible = true;
      session.handleMessage({ command: "composerState", hasText: true });

      session.handleMessage({ command: "comment", text: "hello" });
      await flush();

      expect(deps.panel.showMessage).toHaveBeenCalledWith(expect.any(String), "Sign in to GitHub to act on pull requests.");

      deps.fetchPrDetails.mockClear();
      await session.refreshOpenDetails();
      expect(deps.fetchPrDetails).toHaveBeenCalled(); // composer flag was reset, not left stuck true
    });
  });

  describe("onPollSnapshot — re-point ordering (redteam R2)", () => {
    it("re-points the open PR before refreshing, so the brief lookup uses the fresh head oid", async () => {
      const pr = buildPr({ id: "A", headRefOid: "old-oid" });
      const freshPr = buildPr({ id: "A", headRefOid: "new-oid" });
      const deps = buildAiDeps();
      deps.briefStore.complete("A", "new-oid", "fresh summary");
      const differentDetails = buildDetails({ title: "changed" });
      deps.fetchPrDetails = vi.fn().mockResolvedValueOnce(buildDetails()).mockResolvedValueOnce(differentDetails);
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      await flush(); // aiAvailable settles true
      deps.panel.isVisible = true;

      session.onPollSnapshot([freshPr]);
      await session.refreshOpenDetails();

      expect(deps.panel.updateDetails).toHaveBeenCalledWith(differentDetails, { status: "done", text: "fresh summary" });
    });
  });

  describe("clearBriefCache", () => {
    it("wipes the cached summary and re-renders the open panel", async () => {
      const pr = buildPr();
      const deps = buildAiDeps();
      deps.briefStore.complete(pr.id, pr.headRefOid, "cached summary");
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);
      await flush(); // aiAvailable settles true
      deps.panel.isVisible = true;
      deps.panel.updateDetails.mockClear();

      session.clearBriefCache();

      expect(deps.briefStore.getState(pr.id, pr.headRefOid)).toEqual({ status: "idle" });
      expect(deps.persistBriefs).toHaveBeenCalled();
      expect(deps.panel.updateDetails).toHaveBeenCalledWith(expect.anything(), { status: "idle" });
    });
  });

  describe("dispose", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("cancels the pending post-mutation catch-up refresh", async () => {
      const pr = buildPr();
      const deps = buildDeps();
      const session = new DetailsSession(deps);
      await session.openPrDetails(pr);

      session.handleMessage({ command: "readyForReview" });
      await vi.advanceTimersByTimeAsync(0); // let the mutation's own awaits settle
      const callsBeforeDispose = deps.refresh.mock.calls.length;

      session.dispose();
      await vi.advanceTimersByTimeAsync(5_000); // past the 3s catch-up delay

      expect(deps.refresh.mock.calls.length).toBe(callsBeforeDispose);
    });
  });
});

describe("DetailsSession image resolution", () => {
  it.each([
    ["https://github.com/acme/private/blob/main/docs/diagram%20one.svg", "main"],
    ["https://github.com/acme/private/raw/feature/icons/docs/diagram%20one.svg", "feature/icons"],
    ["https://raw.githubusercontent.com/acme/private/feature%2Ficons/docs/diagram%20one.svg?token=signed", "feature/icons"],
    ["https://raw.githubusercontent.com/acme/private/refs/heads/main/docs/diagram%20one.svg", "refs/heads/main"],
  ])("loads a failed repository image through the API for %s", async (src, ref) => {
    const deps = buildDeps();
    deps.fetchPrDetails.mockResolvedValue(buildDetails({ headRefName: "feature/icons" }));
    deps.fetchFileBytes.mockResolvedValue({ bytes: Buffer.from("<svg/>"), contentType: "image/svg+xml" });
    const session = new DetailsSession(deps);
    await session.openPrDetails(buildPr());
    expect(deps.fetchFileBytes).not.toHaveBeenCalled();

    session.handleMessage({ command: "resolveImage", src, requestId: "image-1" });
    await flush();

    expect(deps.fetchFileBytes).toHaveBeenCalledExactlyOnceWith("token", "acme/private", "docs/diagram one.svg", ref);
    expect(deps.panel.postImageResolution).toHaveBeenCalledExactlyOnceWith({
      requestId: "image-1",
      url: `https://github.com/acme/private/blob/${encodeURIComponent(ref)}/docs/diagram%20one.svg`,
      dataUri: "data:image/svg+xml;base64,PHN2Zy8+",
    });
  });

  it.each([
    ["https://github.com/user-attachments/assets/uuid", true],
    ["https://github.com/acme/repo/assets/123/image", true],
    ["https://github.com/acme/repo/pull/1", true],
    ["https://github.com/acme/repo/blob/main/%2e%2e%2fother.png", true],
    ["https://github.com/acme/repo/blob/main/%E0%A4", true],
    ["https://github.com.evil.example/acme/repo/blob/main/image.png", false],
    ["https://evil.example@github.com/acme/repo/blob/main/image.png", false],
    ["https://github.com:8080/acme/repo/blob/main/image.png", false],
    ["http://raw.githubusercontent.com/acme/repo/main/image.png", false],
    ["https://api.github.com/repos/acme/repo/contents/image.png", false],
  ])("offers a browser fallback without authenticating for %s", async (src, keepImageLink) => {
    const deps = buildDeps();
    const session = new DetailsSession(deps);
    const pr = buildPr();
    await session.openPrDetails(pr);
    deps.getSession.mockClear();

    session.handleMessage({ command: "resolveImage", src, requestId: "image-2" });
    await flush();

    expect(deps.getSession).not.toHaveBeenCalled();
    expect(deps.fetchFileBytes).not.toHaveBeenCalled();
    expect(deps.panel.postImageResolution).toHaveBeenCalledExactlyOnceWith({ requestId: "image-2", url: keepImageLink ? src : pr.url });
  });

  it("returns the GitHub file link on API failure and includes a message when the image exceeds the limit", async () => {
    const deps = buildDeps();
    deps.fetchFileBytes
      .mockRejectedValueOnce(new Error("404"))
      .mockRejectedValueOnce(new FileTooLargeError());
    const session = new DetailsSession(deps);
    await session.openPrDetails(buildPr());
    const src = "https://github.com/acme/repo/blob/main/image.png";

    session.handleMessage({ command: "resolveImage", src, requestId: "missing" });
    session.handleMessage({ command: "resolveImage", src, requestId: "large" });
    await flush();

    expect(deps.panel.postImageResolution).toHaveBeenCalledWith({ requestId: "missing", url: src });
    expect(deps.panel.postImageResolution).toHaveBeenCalledWith({
      requestId: "large", url: src, message: "The image exceeds the 10 MB preview limit.",
    });
  });

  it("persists setPixelated preference even before PR details load or while a mutation is in flight", async () => {
    const deps = buildDeps();
    let resolveComment: () => void = () => undefined;
    deps.addPrComment.mockImplementation(() => new Promise<void>((resolve) => {
      resolveComment = resolve;
    }));
    const session = new DetailsSession(deps);

    session.handleMessage({ command: "setPixelated", value: false });
    expect(deps.setImagePixelated).toHaveBeenCalledExactlyOnceWith(false);

    await session.openPrDetails(buildPr());
    session.handleMessage({ command: "comment", text: "hi" });
    session.handleMessage({ command: "setPixelated", value: true });
    expect(deps.setImagePixelated).toHaveBeenNthCalledWith(2, true);

    resolveComment();
    await flush();
  });
});

describe("DetailsSession audio resolution", () => {
  it("loads a failed repository audio URL with MAX_AUDIO_BYTES and handles LFS / oversized / attachment links gracefully", async () => {
    const deps = buildDeps();
    const ogg = Buffer.from("OggS");
    const lfs = Buffer.from("version https://git-lfs.github.com/spec/v1\noid sha256:" + "c".repeat(64) + "\nsize 1024\n");
    deps.fetchPrDetails.mockResolvedValue(buildDetails({ headRefName: "feature/audio" }));
    deps.fetchFileBytes
      .mockResolvedValueOnce({ bytes: ogg, contentType: "audio/ogg" })
      .mockResolvedValueOnce({ bytes: lfs, contentType: "text/plain" })
      .mockRejectedValueOnce(new FileTooLargeError(MAX_AUDIO_BYTES));

    const session = new DetailsSession(deps);
    await session.openPrDetails(buildPr());

    session.handleMessage({ command: "resolveAudio", src: "https://github.com/acme/private/blob/main/sfx/hit.ogg", requestId: "a1" });
    session.handleMessage({ command: "resolveAudio", src: "https://github.com/acme/private/blob/main/sfx/big.ogg", requestId: "a2" });
    session.handleMessage({ command: "resolveAudio", src: "https://github.com/acme/private/blob/main/sfx/huge.wav", requestId: "a3" });
    session.handleMessage({ command: "resolveAudio", src: "https://github.com/user-attachments/assets/abc-123", requestId: "a4" });
    await flush();

    expect(deps.fetchFileBytes).toHaveBeenNthCalledWith(1, "token", "acme/private", "sfx/hit.ogg", "main", MAX_AUDIO_BYTES);
    expect(deps.panel.postAudioResolution).toHaveBeenCalledWith({
      requestId: "a1",
      url: "https://github.com/acme/private/blob/main/sfx/hit.ogg",
      base64: ogg.toString("base64"),
      mime: "audio/ogg",
    });
    expect(deps.panel.postAudioResolution).toHaveBeenCalledWith({
      requestId: "a2",
      url: "https://github.com/acme/private/blob/main/sfx/big.ogg",
      message: "This audio file is stored in Git LFS and cannot be previewed inline.",
    });
    expect(deps.panel.postAudioResolution).toHaveBeenCalledWith({
      requestId: "a3",
      url: "https://github.com/acme/private/blob/main/sfx/huge.wav",
      message: "The audio file exceeds the 20 MB preview limit.",
    });
    expect(deps.panel.postAudioResolution).toHaveBeenCalledWith({
      requestId: "a4",
      url: "https://github.com/user-attachments/assets/abc-123",
    });
  });
});

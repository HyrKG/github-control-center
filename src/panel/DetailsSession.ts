import { buildBriefPrompt, buildBriefSystemPrompt } from "../brief/briefPrompt";
import type { BriefStore } from "../brief/briefState";
import { prepareAudioPayload } from "../core/audioMedia";
import { toDiagnosticMessage, toErrorMessage } from "../core/errors";
import { gitHubFileUrl, isGitHubImageLink, parseGitHubFileUrl } from "../github/fileUrls";
import { FileTooLargeError, type IFileBytes } from "../github/github";
import { imageDataUri } from "../review/PrImagePreview";
import { createDetailsSessionStrings, mergeMethodLabels, updateMethodLabels } from "./PrDetailsStrings";
import { formatPrTabTitle, type IAudioResolution, type IImageResolution, type IPanelMessage } from "./PrDetailsPanel";
import { MAX_AUDIO_BYTES, type IBriefState, type IPrDetails, type IPrFile, type IPrFilePatch, type IPullRequest, type MergeMethod, type UpdateBranchMethod } from "../core/types";

// GitHub reads lag behind writes: one delayed catch-up refresh after each successful mutation
const POST_MUTATION_REFRESH_DELAY_MS = 3_000;
const MAX_CACHED_DETAILS = 30;

/** the details panel's own subset of PrDetailsPanel, structurally satisfied by the real class */
export interface IDetailsSessionPanel {
  showLoading(title: string): void;
  showMessage(title: string, message: string): void;
  showDetails(details: IPrDetails, brief?: IBriefState): void;
  updateDetails(details: IPrDetails, brief?: IBriefState): void;
  readonly isVisible: boolean;
  reenableActions(): void;
  postImageResolution(result: IImageResolution): void;
  postAudioResolution(result: IAudioResolution): void;
}

export interface IAuthSessionLike {
  accessToken: string;
  id?: string;
  account?: { id?: string };
}

function toSessionKey(session: IAuthSessionLike): string {
  return `${session.id ?? session.account?.id ?? ""}\0${session.accessToken}`;
}

export interface IDetailsSessionDeps {
  panel: IDetailsSessionPanel;
  getSession(createIfNone: boolean): PromiseLike<IAuthSessionLike | undefined>;
  fetchPrDetails(token: string, prId: string, headRef: string): Promise<IPrDetails>;
  fetchFileBytes(token: string, repo: string, path: string, ref: string, maxBytes?: number): Promise<IFileBytes>;
  loadPrFiles(pr: IPullRequest): Promise<IPrFile[]>;
  ensurePatches(pr: IPullRequest): Promise<Map<string, IPrFilePatch>>;
  /** the single BriefStore instance owned by extension.ts (hydrated from context.globalState) — never construct a second one */
  briefStore: BriefStore;
  persistBriefs(): void;
  aiConfig(): { backend: string; command: string; model: string; language: string };
  detectAi(command: string): Promise<boolean>;
  runAiPrompt(command: string, model: string, systemPrompt: string, prompt: string): Promise<string>;
  addPrComment(token: string, prId: string, body: string): Promise<void>;
  submitPrReview(token: string, prId: string, event: "APPROVE" | "REQUEST_CHANGES", body: string): Promise<void>;
  /** submits the viewer's existing PENDING review: inline draft comments publish, body becomes the summary */
  submitPendingReview(token: string, prId: string, event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES", body: string): Promise<void>;
  /** tri-state from ReviewController: undefined = no thread snapshot loaded in this window yet */
  getPendingReviewId(prId: string): string | null | undefined;
  mergePr(token: string, prId: string, method: MergeMethod): Promise<void>;
  markPrReadyForReview(token: string, prId: string): Promise<void>;
  updatePrBranch(token: string, prId: string, method: UpdateBranchMethod): Promise<void>;
  checkout(repo: string, headRefName: string): Promise<void>;
  /** feeds the ApprovalOverlay so a fresh APPROVE renders in the Reviewed view before GitHub's search index catches up */
  recordApproval(prId: string, headRefOid: string): void;
  refresh(): Promise<void>;
  notify: {
    info(message: string): void;
    warning(message: string): void;
    error(message: string): void;
  };
  /** wraps a modal confirmation; resolves true only when the user picked `action` */
  promptModal(message: string, action: string): Promise<boolean>;
  log(message: string): void;
  setImagePixelated?(value: boolean): void;
}

type IDispatchableMessage = Exclude<IPanelMessage, { command: "composerState" | "resolveImage" | "resolveAudio" | "setPixelated" }>;

/**
 * Owns the open PR-details-panel state: which PR is showing, its details/brief pairing, the
 * mutation/confirm-modal/composer guards that gate silent background re-renders, and the AI
 * brief lifecycle. No vscode import (deps are injected, like ReviewController) so the guard
 * logic — previously only exercised by hand in the Extension Development Host — is unit-testable.
 */
export class DetailsSession {
  private readonly strings = createDetailsSessionStrings();
  private readonly detailsCache = new Map<string, IPrDetails>();
  private activeSessionKey: string | undefined;
  private currentDetailsPr: IPullRequest | undefined;
  // paired with the PR it belongs to: currentDetailsPr can move (poll re-point) while a fetch is
  // still in flight, so anything combining details with PR data must check the prId matches
  private currentDetails: { prId: string; details: IPrDetails } | undefined;
  // JSON of the brief state last drawn into the panel: silent refreshes redraw when either the
  // details or the brief changed — comparing details alone would strand a finished brief
  private lastRenderedBrief: string | undefined;
  private detailsRequestSequence = 0;
  private detailsRefreshSequence = 0;
  private coldOpenInFlight = false;
  private disposed = false;
  private mutationInFlight = false;
  // a confirmation modal is open: the webview has already frozen its buttons but mutationInFlight
  // is not set yet — a silent re-render here would unfreeze them under the still-open dialog
  private confirmModalOpen = false;
  // background refreshes are skipped while a draft comment sits in the composer: a full HTML
  // replace would wipe it
  private composerHasText = false;
  private postMutationTimer: ReturnType<typeof setTimeout> | undefined;
  // AI brief state: features hide entirely when the claude CLI is not on this machine
  private aiAvailable = false;
  // detection is lazy: the first PR panel open probes the CLI, so a window that never opens one
  // pays no `claude --version` spawn at startup
  private aiDetectionStarted = false;
  // only the newest detection may write aiAvailable: a slow stale probe must never overwrite the
  // result of a newer config (same pattern as detailsRequestSequence)
  private aiDetectSequence = 0;

  constructor(private readonly deps: IDetailsSessionDeps) {}

  async openPrDetails(pr: IPullRequest): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.currentDetailsPr = pr;
    this.ensureAiDetected(); // first panel open triggers the one-time CLI probe
    this.composerHasText = false; // every user-initiated render starts from an empty composer
    const requestId = ++this.detailsRequestSequence;
    this.detailsRefreshSequence += 1;
    const session = await this.deps.getSession(false);
    if (this.disposed || requestId !== this.detailsRequestSequence) {
      return;
    }
    if (!session) {
      this.clearDetailsCache();
      this.currentDetails = undefined;
      this.deps.panel.showMessage(formatPrTabTitle(pr), this.strings.signInToLoad);
      return;
    }
    const nextSessionKey = toSessionKey(session);
    if (this.activeSessionKey !== undefined && this.activeSessionKey !== nextSessionKey) {
      // Account switched: drop previous account's cached details without dropping this open request
      this.detailsCache.clear();
    }
    this.activeSessionKey = nextSessionKey;

    const cached = this.getCachedDetails(pr.id);
    const isColdOpen = !cached;
    if (cached) {
      this.coldOpenInFlight = false;
      this.presentDetails(pr, cached, "reveal");
    } else {
      this.coldOpenInFlight = true;
      this.currentDetails = undefined;
      this.deps.panel.showLoading(formatPrTabTitle(pr));
    }
    const refreshId = ++this.detailsRefreshSequence;
    try {
      const details = await this.deps.fetchPrDetails(session.accessToken, pr.id, `refs/pull/${pr.number}/head`);
      if (this.disposed || requestId !== this.detailsRequestSequence || refreshId !== this.detailsRefreshSequence) {
        return;
      }
      this.cacheDetails(pr.id, details);
      if (isColdOpen) {
        this.presentDetails(pr, details, "reveal");
        return;
      }
      if (!this.canSilentlyUpdatePanel() || this.isSameRender(pr, details)) {
        return;
      }
      this.presentDetails(pr, details, "silent");
    } catch (error) {
      if (this.disposed || requestId !== this.detailsRequestSequence || refreshId !== this.detailsRefreshSequence) {
        return;
      }
      if (cached) {
        this.deps.log(`[${new Date().toISOString()}] Details refresh failed: ${toDiagnosticMessage(error)}`);
        return;
      }
      this.deps.panel.showMessage(formatPrTabTitle(pr), this.strings.loadFailed(toErrorMessage(error)));
    } finally {
      if (isColdOpen && requestId === this.detailsRequestSequence) {
        this.coldOpenInFlight = false;
      }
    }
  }

  // background counterpart of openPrDetails, run on every poll cycle via onPollSnapshot: it reads
  // the request sequence without bumping it (a user click mid-fetch always wins), never reveals
  // the panel, and failures stay silent — the last good render must survive
  async refreshOpenDetails(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const pr = this.currentDetailsPr;
    if (!pr || this.coldOpenInFlight || this.currentDetails?.prId !== pr.id || !this.canSilentlyUpdatePanel()) {
      return;
    }
    const requestId = this.detailsRequestSequence;
    const refreshId = ++this.detailsRefreshSequence;
    try {
      const session = await this.deps.getSession(false);
      if (this.disposed || requestId !== this.detailsRequestSequence || refreshId !== this.detailsRefreshSequence) {
        return;
      }
      if (!session) {
        this.clearDetailsCache();
        return;
      }
      const nextSessionKey = toSessionKey(session);
      if (this.activeSessionKey !== undefined && this.activeSessionKey !== nextSessionKey) {
        this.detailsCache.clear();
      }
      this.activeSessionKey = nextSessionKey;
      const details = await this.deps.fetchPrDetails(session.accessToken, pr.id, `refs/pull/${pr.number}/head`);
      if (this.disposed || requestId !== this.detailsRequestSequence || refreshId !== this.detailsRefreshSequence) {
        return;
      }
      this.cacheDetails(pr.id, details);
      if (!this.canSilentlyUpdatePanel() || this.isSameRender(pr, details)) {
        return; // unchanged snapshot or blocked panel: skip the re-render, a full HTML replace resets the scroll
      }
      this.presentDetails(pr, details, "silent");
    } catch (error) {
      if (this.disposed) {
        return;
      }
      this.deps.log(`[${new Date().toISOString()}] Details refresh failed: ${toDiagnosticMessage(error)}`);
    }
  }

  private async resolveImage(pr: IPullRequest, details: IPrDetails, { src, requestId }: Extract<IPanelMessage, { command: "resolveImage" }>): Promise<void> {
    const sequence = this.detailsRequestSequence;
    const file = parseGitHubFileUrl(src, [details.headRefName, details.baseRefName]);
    const url = file ? gitHubFileUrl(file) : isGitHubImageLink(src) ? src : pr.url;
    const result: IImageResolution = { requestId, url };
    if (file) {
      try {
        const session = await this.deps.getSession(false);
        if (this.disposed || sequence !== this.detailsRequestSequence) {
          return;
        }
        if (session) {
          const dataUri = imageDataUri(file.path, await this.deps.fetchFileBytes(session.accessToken, file.repo, file.path, file.ref));
          if (dataUri) {
            result.dataUri = dataUri;
          }
        }
      } catch (error) {
        if (error instanceof FileTooLargeError) {
          result.message = toErrorMessage(error);
        }
      }
    }
    if (!this.disposed && sequence === this.detailsRequestSequence) {
      this.deps.panel.postImageResolution(result);
    }
  }

  private async resolveAudio(pr: IPullRequest, details: IPrDetails, { src, requestId }: Extract<IPanelMessage, { command: "resolveAudio" }>): Promise<void> {
    const sequence = this.detailsRequestSequence;
    const file = parseGitHubFileUrl(src, [details.headRefName, details.baseRefName]);
    const url = file ? gitHubFileUrl(file) : isGitHubImageLink(src) ? src : pr.url;
    const result: IAudioResolution = { requestId, url };
    if (file) {
      try {
        const session = await this.deps.getSession(false);
        if (this.disposed || sequence !== this.detailsRequestSequence) {
          return;
        }
        if (session) {
          const fileBytes = await this.deps.fetchFileBytes(session.accessToken, file.repo, file.path, file.ref, MAX_AUDIO_BYTES);
          const payload = prepareAudioPayload(file.path, fileBytes, MAX_AUDIO_BYTES);
          if (payload.status === "ready") {
            result.base64 = payload.base64;
            result.mime = payload.mime;
          } else if (payload.status === "lfs") {
            result.message = this.strings.audioLfs;
          } else if (payload.status === "toolarge") {
            result.message = this.strings.audioTooLarge;
          }
        }
      } catch (error) {
        if (error instanceof FileTooLargeError) {
          result.message = this.strings.audioTooLarge;
        }
      }
    }
    if (!this.disposed && sequence === this.detailsRequestSequence) {
      this.deps.panel.postAudioResolution(result);
    }
  }

  // called every poll cycle with the fresh raw (pre-filter) snapshot: re-points the open-panel PR
  // at its fresh entry — without this, headRefOid would freeze at click time and a push would keep
  // serving the stale brief cache key. Only re-points; the caller still calls refreshOpenDetails()
  // itself afterward (unconditionally, even when the poll's own fetch failed and never reaches
  // this method — its own independent fetch is not tied to the poll's success or failure).
  onPollSnapshot(allPrs: IPullRequest[]): void {
    if (this.currentDetailsPr) {
      const openPrId = this.currentDetailsPr.id;
      this.currentDetailsPr = allPrs.find((pr) => pr.id === openPrId) ?? this.currentDetailsPr;
    }
  }

  // single entry point for the webview's messages. composerState is intercepted here,
  // unconditionally, BEFORE the mutation-in-flight guard: typing during a mutation must still
  // update the flag, or a background refresh could wipe an active draft while it looks idle.
  handleMessage(message: IPanelMessage): void {
    if (this.disposed) {
      return;
    }
    if (message.command === "composerState") {
      this.composerHasText = message.hasText;
      return;
    }
    if (message.command === "setPixelated") {
      if (typeof message.value === "boolean") {
        this.deps.setImagePixelated?.(message.value);
      }
      return;
    }
    const pr = this.currentDetailsPr;
    if (message.command === "resolveImage") {
      if (pr && this.currentDetails?.prId === pr.id && typeof message.src === "string" && typeof message.requestId === "string") {
        void this.resolveImage(pr, this.currentDetails.details, message);
      }
      return;
    }
    if (message.command === "resolveAudio") {
      if (pr && this.currentDetails?.prId === pr.id && typeof message.src === "string" && typeof message.requestId === "string") {
        void this.resolveAudio(pr, this.currentDetails.details, message);
      }
      return;
    }
    if (!pr || this.mutationInFlight) {
      return;
    }
    void this.dispatchMessage(pr, message);
  }

  // config-change listener counterpart of ensureAiDetected: only re-probes if detection has
  // already started at least once — a backend/command change before any panel ever opened must
  // stay lazy, matching ensureAiDetected's own gate
  refreshAiAvailabilityIfStarted(): void {
    if (this.aiDetectionStarted) {
      this.refreshAiAvailability();
    }
  }

  // escape hatch for regenerating briefs: prompt/language changes don't touch the cache key
  clearBriefCache(): void {
    this.deps.briefStore.clearResults();
    this.deps.persistBriefs();
    if (this.currentDetailsPr) {
      this.rerenderBriefFor(this.currentDetailsPr.id);
    }
  }

  clearDetailsCache(): void {
    this.coldOpenInFlight = false;
    this.detailsRequestSequence += 1;
    this.detailsRefreshSequence += 1;
    this.detailsCache.clear();
    this.activeSessionKey = undefined;
  }

  invalidateDetails(prId: string): void {
    this.detailsCache.delete(prId);
  }

  dispose(): void {
    this.disposed = true;
    this.coldOpenInFlight = false;
    this.detailsRequestSequence += 1;
    this.detailsRefreshSequence += 1;
    this.aiDetectSequence += 1;
    clearTimeout(this.postMutationTimer);
    this.detailsCache.clear();
    this.activeSessionKey = undefined;
  }

  private getCachedDetails(prId: string): IPrDetails | undefined {
    const cached = this.detailsCache.get(prId);
    if (!cached) {
      return undefined;
    }
    this.detailsCache.delete(prId);
    this.detailsCache.set(prId, cached);
    return cached;
  }

  private cacheDetails(prId: string, details: IPrDetails): void {
    this.detailsCache.delete(prId);
    this.detailsCache.set(prId, details);
    while (this.detailsCache.size > MAX_CACHED_DETAILS) {
      const oldestKey = this.detailsCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.detailsCache.delete(oldestKey);
    }
  }

  private isSameRender(pr: IPullRequest, details: IPrDetails): boolean {
    const detailsUnchanged =
      this.currentDetails?.prId === pr.id &&
      JSON.stringify(details) === JSON.stringify(this.currentDetails.details);
    const briefUnchanged = JSON.stringify(this.currentBriefState(pr)) === this.lastRenderedBrief;
    return detailsUnchanged && briefUnchanged;
  }

  // the single exit point for rendering the panel: it keeps details paired with their PR and
  // records the drawn brief state so silent refreshes can tell when a redraw is actually needed
  private presentDetails(pr: IPullRequest, details: IPrDetails, mode: "reveal" | "silent"): void {
    const brief = this.currentBriefState(pr);
    this.currentDetails = { prId: pr.id, details };
    this.lastRenderedBrief = JSON.stringify(brief);
    if (mode === "reveal") {
      this.deps.panel.showDetails(details, brief);
    } else {
      this.deps.panel.updateDetails(details, brief);
    }
  }

  // one shared guard for every silent re-render: never a hidden panel, never during a mutation,
  // never over a composer draft (a full HTML replace would wipe it)
  private canSilentlyUpdatePanel(): boolean {
    return this.deps.panel.isVisible && !this.mutationInFlight && !this.confirmModalOpen && !this.composerHasText;
  }

  // a modal confirmation freezes the webview buttons; hold the silent-render guard for its whole
  // lifetime so a brief completing mid-dialog cannot re-render and unfreeze them
  private async confirmAction(message: string, action: string): Promise<boolean> {
    this.confirmModalOpen = true;
    try {
      return await this.deps.promptModal(message, action);
    } finally {
      this.confirmModalOpen = false;
    }
  }

  // the registry (refreshed on every review mutation in this window) wins when it has a snapshot;
  // the details fetch covers pending reviews created in another window or before a reload, but can
  // go stale while the composer holds text (silent refresh is blocked exactly then)
  private hasPendingReview(pr: IPullRequest): boolean {
    const registryPendingId = this.deps.getPendingReviewId(pr.id);
    if (registryPendingId !== undefined) {
      return registryPendingId !== null;
    }
    return this.currentDetails?.prId === pr.id && this.currentDetails.details.pendingReviewCommentCount !== null;
  }

  private currentBriefState(pr: IPullRequest): IBriefState | undefined {
    if (!this.aiAvailable) {
      return undefined;
    }
    return this.deps.briefStore.getState(pr.id, pr.headRefOid);
  }

  // re-render carrying the current brief state, under the same guards as refreshOpenDetails:
  // never another PR's panel, never over a composer draft, never during a mutation
  private rerenderBriefFor(prId: string): void {
    const pr = this.currentDetailsPr;
    if (!pr || pr.id !== prId || !this.currentDetails || this.currentDetails.prId !== pr.id) {
      return;
    }
    if (!this.canSilentlyUpdatePanel()) {
      // the summary waits in the cache. Never unfreeze while a mutation runs or a confirmation
      // modal is open: the webview would accept a second merge click on buttons it froze
      if (!this.mutationInFlight && !this.confirmModalOpen) {
        this.deps.panel.reenableActions();
      }
      return;
    }
    if (JSON.stringify(this.currentBriefState(pr)) === this.lastRenderedBrief) {
      return; // nothing new to draw: an identical full re-render would only reset the scroll
    }
    this.presentDetails(pr, this.currentDetails.details, "silent");
  }

  private async handleBriefRequest(pr: IPullRequest): Promise<void> {
    const details = this.currentDetails;
    // details must belong to the requesting PR: a brief click racing a PR switch would otherwise
    // mix one PR's description with another's patches and cache the result
    if (!this.aiAvailable || !details || details.prId !== pr.id || this.deps.briefStore.isPending(pr.id)) {
      return;
    }
    if (this.deps.briefStore.hasSummary(pr.id, pr.headRefOid)) {
      this.rerenderBriefFor(pr.id); // cache hit: instant, no CLI run, no quota burned
      return;
    }
    this.deps.briefStore.begin(pr.id, pr.headRefOid);
    this.rerenderBriefFor(pr.id); // shows "Summarizing…"
    try {
      const [files, patches] = await Promise.all([this.deps.loadPrFiles(pr), this.deps.ensurePatches(pr)]);
      if (this.disposed) {
        return;
      }
      const config = this.deps.aiConfig();
      const prompt = buildBriefPrompt(details.details, files, patches);
      const summary = await this.deps.runAiPrompt(config.command, config.model, buildBriefSystemPrompt(config.language), prompt);
      if (this.disposed) {
        return;
      }
      this.deps.briefStore.complete(pr.id, pr.headRefOid, summary);
      this.deps.persistBriefs();
    } catch (error) {
      if (this.disposed) {
        return;
      }
      this.deps.briefStore.fail(pr.id, pr.headRefOid, toErrorMessage(error));
      this.deps.log(`[${new Date().toISOString()}] Brief failed: ${toDiagnosticMessage(error)}`);
    } finally {
      if (!this.disposed) {
        this.rerenderBriefFor(pr.id);
      }
    }
  }

  private async runPrMutation(pr: IPullRequest, actionLabel: string, successMessage: string, mutate: (token: string) => Promise<void>): Promise<void> {
    if (this.disposed) {
      return;
    }
    const session = await this.deps.getSession(false);
    if (this.disposed) {
      return;
    }
    if (!session) {
      this.clearDetailsCache();
      this.composerHasText = false; // this render drops the composer too
      this.deps.panel.showMessage(formatPrTabTitle(pr), this.strings.signInToAct);
      return;
    }
    this.mutationInFlight = true;
    try {
      await mutate(session.accessToken);
      if (this.disposed) {
        return;
      }
      this.deps.notify.info(successMessage);
      void this.deps.refresh();
      void this.openPrDetails(pr);
      // GitHub reads lag behind writes (search index, review decision): the immediate refreshes
      // above often return stale data, so schedule one delayed catch-up pass
      clearTimeout(this.postMutationTimer);
      this.postMutationTimer = setTimeout(() => {
        if (!this.disposed) {
          void this.deps.refresh();
        }
      }, POST_MUTATION_REFRESH_DELAY_MS);
    } catch (error) {
      if (!this.disposed) {
        this.deps.notify.error(this.strings.actionFailed(actionLabel, toErrorMessage(error)));
        this.deps.panel.reenableActions();
      }
    } finally {
      this.mutationInFlight = false;
    }
  }

  private async dispatchMessage(pr: IPullRequest, message: IDispatchableMessage): Promise<void> {
    switch (message.command) {
      case "comment": {
        const commentText = message.text.trim();
        if (this.hasPendingReview(pr)) {
          // GitHub "Finish your review" parity: the comment submits the pending review (drafts
          // publish, so it gets a confirmation unlike a plain comment); empty text is legal here
          const confirmed = await this.confirmAction(this.strings.confirmSubmit(pr.title), this.strings.submitReview);
          if (!confirmed) {
            this.deps.panel.reenableActions();
            return;
          }
          await this.runPrMutation(pr, this.strings.submitReview, this.strings.submitted(pr.title), (token) => this.deps.submitPendingReview(token, pr.id, "COMMENT", commentText));
          return;
        }
        if (!commentText) {
          this.deps.panel.reenableActions();
          return;
        }
        await this.runPrMutation(pr, this.strings.comment, this.strings.commentPosted(pr.title), (token) => this.deps.addPrComment(token, pr.id, commentText));
        return;
      }
      case "review": {
        const isRequestingChanges = message.event === "REQUEST_CHANGES";
        const reviewText = message.text.trim();
        if (isRequestingChanges && !reviewText) {
          this.deps.notify.warning(this.strings.needsComment);
          this.deps.panel.reenableActions();
          return;
        }
        const hasPendingReview = this.hasPendingReview(pr);
        const actionLabel = isRequestingChanges ? this.strings.requestChanges : this.strings.approve;
        const successMessage = isRequestingChanges ? this.strings.changesRequested(pr.title) : this.strings.approved(pr.title);
        // the pending path publishes the draft inline comments too: the confirmation must say so
        const confirmMessage = hasPendingReview ? this.strings.confirmWithDrafts(actionLabel, pr.title) : this.strings.confirmReview(actionLabel, pr.title);
        const confirmed = await this.confirmAction(confirmMessage, actionLabel);
        if (!confirmed) {
          this.deps.panel.reenableActions();
          return;
        }
        await this.runPrMutation(pr, actionLabel, successMessage, async (token) => {
          if (hasPendingReview) {
            // one pending review per user per PR (GitHub rule): submit it instead of creating a new one
            await this.deps.submitPendingReview(token, pr.id, message.event, reviewText);
          } else {
            await this.deps.submitPrReview(token, pr.id, message.event, reviewText);
          }
          if (message.event === "APPROVE") {
            this.deps.recordApproval(pr.id, pr.headRefOid);
          }
        });
        return;
      }
      case "merge": {
        // never trust the webview: the method must be one the repo actually allows, and the
        // details it is validated against must belong to this PR (not a mid-switch leftover)
        const openDetails = this.currentDetails?.prId === pr.id ? this.currentDetails.details : undefined;
        const isAllowedMethod = openDetails?.mergeMethods.includes(message.method) ?? false;
        if (!openDetails || !isAllowedMethod) {
          this.deps.panel.reenableActions();
          return;
        }
        const methodLabel = mergeMethodLabels()[message.method];
        const confirmed = await this.confirmAction(this.strings.confirmMerge(methodLabel, pr.title, openDetails.baseRefName), this.strings.merge);
        if (!confirmed) {
          this.deps.panel.reenableActions();
          return;
        }
        await this.runPrMutation(pr, this.strings.merge, this.strings.merged(pr.title), (token) => this.deps.mergePr(token, pr.id, message.method));
        return;
      }
      case "readyForReview": {
        await this.runPrMutation(pr, this.strings.readyForReview, this.strings.markedReady(pr.title), (token) => this.deps.markPrReadyForReview(token, pr.id));
        return;
      }
      case "updateBranch": {
        // never trust the webview: only the two known update methods are accepted
        const isKnownMethod = message.method === "REBASE" || message.method === "MERGE";
        if (!isKnownMethod) {
          this.deps.panel.reenableActions();
          return;
        }
        const methodLabel = updateMethodLabels()[message.method];
        await this.runPrMutation(pr, methodLabel, this.strings.branchUpdated(this.strings.branchUpdateMethod(message.method), pr.title), (token) => this.deps.updatePrBranch(token, pr.id, message.method));
        return;
      }
      case "brief": {
        await this.handleBriefRequest(pr);
        return;
      }
      case "checkout": {
        await this.checkoutPrBranch();
        return;
      }
      default: {
        // exhaustiveness guard: a new IPanelMessage variant must be handled above, or this fails to compile
        const exhaustive: never = message;
        return exhaustive;
      }
    }
  }

  private async checkoutPrBranch(): Promise<void> {
    const details = this.currentDetails?.details;
    if (!details) {
      this.deps.panel.reenableActions();
      return;
    }
    if (details.headRepo !== details.repo) {
      // ponytail: cross-fork checkout needs pull/N/head refspecs — use GitHub until it hurts
      this.deps.notify.error(this.strings.forkCheckoutUnavailable);
      this.deps.panel.reenableActions();
      return;
    }
    await this.deps.checkout(details.repo, details.headRefName);
    if (!this.disposed) {
      this.deps.panel.reenableActions();
    }
  }

  // probe the CLI once, lazily, on the first panel that could show the brief button
  private ensureAiDetected(): void {
    if (!this.aiDetectionStarted) {
      this.refreshAiAvailability();
    }
  }

  private refreshAiAvailability(): void {
    this.aiDetectionStarted = true;
    const config = this.deps.aiConfig();
    const requestId = ++this.aiDetectSequence;
    // only claude-code exists today; the gate keeps a future backend (#19) from silently running
    // through the claude path
    if (config.backend !== "claude-code") {
      this.aiAvailable = false;
      if (this.currentDetailsPr) {
        this.rerenderBriefFor(this.currentDetailsPr.id); // drop the now-dead brief button from the open panel
      }
      return;
    }
    void this.deps.detectAi(config.command).then((available) => {
      if (this.disposed || requestId !== this.aiDetectSequence) {
        return; // disposed or a newer detection (or a backend switch) owns the flag now
      }
      this.aiAvailable = available;
      if (this.currentDetailsPr) {
        this.rerenderBriefFor(this.currentDetailsPr.id); // the open panel reflects the new availability
      }
    });
  }
}

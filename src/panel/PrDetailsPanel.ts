import * as vscode from "vscode";
import { createPrDetailsStrings, prDetailsLanguage } from "./PrDetailsStrings";
import { renderMessageHtml, renderPrDetailsHtml } from "./PrDetailsHtml";
import type { IBriefState, IPrDetails, MergeMethod, UpdateBranchMethod } from "../core/types";

export type IPanelMessage =
  | { command: "comment"; text: string }
  | { command: "review"; event: "APPROVE" | "REQUEST_CHANGES"; text: string }
  | { command: "merge"; method: MergeMethod }
  | { command: "readyForReview" }
  | { command: "updateBranch"; method: UpdateBranchMethod }
  | { command: "checkout" }
  | { command: "brief" }
  | { command: "resolveImage"; src: string; requestId: string }
  | { command: "resolveAudio"; src: string; requestId: string }
  | { command: "setPixelated"; value: boolean }
  | { command: "composerState"; hasText: boolean };

export interface IImageResolution {
  requestId: string;
  url: string;
  dataUri?: string;
  message?: string;
}

export interface IAudioResolution {
  requestId: string;
  url: string;
  base64?: string;
  mime?: string;
  message?: string;
}

export function formatPrTabTitle(pr: { repo: string; title: string; number: number }): string {
  return vscode.l10n.t("{0} · {1} #{2}", pr.repo, pr.title, pr.number);
}

export class PrDetailsPanel {
  private panel: vscode.WebviewPanel | undefined;
  private messageHandler: ((message: IPanelMessage) => void) | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly getPixelated: () => boolean = () => true,
  ) {}

  onMessage(handler: (message: IPanelMessage) => void): void {
    this.messageHandler = handler;
  }

  showLoading(title: string): void {
    this.render(title, renderMessageHtml(vscode.l10n.t("Loading pull request details…"), crypto.randomUUID(), prDetailsLanguage()));
  }

  showMessage(title: string, message: string): void {
    this.render(title, renderMessageHtml(message, crypto.randomUUID(), prDetailsLanguage()));
  }

  showDetails(details: IPrDetails, brief?: IBriefState): void {
    const panel = this.ensurePanel(formatPrTabTitle(details));
    this.renderDetails(panel, details, brief);
  }

  // background variant of showDetails: never creates the panel, never reveals it
  updateDetails(details: IPrDetails, brief?: IBriefState): void {
    if (this.panel) {
      this.renderDetails(this.panel, details, brief);
    }
  }

  get isVisible(): boolean {
    return this.panel?.visible ?? false;
  }

  reenableActions(): void {
    void this.panel?.webview.postMessage({ command: "reenable" });
  }

  postImageResolution(result: IImageResolution): void {
    void this.panel?.webview.postMessage({ command: "imageResolved", ...result });
  }

  postAudioResolution(result: IAudioResolution): void {
    void this.panel?.webview.postMessage({ command: "audioResolved", ...result });
  }

  syncPixelated(value: boolean): void {
    void this.panel?.webview.postMessage({ command: "pixelated", value });
  }

  dispose(): void {
    this.panel?.dispose();
  }

  private renderDetails(panel: vscode.WebviewPanel, details: IPrDetails, brief?: IBriefState): void {
    const mermaidScriptUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "mermaid.min.js")).toString();
    const defaultUpdateMethod = vscode.workspace
      .getConfiguration("githubControlCenter")
      .get<UpdateBranchMethod>("updateBranch.defaultMethod", "REBASE");
    panel.title = formatPrTabTitle(details);
    panel.webview.html = renderPrDetailsHtml(
      details,
      crypto.randomUUID(),
      Date.now(),
      createPrDetailsStrings(),
      mermaidScriptUri,
      defaultUpdateMethod,
      brief,
      this.getPixelated(),
    );
  }

  private render(title: string, html: string): void {
    const panel = this.ensurePanel(title);
    panel.title = title;
    panel.webview.html = html;
  }

  private ensurePanel(title: string): vscode.WebviewPanel {
    if (this.panel) {
      this.panel.reveal(undefined, true);
      return this.panel;
    }
    this.panel = vscode.window.createWebviewPanel("githubControlCenter.prDetails", title, vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist")],
    });
    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });
    this.panel.webview.onDidReceiveMessage((message: IPanelMessage) => this.messageHandler?.(message));
    return this.panel;
  }
}

import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { viewerLanguage } from "../core/imageViewerStrings";
import type { FileChangeType } from "../core/types";
import { gitHubFileUrl } from "../github/fileUrls";
import type { IFileBytes } from "../github/github";

export interface IMediaSide {
  repo: string;
  sha: string;
  path: string;
  isEmpty: boolean;
}

export interface IMediaChange {
  key: string;
  title: string;
  changeType: FileChangeType;
  left: IMediaSide;
  right: IMediaSide;
}

export interface IMediaPreviewSideBase {
  side: "base" | "head";
  label: string;
  path: string;
  url: string;
  status: string;
  message?: string;
}

export interface IMediaPreviewSnapshot<TSide extends IMediaPreviewSideBase> {
  revision: string;
  changeType: FileChangeType;
  displayPath: string;
  isRenamed: boolean;
  sides: TSide[];
}

interface IPanelEntry<TSide extends IMediaPreviewSideBase> {
  panel: vscode.WebviewPanel;
  revision: string;
  snapshot: IMediaPreviewSnapshot<TSide>;
}

function cloneSnapshot<TSide extends IMediaPreviewSideBase>(
  snapshot: IMediaPreviewSnapshot<TSide>,
): IMediaPreviewSnapshot<TSide> {
  return { ...snapshot, sides: snapshot.sides.map((side) => ({ ...side })) };
}

export abstract class PrMediaPreviewBase<
  TSide extends IMediaPreviewSideBase,
  TStrings extends { base: string; head: string; loading: string },
> implements vscode.Disposable {
  protected readonly panels = new Map<string, IPanelEntry<TSide>>();
  protected abstract readonly viewType: string;

  constructor(
    protected readonly readFile: (side: IMediaSide) => Promise<IFileBytes>,
    protected readonly getStrings: TStrings | (() => TStrings),
    protected readonly getLanguage: string | (() => string) = viewerLanguage,
  ) {}

  protected abstract renderHtml(
    snapshot: IMediaPreviewSnapshot<TSide>,
    nonce: string,
    strings: TStrings,
    language: string,
  ): string;

  protected abstract loadSide(side: IMediaSide, strings: TStrings): Promise<Partial<TSide>>;

  protected beforeRender?(): void;
  protected onWebviewReady?(panel: vscode.WebviewPanel): void;
  protected onWebviewMessage?(message: unknown, panel: vscode.WebviewPanel): void;

  async open({ key, title, changeType, left, right }: IMediaChange): Promise<void> {
    const existing = this.panels.get(key);
    if (existing) {
      existing.panel.reveal();
    }
    const revision = JSON.stringify([changeType, left, right]);
    if (existing?.revision === revision && !existing.snapshot.sides.some((side) => side.status === "error")) {
      return;
    }

    const strings = typeof this.getStrings === "function" ? this.getStrings() : this.getStrings;
    const language = typeof this.getLanguage === "function" ? this.getLanguage() : this.getLanguage;
    const panel =
      existing?.panel ??
      vscode.window.createWebviewPanel(this.viewType, title, vscode.ViewColumn.Active, {
        enableScripts: true,
        localResourceRoots: [],
      });
    panel.title = title;

    const activeSides = [
      { side: "base" as const, label: strings.base, source: left },
      { side: "head" as const, label: strings.head, source: right },
    ].filter(({ source }) => !source.isEmpty);

    const isRenamed = changeType === "RENAMED" && !left.isEmpty && !right.isEmpty && left.path !== right.path;
    const displayPath = isRenamed ? `${left.path} → ${right.path}` : (!right.isEmpty ? right.path : left.path);
    const snapshot: IMediaPreviewSnapshot<TSide> = {
      revision,
      changeType,
      displayPath,
      isRenamed,
      sides: activeSides.map(
        ({ side, label, source }) =>
          ({
            side,
            label,
            path: source.path,
            url: gitHubFileUrl({ repo: source.repo, ref: source.sha, path: source.path }),
            status: "loading",
            message: strings.loading,
          }) as TSide,
      ),
    };

    const request: IPanelEntry<TSide> = { panel, revision, snapshot };
    this.panels.set(key, request);

    if (!existing) {
      panel.webview.onDidReceiveMessage((message: unknown) => {
        const payload = message as { command?: string } | null;
        if (payload?.command === "ready") {
          const current = this.panels.get(key);
          if (current && current.panel === panel) {
            void panel.webview.postMessage({ command: "state", snapshot: cloneSnapshot(current.snapshot) });
            this.onWebviewReady?.(panel);
          }
          return;
        }
        this.onWebviewMessage?.(message, panel);
      });
      panel.onDidDispose(() => {
        if (this.panels.get(key)?.panel === panel) {
          this.panels.delete(key);
        }
      });
    }

    this.beforeRender?.();
    panel.webview.html = this.renderHtml(snapshot, randomUUID(), strings, language);

    await Promise.all(
      activeSides.map(async ({ source }, index) => {
        const loaded = await this.loadSide(source, strings);
        if (this.panels.get(key) !== request) {
          return;
        }
        request.snapshot.sides[index] = {
          ...request.snapshot.sides[index],
          ...loaded,
        };
        void panel.webview.postMessage({ command: "state", snapshot: cloneSnapshot(request.snapshot) });
      }),
    );
  }

  clear(): void {
    const entries = [...this.panels.values()];
    this.panels.clear();
    for (const { panel } of entries) {
      panel.dispose();
    }
  }

  dispose(): void {
    this.clear();
  }
}

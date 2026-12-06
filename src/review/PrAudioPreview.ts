import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import {
  prepareAudioPayload,
  type IAudioPreviewSideState,
  type IAudioPreviewSnapshot,
  type IAudioViewerStrings,
} from "../core/audioMedia";
import { createAudioViewerStrings, formatAudioLoadError } from "../core/audioViewerStrings";
import { toErrorMessage } from "../core/errors";
import { viewerLanguage } from "../core/imageViewerStrings";
import { MAX_AUDIO_BYTES, type FileChangeType } from "../core/types";
import { gitHubFileUrl } from "../github/fileUrls";
import { FileTooLargeError, type IFileBytes } from "../github/github";
import { renderAudioPreviewHtml } from "./PrAudioPreviewHtml";

export interface IAudioSide {
  repo: string;
  sha: string;
  path: string;
  isEmpty: boolean;
}

export interface IAudioChange {
  key: string;
  title: string;
  changeType: FileChangeType;
  left: IAudioSide;
  right: IAudioSide;
}

interface IPanelEntry {
  panel: vscode.WebviewPanel;
  revision: string;
  snapshot: IAudioPreviewSnapshot;
}

function cloneSnapshot(snapshot: IAudioPreviewSnapshot): IAudioPreviewSnapshot {
  return {
    ...snapshot,
    sides: snapshot.sides.map((side) => ({ ...side })),
  };
}

export class PrAudioPreview implements vscode.Disposable {
  private readonly panels = new Map<string, IPanelEntry>();

  constructor(
    private readonly readFile: (side: IAudioSide) => Promise<IFileBytes>,
    private readonly getStrings: IAudioViewerStrings | (() => IAudioViewerStrings) = createAudioViewerStrings,
    private readonly getLanguage: string | (() => string) = viewerLanguage,
  ) {}

  async open({ key, title, changeType, left, right }: IAudioChange): Promise<void> {
    const existing = this.panels.get(key);
    if (existing) {
      existing.panel.reveal();
    }
    const revision = JSON.stringify([changeType, left, right]);
    if (existing?.revision === revision) {
      return;
    }

    const strings = typeof this.getStrings === "function" ? this.getStrings() : this.getStrings;
    const language = typeof this.getLanguage === "function" ? this.getLanguage() : this.getLanguage;

    const panel =
      existing?.panel ??
      vscode.window.createWebviewPanel("githubControlCenter.prAudioPreview", title, vscode.ViewColumn.Active, {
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
    const snapshot: IAudioPreviewSnapshot = {
      revision,
      changeType,
      displayPath,
      isRenamed,
      sides: activeSides.map(({ side, label, source }) => ({
        side,
        label,
        path: source.path,
        url: gitHubFileUrl({ repo: source.repo, ref: source.sha, path: source.path }),
        status: "loading",
        message: strings.loading,
      })),
    };

    const request: IPanelEntry = { panel, revision, snapshot };
    this.panels.set(key, request);

    if (!existing) {
      panel.webview.onDidReceiveMessage((message: unknown) => {
        const payload = message as { command?: string } | null;
        if (payload?.command === "ready") {
          const current = this.panels.get(key);
          if (current && current.panel === panel) {
            void panel.webview.postMessage({ command: "state", snapshot: cloneSnapshot(current.snapshot) });
          }
        }
      });
      panel.onDidDispose(() => {
        if (this.panels.get(key)?.panel === panel) {
          this.panels.delete(key);
        }
      });
    }

    panel.webview.html = renderAudioPreviewHtml(
      snapshot,
      randomUUID(),
      strings,
      language,
      vscode.l10n.t("PR audio preview"),
    );

    await Promise.all(
      activeSides.map(async ({ source }, index) => {
        const loaded = await this.load(source, strings);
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

  private async load(
    side: IAudioSide,
    strings: IAudioViewerStrings,
  ): Promise<Pick<IAudioPreviewSideState, "status" | "base64" | "mime" | "format" | "size" | "message">> {
    try {
      const file = await this.readFile(side);
      const payload = prepareAudioPayload(side.path, file, MAX_AUDIO_BYTES);
      switch (payload.status) {
        case "ready":
          return {
            status: "ready",
            base64: payload.base64,
            mime: payload.mime,
            format: payload.format,
            size: payload.size,
            message: undefined,
          };
        case "lfs":
          return { status: "lfs", base64: undefined, mime: undefined, format: undefined, size: undefined, message: strings.lfsPointer };
        case "toolarge":
          return { status: "toolarge", base64: undefined, mime: undefined, format: undefined, size: undefined, message: strings.tooLarge };
        default:
          return { status: "unsupported", base64: undefined, mime: undefined, format: undefined, size: undefined, message: strings.unsupported };
      }
    } catch (error) {
      if (error instanceof FileTooLargeError) {
        return { status: "toolarge", base64: undefined, mime: undefined, format: undefined, size: undefined, message: strings.tooLarge };
      }
      return {
        status: "error",
        base64: undefined,
        mime: undefined,
        format: undefined,
        size: undefined,
        message: formatAudioLoadError(toErrorMessage(error)),
      };
    }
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

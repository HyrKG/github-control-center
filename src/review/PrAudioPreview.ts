import * as vscode from "vscode";
import {
  prepareAudioPayload,
  type IAudioPreviewSideState,
  type IAudioPreviewSnapshot,
  type IAudioViewerStrings,
} from "../core/audioMedia";
import { toErrorMessage } from "../core/errors";
import { viewerLanguage } from "../core/imageViewerStrings";
import { MAX_AUDIO_BYTES } from "../core/types";
import { FileTooLargeError, type IFileBytes } from "../github/github";
import { renderAudioPreviewHtml } from "./PrAudioPreviewHtml";
import { PrMediaPreviewBase, type IMediaChange, type IMediaSide } from "./PrMediaPreviewBase";

export type IAudioSide = IMediaSide;
export type IAudioChange = IMediaChange;

export function createAudioViewerStrings(): IAudioViewerStrings {
  return {
    statusAdded: vscode.l10n.t("Added"),
    statusModified: vscode.l10n.t("Modified"),
    statusDeleted: vscode.l10n.t("Deleted"),
    statusRenamed: vscode.l10n.t("Renamed"),
    statusCopied: vscode.l10n.t("Copied"),
    statusChanged: vscode.l10n.t("Changed"),
    base: vscode.l10n.t("Base"),
    head: vscode.l10n.t("Head"),
    openGitHub: vscode.l10n.t("Open on GitHub"),
    play: vscode.l10n.t("Play (Space)"),
    pause: vscode.l10n.t("Pause (Space)"),
    loop: vscode.l10n.t("Loop"),
    mute: vscode.l10n.t("Mute"),
    unmute: vscode.l10n.t("Unmute"),
    volume: vscode.l10n.t("Volume"),
    speed: vscode.l10n.t("Playback speed"),
    waveform: vscode.l10n.t("Audio waveform"),
    waveformFallback: vscode.l10n.t("Waveform unavailable for this codec — using native player"),
    channelMono: vscode.l10n.t("Mono"),
    channelStereo: vscode.l10n.t("Stereo"),
    channelMulti: vscode.l10n.t("{0} ch"),
    loading: vscode.l10n.t("Loading audio…"),
    tooLarge: vscode.l10n.t("The audio file exceeds the 20 MB preview limit."),
    lfsPointer: vscode.l10n.t("This audio file is stored in Git LFS and cannot be previewed inline."),
    unsupported: vscode.l10n.t("This file has no supported audio preview."),
    playFailed: vscode.l10n.t("This audio format could not be decoded or played."),
    loadFailed: vscode.l10n.t("Could not load this audio file."),
  };
}

function formatAudioLoadError(reason: string): string {
  return reason
    ? vscode.l10n.t("Could not load this audio file: {0}", reason)
    : vscode.l10n.t("Could not load this audio file.");
}

export class PrAudioPreview extends PrMediaPreviewBase<IAudioPreviewSideState, IAudioViewerStrings> {
  protected readonly viewType = "githubControlCenter.prAudioPreview";

  constructor(
    readFile: (side: IAudioSide) => Promise<IFileBytes>,
    getStrings: IAudioViewerStrings | (() => IAudioViewerStrings) = createAudioViewerStrings,
    getLanguage: string | (() => string) = viewerLanguage,
  ) {
    super(readFile, getStrings, getLanguage);
  }

  protected renderHtml(
    snapshot: IAudioPreviewSnapshot,
    nonce: string,
    strings: IAudioViewerStrings,
    language: string,
  ): string {
    return renderAudioPreviewHtml(snapshot, nonce, strings, language, vscode.l10n.t("PR audio preview"));
  }

  protected async loadSide(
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
}

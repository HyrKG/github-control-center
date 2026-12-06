import * as vscode from "vscode";
import type { IAudioViewerStrings } from "./audioMedia";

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

export function formatAudioLoadError(reason: string): string {
  return reason
    ? vscode.l10n.t("Could not load this audio file: {0}", reason)
    : vscode.l10n.t("Could not load this audio file.");
}

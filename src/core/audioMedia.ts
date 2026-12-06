import type { FileChangeType } from "./types";

const AUDIO_TYPES = new Map<string, string>([
  ["ogg", "audio/ogg"],
  ["oga", "audio/ogg"],
  ["wav", "audio/wav"],
  ["mp3", "audio/mpeg"],
  ["flac", "audio/flac"],
  ["m4a", "audio/mp4"],
  ["aac", "audio/aac"],
  ["opus", "audio/opus"],
]);

const AUDIO_MIME_ALIASES = new Map<string, string>([
  ["audio/ogg", "audio/ogg"],
  ["audio/wav", "audio/wav"],
  ["audio/x-wav", "audio/wav"],
  ["audio/wave", "audio/wav"],
  ["audio/mpeg", "audio/mpeg"],
  ["audio/mp3", "audio/mpeg"],
  ["audio/flac", "audio/flac"],
  ["audio/x-flac", "audio/flac"],
  ["audio/mp4", "audio/mp4"],
  ["audio/x-m4a", "audio/mp4"],
  ["audio/aac", "audio/aac"],
  ["audio/opus", "audio/opus"],
  ["audio/webm", "audio/webm"],
]);

const AUDIO_FORMAT_LABELS = new Map<string, string>([
  ["audio/ogg", "OGG"],
  ["audio/wav", "WAV"],
  ["audio/mpeg", "MP3"],
  ["audio/flac", "FLAC"],
  ["audio/mp4", "M4A"],
  ["audio/aac", "AAC"],
  ["audio/opus", "OPUS"],
  ["audio/webm", "WEBM"],
]);

const LFS_HEADER_PREFIX = "version https://git-lfs.github.com/spec/v1\n";
const LFS_HEADER_CRLF_PREFIX = "version https://git-lfs.github.com/spec/v1\r\n";

export function audioMimeType(path: string, contentType?: string | null): string | undefined {
  const mime = contentType?.split(";")[0].trim().toLowerCase();
  const normalizedMime = mime ? AUDIO_MIME_ALIASES.get(mime) : undefined;
  if (normalizedMime) {
    return normalizedMime;
  }
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? "";
  return AUDIO_TYPES.get(extension);
}

export function audioFormatLabel(path: string, mime?: string): string {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? "";
  if (AUDIO_TYPES.has(extension)) {
    return extension.toUpperCase();
  }
  return AUDIO_FORMAT_LABELS.get(mime ?? "") ?? "AUDIO";
}

export function isGitLfsPointer(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0 || bytes.byteLength > 1024) {
    return false;
  }
  const text = Buffer.from(bytes).toString("utf8");
  if (!text.startsWith(LFS_HEADER_PREFIX) && !text.startsWith(LFS_HEADER_CRLF_PREFIX)) {
    return false;
  }
  return /^oid sha256:[0-9a-f]{64}\r?$/m.test(text) && /^size \d+\r?$/m.test(text);
}

export type AudioPayloadResult =
  | { status: "ready"; base64: string; mime: string; format: string; size: number }
  | { status: "lfs" | "toolarge" | "unsupported" };

export function prepareAudioPayload(
  path: string,
  file: { bytes: Uint8Array; contentType: string | null },
  maxBytes: number,
): AudioPayloadResult {
  if (file.bytes.byteLength > maxBytes) {
    return { status: "toolarge" };
  }
  if (file.bytes.byteLength === 0) {
    return { status: "unsupported" };
  }
  if (isGitLfsPointer(file.bytes)) {
    return { status: "lfs" };
  }
  const mime = audioMimeType(path, file.contentType);
  if (!mime) {
    return { status: "unsupported" };
  }
  return {
    status: "ready",
    base64: Buffer.from(file.bytes).toString("base64"),
    mime,
    format: audioFormatLabel(path, mime),
    size: file.bytes.byteLength,
  };
}

export type AudioPreviewSideStatus = "loading" | "ready" | "toolarge" | "lfs" | "unsupported" | "error";

export interface IAudioPreviewSideState {
  side: "base" | "head";
  label: string;
  path: string;
  url: string;
  status: AudioPreviewSideStatus;
  base64?: string;
  mime?: string;
  format?: string;
  size?: number;
  message?: string;
}

export interface IAudioPreviewSnapshot {
  revision: string;
  changeType: FileChangeType;
  displayPath: string;
  isRenamed: boolean;
  sides: IAudioPreviewSideState[];
}

export interface IAudioViewerStrings {
  statusAdded: string;
  statusModified: string;
  statusDeleted: string;
  statusRenamed: string;
  statusCopied: string;
  statusChanged: string;
  base: string;
  head: string;
  openGitHub: string;
  play: string;
  pause: string;
  loop: string;
  mute: string;
  unmute: string;
  volume: string;
  speed: string;
  waveform: string;
  waveformFallback: string;
  channelMono: string;
  channelStereo: string;
  channelMulti: string;
  loading: string;
  tooLarge: string;
  lfsPointer: string;
  unsupported: string;
  playFailed: string;
  loadFailed: string;
}

export const DEFAULT_AUDIO_VIEWER_STRINGS: IAudioViewerStrings = {
  statusAdded: "Added",
  statusModified: "Modified",
  statusDeleted: "Deleted",
  statusRenamed: "Renamed",
  statusCopied: "Copied",
  statusChanged: "Changed",
  base: "Base",
  head: "Head",
  openGitHub: "Open on GitHub",
  play: "Play (Space)",
  pause: "Pause (Space)",
  loop: "Loop",
  mute: "Mute",
  unmute: "Unmute",
  volume: "Volume",
  speed: "Playback speed",
  waveform: "Audio waveform",
  waveformFallback: "Waveform unavailable for this codec — using native player",
  channelMono: "Mono",
  channelStereo: "Stereo",
  channelMulti: "{0} ch",
  loading: "Loading audio…",
  tooLarge: "The audio file exceeds the 20 MB preview limit.",
  lfsPointer: "This audio file is stored in Git LFS and cannot be previewed inline.",
  unsupported: "This file has no supported audio preview.",
  playFailed: "This audio format could not be decoded or played.",
  loadFailed: "Could not load this audio file.",
};

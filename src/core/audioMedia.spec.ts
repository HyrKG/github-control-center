import { describe, expect, it } from "vitest";
import { MAX_AUDIO_BYTES } from "./types";
import {
  audioFormatLabel,
  audioMimeType,
  isGitLfsPointer,
  prepareAudioPayload,
} from "./audioMedia";

describe("audioMedia", () => {
  it.each([
    ["sounds/hit.ogg", "audio/ogg", "OGG"],
    ["sounds/hit.OGA", "audio/ogg", "OGA"],
    ["sounds/thunder.wav", "audio/wav", "WAV"],
    ["music/theme.Mp3", "audio/mpeg", "MP3"],
    ["music/lossless.flac", "audio/flac", "FLAC"],
    ["voice/clip.m4a", "audio/mp4", "M4A"],
    ["voice/clip.aac", "audio/aac", "AAC"],
    ["voice/chat.opus", "audio/opus", "OPUS"],
  ])("recognizes pure audio %s as %s (%s)", (path, mime, label) => {
    expect(audioMimeType(path)).toBe(mime);
    expect(audioFormatLabel(path, mime)).toBe(label);
  });

  it("normalizes audio MIME aliases and ignores video/webm or plain webm extensions", () => {
    expect(audioMimeType("blob", "Audio/X-Wav; charset=binary")).toBe("audio/wav");
    expect(audioMimeType("blob", "audio/mp3")).toBe("audio/mpeg");
    expect(audioMimeType("blob", "audio/x-flac")).toBe("audio/flac");
    expect(audioMimeType("blob", "audio/x-m4a")).toBe("audio/mp4");
    expect(audioMimeType("blob", "audio/webm")).toBe("audio/webm");
    expect(audioMimeType("recording.webm")).toBeUndefined();
    expect(audioMimeType("recording.webm", "video/webm")).toBeUndefined();
    expect(audioMimeType("notes.txt", "text/plain")).toBeUndefined();
  });

  it("detects Git LFS pointers (LF and CRLF) and rejects normal files", () => {
    const lf = Buffer.from(
      "version https://git-lfs.github.com/spec/v1\noid sha256:" + "a".repeat(64) + "\nsize 123456\n",
    );
    const crlf = Buffer.from(
      "version https://git-lfs.github.com/spec/v1\r\noid sha256:" + "b".repeat(64) + "\r\nsize 99\r\n",
    );
    expect(isGitLfsPointer(lf)).toBe(true);
    expect(isGitLfsPointer(crlf)).toBe(true);
    expect(isGitLfsPointer(new Uint8Array(0))).toBe(false);
    expect(isGitLfsPointer(Buffer.from("RIFF....WAVE"))).toBe(false);
    expect(isGitLfsPointer(new Uint8Array(2048))).toBe(false);
  });

  it("prepares ready, lfs, toolarge, and unsupported payloads cleanly", () => {
    const sample = Buffer.from("RIFF0000WAVE");
    expect(prepareAudioPayload("sfx/click.wav", { bytes: sample, contentType: "application/octet-stream" }, MAX_AUDIO_BYTES)).toEqual({
      status: "ready",
      base64: sample.toString("base64"),
      mime: "audio/wav",
      format: "WAV",
      size: sample.length,
    });

    const lfs = Buffer.from(
      "version https://git-lfs.github.com/spec/v1\noid sha256:" + "0".repeat(64) + "\nsize 512000\n",
    );
    expect(prepareAudioPayload("sfx/big.ogg", { bytes: lfs, contentType: "text/plain" }, MAX_AUDIO_BYTES)).toEqual({
      status: "lfs",
    });

    expect(prepareAudioPayload("sfx/empty.ogg", { bytes: new Uint8Array(0), contentType: null }, MAX_AUDIO_BYTES)).toEqual({
      status: "unsupported",
    });

    expect(prepareAudioPayload("video/clip.webm", { bytes: sample, contentType: "video/webm" }, MAX_AUDIO_BYTES)).toEqual({
      status: "unsupported",
    });

    expect(
      prepareAudioPayload("sfx/huge.wav", { bytes: new Uint8Array(MAX_AUDIO_BYTES + 1), contentType: "audio/wav" }, MAX_AUDIO_BYTES),
    ).toEqual({
      status: "toolarge",
    });
  });
});

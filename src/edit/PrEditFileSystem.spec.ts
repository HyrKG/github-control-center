import * as vscode from "vscode";
import { describe, expect, it, vi } from "vitest";
import { EditDraftStore } from "./EditDraftStore";
import {
  isBinaryContent,
  isBinaryOrImagePath,
  PrEditBaseContentProvider,
  PrEditFileSystem,
  toEditBaseUri,
  toEditUri,
} from "./PrEditFileSystem";

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("PrEditFileSystem & PrEditBaseContentProvider", () => {
  it("reads, stats, and writes drafts in memory while firing change events and auto-clearing reverted saves", () => {
    const store = new EditDraftStore();
    const onDraftsChanged = vi.fn();
    const fs = new PrEditFileSystem(store, onDraftsChanged);
    const baseProvider = new PrEditBaseContentProvider(store);
    const events: vscode.FileChangeEvent[][] = [];
    fs.onDidChangeFile((batch) => events.push(batch));

    const entry = store.seedBaseline({
      prId: "PR_1",
      repo: "acme/repo",
      headRepo: "acme/repo",
      prNumber: 9,
      headRefName: "feat/edit",
      baseHeadOid: "head-1",
      path: "src/app.ts",
      content: enc("const x = 1;\n"),
    });
    const uri = toEditUri(entry);
    const baseUri = toEditBaseUri(entry);

    expect(dec(fs.readFile(uri))).toBe("const x = 1;\n");
    expect(fs.stat(uri)).toMatchObject({ type: vscode.FileType.File, size: 13 });
    expect(baseProvider.provideTextDocumentContent(baseUri)).toBe("const x = 1;\n");

    // Save edit -> dirty draft updated, base remains untouched
    fs.writeFile(uri, enc("const x = 2;\n"));
    expect(store.hasDirtyFile("PR_1", "src/app.ts")).toBe(true);
    expect(dec(fs.readFile(uri))).toBe("const x = 2;\n");
    expect(baseProvider.provideTextDocumentContent(baseUri)).toBe("const x = 1;\n");
    expect(onDraftsChanged).toHaveBeenCalledTimes(1);
    expect(events[0]).toEqual([{ type: vscode.FileChangeType.Changed, uri }]);

    // Save back to original -> auto-clears dirty flag
    fs.writeFile(uri, enc("const x = 1;\n"));
    expect(store.hasDirtyFile("PR_1", "src/app.ts")).toBe(false);
    expect(onDraftsChanged).toHaveBeenCalledTimes(2);
  });

  it("throws FileNotFound for missing/malformed URIs and NoPermissions for unsupported fs operations", () => {
    const store = new EditDraftStore();
    const fs = new PrEditFileSystem(store, vi.fn());
    const missingUri = toEditUri({
      prId: "MISSING",
      repo: "acme/repo",
      headRepo: "acme/repo",
      prNumber: 1,
      path: "src/none.ts",
    });

    expect(() => fs.stat(missingUri)).toThrow(vscode.FileSystemError);
    expect(() => fs.readFile(missingUri)).toThrow(vscode.FileSystemError);
    expect(() => fs.writeFile(missingUri, enc("x"))).toThrow(vscode.FileSystemError);
    expect(() => fs.readFile(vscode.Uri.parse("ghcc-edit:/bad"))).toThrow(vscode.FileSystemError);

    expect(() => fs.createDirectory()).toThrow(vscode.FileSystemError);
    expect(() => fs.delete()).toThrow(vscode.FileSystemError);
    expect(() => fs.rename()).toThrow(vscode.FileSystemError);
    expect(fs.readDirectory()).toEqual([]);
  });

  it("detects binary/image paths and non-UTF-8 or NUL-byte content", () => {
    expect(isBinaryOrImagePath("assets/logo.png")).toBe(true);
    expect(isBinaryOrImagePath("sounds/hit.ogg")).toBe(true);
    expect(isBinaryOrImagePath("sounds/hit.oga")).toBe(true);
    expect(isBinaryOrImagePath("sounds/hit.flac")).toBe(true);
    expect(isBinaryOrImagePath("sounds/hit.m4a")).toBe(true);
    expect(isBinaryOrImagePath("sounds/hit.aac")).toBe(true);
    expect(isBinaryOrImagePath("sounds/hit.opus")).toBe(true);
    expect(isBinaryOrImagePath("docs/spec.pdf")).toBe(true);
    expect(isBinaryOrImagePath("src/index.ts")).toBe(false);

    expect(isBinaryContent(enc("hello 世界\n"))).toBe(false);
    expect(isBinaryContent(Uint8Array.of(0x41, 0x00, 0x42))).toBe(true);
    expect(isBinaryContent(Uint8Array.of(0xff, 0xfe, 0xfd))).toBe(true);
  });
});

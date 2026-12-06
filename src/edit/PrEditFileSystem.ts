import * as vscode from "vscode";
import { audioMimeType } from "../core/audioMedia";
import { imageMimeType } from "../review/PrImagePreview";
import type { EditDraftStore, IEditFileEntry } from "./EditDraftStore";
import {
  decodeEditUriParts,
  EDIT_BASE_URI_SCHEME,
  EDIT_URI_SCHEME,
  encodeEditUriParts,
  type IEditFileRef,
} from "./editUri";

export const MAX_EDIT_FILE_BYTES = 2 * 1024 * 1024;

const BINARY_EXTENSIONS = new Set([
  "pdf", "zip", "gz", "tar", "tgz", "7z", "rar", "wasm",
  "exe", "dll", "so", "dylib", "bin", "class", "jar", "pyc", "o", "a",
  "ttf", "otf", "woff", "woff2", "eot",
  "mp3", "mp4", "wav", "ogg", "webm", "mov", "avi", "mkv",
  "psd", "ai", "sketch", "icns", "sqlite", "db",
  "xls", "xlsx", "doc", "docx", "ppt", "pptx",
]);

const utf8Decoder = new TextDecoder("utf-8");
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function toEditUri(ref: IEditFileRef): vscode.Uri {
  const { path, query } = encodeEditUriParts(ref);
  return vscode.Uri.from({ scheme: EDIT_URI_SCHEME, path, query });
}

export function toEditBaseUri(ref: IEditFileRef): vscode.Uri {
  const { path, query } = encodeEditUriParts(ref);
  return vscode.Uri.from({ scheme: EDIT_BASE_URI_SCHEME, path, query });
}

export function fromEditUri(uri: vscode.Uri): IEditFileRef {
  return decodeEditUriParts(uri.path, uri.query);
}

export function isBinaryOrImagePath(path: string): boolean {
  if (imageMimeType(path) || audioMimeType(path)) {
    return true;
  }
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? "";
  return BINARY_EXTENSIONS.has(extension);
}

export function isBinaryContent(bytes: Uint8Array): boolean {
  const probeLimit = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < probeLimit; i++) {
    if (bytes[i] === 0) {
      return true;
    }
  }
  try {
    strictUtf8Decoder.decode(bytes);
    return false;
  } catch {
    return true;
  }
}

export function findDirtyDraftDocs(prId?: string, path?: string): vscode.TextDocument[] {
  const docs: vscode.TextDocument[] = [];
  for (const doc of vscode.workspace.textDocuments ?? []) {
    if (doc.uri.scheme !== EDIT_URI_SCHEME || !doc.isDirty) {
      continue;
    }
    try {
      const ref = fromEditUri(doc.uri);
      if ((prId === undefined || ref.prId === prId) && (path === undefined || ref.path === path)) {
        docs.push(doc);
      }
    } catch {
      // ignore malformed editor URIs
    }
  }
  return docs;
}

export async function revertDirtyDraftDocs(prId: string, path?: string): Promise<void> {
  for (const doc of findDirtyDraftDocs(prId, path)) {
    await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false });
    await vscode.commands.executeCommand("workbench.action.files.revert");
  }
}

function isEditSchemeUri(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== "object" || !("scheme" in candidate)) {
    return false;
  }
  const scheme = (candidate as { scheme?: unknown }).scheme;
  return scheme === EDIT_URI_SCHEME || scheme === EDIT_BASE_URI_SCHEME;
}

function isEditTab(input: unknown): boolean {
  if (!input || typeof input !== "object") {
    return false;
  }
  const record = input as { uri?: unknown; original?: unknown; modified?: unknown };
  return isEditSchemeUri(record.uri) || isEditSchemeUri(record.original) || isEditSchemeUri(record.modified);
}

export async function closeAllEditTabs(): Promise<void> {
  const tabGroups = vscode.window.tabGroups;
  if (!tabGroups?.all) {
    return;
  }
  const tabsToClose = tabGroups.all.flatMap((group) => group.tabs.filter((tab) => isEditTab(tab.input)));
  if (tabsToClose.length) {
    await tabGroups.close(tabsToClose, true);
  }
}

export class PrEditFileSystem implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changeEmitter.event;

  constructor(
    private readonly store: EditDraftStore,
    private readonly onDraftsChanged: () => void,
  ) {}

  watch(): vscode.Disposable {
    return { dispose: () => undefined };
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const entry = this.requireEntry(uri);
    return {
      type: vscode.FileType.File,
      ctime: entry.ctime,
      mtime: entry.mtime,
      size: this.store.getCurrentBytes(entry).byteLength,
    };
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }

  createDirectory(): void {
    throw vscode.FileSystemError.NoPermissions("Creating directories in PR files is not supported.");
  }

  readFile(uri: vscode.Uri): Uint8Array {
    const entry = this.requireEntry(uri);
    return Uint8Array.from(this.store.getCurrentBytes(entry));
  }

  writeFile(uri: vscode.Uri, content: Uint8Array): void {
    let ref: IEditFileRef;
    try {
      ref = fromEditUri(uri);
    } catch {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    const result = this.store.writeDraft(ref.prId, ref.path, content);
    if (!result) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    this.changeEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
    this.onDraftsChanged();
  }

  delete(): void {
    throw vscode.FileSystemError.NoPermissions("Deleting PR files is not supported.");
  }

  rename(): void {
    throw vscode.FileSystemError.NoPermissions("Renaming PR files is not supported.");
  }

  notifyChanged(entries: readonly IEditFileEntry[]): void {
    if (!entries.length) {
      return;
    }
    this.changeEmitter.fire(
      entries.map((entry) => ({ type: vscode.FileChangeType.Changed, uri: toEditUri(entry) })),
    );
  }

  notifyDeleted(entries: readonly IEditFileEntry[]): void {
    if (!entries.length) {
      return;
    }
    this.changeEmitter.fire(
      entries.map((entry) => ({ type: vscode.FileChangeType.Deleted, uri: toEditUri(entry) })),
    );
  }

  dispose(): void {
    this.changeEmitter.dispose();
  }

  private requireEntry(uri: vscode.Uri): IEditFileEntry {
    try {
      const ref = fromEditUri(uri);
      const entry = this.store.getEntry(ref.prId, ref.path);
      if (entry) {
        return entry;
      }
    } catch {
      // fall through to FileNotFound
    }
    throw vscode.FileSystemError.FileNotFound(uri);
  }
}

export class PrEditBaseContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changeEmitter.event;

  constructor(private readonly store: EditDraftStore) {}

  provideTextDocumentContent(uri: vscode.Uri): string {
    const ref = fromEditUri(uri);
    const entry = this.store.getEntry(ref.prId, ref.path);
    return entry ? utf8Decoder.decode(entry.originalBytes) : "";
  }

  notifyChanged(entries: readonly IEditFileEntry[]): void {
    for (const entry of entries) {
      this.changeEmitter.fire(toEditBaseUri(entry));
    }
  }

  dispose(): void {
    this.changeEmitter.dispose();
  }
}

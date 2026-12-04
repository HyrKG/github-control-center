import { editFileKey, normalizeEditPath } from "./editUri";

export interface IEditFileEntry {
  prId: string;
  repo: string;
  headRepo: string;
  prNumber: number;
  headRefName: string;
  baseHeadOid: string;
  path: string;
  originalBytes: Uint8Array;
  draftBytes?: Uint8Array;
  isExtraFile: boolean;
  ctime: number;
  mtime: number;
}

export interface ISeedBaselineInput {
  prId: string;
  repo: string;
  headRepo: string;
  prNumber: number;
  headRefName: string;
  baseHeadOid: string;
  path: string;
  content: Uint8Array;
  isExtraFile?: boolean;
}

function bytesEqual(first: Uint8Array, second: Uint8Array): boolean {
  if (first.byteLength !== second.byteLength) {
    return false;
  }
  for (let i = 0; i < first.byteLength; i++) {
    if (first[i] !== second[i]) {
      return false;
    }
  }
  return true;
}

function nextMtime(prev?: number): number {
  const now = Date.now();
  return prev !== undefined && now <= prev ? prev + 1 : now;
}

export class EditDraftStore {
  private readonly entries = new Map<string, IEditFileEntry>();

  getEntry(prId: string, path: string): IEditFileEntry | undefined {
    try {
      return this.entries.get(editFileKey(prId, path));
    } catch {
      return undefined;
    }
  }

  getCurrentBytes(entry: IEditFileEntry): Uint8Array {
    return entry.draftBytes ?? entry.originalBytes;
  }

  seedBaseline(input: ISeedBaselineInput): IEditFileEntry {
    const normalizedPath = normalizeEditPath(input.path);
    const key = editFileKey(input.prId, normalizedPath);
    const existing = this.entries.get(key);
    if (existing?.draftBytes !== undefined) {
      existing.headRepo = input.headRepo;
      existing.headRefName = input.headRefName;
      existing.isExtraFile = existing.isExtraFile && Boolean(input.isExtraFile);
      return existing;
    }
    const now = Date.now();
    const entry: IEditFileEntry = {
      prId: input.prId,
      repo: input.repo,
      headRepo: input.headRepo,
      prNumber: input.prNumber,
      headRefName: input.headRefName,
      baseHeadOid: input.baseHeadOid,
      path: normalizedPath,
      originalBytes: Uint8Array.from(input.content),
      draftBytes: undefined,
      isExtraFile: Boolean(input.isExtraFile),
      ctime: existing?.ctime ?? now,
      mtime: nextMtime(existing?.mtime),
    };
    this.entries.set(key, entry);
    return entry;
  }

  writeDraft(prId: string, path: string, content: Uint8Array): { entry: IEditFileEntry; isDirty: boolean } | undefined {
    const entry = this.getEntry(prId, path);
    if (!entry) {
      return undefined;
    }
    entry.draftBytes = bytesEqual(content, entry.originalBytes) ? undefined : Uint8Array.from(content);
    entry.mtime = nextMtime(entry.mtime);
    return { entry, isDirty: entry.draftBytes !== undefined };
  }

  discardFile(prId: string, path: string): IEditFileEntry | undefined {
    const entry = this.getEntry(prId, path);
    if (!entry || entry.draftBytes === undefined) {
      return undefined;
    }
    entry.draftBytes = undefined;
    entry.mtime = nextMtime(entry.mtime);
    return entry;
  }

  discardPr(prId: string): IEditFileEntry[] {
    const cleared: IEditFileEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.prId === prId && entry.draftBytes !== undefined) {
        entry.draftBytes = undefined;
        entry.mtime = nextMtime(entry.mtime);
        cleared.push(entry);
      }
    }
    return cleared;
  }

  markCommitted(
    prId: string,
    committedPaths: ReadonlySet<string>,
    previousHeadOid: string,
    newHeadOid: string,
  ): IEditFileEntry[] {
    const updated: IEditFileEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.prId !== prId) {
        continue;
      }
      if (committedPaths.has(entry.path) && entry.draftBytes !== undefined) {
        entry.originalBytes = entry.draftBytes;
        entry.draftBytes = undefined;
        entry.baseHeadOid = newHeadOid;
        entry.isExtraFile = false;
        entry.mtime = nextMtime(entry.mtime);
        updated.push(entry);
      } else if (entry.baseHeadOid === previousHeadOid) {
        entry.baseHeadOid = newHeadOid;
      }
    }
    return updated;
  }

  getDirtyFiles(prId: string): IEditFileEntry[] {
    const dirty: IEditFileEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.prId === prId && entry.draftBytes !== undefined) {
        dirty.push(entry);
      }
    }
    return dirty.sort((first, second) => first.path.localeCompare(second.path));
  }

  getDirtyPaths(prId: string): ReadonlySet<string> {
    const paths = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.prId === prId && entry.draftBytes !== undefined) {
        paths.add(entry.path);
      }
    }
    return paths;
  }

  getDirtyCount(prId: string): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.prId === prId && entry.draftBytes !== undefined) {
        count += 1;
      }
    }
    return count;
  }

  hasDirtyFile(prId: string, path: string): boolean {
    return this.getEntry(prId, path)?.draftBytes !== undefined;
  }

  clear(): IEditFileEntry[] {
    const removed = [...this.entries.values()];
    this.entries.clear();
    return removed;
  }
}

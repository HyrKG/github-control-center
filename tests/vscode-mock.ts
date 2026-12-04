interface IListener<TEvent> {
  (event: TEvent): void;
}

export class EventEmitter<TEvent> {
  private readonly listeners: Array<IListener<TEvent>> = [];

  event = (listener: IListener<TEvent>) => {
    this.listeners.push(listener);
    return { dispose: (): void => undefined };
  };

  fire(event: TEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  dispose(): void {
    this.listeners.length = 0;
  }
}

interface IUriParts {
  scheme: string;
  path: string;
  query?: string;
}

export class Uri {
  private constructor(
    public readonly scheme: string,
    public readonly path: string,
    public readonly query: string,
  ) {}

  static parse(value: string): Uri {
    const url = new URL(value);
    return Uri.from({ scheme: url.protocol.slice(0, -1), path: url.pathname, query: url.search.slice(1) });
  }

  static from(parts: IUriParts): Uri {
    return new Uri(parts.scheme, parts.path, parts.query ?? "");
  }

  toString(): string {
    return `${this.scheme}:${this.path}${this.query ? `?${this.query}` : ""}`;
  }
}

export const authentication = {
  getSession: async (): Promise<undefined> => undefined,
  onDidChangeSessions: (): { dispose(): void } => ({ dispose: (): void => undefined }),
};
export const env = { language: "en" };

let messages: Readonly<Record<string, string>> | undefined;

function setTestLocale(language = "en", bundle: Readonly<Record<string, string>> = {}): void {
  env.language = language;
  messages = Object.keys(bundle).length > 0 ? bundle : undefined;
}

export const l10n = {
  setTestLocale,
  get bundle() { return messages; },
  t(message: string | { message: string; comment: string[] }, ...args: Array<string | number | boolean>): string {
    const fallback = typeof message === "string" ? message : message.message;
    const key = typeof message === "string" ? message : `${message.message}/${message.comment.join("")}`;
    return (messages?.[key] ?? fallback).replace(/\{(\d+)\}/g, (match, index: string) => {
      const value = args[Number(index)];
      return value === undefined ? match : String(value);
    });
  },
};


export enum CommentMode {
  Preview,
}

export enum CommentThreadState {
  Unresolved,
  Resolved,
}

export enum CommentThreadCollapsibleState {
  Collapsed,
  Expanded,
}

export class MarkdownString {
  constructor(public readonly value: string) {}
}

export enum FileType {
  Unknown = 0,
  File = 1,
  Directory = 2,
  SymbolicLink = 64,
}

export enum FileChangeType {
  Changed = 1,
  Created = 2,
  Deleted = 3,
}

export class FileSystemError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code);
  }

  static FileNotFound(messageOrUri?: string | Uri): FileSystemError {
    return new FileSystemError("FileNotFound", String(messageOrUri ?? "FileNotFound"));
  }

  static NoPermissions(messageOrUri?: string | Uri): FileSystemError {
    return new FileSystemError("NoPermissions", String(messageOrUri ?? "NoPermissions"));
  }
}

export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15,
}

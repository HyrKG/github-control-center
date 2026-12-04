import { readFileSync } from "node:fs";
import { runInNewContext, Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  buildSidebarFileTree,
  formatDiffNumber,
  renderSidebarHtml,
  type ISidebarClientStrings,
  type ISidebarSnapshot,
} from "./PrSidebarHtml";
import type { IPrFile } from "../core/types";

const DEFAULT_STRINGS: ISidebarClientStrings = {
  signInMessage: "Sign in to GitHub to see pull requests waiting for your review.",
  signInButton: "Sign in to GitHub",
  emptyMessage: "No pull requests waiting for your review. All clear. 🎉",
  loadingFiles: "Loading files…",
  retry: "Retry",
  noChangedFiles: "No changed files",
  copyPrUrl: "Copy pull request URL",
  copied: "Copied",
  checkoutBranch: "Checkout branch",
  openOnGitHub: "Open on GitHub",
  markAsViewed: "Mark file as viewed",
  markAsUnviewed: "Mark file as unviewed",
  expandPr: "Toggle changed files",
  expandRepo: "Toggle repository",
  expandFolder: "Toggle folder",
  searchPlaceholder: "Filter PR title (space: AND, |: OR)…",
  clearSearch: "Clear search",
  noMatchingPrs: "No matching pull requests",
  favoriteRepo: "Favorite repository",
  unfavoriteRepo: "Unfavorite repository",
  expandAllRepos: "Expand all repositories",
  collapseAllRepos: "Collapse all repositories",
  expandAllFolders: "Expand all folders",
  collapseAllFolders: "Collapse all folders",
  editFile: "Edit file",
  discardAllChanges: "Discard all draft edits",
  editedDraft: "Edited draft (pending commit)",
  draftBadge: "draft",
  extraDraftFile: "Repository file edited in draft (pending commit)",
};

function extractScripts(html: string): { bootJson: string; scriptCode: string } {
  const bootMatch = /<script id="ghcc-boot" type="application\/json" nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
  expect(bootMatch).not.toBeNull();
  const scriptMatches = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)];
  expect(scriptMatches).toHaveLength(1);
  return { bootJson: bootMatch![1], scriptCode: scriptMatches[0][1] };
}

class MockClassList {
  private readonly set = new Set<string>();

  syncFrom(className: string): void {
    this.set.clear();
    for (const token of className.split(/\s+/).filter(Boolean)) {
      this.set.add(token);
    }
  }

  toString(): string {
    return [...this.set].join(" ");
  }

  add(...tokens: string[]): void {
    for (const token of tokens) {
      this.set.add(token);
    }
  }

  remove(...tokens: string[]): void {
    for (const token of tokens) {
      this.set.delete(token);
    }
  }

  toggle(token: string, force?: boolean): boolean {
    if (force === true) {
      this.set.add(token);
      return true;
    }
    if (force === false) {
      this.set.delete(token);
      return false;
    }
    if (this.set.has(token)) {
      this.set.delete(token);
      return false;
    }
    this.set.add(token);
    return true;
  }

  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class MockElement {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly children: MockElement[] = [];
  readonly classList = new MockClassList();
  private readonly listeners = new Map<string, Array<(event: MockEvent) => void>>();
  private _textContent = "";
  parentNode: MockElement | null = null;
  type = "";
  value = "";
  tabIndex = 0;
  selected = false;
  disabled = false;

  constructor(
    tagName: string,
    private readonly ownerDoc: MockDocument,
  ) {
    this.tagName = tagName.toLowerCase();
  }

  get className(): string {
    return this.classList.toString();
  }

  set className(value: string) {
    this.classList.syncFrom(value);
  }

  get textContent(): string {
    if (this.children.length === 0) {
      return this._textContent;
    }
    return this._textContent + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this._textContent = String(value);
    this.children.length = 0;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === "class") {
      this.className = String(value);
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(child: MockElement): MockElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  replaceChildren(...nodes: MockElement[]): void {
    this.children.length = 0;
    this._textContent = "";
    for (const node of nodes) {
      this.appendChild(node);
    }
  }

  addEventListener(type: string, listener: (event: MockEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  focus(): void {
    this.ownerDoc.activeElement = this;
  }

  select(): void {
    this.selected = true;
  }

  click(): void {
    if (this.disabled) {
      return;
    }
    this.dispatchEvent({ type: "click", stopped: false, defaultPrevented: false, stopPropagation() { this.stopped = true; }, preventDefault() { this.defaultPrevented = true; } });
  }

  input(nextValue: string, options: { isComposing?: boolean } = {}): void {
    this.value = nextValue;
    this.dispatchEvent({
      type: "input",
      isComposing: Boolean(options.isComposing),
      stopped: false,
      defaultPrevented: false,
      stopPropagation() { this.stopped = true; },
      preventDefault() { this.defaultPrevented = true; },
    });
  }

  emitComposition(type: "compositionstart" | "compositionend", nextValue?: string): void {
    if (nextValue !== undefined) {
      this.value = nextValue;
    }
    this.dispatchEvent({
      type,
      stopped: false,
      defaultPrevented: false,
      stopPropagation() { this.stopped = true; },
      preventDefault() { this.defaultPrevented = true; },
    });
  }

  contains(other: MockElement | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  dispatchEvent(event: MockEvent): void {
    for (const listener of this.listeners.get(event.type) ?? []) {
      listener(event);
    }
    if (!event.stopped) {
      this.parentNode?.dispatchEvent(event);
    }
  }

  findAll(predicate: (el: MockElement) => boolean): MockElement[] {
    const out: MockElement[] = [];
    const visit = (node: MockElement): void => {
      for (const child of node.children) {
        if (predicate(child)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelectorAll(selector: string): MockElement[] {
    if (selector === "[data-row-id]") {
      return this.findAll((el) => el.getAttribute("data-row-id") !== null);
    }
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      return this.findAll((el) => el.classList.contains(cls));
    }
    return [];
  }
}

interface MockEvent {
  type: string;
  key?: string;
  keyCode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  stopped: boolean;
  defaultPrevented: boolean;
  stopPropagation: () => void;
  preventDefault: () => void;
}

class MockDocument {
  activeElement: MockElement | null = null;
  readonly body: MockElement;
  readonly app: MockElement;
  readonly searchBar: MockElement;
  readonly treeRoot: MockElement;
  readonly boot: MockElement;
  private readonly listeners = new Map<string, Array<(event: MockEvent) => void>>();

  constructor(bootJson: string) {
    this.body = new MockElement("body", this);
    this.app = new MockElement("div", this);
    this.app.setAttribute("id", "app");
    this.searchBar = new MockElement("div", this);
    this.searchBar.setAttribute("id", "search-bar");
    this.searchBar.className = "search-bar is-hidden";
    this.treeRoot = new MockElement("div", this);
    this.treeRoot.setAttribute("id", "tree-root");
    this.app.appendChild(this.searchBar);
    this.app.appendChild(this.treeRoot);
    this.body.appendChild(this.app);
    this.boot = new MockElement("script", this);
    this.boot.setAttribute("id", "ghcc-boot");
    this.boot.textContent = bootJson;
  }

  getElementById(id: string): MockElement | null {
    if (id === "app") {
      return this.app;
    }
    if (id === "search-bar") {
      return this.searchBar;
    }
    if (id === "tree-root") {
      return this.treeRoot;
    }
    if (id === "ghcc-boot") {
      return this.boot;
    }
    return this.app.findAll((el) => el.getAttribute("id") === id)[0] ?? null;
  }

  createElement(tag: string): MockElement {
    return new MockElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): MockElement {
    return new MockElement(tag, this);
  }

  addEventListener(type: string, listener: (event: MockEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emitKeydown(
    key: string,
    modifiers: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean; isComposing?: boolean; keyCode?: number } = {},
  ): MockEvent {
    const event: MockEvent = {
      type: "keydown",
      key,
      keyCode: modifiers.keyCode,
      ctrlKey: Boolean(modifiers.ctrlKey),
      metaKey: Boolean(modifiers.metaKey),
      shiftKey: Boolean(modifiers.shiftKey),
      altKey: Boolean(modifiers.altKey),
      isComposing: Boolean(modifiers.isComposing),
      stopped: false,
      defaultPrevented: false,
      stopPropagation() { this.stopped = true; },
      preventDefault() { this.defaultPrevented = true; },
    };
    for (const listener of this.listeners.get("keydown") ?? []) {
      listener(event);
    }
    return event;
  }
}

function bootSidebarVm(initialSnapshot?: ISidebarSnapshot, initialPersistedState?: unknown) {
  const html = renderSidebarHtml("nonce-xyz", "en", DEFAULT_STRINGS, initialSnapshot);
  const { bootJson, scriptCode } = extractScripts(html);
  // Assert clean compilation before execution
  new Script(scriptCode);

  const mockDocument = new MockDocument(bootJson);
  const postMessage = vi.fn();
  let persistedState = initialPersistedState;
  const setState = vi.fn((next: unknown) => {
    persistedState = next;
  });
  const getState = vi.fn(() => persistedState);
  const windowListeners = new Map<string, Array<(event: { data: unknown }) => void>>();
  const scrollTo = vi.fn();

  const mockWindow = {
    scrollY: 0,
    scrollTo,
    addEventListener(type: string, listener: (event: { data: unknown }) => void) {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
  };

  runInNewContext(scriptCode, {
    document: mockDocument,
    window: mockWindow,
    acquireVsCodeApi: () => ({ postMessage, getState, setState }),
    Set,
    Array,
    JSON,
    Math,
    String,
    Boolean,
    isFinite,
    setTimeout,
    clearTimeout,
  });

  function sendState(snapshot: ISidebarSnapshot): void {
    for (const listener of windowListeners.get("message") ?? []) {
      listener({ data: { command: "state", snapshot } });
    }
  }

  return { html, scriptCode, mockDocument, mockWindow, postMessage, getState, setState, sendState };
}

function sampleExpandedSnapshot(layout: "tree" | "flat" = "tree"): ISidebarSnapshot {
  const files: IPrFile[] = [
    { path: "src/components/VeryLongFileNameForNarrowSidebarTest.tsx", changeType: "DELETED", additions: 0, deletions: 1320, viewedState: "UNVIEWED" },
    { path: "src/components/Widget.ts", changeType: "ADDED", additions: 27, deletions: 0, viewedState: "VIEWED" },
    { path: "README.md", changeType: "MODIFIED", additions: 1868, deletions: 102, viewedState: "UNVIEWED" },
  ];
  const toView = (file: IPrFile) => {
    const slash = file.path.lastIndexOf("/");
    return {
      path: file.path,
      name: file.path.slice(slash + 1),
      dir: slash === -1 ? "" : file.path.slice(0, slash),
      changeType: file.changeType,
      additions: file.additions,
      deletions: file.deletions,
      viewed: file.viewedState === "VIEWED",
      tooltip: `${file.path}\n+${file.additions} −${file.deletions} · ${file.changeType}`,
    };
  };
  const tree = buildSidebarFileTree(files, toView);
  return {
    signedIn: true,
    layout,
    groups: [
      {
        repo: "acme/control-center",
        favorite: false,
        prs: [
          {
            id: "PR_1",
            number: 42,
            title: "Refactor sidebar into custom webview with diffstats",
            repo: "acme/control-center",
            author: "octocat",
            isDraft: false,
            ciState: "SUCCESS",
            reviewGlyph: "✓",
            reviewTone: "approved",
            additions: 1895,
            deletions: 1422,
            meta: "octocat · opened today · ✓ you approved",
            tooltip: "acme/control-center\nRefactor sidebar",
            expanded: true,
            filesState:
              layout === "tree"
                ? { status: "loaded", totalCount: files.length, folders: tree.folders, files: tree.files }
                : { status: "loaded", totalCount: files.length, folders: [], files: files.map(toView) },
          },
        ],
      },
    ],
  };
}

describe("formatDiffNumber", () => {
  it("formats zero and large numbers with thousand separators", () => {
    expect(formatDiffNumber(0)).toBe("0");
    expect(formatDiffNumber(27)).toBe("27");
    expect(formatDiffNumber(1320)).toBe("1,320");
    expect(formatDiffNumber(1868)).toBe("1,868");
    expect(formatDiffNumber(1_234_567)).toBe("1,234,567");
    expect(formatDiffNumber(-5)).toBe("0");
  });
});

describe("buildSidebarFileTree", () => {
  it("reuses fileTree compaction without adding folder diffstat fields", () => {
    const files: IPrFile[] = [
      { path: "src/a/b/one.ts", changeType: "ADDED", additions: 100, deletions: 0, viewedState: "UNVIEWED" },
      { path: "src/a/b/two.ts", changeType: "DELETED", additions: 0, deletions: 1320, viewedState: "VIEWED" },
      { path: "README.md", changeType: "MODIFIED", additions: 5, deletions: 2, viewedState: "UNVIEWED" },
    ];
    const root = buildSidebarFileTree(files, (file) => ({
      path: file.path,
      name: file.path.slice(file.path.lastIndexOf("/") + 1),
      dir: file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "",
      changeType: file.changeType,
      additions: file.additions,
      deletions: file.deletions,
      viewed: file.viewedState === "VIEWED",
      tooltip: file.path,
    }));

    expect(root).not.toHaveProperty("additions");
    expect(root).not.toHaveProperty("deletions");
    expect(root.folders).toHaveLength(1);
    expect(root.folders[0]).toMatchObject({
      name: "src/a/b",
      path: "src/a/b",
    });
    expect(root.folders[0]).not.toHaveProperty("additions");
    expect(root.folders[0]).not.toHaveProperty("deletions");
    expect(root.files.map((file) => file.name)).toEqual(["README.md"]);
  });
});

describe("renderSidebarHtml security & CSS priority", () => {
  it("enforces strict nonce-only CSP with zero inline handlers, zero inline styles, and zero innerHTML", () => {
    const html = renderSidebarHtml("nonce-abc", "zh-cn", DEFAULT_STRINGS);

    expect(html).toContain('<html lang="zh-cn">');
    expect(html).toContain("default-src 'none'; style-src 'nonce-nonce-abc'; script-src 'nonce-nonce-abc';");
    expect(html).toContain('<style nonce="nonce-abc">');
    expect(html).toContain('<script nonce="nonce-abc">');
    expect(html).not.toContain("unsafe-inline");
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toContain(' style="');
    expect(html).not.toContain("innerHTML");
  });

  it("declares narrow-column priority layout CSS for diffstat, truncation, and line-2 PR actions", () => {
    const html = renderSidebarHtml("nonce-css", "en", DEFAULT_STRINGS);

    // Priority right-side diffstat never shrinks or wraps and uses tabular numerals
    expect(html).toMatch(/\.diffstat\s*\{[^}]*flex:\s*0 0 auto;[^}]*margin-left:\s*auto;[^}]*white-space:\s*nowrap;[^}]*font-variant-numeric:\s*tabular-nums;/s);
    // Left containers shrink to 0 and truncate with ellipsis
    expect(html).toMatch(/\.file-main\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
    expect(html).toMatch(/\.file-name\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
    expect(html).toMatch(/\.pr-title-wrap\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
    // Flat-mode directory shrinks before the filename
    expect(html).toMatch(/\.file-dir\s*\{[^}]*flex:\s*0 1000 auto;[^}]*min-width:\s*0;/s);
    // Uses overflow-x: clip on html, body so position: sticky #search-bar sticks to viewport
    expect(html).toMatch(/html,\s*body\s*\{[^}]*overflow-x:\s*clip;/s);
    expect(html).not.toMatch(/html,\s*body\s*\{[^}]*overflow-x:\s*hidden;/s);
    // Search bar uses flex single-row layout with fixed 24x24 expand/collapse-all button so 180px narrow sidebars never overflow
    expect(html).toMatch(/#search-bar\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*gap:\s*4px;/s);
    expect(html).toMatch(/\.search-input-wrap\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0;/s);
    expect(html).toMatch(/\.search-action-btn\s*\{[^}]*flex:\s*0 0 auto;[^}]*width:\s*24px;[^}]*height:\s*24px;/s);
    expect(html).toContain(".search-action-btn:disabled");
    expect(html).toMatch(/\.pr-folder-toggle-btn\s*\{[^}]*flex:\s*0 0 auto;[^}]*width:\s*18px;[^}]*height:\s*16px;/s);
    expect(html).toContain(".pr-folder-toggle-btn.is-active");
    // Uses VS Code theme CSS variables
    expect(html).toContain("--vscode-sideBar-background");
    expect(html).toContain("--vscode-charts-green");
    expect(html).toContain("--vscode-charts-red");
    expect(html).toContain("--vscode-gitDecoration-addedResourceForeground");
    expect(html).toContain("--vscode-gitDecoration-deletedResourceForeground");
    expect(html).toContain("--vscode-gitDecoration-modifiedResourceForeground");
    expect(html).toContain("--vscode-gitDecoration-renamedResourceForeground");
  });
});

describe("sidebar webview runtime (node:vm)", () => {
  it("boots cleanly, posts ready, and handles signed-out and empty states", () => {
    const vm = bootSidebarVm({ signedIn: false, layout: "tree", groups: [] });

    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "ready" });
    expect(vm.mockDocument.app.textContent).toContain(DEFAULT_STRINGS.signInMessage);
    const signInBtn = vm.mockDocument.app.findAll((el) => el.classList.contains("btn-primary"))[0];
    expect(signInBtn?.textContent).toBe("Sign in to GitHub");

    vm.postMessage.mockClear();
    signInBtn.click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "signIn" });

    vm.sendState({ signedIn: true, layout: "tree", groups: [] });
    expect(vm.mockDocument.app.textContent).toContain(DEFAULT_STRINGS.emptyMessage);
    expect(vm.mockDocument.app.findAll((el) => el.classList.contains("btn-primary"))).toHaveLength(0);
  });

  it("renders repo groups, PR rows, compacted folders, and file rows with explicit right-aligned +0/-1,320 diffstats", () => {
    const vm = bootSidebarVm(sampleExpandedSnapshot("tree"), {
      expandedRepos: ["acme/control-center"],
      expandedFolders: ["PR_1:src/components"],
    });

    const repoRows = vm.mockDocument.app.querySelectorAll(".repo-row");
    expect(repoRows).toHaveLength(1);
    expect(repoRows[0].findAll((el) => el.classList.contains("repo-name"))[0].textContent).toBe("acme/control-center");
    expect(repoRows[0].findAll((el) => el.classList.contains("repo-count"))[0].textContent).toBe("1");

    const prRows = vm.mockDocument.app.querySelectorAll(".pr-row");
    expect(prRows).toHaveLength(1);
    const prContext = JSON.parse(prRows[0].getAttribute("data-vscode-context")!);
    expect(prContext).toEqual({ webviewSection: "pr", prId: "PR_1", preventDefaultContextMenuItems: true });
    expect(prRows[0].findAll((el) => el.classList.contains("pr-num"))[0].textContent).toBe("#42");
    expect(prRows[0].findAll((el) => el.classList.contains("diff-add"))[0].textContent).toBe("+1,895");
    expect(prRows[0].findAll((el) => el.classList.contains("diff-del"))[0].textContent).toBe("-1,422");
    // Hover actions live exclusively inside .pr-line-2 (never .pr-line-1), and .pr-folder-toggle-btn sits between .pr-meta and .pr-actions
    const line1 = prRows[0].findAll((el) => el.classList.contains("pr-line-1"))[0];
    const line2 = prRows[0].findAll((el) => el.classList.contains("pr-line-2"))[0];
    expect(line1.findAll((el) => el.classList.contains("pr-actions"))).toHaveLength(0);
    expect(line2.children[0].classList.contains("pr-meta")).toBe(true);
    expect(line2.children[1].classList.contains("pr-folder-toggle-btn")).toBe(true);
    expect(line2.children[2].classList.contains("pr-actions")).toBe(true);
    const actionBtns = line2.findAll((el) => el.classList.contains("pr-action-btn"));
    expect(actionBtns).toHaveLength(3);
    expect(actionBtns.map((btn) => btn.getAttribute("aria-label"))).toEqual([
      "Copy pull request URL",
      "Checkout branch",
      "Open on GitHub",
    ]);

    // Compacted folder row has no diffstat; only PR rows and file rows show diffstats
    const folderRows = vm.mockDocument.app.querySelectorAll(".folder-row");
    expect(folderRows).toHaveLength(1);
    expect(folderRows[0].findAll((el) => el.classList.contains("folder-name"))[0].textContent).toBe("src/components");
    expect(folderRows[0].findAll((el) => el.classList.contains("diffstat"))).toHaveLength(0);
    expect(prRows[0].findAll((el) => el.classList.contains("diffstat"))).toHaveLength(1);

    // File rows show explicit +0 / -0 and thousand separators
    const fileRows = vm.mockDocument.app.querySelectorAll(".file-row");
    expect(fileRows).toHaveLength(3);
    for (const fileRow of fileRows) {
      expect(fileRow.findAll((el) => el.classList.contains("diffstat"))).toHaveLength(1);
    }
    const diffstats = fileRows.map((row) => [
      row.findAll((el) => el.classList.contains("file-name"))[0].textContent,
      row.findAll((el) => el.classList.contains("diff-add"))[0].textContent,
      row.findAll((el) => el.classList.contains("diff-del"))[0].textContent,
    ]);
    expect(diffstats).toEqual([
      ["VeryLongFileNameForNarrowSidebarTest.tsx", "+0", "-1,320"],
      ["Widget.ts", "+27", "-0"],
      ["README.md", "+1,868", "-102"],
    ]);

    // Tree layout omits .file-dir; flat layout shows .file-dir and hides .pr-folder-toggle-btn
    expect(vm.mockDocument.app.querySelectorAll(".file-dir")).toHaveLength(0);
    const firstFileContext = JSON.parse(fileRows[0].getAttribute("data-vscode-context")!);
    expect(firstFileContext).toEqual({
      webviewSection: "prFile",
      prId: "PR_1",
      filePath: "src/components/VeryLongFileNameForNarrowSidebarTest.tsx",
      preventDefaultContextMenuItems: true,
    });

    vm.sendState(sampleExpandedSnapshot("flat"));
    expect(vm.mockDocument.app.querySelectorAll(".folder-row")).toHaveLength(0);
    expect(vm.mockDocument.app.querySelectorAll(".pr-folder-toggle-btn")).toHaveLength(0);
    const flatDirs = vm.mockDocument.app.querySelectorAll(".file-dir").map((el) => el.textContent);
    expect(flatDirs).toEqual(["src/components", "src/components"]);
  });

  it("handles PR actions, checkbox optimistic toggle without opening diff, rollback from host, and retry on load error", () => {
    const vm = bootSidebarVm(sampleExpandedSnapshot("tree"), {
      expandedRepos: ["acme/control-center"],
      expandedFolders: ["PR_1:src/components"],
    });
    vm.postMessage.mockClear();

    const prRow = vm.mockDocument.app.querySelectorAll(".pr-row")[0];
    const [copyUrlBtn, checkoutBtn, openExtBtn] = prRow.findAll((el) => el.classList.contains("pr-action-btn"));
    copyUrlBtn.click();
    checkoutBtn.click();
    openExtBtn.click();
    expect(vm.postMessage.mock.calls).toEqual([
      [{ command: "copyPrUrl", prId: "PR_1" }],
      [{ command: "checkoutPr", prId: "PR_1" }],
      [{ command: "openPrExternal", prId: "PR_1" }],
    ]);
    expect(copyUrlBtn.classList.contains("is-copied")).toBe(true);
    expect(copyUrlBtn.getAttribute("aria-label")).toBe("Copied");
    expect(copyUrlBtn.getAttribute("title")).toBe("Copied");

    vm.postMessage.mockClear();
    prRow.findAll((el) => el.classList.contains("pr-chevron-btn"))[0].click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "togglePrExpand", prId: "PR_1" });

    vm.postMessage.mockClear();
    prRow.click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "openPrDetails", prId: "PR_1" });

    // Checkbox click stops propagation (no openFileDiff) and optimistically marks viewed
    vm.postMessage.mockClear();
    const firstFileRow = vm.mockDocument.app.querySelectorAll(".file-row")[0];
    expect(firstFileRow.classList.contains("is-viewed")).toBe(false);
    firstFileRow.findAll((el) => el.classList.contains("file-check"))[0].click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({
      command: "toggleFileViewed",
      prId: "PR_1",
      filePath: "src/components/VeryLongFileNameForNarrowSidebarTest.tsx",
      viewed: true,
    });
    expect(vm.mockDocument.app.querySelectorAll(".file-row")[0].classList.contains("is-viewed")).toBe(true);

    // Host rollback snapshot reverts checkbox UI
    vm.sendState(sampleExpandedSnapshot("tree"));
    expect(vm.mockDocument.app.querySelectorAll(".file-row")[0].classList.contains("is-viewed")).toBe(false);

    // Clicking file body opens diff
    vm.postMessage.mockClear();
    vm.mockDocument.app.querySelectorAll(".file-row")[0].click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({
      command: "openFileDiff",
      prId: "PR_1",
      filePath: "src/components/VeryLongFileNameForNarrowSidebarTest.tsx",
    });

    // Error state shows retry button that triggers retryLoadFiles
    const errorSnapshot = sampleExpandedSnapshot("tree");
    errorSnapshot.groups[0].prs[0].filesState = { status: "error", message: "Failed to load files: rate limit" };
    vm.sendState(errorSnapshot);
    vm.postMessage.mockClear();
    const retryBtn = vm.mockDocument.app.querySelectorAll(".retry-btn")[0];
    expect(retryBtn?.textContent).toBe("Retry");
    retryBtn.click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "retryLoadFiles", prId: "PR_1" });
  });

  it("shows temporary copied state on copyPrUrl click, resets timer on repeat click, and survives re-render", () => {
    vi.useFakeTimers();
    try {
      const vm = bootSidebarVm(sampleExpandedSnapshot("tree"), { expandedRepos: ["acme/control-center"] });
      vm.postMessage.mockClear();

      const getCopyBtn = () => vm.mockDocument.app.querySelectorAll(".pr-row")[0].findAll((el) => el.classList.contains("pr-action-btn"))[0];
      const copyBtn = getCopyBtn();
      expect(copyBtn.classList.contains("is-copied")).toBe(false);
      expect(copyBtn.getAttribute("title")).toBe("Copy pull request URL");

      copyBtn.click();
      expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "copyPrUrl", prId: "PR_1" });
      expect(copyBtn.classList.contains("is-copied")).toBe(true);
      expect(copyBtn.getAttribute("aria-label")).toBe("Copied");
      expect(copyBtn.getAttribute("title")).toBe("Copied");

      // Re-click at 1000ms resets the 1500ms timer
      vi.advanceTimersByTime(1000);
      expect(getCopyBtn().classList.contains("is-copied")).toBe(true);
      getCopyBtn().click();

      // Re-render at +1000ms (2000ms total, 1000ms since second click) keeps copied state on the new button
      vi.advanceTimersByTime(1000);
      vm.sendState(sampleExpandedSnapshot("flat"));
      expect(getCopyBtn().classList.contains("is-copied")).toBe(true);
      expect(getCopyBtn().getAttribute("title")).toBe("Copied");

      // After remaining 500ms (1500ms from second click), the new button reverts cleanly without errors
      vi.advanceTimersByTime(500);
      expect(getCopyBtn().classList.contains("is-copied")).toBe(false);
      expect(getCopyBtn().getAttribute("aria-label")).toBe("Copy pull request URL");
      expect(getCopyBtn().getAttribute("title")).toBe("Copy pull request URL");

      // Re-render removing the PR while timer is pending also completes cleanly without errors
      getCopyBtn().click();
      expect(getCopyBtn().classList.contains("is-copied")).toBe(true);
      vm.sendState({ signedIn: true, layout: "tree", groups: [] });
      expect(() => vi.advanceTimersByTime(1500)).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports keyboard navigation: arrows, expand/collapse, Enter, and Space viewed toggle", () => {
    const vm = bootSidebarVm(sampleExpandedSnapshot("tree"), {
      expandedRepos: ["acme/control-center"],
      expandedFolders: ["PR_1:src/components"],
    });
    vm.postMessage.mockClear();

    const rows = () => vm.mockDocument.app.querySelectorAll("[data-row-id]");
    // Focus starts on repo row (index 0)
    rows()[0].focus();
    // ArrowDown -> PR row
    vm.mockDocument.emitKeydown("ArrowDown");
    expect(vm.mockDocument.activeElement?.getAttribute("data-row-kind")).toBe("pr");
    // Enter on PR -> openPrDetails
    vm.mockDocument.emitKeydown("Enter");
    expect(vm.postMessage).toHaveBeenLastCalledWith({ command: "openPrDetails", prId: "PR_1" });

    // ArrowRight on already-expanded PR -> moves to folder row
    vm.mockDocument.emitKeydown("ArrowRight");
    expect(vm.mockDocument.activeElement?.getAttribute("data-row-kind")).toBe("folder");

    // ArrowLeft on expanded folder -> collapses it locally and persists UI state
    vm.mockDocument.emitKeydown("ArrowLeft");
    expect(vm.setState).toHaveBeenCalled();
    expect(vm.mockDocument.app.querySelectorAll(".file-row")).toHaveLength(1); // only README.md visible

    // ArrowRight on collapsed folder -> expands it back
    vm.mockDocument.emitKeydown("ArrowRight");
    expect(vm.mockDocument.app.querySelectorAll(".file-row")).toHaveLength(3);

    // ArrowDown to first file, Space toggles viewed, Enter opens file diff
    vm.mockDocument.emitKeydown("ArrowDown");
    expect(vm.mockDocument.activeElement?.getAttribute("data-row-kind")).toBe("file");
    vm.postMessage.mockClear();
    vm.mockDocument.emitKeydown(" ");
    expect(vm.postMessage).toHaveBeenCalledWith({
      command: "toggleFileViewed",
      prId: "PR_1",
      filePath: "src/components/VeryLongFileNameForNarrowSidebarTest.tsx",
      viewed: true,
    });
    vm.postMessage.mockClear();
    vm.mockDocument.emitKeydown("Enter");
    expect(vm.postMessage).toHaveBeenCalledWith({
      command: "openFileDiff",
      prId: "PR_1",
      filePath: "src/components/VeryLongFileNameForNarrowSidebarTest.tsx",
    });

    // ArrowLeft on file jumps focus back to its parent folder
    vm.mockDocument.emitKeydown("ArrowLeft");
    expect(vm.mockDocument.activeElement?.getAttribute("data-row-kind")).toBe("folder");
  });

  it("neutralizes XSS payloads in repo names, PR titles, authors, file paths, and error messages", () => {
    const xssTitle = '<script>alert("xss")</script><img src=x onerror="alert(1)">';
    const xssRepo = 'evil/"><svg onload=alert(2)>';
    const xssFile = 'src/<img src=x onerror=alert(3)>/bad.ts';
    const snap: ISidebarSnapshot = {
      signedIn: true,
      layout: "flat",
      groups: [
        {
          repo: xssRepo,
          favorite: false,
          prs: [
            {
              id: "PR_XSS",
              number: 99,
              title: xssTitle,
              repo: xssRepo,
              author: "<script>evil()</script>",
              isDraft: false,
              ciState: "FAILURE",
              reviewGlyph: null,
              reviewTone: null,
              additions: 1,
              deletions: 2,
              meta: "<script>evil()</script> · opened today",
              tooltip: xssTitle,
              expanded: true,
              filesState: {
                status: "loaded",
                totalCount: 1,
                folders: [],
                files: [
                  {
                    path: xssFile,
                    name: "bad.ts",
                    dir: "src/<img src=x onerror=alert(3)>",
                    changeType: "ADDED",
                    additions: 1,
                    deletions: 0,
                    viewed: false,
                    tooltip: xssFile,
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const vm = bootSidebarVm(snap, { expandedRepos: [xssRepo] });
    // Raw closing/opening tags must never appear unescaped in the boot JSON script block
    expect(vm.html).not.toContain('<script>alert("xss")</script>');
    expect(vm.html).not.toContain("<img src=x");
    // Rendered DOM contains no injected script or img elements; text renders literally via textContent
    expect(vm.mockDocument.app.findAll((el) => el.tagName === "script" || el.tagName === "img")).toHaveLength(0);
    expect(vm.mockDocument.app.querySelectorAll(".pr-title")[0].textContent).toBe(xssTitle);
    expect(vm.mockDocument.app.querySelectorAll(".repo-name")[0].textContent).toBe(xssRepo);
    expect(vm.mockDocument.app.querySelectorAll(".file-dir")[0].textContent).toBe("src/<img src=x onerror=alert(3)>");
  });

  it("filters PRs strictly by PR title (ignoring GitHub PR #number, repo, and author) without recreating #search-input, auto-expands collapsed repos, and restores state on clear", () => {
    const multiRepoSnapshot: ISidebarSnapshot = {
      signedIn: true,
      layout: "tree",
      groups: [
        {
          repo: "org/alpha-service",
          favorite: true,
          prs: [
            {
              id: "PR_9",
              number: 9,
              title: "feat(combat): 打击反馈 (#4911)",
              repo: "org/alpha-service",
              author: "alice",
              isDraft: false,
              ciState: "SUCCESS",
              reviewGlyph: "✓",
              reviewTone: "approved",
              additions: 120,
              deletions: 15,
              meta: "alice · opened today",
              tooltip: "org/alpha-service\nfeat(combat): 打击反馈 (#4911)",
              expanded: false,
              filesState: { status: "idle" },
            },
            {
              id: "PR_26",
              number: 26,
              title: "fix(auth): refresh expired token",
              repo: "org/alpha-service",
              author: "bob",
              isDraft: false,
              ciState: "PENDING",
              reviewGlyph: null,
              reviewTone: null,
              additions: 12,
              deletions: 4,
              meta: "bob · opened yesterday",
              tooltip: "org/alpha-service\nfix(auth)",
              expanded: false,
              filesState: { status: "idle" },
            },
          ],
        },
        {
          repo: "org/beta-web",
          favorite: false,
          prs: [
            {
              id: "PR_5001",
              number: 5001,
              title: "chore(ui): polish dark theme",
              repo: "org/beta-web",
              author: "charlie",
              isDraft: true,
              ciState: "NONE",
              reviewGlyph: null,
              reviewTone: null,
              additions: 5,
              deletions: 2,
              meta: "charlie · opened today",
              tooltip: "org/beta-web\nchore(ui)",
              expanded: false,
              filesState: { status: "idle" },
            },
          ],
        },
      ],
    };

    // Start with only org/beta-web expanded in persisted state (org/alpha-service collapsed)
    const vm = bootSidebarVm(multiRepoSnapshot, { expandedRepos: ["org/beta-web"] });
    expect(vm.mockDocument.searchBar.classList.contains("is-hidden")).toBe(false);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row")).toHaveLength(1); // only beta-web's PR visible

    const initialInput = vm.mockDocument.getElementById("search-input")!;
    const clearBtn = vm.mockDocument.getElementById("search-clear")!;
    const toggleAllBtn = vm.mockDocument.getElementById("toggle-all-repos")!;
    expect(initialInput).not.toBeNull();
    expect(initialInput.getAttribute("placeholder")).toBe("Filter PR title (space: AND, |: OR)…");
    expect(initialInput.getAttribute("aria-label")).toBe("Filter PR title (space: AND, |: OR)…");
    expect(initialInput.getAttribute("title")).toBe("Filter PR title (space: AND, |: OR)…");
    expect(clearBtn.classList.contains("is-hidden")).toBe(true);
    expect(toggleAllBtn.disabled).toBe(false);

    // Ctrl+F focuses and selects the search input
    const ctrlF = vm.mockDocument.emitKeydown("f", { ctrlKey: true });
    expect(ctrlF.defaultPrevented).toBe(true);
    expect(vm.mockDocument.activeElement).toBe(initialInput);
    expect(initialInput.selected).toBe(true);

    // Typing #4911 matches PR_9 (title contains (#4911)), hides org/beta-web, temporarily auto-expands org/alpha-service, updates badge count to 1, and disables toggle-all button
    initialInput.input("#4911");
    expect(vm.mockDocument.getElementById("search-input")).toBe(initialInput);
    expect(vm.mockDocument.activeElement).toBe(initialInput);
    expect(clearBtn.classList.contains("is-hidden")).toBe(false);
    expect(toggleAllBtn.disabled).toBe(true);
    const matchedRepos = vm.mockDocument.treeRoot.querySelectorAll(".repo-row");
    expect(matchedRepos).toHaveLength(1);
    expect(matchedRepos[0].getAttribute("data-repo")).toBe("org/alpha-service");
    expect(matchedRepos[0].findAll((el) => el.classList.contains("repo-count"))[0].textContent).toBe("1");
    const matchedPrs = vm.mockDocument.treeRoot.querySelectorAll(".pr-row");
    expect(matchedPrs).toHaveLength(1);
    expect(matchedPrs[0].getAttribute("data-pr-id")).toBe("PR_9");
    expect(vm.setState).toHaveBeenLastCalledWith(expect.objectContaining({ searchQuery: "#4911" }));

    // Host state update while typing must NOT recreate #search-input or steal focus
    vm.sendState(multiRepoSnapshot);
    expect(vm.mockDocument.getElementById("search-input")).toBe(initialInput);
    expect(vm.mockDocument.activeElement).toBe(initialInput);

    // Typing GitHub PR #number (#9, #26, #5001), repo name, or author name must NOT match (strictly pr.title only)
    for (const nonTitleQuery of ["#9", "#26", "#5001", "beta-web", "alice"]) {
      initialInput.input(nonTitleQuery);
      expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row"), nonTitleQuery).toHaveLength(0);
      expect(vm.mockDocument.treeRoot.textContent).toContain("No matching pull requests");
    }

    // Case-insensitive title substring match works
    initialInput.input("EXPIRED TOKEN");
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row").map((el) => el.getAttribute("data-pr-id"))).toEqual(["PR_26"]);

    // Escape clears search and restores original expandedRepos state (org/alpha-service collapsed again) and re-enables toggle-all button
    const esc = vm.mockDocument.emitKeydown("Escape");
    expect(esc.defaultPrevented).toBe(true);
    expect(initialInput.value).toBe("");
    expect(clearBtn.classList.contains("is-hidden")).toBe(true);
    expect(toggleAllBtn.disabled).toBe(false);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".repo-row")).toHaveLength(2);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row").map((el) => el.getAttribute("data-pr-id"))).toEqual(["PR_5001"]);

    // Clear button also clears search, keeps focus in #search-input, and re-enables toggle-all button
    initialInput.input("polish");
    expect(toggleAllBtn.disabled).toBe(true);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row")).toHaveLength(1);
    clearBtn.click();
    expect(initialInput.value).toBe("");
    expect(toggleAllBtn.disabled).toBe(false);
    expect(vm.mockDocument.activeElement).toBe(initialInput);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".repo-row")).toHaveLength(2);

    // Signed-out state hides #search-bar even if a query was entered, and Escape is NOT intercepted when hidden
    initialInput.input("#4911");
    vm.sendState({ signedIn: false, layout: "tree", groups: [] });
    expect(vm.mockDocument.searchBar.classList.contains("is-hidden")).toBe(true);
    const hiddenEsc = vm.mockDocument.emitKeydown("Escape");
    expect(hiddenEsc.defaultPrevented).toBe(false);
  });

  it("supports multi-keyword PR title search (space = AND, | = OR) with strict title-only matching and separator-only edge cases", () => {
    const snap: ISidebarSnapshot = {
      signedIn: true,
      layout: "tree",
      groups: [
        {
          repo: "org/alpha-service",
          favorite: false,
          prs: [
            {
              id: "PR_9",
              number: 9,
              title: "feat(combat): 打击反馈 (#4911)",
              repo: "org/alpha-service",
              author: "alice",
              isDraft: false,
              ciState: "SUCCESS",
              reviewGlyph: null,
              reviewTone: null,
              additions: 10,
              deletions: 2,
              meta: "alice · opened today",
              tooltip: "feat(combat)",
              expanded: false,
              filesState: { status: "idle" },
            },
            {
              id: "PR_26",
              number: 26,
              title: "fix(auth): refresh expired token",
              repo: "org/alpha-service",
              author: "bob",
              isDraft: false,
              ciState: "NONE",
              reviewGlyph: null,
              reviewTone: null,
              additions: 5,
              deletions: 1,
              meta: "bob · opened today",
              tooltip: "fix(auth)",
              expanded: false,
              filesState: { status: "idle" },
            },
          ],
        },
        {
          repo: "org/beta-web",
          favorite: false,
          prs: [
            {
              id: "PR_30",
              number: 30,
              title: "feat(api): handle a, b and 中文，测试",
              repo: "org/beta-web",
              author: "charlie",
              isDraft: false,
              ciState: "PENDING",
              reviewGlyph: null,
              reviewTone: null,
              additions: 20,
              deletions: 3,
              meta: "charlie · opened today",
              tooltip: "feat(api)",
              expanded: false,
              filesState: { status: "idle" },
            },
          ],
        },
      ],
    };

    const vm = bootSidebarVm(snap, { expandedRepos: ["org/beta-web"] });
    const searchInput = vm.mockDocument.getElementById("search-input")!;
    const clearBtn = vm.mockDocument.getElementById("search-clear")!;
    const toggleAllBtn = vm.mockDocument.getElementById("toggle-all-repos")!;

    const matchedPrIds = () =>
      vm.mockDocument.treeRoot.querySelectorAll(".pr-row").map((el) => el.getAttribute("data-pr-id"));
    const repoCounts = () =>
      vm.mockDocument.treeRoot.querySelectorAll(".repo-row").map((el) => [
        el.getAttribute("data-repo"),
        el.findAll((child) => child.classList.contains("repo-count"))[0].textContent,
      ]);

    // 1. Space = AND (order-independent); missing any term does not match
    searchInput.input("打击 FEAT");
    expect(toggleAllBtn.disabled).toBe(true);
    expect(matchedPrIds()).toEqual(["PR_9"]);
    searchInput.input("feat   token");
    expect(matchedPrIds()).toEqual([]);
    expect(vm.mockDocument.treeRoot.textContent).toContain("No matching pull requests");

    // 2. | = OR (with or without spaces) matches multiple PRs and updates repo badge counts
    searchInput.input("#4911 | token");
    expect(matchedPrIds()).toEqual(["PR_9", "PR_26"]);
    expect(repoCounts()).toEqual([["org/alpha-service", "2"]]);

    searchInput.input("#4911|中文，测试");
    expect(matchedPrIds()).toEqual(["PR_9", "PR_30"]);
    expect(repoCounts()).toEqual([
      ["org/alpha-service", "1"],
      ["org/beta-web", "1"],
    ]);

    // 3. Combined AND + OR precedence: (a AND b) OR (c AND d)
    searchInput.input("feat 打击 | fix token");
    expect(matchedPrIds()).toEqual(["PR_9", "PR_26"]);
    searchInput.input("feat missing | fix token");
    expect(matchedPrIds()).toEqual(["PR_26"]);

    // 4. Commas (ASCII ',' and Chinese '，') and semicolons ';' are literal characters, NOT OR separators
    searchInput.input("a, b");
    expect(matchedPrIds()).toEqual(["PR_30"]);
    searchInput.input("中文，测试");
    expect(matchedPrIds()).toEqual(["PR_30"]);
    for (const nonOrQuery of ["#4911, token", "#4911，token", "#4911;token"]) {
      searchInput.input(nonOrQuery);
      expect(matchedPrIds(), nonOrQuery).toEqual([]);
    }

    // 5. Trailing dangling '|' keeps matching the populated branch without flicker
    searchInput.input("#4911 | ");
    expect(matchedPrIds()).toEqual(["PR_9"]);

    // 6. Separator-only or whitespace-only query is treated as inactive search (isSearching = false):
    //    collapsed repos stay collapsed, expanded repos can collapse via ArrowLeft, no false "No matching pull requests",
    //    toggle-all-repos button remains enabled, and clear button remains visible and clears via Escape or click
    for (const emptySyntaxQuery of [" | | ", "   "]) {
      searchInput.input(emptySyntaxQuery);
      expect(clearBtn.classList.contains("is-hidden")).toBe(false);
      expect(toggleAllBtn.disabled).toBe(false);
      expect(vm.mockDocument.treeRoot.textContent).not.toContain("No matching pull requests");
      expect(vm.mockDocument.treeRoot.querySelectorAll(".repo-row")).toHaveLength(2);
      expect(matchedPrIds()).toEqual(["PR_30"]); // org/alpha-service remains collapsed

      // ArrowLeft on expanded org/beta-web still collapses it when query is separator-only
      const betaRepoRow = vm.mockDocument.treeRoot.querySelectorAll(".repo-row")[1];
      betaRepoRow.focus();
      vm.mockDocument.emitKeydown("ArrowLeft");
      expect(matchedPrIds()).toEqual([]);
      expect(vm.mockDocument.treeRoot.querySelectorAll(".repo-row")).toHaveLength(2);
      // Expand org/beta-web back for next iteration
      vm.mockDocument.treeRoot.querySelectorAll(".repo-row")[1].focus();
      vm.mockDocument.emitKeydown("ArrowRight");
      expect(matchedPrIds()).toEqual(["PR_30"]);
    }

    // Escape clears separator-only query and hides clear button
    searchInput.input(" | | ");
    const esc = vm.mockDocument.emitKeydown("Escape");
    expect(esc.defaultPrevented).toBe(true);
    expect(searchInput.value).toBe("");
    expect(clearBtn.classList.contains("is-hidden")).toBe(true);

    // Click clear button also clears separator-only query
    searchInput.input(" | | ");
    expect(clearBtn.classList.contains("is-hidden")).toBe(false);
    clearBtn.click();
    expect(searchInput.value).toBe("");
    expect(clearBtn.classList.contains("is-hidden")).toBe(true);

    // 7. Strict title-only matching still ignores GitHub PR #number, repo name, and author name
    for (const nonTitleMultiQuery of ["#9 | alice", "#26 | #30", "beta-web charlie", "alpha-service bob"]) {
      searchInput.input(nonTitleMultiQuery);
      expect(matchedPrIds(), nonTitleMultiQuery).toEqual([]);
      expect(vm.mockDocument.treeRoot.textContent).toContain("No matching pull requests");
    }
  });

  it("respects IME composition, keeps #search-clear keyboard-activatable, and does not hijack Ctrl/Cmd+Shift+F", () => {
    const snap: ISidebarSnapshot = {
      signedIn: true,
      layout: "tree",
      groups: [
        {
          repo: "org/alpha-service",
          favorite: false,
          prs: [
            {
              id: "PR_9",
              number: 9,
              title: "feat(combat): 打击反馈 (#4911)",
              repo: "org/alpha-service",
              author: "alice",
              isDraft: false,
              ciState: "SUCCESS",
              reviewGlyph: null,
              reviewTone: null,
              additions: 10,
              deletions: 2,
              meta: "alice · opened today",
              tooltip: "feat(combat)",
              expanded: false,
              filesState: { status: "idle" },
            },
            {
              id: "PR_26",
              number: 26,
              title: "fix(auth): token rotation",
              repo: "org/alpha-service",
              author: "bob",
              isDraft: false,
              ciState: "NONE",
              reviewGlyph: null,
              reviewTone: null,
              additions: 5,
              deletions: 1,
              meta: "bob · opened today",
              tooltip: "fix(auth)",
              expanded: false,
              filesState: { status: "idle" },
            },
          ],
        },
      ],
    };

    const vm = bootSidebarVm(snap, { expandedRepos: ["org/alpha-service"] });
    const searchInput = vm.mockDocument.getElementById("search-input")!;
    const clearBtn = vm.mockDocument.getElementById("search-clear")!;
    const toggleAllBtn = vm.mockDocument.getElementById("toggle-all-repos")!;
    vm.setState.mockClear();
    vm.postMessage.mockClear();

    // Ctrl+Shift+F must NOT be hijacked (leaves VS Code global search shortcut intact)
    const ctrlShiftF = vm.mockDocument.emitKeydown("F", { ctrlKey: true, shiftKey: true });
    expect(ctrlShiftF.defaultPrevented).toBe(false);
    expect(vm.mockDocument.activeElement).not.toBe(searchInput);

    // During IME composition: input does not filter or persist, and ArrowDown/Escape are not intercepted
    searchInput.focus();
    searchInput.emitComposition("compositionstart");
    searchInput.input("daji", { isComposing: true });
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row")).toHaveLength(2);
    expect(vm.setState).not.toHaveBeenCalled();

    const imeDown = vm.mockDocument.emitKeydown("ArrowDown", { isComposing: true });
    expect(imeDown.defaultPrevented).toBe(false);
    expect(vm.mockDocument.activeElement).toBe(searchInput);

    const imeEsc = vm.mockDocument.emitKeydown("Escape", { keyCode: 229 });
    expect(imeEsc.defaultPrevented).toBe(false);
    expect(searchInput.value).toBe("daji");

    // compositionend commits the final text and immediately filters & persists
    searchInput.emitComposition("compositionend", "打击反馈");
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row").map((el) => el.getAttribute("data-pr-id"))).toEqual(["PR_9"]);
    expect(vm.setState).toHaveBeenLastCalledWith(expect.objectContaining({ searchQuery: "打击反馈" }));

    // Focusing #search-clear or #toggle-all-repos (e.g. via Tab) and pressing Enter or Space must NOT be intercepted by tree keyboard navigation
    clearBtn.focus();
    const clearEnter = vm.mockDocument.emitKeydown("Enter");
    expect(clearEnter.defaultPrevented).toBe(false);
    const clearSpace = vm.mockDocument.emitKeydown(" ");
    expect(clearSpace.defaultPrevented).toBe(false);
    expect(vm.mockDocument.activeElement).toBe(clearBtn);

    clearBtn.click();
    expect(toggleAllBtn.disabled).toBe(false);
    toggleAllBtn.focus();
    const toggleEnter = vm.mockDocument.emitKeydown("Enter");
    expect(toggleEnter.defaultPrevented).toBe(false);
    const toggleSpace = vm.mockDocument.emitKeydown(" ");
    expect(toggleSpace.defaultPrevented).toBe(false);
    expect(vm.mockDocument.activeElement).toBe(toggleAllBtn);
    expect(vm.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: "openPrDetails" }));
  });

  it("renders favorite repo styling, repo context menu metadata, and star toggle button without collapsing the repo", () => {
    const snap: ISidebarSnapshot = {
      signedIn: true,
      layout: "tree",
      groups: [
        {
          repo: "org/starred-repo",
          favorite: true,
          prs: [sampleExpandedSnapshot("tree").groups[0].prs[0]],
        },
        {
          repo: "org/regular-repo",
          favorite: false,
          prs: [{ ...sampleExpandedSnapshot("tree").groups[0].prs[0], id: "PR_2", number: 43, repo: "org/regular-repo" }],
        },
      ],
    };

    const vm = bootSidebarVm(snap, { expandedRepos: ["org/starred-repo"] });
    expect(vm.html).not.toContain("--ghcc-favorite: var(--vscode-charts-yellow");
    expect(vm.html).toContain("--ghcc-favorite-fill: #ffd43b;");
    expect(vm.html).toContain("--ghcc-favorite-stroke: #c98a00;");
    expect(vm.html).toContain("--ghcc-favorite-page-fill: #fff9db;");
    expect(vm.html).toMatch(/body\.vscode-light,\s*body\.vscode-high-contrast-light\s*\{[^}]*--ghcc-favorite-fill:\s*#ffd43b;[^}]*--ghcc-favorite-stroke:\s*#c98a00;[^}]*--ghcc-favorite-page-fill:\s*#fff9db;/s);
    expect(vm.html).toMatch(/body\.vscode-dark,\s*body\.vscode-high-contrast\s*\{[^}]*--ghcc-favorite-fill:\s*#ffd43b;[^}]*--ghcc-favorite-stroke:\s*#eab308;[^}]*--ghcc-favorite-page-fill:\s*var\(--vscode-sideBar-background,\s*#181818\);/s);
    expect(vm.html).toMatch(/\.repo-row\.is-favorite\s+\.repo-icon\s+svg\s+path:first-child\s*\{[^}]*fill:\s*var\(--ghcc-favorite-fill\);[^}]*stroke:\s*var\(--ghcc-favorite-stroke\);/s);
    expect(vm.html).toMatch(/\.repo-row\.is-favorite\s+\.repo-icon\s+svg\s+path:last-child\s*\{[^}]*fill:\s*var\(--ghcc-favorite-page-fill\);[^}]*stroke:\s*var\(--ghcc-favorite-stroke\);/s);
    expect(vm.html).toMatch(/\.repo-action-btn\.is-favorite\s+svg\s+path,\s*\.repo-action-btn\.is-favorite:hover\s+svg\s+path\s*\{[^}]*fill:\s*var\(--ghcc-favorite-fill\);[^}]*stroke:\s*var\(--ghcc-favorite-stroke\);/s);

    const repoRows = vm.mockDocument.treeRoot.querySelectorAll(".repo-row");
    expect(repoRows).toHaveLength(2);
    expect(repoRows[0].classList.contains("is-favorite")).toBe(true);
    expect(repoRows[1].classList.contains("is-favorite")).toBe(false);

    expect(JSON.parse(repoRows[0].getAttribute("data-vscode-context")!)).toEqual({
      webviewSection: "repo",
      repo: "org/starred-repo",
      preventDefaultContextMenuItems: true,
    });

    const starredBtn = repoRows[0].findAll((el) => el.classList.contains("repo-action-btn"))[0];
    const regularBtn = repoRows[1].findAll((el) => el.classList.contains("repo-action-btn"))[0];
    expect(starredBtn.classList.contains("is-favorite")).toBe(true);
    expect(starredBtn.getAttribute("aria-label")).toBe("Unfavorite repository");
    expect(regularBtn.classList.contains("is-favorite")).toBe(false);
    expect(regularBtn.getAttribute("aria-label")).toBe("Favorite repository");

    // Clicking star button sends toggleFavoriteRepo and preserves each repo's expand/collapse state
    vm.postMessage.mockClear();
    starredBtn.click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "toggleFavoriteRepo", repo: "org/starred-repo" });
    expect(vm.mockDocument.treeRoot.querySelectorAll(".repo-row")[0].getAttribute("aria-expanded")).toBe("true");

    vm.postMessage.mockClear();
    regularBtn.click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "toggleFavoriteRepo", repo: "org/regular-repo" });
    expect(vm.mockDocument.treeRoot.querySelectorAll(".repo-row")[1].getAttribute("aria-expanded")).toBe("false");
  });

  it("defaults all repositories to collapsed (ignoring legacy collapsedRepos), expands individually, and preserves PR and folder defaults", () => {
    const expandedTree = buildSidebarFileTree(
      [
        { path: "src/main/item.ts", changeType: "MODIFIED", additions: 4, deletions: 1, viewedState: "UNVIEWED" },
        { path: "src/test/itemTest.ts", changeType: "ADDED", additions: 3, deletions: 0, viewedState: "UNVIEWED" },
      ],
      (file) => ({
        path: file.path,
        name: file.path.slice(file.path.lastIndexOf("/") + 1),
        dir: file.path.slice(0, file.path.lastIndexOf("/")),
        changeType: file.changeType,
        additions: file.additions,
        deletions: file.deletions,
        viewed: false,
        tooltip: file.path,
      }),
    );
    const multiRepoSnap: ISidebarSnapshot = {
      signedIn: true,
      layout: "tree",
      groups: [
        {
          repo: "org/alpha",
          favorite: false,
          prs: [
            {
              id: "PR_A",
              number: 10,
              title: "Alpha PR",
              repo: "org/alpha",
              author: "alice",
              isDraft: false,
              ciState: "SUCCESS",
              reviewGlyph: null,
              reviewTone: null,
              additions: 10,
              deletions: 2,
              meta: "alice · opened today",
              tooltip: "Alpha PR",
              expanded: false,
              filesState: { status: "idle" },
            },
          ],
        },
        {
          repo: "org/beta",
          favorite: false,
          prs: [
            {
              id: "PR_B",
              number: 20,
              title: "Beta PR",
              repo: "org/beta",
              author: "bob",
              isDraft: false,
              ciState: "NONE",
              reviewGlyph: null,
              reviewTone: null,
              additions: 7,
              deletions: 1,
              meta: "bob · opened today",
              tooltip: "Beta PR",
              expanded: true,
              filesState: { status: "loaded", totalCount: 2, folders: expandedTree.folders, files: expandedTree.files },
            },
          ],
        },
      ],
    };

    // 1. Fresh state -> all repos collapsed by default, zero PR rows rendered
    const vm = bootSidebarVm(multiRepoSnap);
    const repoRows = () => vm.mockDocument.treeRoot.querySelectorAll(".repo-row");
    expect(repoRows().map((el) => [el.getAttribute("data-repo"), el.getAttribute("aria-expanded")])).toEqual([
      ["org/alpha", "false"],
      ["org/beta", "false"],
    ]);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row")).toHaveLength(0);

    // 2. Legacy persisted collapsedRepos key is ignored -> still defaults to all repos collapsed
    const legacyVm = bootSidebarVm(multiRepoSnap, { collapsedRepos: [] });
    expect(legacyVm.mockDocument.treeRoot.querySelectorAll(".repo-row").map((el) => el.getAttribute("aria-expanded"))).toEqual([
      "false",
      "false",
    ]);
    expect(legacyVm.mockDocument.treeRoot.querySelectorAll(".pr-row")).toHaveLength(0);

    // 3. Click first repo -> only org/alpha opens; PR inside remains collapsed by default
    repoRows()[0].click();
    expect(repoRows().map((el) => el.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row").map((el) => [el.getAttribute("data-pr-id"), el.getAttribute("aria-expanded")])).toEqual([
      ["PR_A", "false"],
    ]);
    expect(vm.setState).toHaveBeenLastCalledWith({
      expandedRepos: ["org/alpha"],
      expandedFolders: [],
      collapsedFolders: [],
      searchQuery: "",
    });

    // 4. Click second repo -> org/beta opens too; its already-expanded PR expands intermediate folder ("src") and keeps leaf package folders ("main", "test") collapsed
    repoRows()[1].click();
    expect(repoRows().map((el) => el.getAttribute("aria-expanded"))).toEqual(["true", "true"]);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row").map((el) => el.getAttribute("data-pr-id"))).toEqual(["PR_A", "PR_B"]);
    const folders = vm.mockDocument.treeRoot.querySelectorAll(".folder-row");
    expect(folders.map((el) => [el.getAttribute("data-folder-key"), el.getAttribute("aria-expanded")])).toEqual([
      ["PR_B:src", "true"],
      ["PR_B:src/main", "false"],
      ["PR_B:src/test", "false"],
    ]);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".file-row")).toHaveLength(0);
    expect(vm.setState).toHaveBeenLastCalledWith({
      expandedRepos: ["org/alpha", "org/beta"],
      expandedFolders: [],
      collapsedFolders: [],
      searchQuery: "",
    });

    // 5. Click first repo again -> collapses only org/alpha
    repoRows()[0].click();
    expect(repoRows().map((el) => el.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
    expect(vm.setState).toHaveBeenLastCalledWith({
      expandedRepos: ["org/beta"],
      expandedFolders: [],
      collapsedFolders: [],
      searchQuery: "",
    });
  });

  it("expands and collapses repositories via keyboard (ArrowRight, ArrowLeft, Enter, Space)", () => {
    const snap: ISidebarSnapshot = {
      signedIn: true,
      layout: "tree",
      groups: [
        {
          repo: "org/alpha",
          favorite: false,
          prs: [
            {
              id: "PR_1",
              number: 1,
              title: "Keyboard PR",
              repo: "org/alpha",
              author: "alice",
              isDraft: false,
              ciState: "SUCCESS",
              reviewGlyph: null,
              reviewTone: null,
              additions: 1,
              deletions: 0,
              meta: "alice · opened today",
              tooltip: "Keyboard PR",
              expanded: false,
              filesState: { status: "idle" },
            },
          ],
        },
      ],
    };

    const vm = bootSidebarVm(snap);
    const repoRow = () => vm.mockDocument.treeRoot.querySelectorAll(".repo-row")[0];
    expect(repoRow().getAttribute("aria-expanded")).toBe("false");

    // ArrowRight expands collapsed repo and persists expandedRepos
    repoRow().focus();
    vm.mockDocument.emitKeydown("ArrowRight");
    expect(repoRow().getAttribute("aria-expanded")).toBe("true");
    expect(vm.mockDocument.activeElement).toBe(repoRow());
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row")).toHaveLength(1);
    expect(vm.setState).toHaveBeenLastCalledWith(expect.objectContaining({ expandedRepos: ["org/alpha"] }));

    // Second ArrowRight moves focus into the PR child, ArrowLeft returns to repo, ArrowLeft collapses repo
    vm.mockDocument.emitKeydown("ArrowRight");
    expect(vm.mockDocument.activeElement?.getAttribute("data-row-kind")).toBe("pr");
    vm.mockDocument.emitKeydown("ArrowLeft");
    expect(vm.mockDocument.activeElement).toBe(repoRow());
    vm.mockDocument.emitKeydown("ArrowLeft");
    expect(repoRow().getAttribute("aria-expanded")).toBe("false");
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row")).toHaveLength(0);
    expect(vm.setState).toHaveBeenLastCalledWith(expect.objectContaining({ expandedRepos: [] }));

    // Enter toggles repo expand/collapse
    vm.mockDocument.emitKeydown("Enter");
    expect(repoRow().getAttribute("aria-expanded")).toBe("true");
    expect(vm.setState).toHaveBeenLastCalledWith(expect.objectContaining({ expandedRepos: ["org/alpha"] }));
    vm.mockDocument.emitKeydown("Enter");
    expect(repoRow().getAttribute("aria-expanded")).toBe("false");
    expect(vm.setState).toHaveBeenLastCalledWith(expect.objectContaining({ expandedRepos: [] }));

    // Space toggles repo expand/collapse
    vm.mockDocument.emitKeydown(" ");
    expect(repoRow().getAttribute("aria-expanded")).toBe("true");
    expect(vm.setState).toHaveBeenLastCalledWith(expect.objectContaining({ expandedRepos: ["org/alpha"] }));
    vm.mockDocument.emitKeydown(" ");
    expect(repoRow().getAttribute("aria-expanded")).toBe("false");
    expect(vm.setState).toHaveBeenLastCalledWith(expect.objectContaining({ expandedRepos: [] }));
  });

  it("toggles all repositories via #toggle-all-repos dual-state button, persists expandedRepos, and disables during search or empty results", () => {
    const snap: ISidebarSnapshot = {
      signedIn: true,
      layout: "tree",
      groups: [
        {
          repo: "org/alpha",
          favorite: false,
          prs: [
            {
              id: "PR_1",
              number: 1,
              title: "Alpha feature",
              repo: "org/alpha",
              author: "alice",
              isDraft: false,
              ciState: "SUCCESS",
              reviewGlyph: null,
              reviewTone: null,
              additions: 10,
              deletions: 0,
              meta: "alice · opened today",
              tooltip: "Alpha feature",
              expanded: false,
              filesState: { status: "idle" },
            },
          ],
        },
        {
          repo: "org/beta",
          favorite: false,
          prs: [
            {
              id: "PR_2",
              number: 2,
              title: "Beta fix",
              repo: "org/beta",
              author: "bob",
              isDraft: false,
              ciState: "FAILURE",
              reviewGlyph: null,
              reviewTone: null,
              additions: 3,
              deletions: 2,
              meta: "bob · opened today",
              tooltip: "Beta fix",
              expanded: false,
              filesState: { status: "idle" },
            },
          ],
        },
      ],
    };

    const vm = bootSidebarVm(snap);
    const searchBar = vm.mockDocument.searchBar;
    const searchInput = vm.mockDocument.getElementById("search-input")!;
    const clearBtn = vm.mockDocument.getElementById("search-clear")!;
    const toggleAllBtn = vm.mockDocument.getElementById("toggle-all-repos")!;
    const repoRows = () => vm.mockDocument.treeRoot.querySelectorAll(".repo-row");

    // Layout placement: inside #search-bar right after .search-input-wrap
    expect(searchBar.children).toHaveLength(2);
    expect(searchBar.children[0].classList.contains("search-input-wrap")).toBe(true);
    expect(searchBar.children[1]).toBe(toggleAllBtn);

    // Initial state: all collapsed -> expand-all state, enabled, not active
    expect(toggleAllBtn.disabled).toBe(false);
    expect(toggleAllBtn.classList.contains("is-active")).toBe(false);
    expect(toggleAllBtn.getAttribute("aria-label")).toBe("Expand all repositories");
    expect(toggleAllBtn.getAttribute("title")).toBe("Expand all repositories");
    expect(toggleAllBtn.getAttribute("aria-pressed")).toBe("false");
    expect(toggleAllBtn.getAttribute("data-icon")).toBe("expandAll");

    // Partial expansion (1 of 2 repos) -> still shows "Expand all repositories"
    repoRows()[0].click();
    expect(toggleAllBtn.classList.contains("is-active")).toBe(false);
    expect(toggleAllBtn.getAttribute("aria-label")).toBe("Expand all repositories");
    expect(toggleAllBtn.getAttribute("data-icon")).toBe("expandAll");

    // Click #toggle-all-repos -> expands all snapshot.groups, persists, switches to active "Collapse all repositories"
    toggleAllBtn.focus();
    toggleAllBtn.click();
    expect(repoRows().map((el) => el.getAttribute("aria-expanded"))).toEqual(["true", "true"]);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row").map((el) => el.getAttribute("data-pr-id"))).toEqual(["PR_1", "PR_2"]);
    expect(vm.setState).toHaveBeenLastCalledWith({
      expandedRepos: ["org/alpha", "org/beta"],
      expandedFolders: [],
      collapsedFolders: [],
      searchQuery: "",
    });
    expect(toggleAllBtn.disabled).toBe(false);
    expect(toggleAllBtn.classList.contains("is-active")).toBe(true);
    expect(toggleAllBtn.getAttribute("aria-label")).toBe("Collapse all repositories");
    expect(toggleAllBtn.getAttribute("title")).toBe("Collapse all repositories");
    expect(toggleAllBtn.getAttribute("aria-pressed")).toBe("true");
    expect(toggleAllBtn.getAttribute("data-icon")).toBe("collapseAll");
    expect(vm.mockDocument.activeElement).toBe(toggleAllBtn);

    // Click #toggle-all-repos again -> clears expandedRepos, collapses all, reverts to "Expand all repositories"
    toggleAllBtn.click();
    expect(repoRows().map((el) => el.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row")).toHaveLength(0);
    expect(vm.setState).toHaveBeenLastCalledWith({
      expandedRepos: [],
      expandedFolders: [],
      collapsedFolders: [],
      searchQuery: "",
    });
    expect(toggleAllBtn.classList.contains("is-active")).toBe(false);
    expect(toggleAllBtn.getAttribute("aria-label")).toBe("Expand all repositories");
    expect(toggleAllBtn.getAttribute("title")).toBe("Expand all repositories");
    expect(toggleAllBtn.getAttribute("aria-pressed")).toBe("false");
    expect(toggleAllBtn.getAttribute("data-icon")).toBe("expandAll");

    // Manually expanding every repo switches button to active collapse-all; collapsing one reverts it
    repoRows()[0].click();
    repoRows()[1].click();
    expect(toggleAllBtn.classList.contains("is-active")).toBe(true);
    expect(toggleAllBtn.getAttribute("aria-label")).toBe("Collapse all repositories");
    repoRows()[0].click();
    expect(toggleAllBtn.classList.contains("is-active")).toBe(false);
    expect(toggleAllBtn.getAttribute("aria-label")).toBe("Expand all repositories");
    // Reset to all collapsed
    repoRows()[1].click();
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row")).toHaveLength(0);

    // Searching disables #toggle-all-repos and prevents accidental state mutation; clearing restores collapsed state
    searchInput.input("Beta");
    expect(toggleAllBtn.disabled).toBe(true);
    expect(toggleAllBtn.classList.contains("is-active")).toBe(false);
    expect(repoRows().map((el) => [el.getAttribute("data-repo"), el.getAttribute("aria-expanded")])).toEqual([
      ["org/beta", "true"],
    ]);
    vm.setState.mockClear();
    toggleAllBtn.click();
    expect(vm.setState).not.toHaveBeenCalled();

    // Zero search matches also keeps button disabled
    searchInput.input("no-such-match");
    expect(toggleAllBtn.disabled).toBe(true);
    expect(toggleAllBtn.classList.contains("is-active")).toBe(false);

    // Clearing search restores collapsed repos and re-enables button
    clearBtn.click();
    expect(toggleAllBtn.disabled).toBe(false);
    expect(toggleAllBtn.classList.contains("is-active")).toBe(false);
    expect(repoRows().map((el) => el.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-row")).toHaveLength(0);

    // Signed-in empty groups while search bar stays visible also disables button
    searchInput.input("Beta");
    vm.sendState({ signedIn: true, layout: "tree", groups: [] });
    expect(toggleAllBtn.disabled).toBe(true);
  });

  it("expands intermediate folders to packages by default, keeps folders with files collapsed, and supports single-folder and .pr-folder-toggle-btn expand/collapse all", () => {
    const files: IPrFile[] = [
      { path: "src/main/java/cn/hyrkg/iron/dungeon/command/DungeonCommand.java", changeType: "ADDED", additions: 42, deletions: 0, viewedState: "UNVIEWED" },
      { path: "src/main/java/cn/hyrkg/iron/dungeon/compat/DungeonCompat.java", changeType: "MODIFIED", additions: 8, deletions: 2, viewedState: "UNVIEWED" },
      { path: "src/main/java/cn/hyrkg/iron/dungeon/module/DungeonModule.java", changeType: "MODIFIED", additions: 15, deletions: 4, viewedState: "VIEWED" },
      { path: "src/test/java/cn/hyrkg/iron/dungeon/command/DungeonCommandTest.java", changeType: "ADDED", additions: 30, deletions: 0, viewedState: "UNVIEWED" },
      { path: "src/test/java/cn/hyrkg/iron/dungeon/module/DungeonModuleTest.java", changeType: "ADDED", additions: 25, deletions: 0, viewedState: "UNVIEWED" },
      { path: "README.md", changeType: "MODIFIED", additions: 5, deletions: 1, viewedState: "UNVIEWED" },
    ];
    const toView = (file: IPrFile) => {
      const slash = file.path.lastIndexOf("/");
      return {
        path: file.path,
        name: file.path.slice(slash + 1),
        dir: slash === -1 ? "" : file.path.slice(0, slash),
        changeType: file.changeType,
        additions: file.additions,
        deletions: file.deletions,
        viewed: file.viewedState === "VIEWED",
        tooltip: file.path,
      };
    };
    const tree = buildSidebarFileTree(files, toView);
    const makeSnap = (overrides: { expanded?: boolean; layout?: "tree" | "flat"; filesState?: ISidebarSnapshot["groups"][0]["prs"][0]["filesState"] } = {}): ISidebarSnapshot => ({
      signedIn: true,
      layout: overrides.layout ?? "tree",
      groups: [
        {
          repo: "hyrkg/iron-dungeon",
          favorite: false,
          prs: [
            {
              id: "PR_1",
              number: 7,
              title: "feat: dungeon package refactor",
              repo: "hyrkg/iron-dungeon",
              author: "hyrkg",
              isDraft: false,
              ciState: "SUCCESS",
              reviewGlyph: null,
              reviewTone: null,
              additions: 125,
              deletions: 7,
              meta: "hyrkg · opened today",
              tooltip: "feat: dungeon package refactor",
              expanded: overrides.expanded ?? true,
              filesState: overrides.filesState ?? {
                status: "loaded",
                totalCount: files.length,
                folders: tree.folders,
                files: tree.files,
              },
            },
          ],
        },
      ],
    });

    const vm = bootSidebarVm(makeSnap(), { expandedRepos: ["hyrkg/iron-dungeon"] });
    const folderStates = () =>
      vm.mockDocument.treeRoot.querySelectorAll(".folder-row").map((el) => [
        el.getAttribute("data-folder-key"),
        el.getAttribute("aria-expanded"),
      ]);
    const filePaths = () =>
      vm.mockDocument.treeRoot.querySelectorAll(".file-row").map((el) => el.getAttribute("data-file-path"));
    const folderToggleBtn = () =>
      vm.mockDocument.treeRoot.querySelectorAll(".pr-folder-toggle-btn")[0];

    // 1. Default: intermediate folders (files: []) expand to package folders; leaf package folders (files.length > 0) stay collapsed; root README.md visible
    expect(folderStates()).toEqual([
      ["PR_1:src", "true"],
      ["PR_1:src/main/java/cn/hyrkg/iron/dungeon", "true"],
      ["PR_1:src/main/java/cn/hyrkg/iron/dungeon/command", "false"],
      ["PR_1:src/main/java/cn/hyrkg/iron/dungeon/compat", "false"],
      ["PR_1:src/main/java/cn/hyrkg/iron/dungeon/module", "false"],
      ["PR_1:src/test/java/cn/hyrkg/iron/dungeon", "true"],
      ["PR_1:src/test/java/cn/hyrkg/iron/dungeon/command", "false"],
      ["PR_1:src/test/java/cn/hyrkg/iron/dungeon/module", "false"],
    ]);
    expect(filePaths()).toEqual(["README.md"]);

    // .pr-folder-toggle-btn sits inside .pr-line-2 between .pr-meta and .pr-actions, initially in expand-all state
    const line2 = vm.mockDocument.treeRoot.querySelectorAll(".pr-line-2")[0];
    expect(line2.children[0].classList.contains("pr-meta")).toBe(true);
    expect(line2.children[1]).toBe(folderToggleBtn());
    expect(line2.children[2].classList.contains("pr-actions")).toBe(true);
    expect(folderToggleBtn().classList.contains("is-active")).toBe(false);
    expect(folderToggleBtn().getAttribute("aria-label")).toBe("Expand all folders");
    expect(folderToggleBtn().getAttribute("title")).toBe("Expand all folders");
    expect(folderToggleBtn().getAttribute("aria-pressed")).toBe("false");
    expect(folderToggleBtn().getAttribute("data-icon")).toBe("expandAll");

    // 2. Click leaf package folder "command" -> shows its Java file and writes only to expandedFolders; clicking again clears both sets
    const mainCommandKey = "PR_1:src/main/java/cn/hyrkg/iron/dungeon/command";
    vm.mockDocument.treeRoot.querySelectorAll(".folder-row")[2].click();
    expect(filePaths()).toEqual([
      "src/main/java/cn/hyrkg/iron/dungeon/command/DungeonCommand.java",
      "README.md",
    ]);
    expect(vm.setState).toHaveBeenLastCalledWith({
      expandedRepos: ["hyrkg/iron-dungeon"],
      expandedFolders: [mainCommandKey],
      collapsedFolders: [],
      searchQuery: "",
    });
    vm.mockDocument.treeRoot.querySelectorAll(".folder-row")[2].click();
    expect(filePaths()).toEqual(["README.md"]);
    expect(vm.setState).toHaveBeenLastCalledWith({
      expandedRepos: ["hyrkg/iron-dungeon"],
      expandedFolders: [],
      collapsedFolders: [],
      searchQuery: "",
    });

    // 3. Keyboard ArrowLeft / ArrowRight / Enter / Space on intermediate folder "src" and leaf folder
    const srcRow = () => vm.mockDocument.treeRoot.querySelectorAll(".folder-row")[0];
    srcRow().focus();
    vm.mockDocument.emitKeydown("ArrowLeft");
    expect(folderStates()).toEqual([["PR_1:src", "false"]]);
    expect(filePaths()).toEqual(["README.md"]);
    expect(vm.setState).toHaveBeenLastCalledWith({
      expandedRepos: ["hyrkg/iron-dungeon"],
      expandedFolders: [],
      collapsedFolders: ["PR_1:src"],
      searchQuery: "",
    });

    vm.mockDocument.emitKeydown("ArrowRight");
    expect(folderStates()).toHaveLength(8);
    expect(vm.setState).toHaveBeenLastCalledWith({
      expandedRepos: ["hyrkg/iron-dungeon"],
      expandedFolders: [],
      collapsedFolders: [],
      searchQuery: "",
    });

    // Enter & Space toggle "src" cleanly as well
    vm.mockDocument.emitKeydown("Enter");
    expect(folderStates()).toEqual([["PR_1:src", "false"]]);
    vm.mockDocument.emitKeydown(" ");
    expect(folderStates()).toHaveLength(8);

    // 4. .pr-folder-toggle-btn click 1 (Expand all) -> expands all 8 folders, shows all 6 files, activates collapse-all state, does NOT open PR details
    vm.postMessage.mockClear();
    folderToggleBtn().click();
    expect(vm.postMessage).not.toHaveBeenCalled();
    expect(folderStates().every(([, state]) => state === "true")).toBe(true);
    expect(filePaths()).toEqual([
      "src/main/java/cn/hyrkg/iron/dungeon/command/DungeonCommand.java",
      "src/main/java/cn/hyrkg/iron/dungeon/compat/DungeonCompat.java",
      "src/main/java/cn/hyrkg/iron/dungeon/module/DungeonModule.java",
      "src/test/java/cn/hyrkg/iron/dungeon/command/DungeonCommandTest.java",
      "src/test/java/cn/hyrkg/iron/dungeon/module/DungeonModuleTest.java",
      "README.md",
    ]);
    expect(folderToggleBtn().classList.contains("is-active")).toBe(true);
    expect(folderToggleBtn().getAttribute("aria-label")).toBe("Collapse all folders");
    expect(folderToggleBtn().getAttribute("title")).toBe("Collapse all folders");
    expect(folderToggleBtn().getAttribute("aria-pressed")).toBe("true");
    expect(folderToggleBtn().getAttribute("data-icon")).toBe("collapseAll");
    expect(vm.setState).toHaveBeenLastCalledWith({
      expandedRepos: ["hyrkg/iron-dungeon"],
      expandedFolders: [
        "PR_1:src/main/java/cn/hyrkg/iron/dungeon/command",
        "PR_1:src/main/java/cn/hyrkg/iron/dungeon/compat",
        "PR_1:src/main/java/cn/hyrkg/iron/dungeon/module",
        "PR_1:src/test/java/cn/hyrkg/iron/dungeon/command",
        "PR_1:src/test/java/cn/hyrkg/iron/dungeon/module",
      ],
      collapsedFolders: [],
      searchQuery: "",
    });

    // 5. .pr-folder-toggle-btn click 2 (Collapse all) -> collapses every folder including intermediate folders, only root "src" + "README.md" visible
    folderToggleBtn().click();
    expect(vm.postMessage).not.toHaveBeenCalled();
    expect(folderStates()).toEqual([["PR_1:src", "false"]]);
    expect(filePaths()).toEqual(["README.md"]);
    expect(folderToggleBtn().classList.contains("is-active")).toBe(false);
    expect(folderToggleBtn().getAttribute("aria-label")).toBe("Expand all folders");
    expect(folderToggleBtn().getAttribute("title")).toBe("Expand all folders");
    expect(folderToggleBtn().getAttribute("aria-pressed")).toBe("false");
    expect(folderToggleBtn().getAttribute("data-icon")).toBe("expandAll");
    expect(vm.setState).toHaveBeenLastCalledWith({
      expandedRepos: ["hyrkg/iron-dungeon"],
      expandedFolders: [],
      collapsedFolders: [
        "PR_1:src",
        "PR_1:src/main/java/cn/hyrkg/iron/dungeon",
        "PR_1:src/test/java/cn/hyrkg/iron/dungeon",
      ],
      searchQuery: "",
    });

    // 6. .pr-folder-toggle-btn click 3 (Expand all again) + collapsing one leaf folder reverts button to expand-all state
    folderToggleBtn().click();
    expect(folderStates().every(([, state]) => state === "true")).toBe(true);
    expect(filePaths()).toHaveLength(6);
    expect(folderToggleBtn().classList.contains("is-active")).toBe(true);

    vm.mockDocument.treeRoot.querySelectorAll(".folder-row")[2].click();
    expect(folderToggleBtn().classList.contains("is-active")).toBe(false);
    expect(folderToggleBtn().getAttribute("aria-label")).toBe("Expand all folders");

    // 7. .pr-folder-toggle-btn is hidden when PR is collapsed, layout is flat, files are loading/error, or PR has no folders
    vm.sendState(makeSnap({ expanded: false, filesState: { status: "idle" } }));
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-folder-toggle-btn")).toHaveLength(0);

    vm.sendState(makeSnap({ expanded: true, layout: "flat", filesState: { status: "loaded", totalCount: files.length, folders: [], files: files.map(toView) } }));
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-folder-toggle-btn")).toHaveLength(0);

    vm.sendState(makeSnap({ expanded: true, filesState: { status: "loading" } }));
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-folder-toggle-btn")).toHaveLength(0);

    vm.sendState(makeSnap({ expanded: true, filesState: { status: "error", message: "boom" } }));
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-folder-toggle-btn")).toHaveLength(0);

    vm.sendState(makeSnap({ expanded: true, filesState: { status: "loaded", totalCount: 1, folders: [], files: [toView(files[files.length - 1])] } }));
    expect(vm.mockDocument.treeRoot.querySelectorAll(".pr-folder-toggle-btn")).toHaveLength(0);
  });

  it("renders PR draft bar, file draft markers, hover edit buttons, and extra draft rows with context flags", () => {
    const snap: ISidebarSnapshot = {
      signedIn: true,
      layout: "flat",
      groups: [
        {
          repo: "acme/repo",
          favorite: false,
          prs: [
            {
              id: "PR_1",
              number: 42,
              title: "Edit inline",
              repo: "acme/repo",
              author: "alice",
              isDraft: false,
              ciState: "SUCCESS",
              reviewGlyph: null,
              reviewTone: null,
              additions: 10,
              deletions: 2,
              meta: "alice · opened today",
              tooltip: "acme/repo",
              expanded: true,
              draftCount: 2,
              draftCommitLabel: "Commit (2)",
              filesState: {
                status: "loaded",
                totalCount: 1,
                folders: [],
                files: [
                  {
                    path: "src/app.ts",
                    name: "app.ts",
                    dir: "src",
                    changeType: "MODIFIED",
                    additions: 10,
                    deletions: 2,
                    viewed: false,
                    hasDraft: true,
                    tooltip: "src/app.ts",
                  },
                ],
                extraDrafts: [{ path: "README.md", name: "README.md", dir: "" }],
              },
            },
          ],
        },
      ],
    };

    const vm = bootSidebarVm(snap);
    const repoRow = vm.mockDocument.treeRoot.querySelectorAll(".repo-row")[0];
    repoRow.click();

    const prRow = vm.mockDocument.treeRoot.querySelectorAll(".pr-row")[0];
    expect(JSON.parse(prRow.getAttribute("data-vscode-context") || "{}")).toMatchObject({
      webviewSection: "pr",
      prId: "PR_1",
      ghccHasDraft: true,
    });

    const commitBtn = vm.mockDocument.treeRoot.querySelectorAll(".pr-draft-commit-btn")[0];
    expect(commitBtn.textContent).toBe("Commit (2)");
    vm.postMessage.mockClear();
    commitBtn.click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "commitPrDrafts", prId: "PR_1" });

    vm.postMessage.mockClear();
    vm.mockDocument.treeRoot.querySelectorAll(".pr-draft-discard-btn")[0].click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "discardPrDrafts", prId: "PR_1" });

    const fileRows = vm.mockDocument.treeRoot.querySelectorAll(".file-row");
    expect(fileRows).toHaveLength(2);
    expect(fileRows[0].classList.contains("is-draft")).toBe(true);
    const regularCtx = JSON.parse(fileRows[0].getAttribute("data-vscode-context") || "{}");
    expect(regularCtx).toMatchObject({
      webviewSection: "prFile",
      prId: "PR_1",
      filePath: "src/app.ts",
      ghccHasDraft: true,
    });
    expect(regularCtx.ghccExtraDraft).toBeUndefined();
    expect(fileRows[0].querySelectorAll(".file-draft-dot")).toHaveLength(1);

    vm.postMessage.mockClear();
    fileRows[0].querySelectorAll(".file-action-btn")[0].click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "editPrFile", prId: "PR_1", filePath: "src/app.ts" });

    expect(fileRows[1].getAttribute("data-row-kind")).toBe("extraDraft");
    expect(JSON.parse(fileRows[1].getAttribute("data-vscode-context") || "{}")).toMatchObject({
      webviewSection: "prFile",
      prId: "PR_1",
      filePath: "README.md",
      ghccHasDraft: true,
      ghccExtraDraft: true,
    });
    expect(fileRows[1].querySelectorAll(".file-draft-pill")[0].textContent).toBe("draft");
    vm.postMessage.mockClear();
    fileRows[1].click();
    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "editExtraDraftFile", prId: "PR_1", filePath: "README.md" });

    const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
      contributes: { menus: { "webview/context": Array<{ command: string; when: string }> } };
    };
    const openTextDiffMenu = manifest.contributes.menus["webview/context"].find(
      (entry) => entry.command === "githubControlCenter.openTextDiff",
    );
    expect(openTextDiffMenu?.when).toContain("!ghccExtraDraft");
  });
});

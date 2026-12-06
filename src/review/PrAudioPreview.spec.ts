import { runInNewContext, Script } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { window } from "vscode";
import type { IAudioPreviewSnapshot } from "../core/audioMedia";
import { chineseBundle, setTestLocale } from "../core/localizationTestUtils";
import { MAX_AUDIO_BYTES } from "../core/types";
import { FileTooLargeError } from "../github/github";
import { PrAudioPreview } from "./PrAudioPreview";
import { renderAudioPreviewHtml } from "./PrAudioPreviewHtml";

vi.mock("vscode", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, ViewColumn: { Active: -1 }, window: { createWebviewPanel: vi.fn() } };
});

const left = { repo: "acme/repo", sha: "base", path: "assets/sounds/hit.ogg", isEmpty: false };
const right = { repo: "contributor/fork", sha: "head", path: "assets/sounds/hit.ogg", isEmpty: false };
const change = { key: "pr:audio", title: "hit.ogg (PR #42)", changeType: "MODIFIED" as const, left, right };
const oggBytes = Buffer.from("OggS\x00\x02dummy-ogg-payload");
const oggFile = { bytes: oggBytes, contentType: "application/octet-stream" };

interface IMockPanel {
  title: string;
  webview: {
    html: string;
    postMessage: ReturnType<typeof vi.fn>;
    onDidReceiveMessage: (callback: (message: unknown) => void) => void;
    emitMessage: (message: unknown) => void;
  };
  reveal: ReturnType<typeof vi.fn>;
  onDidDispose: (callback: () => void) => void;
  dispose: () => void;
}

function mockPanel(): IMockPanel {
  let onDispose: () => void = () => undefined;
  let onMessage: (message: unknown) => void = () => undefined;
  const panel: IMockPanel = {
    title: "",
    webview: {
      html: "",
      postMessage: vi.fn().mockResolvedValue(true),
      onDidReceiveMessage: (callback: (message: unknown) => void) => { onMessage = callback; },
      emitMessage: (message: unknown) => onMessage(message),
    },
    reveal: vi.fn(),
    onDidDispose: (callback: () => void) => { onDispose = callback; },
    dispose: () => onDispose(),
  };
  vi.mocked(window.createWebviewPanel).mockReturnValue(panel as unknown as ReturnType<typeof window.createWebviewPanel>);
  return panel;
}

function lastSnapshot(panel: IMockPanel): IAudioPreviewSnapshot {
  const calls = panel.webview.postMessage.mock.calls;
  const last = [...calls].reverse().find(([payload]) => (payload as { command?: string })?.command === "state")?.[0] as
    | { command: string; snapshot: IAudioPreviewSnapshot }
    | undefined;
  expect(last?.command).toBe("state");
  return last!.snapshot;
}

describe("PrAudioPreview", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => setTestLocale());

  it("loads Base and Head audio via postMessage with strict blob/data media CSP and nonce", async () => {
    const panel = mockPanel();
    const read = vi.fn().mockResolvedValue(oggFile);
    const preview = new PrAudioPreview(read);

    await preview.open(change);

    expect(read.mock.calls).toEqual([[left], [right]]);
    expect(window.createWebviewPanel).toHaveBeenCalledWith("githubControlCenter.prAudioPreview", change.title, -1, {
      enableScripts: true,
      localResourceRoots: [],
    });

    const csp = /default-src 'none'; media-src blob: data:; style-src 'unsafe-inline'; script-src 'nonce-([^']+)';/.exec(panel.webview.html);
    expect(csp).not.toBeNull();
    const nonce = csp![1];
    expect(panel.webview.html).toContain(`<script nonce="${nonce}">`);
    expect(panel.webview.html).not.toContain("onclick=");

    const snap = lastSnapshot(panel);
    expect(snap.sides).toEqual([
      expect.objectContaining({
        side: "base",
        label: "Base",
        status: "ready",
        mime: "audio/ogg",
        format: "OGG",
        size: oggBytes.length,
        base64: oggBytes.toString("base64"),
        url: "https://github.com/acme/repo/blob/base/assets/sounds/hit.ogg",
      }),
      expect.objectContaining({
        side: "head",
        label: "Head",
        status: "ready",
        mime: "audio/ogg",
        format: "OGG",
        size: oggBytes.length,
        base64: oggBytes.toString("base64"),
        url: "https://github.com/contributor/fork/blob/head/assets/sounds/hit.ogg",
      }),
    ]);

    panel.webview.postMessage.mockClear();
    panel.webview.emitMessage({ command: "ready" });
    expect(lastSnapshot(panel).sides.every((s) => s.status === "ready")).toBe(true);
  });

  it.each([
    { changeType: "ADDED" as const, empty: "left" as const, expectedSide: right, label: "Head" },
    { changeType: "DELETED" as const, empty: "right" as const, expectedSide: left, label: "Base" },
  ])("loads only the active side for $changeType audio", async ({ changeType, empty, expectedSide, label }) => {
    const panel = mockPanel();
    const read = vi.fn().mockResolvedValue(oggFile);
    await new PrAudioPreview(read).open({ ...change, changeType, [empty]: { ...change[empty], isEmpty: true } });

    expect(read).toHaveBeenCalledExactlyOnceWith(expectedSide);
    const snap = lastSnapshot(panel);
    expect(snap.sides).toHaveLength(1);
    expect(snap.sides[0]).toMatchObject({ label, status: "ready" });
  });

  it("shows renamed paths and distinct GitHub URLs", async () => {
    const panel = mockPanel();
    const read = vi.fn().mockResolvedValue(oggFile);
    const oldLeft = { ...left, path: "old/sound #1.ogg" };
    await new PrAudioPreview(read).open({ ...change, changeType: "RENAMED", left: oldLeft });

    const snap = lastSnapshot(panel);
    expect(snap.isRenamed).toBe(true);
    expect(snap.displayPath).toBe("old/sound #1.ogg → assets/sounds/hit.ogg");
    expect(snap.sides[0].url).toBe("https://github.com/acme/repo/blob/base/old/sound%20%231.ogg");
    expect(snap.sides[1].url).toBe("https://github.com/contributor/fork/blob/head/assets/sounds/hit.ogg");
  });

  it("reports LFS pointers, >20 MB files, unsupported formats, and localized fetch errors while keeping the other side playable", async () => {
    setTestLocale("zh-cn", chineseBundle());
    const panel = mockPanel();
    const lfsBytes = Buffer.from("version https://git-lfs.github.com/spec/v1\noid sha256:" + "a".repeat(64) + "\nsize 2048\n");
    const read = vi
      .fn()
      .mockResolvedValueOnce({ bytes: lfsBytes, contentType: "text/plain" })
      .mockRejectedValueOnce(new FileTooLargeError(MAX_AUDIO_BYTES))
      .mockResolvedValueOnce({ bytes: new Uint8Array(0), contentType: "application/octet-stream" })
      .mockRejectedValueOnce(new Error("GitHub REST request failed with status 404"));

    const preview = new PrAudioPreview(read);
    await preview.open(change);
    expect(lastSnapshot(panel).sides).toEqual([
      expect.objectContaining({ status: "lfs", message: "此音频文件存储在 Git LFS 中，无法在线预览。" }),
      expect.objectContaining({ status: "toolarge", message: "音频超过 20 MB 预览上限。" }),
    ]);

    await preview.open({ ...change, right: { ...right, sha: "head-2" } });
    expect(lastSnapshot(panel).sides).toEqual([
      expect.objectContaining({ status: "unsupported", message: "此文件暂无可预览的音频格式。" }),
      expect.objectContaining({ status: "error", message: "无法加载此音频文件：GitHub REST request failed with status 404" }),
    ]);

    // P2 #2: re-opening the same revision when a side ended in error must retry fetching
    read.mockResolvedValue(oggFile);
    await preview.open({ ...change, right: { ...right, sha: "head-2" } });
    expect(read).toHaveBeenCalledTimes(6);
    expect(lastSnapshot(panel).sides.every((s) => s.status === "ready")).toBe(true);
  });

  it("reuses panels, ignores stale push results, clears on dispose, and escapes hostile filenames", async () => {
    const panel = mockPanel();
    let resolveStaleHead: (file: typeof oggFile) => void = () => undefined;
    const read = vi
      .fn()
      .mockResolvedValueOnce(oggFile)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStaleHead = resolve; }))
      .mockResolvedValue(oggFile);
    const preview = new PrAudioPreview(read);

    const first = preview.open(change);
    await preview.open({ ...change, right: { ...right, sha: "head-new" } });
    const countBeforeStale = panel.webview.postMessage.mock.calls.length;
    resolveStaleHead(oggFile);
    await first;

    expect(window.createWebviewPanel).toHaveBeenCalledOnce();
    expect(panel.webview.postMessage).toHaveBeenCalledTimes(countBeforeStale);
    expect(lastSnapshot(panel).sides[1].url).toContain("/blob/head-new/");

    const hostile = 'sounds/evil</script><img onerror="alert(1)">.ogg';
    const html = renderAudioPreviewHtml({
      revision: "r1",
      changeType: "ADDED",
      displayPath: hostile,
      isRenamed: false,
      sides: [{ side: "head", label: "Head", path: hostile, url: "https://github.com/acme/repo/blob/head/evil.ogg", status: "loading" }],
    }, "nonce-123");
    expect(html).not.toContain('</script><img onerror');
    const inlineScript = html.split('<script nonce="nonce-123">')[1].split("</script>")[0];
    expect(() => new Script(inlineScript)).not.toThrow();

    const disposeSpy = vi.spyOn(panel, "dispose");
    preview.clear();
    expect(disposeSpy).toHaveBeenCalledOnce();
  });
});

describe("PrAudioPreview client script", () => {
  class MockNode {
    className = "";
    private _textContent = "";
    hidden = false;
    controls = false;
    preload = "";
    tabIndex = 0;
    href = "";
    min = "";
    max = "";
    step = "";
    value = "";
    type = "";
    width = 480;
    height = 112;
    clientWidth = 480;
    clientHeight = 112;
    children: MockNode[] = [];
    parentNode: MockNode | null = null;
    attrs = new Map<string, string>();
    classes = new Set<string>();
    listeners = new Map<string, Array<(e: Record<string, unknown>) => void>>();
    private _innerHTML = "";

    constructor(public readonly tagName: string) {}

    get textContent() {
      return this._textContent || this.children.map((c) => c.textContent).join("");
    }
    set textContent(val: string) {
      this._textContent = val;
      if (val === "") {
        this.children = [];
        this.firstElementChild = null;
      }
    }

    innerHTMLWrites = 0;
    get innerHTML() { return this._innerHTML; }
    set innerHTML(val: string) {
      this._innerHTML = val;
      this.innerHTMLWrites += 1;
      if (val && this.tagName === "SPAN") {
        this.firstElementChild = new MockNode("SVG");
      }
    }
    firstElementChild: MockNode | null = null;

    get classList() {
      return {
        toggle: (name: string, force?: boolean) => {
          const next = force === undefined ? !this.classes.has(name) : force;
          if (next) { this.classes.add(name); } else { this.classes.delete(name); }
        },
        contains: (name: string) => this.classes.has(name),
      };
    }

    append(...nodes: MockNode[]) {
      for (const n of nodes) { this.appendChild(n); }
    }
    appendChild(node: MockNode) {
      node.parentNode = this;
      this.children.push(node);
      if (node.tagName === "DIV" && node.className.includes("audio-grid")) {
        this.firstElementChild = node;
      }
      return node;
    }
    setAttribute(k: string, v: string) { this.attrs.set(k, v); }
    getAttribute(k: string) { return this.attrs.get(k) ?? null; }
    addEventListener(ev: string, fn: (e: Record<string, unknown>) => void) {
      const list = this.listeners.get(ev) ?? [];
      list.push(fn);
      this.listeners.set(ev, list);
    }
    emit(ev: string, payload: Record<string, unknown> = {}) {
      for (const fn of this.listeners.get(ev) ?? []) { fn(payload); }
    }
    closest(selector: string): MockNode | null {
      const candidates = selector.split(",").map((part) => part.trim());
      for (const candidate of candidates) {
        if (candidate === "input:not([type='range'])") {
          if (this.tagName === "INPUT" && this.type !== "range") { return this; }
          continue;
        }
        if (candidate.startsWith(".") && this.className.split(/\s+/).includes(candidate.slice(1))) { return this; }
        if (!candidate.startsWith(".") && this.tagName.toLowerCase() === candidate.toLowerCase()) { return this; }
      }
      return this.parentNode?.closest(selector) ?? null;
    }
    getBoundingClientRect() { return { left: 0, top: 0, width: 480, height: 112 }; }
    setPointerCapture = vi.fn();
  }

  class MockAudioNode extends MockNode {
    src = "";
    paused = true;
    ended = false;
    loop = false;
    muted = false;
    volume = 1;
    playbackRate = 1;
    currentTime = 0;
    duration = 2.5;
    play = vi.fn(async () => {
      this.paused = false;
      this.emit("play");
    });
    pause = vi.fn(() => {
      this.paused = true;
      this.emit("pause");
    });
    removeAttribute = vi.fn((attr: string) => {
      if (attr === "src") { this.src = ""; }
    });
    load = vi.fn();
    constructor() { super("AUDIO"); }
  }

  class MockCanvasNode extends MockNode {
    ctx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: "",
    };
    getContext() { return this.ctx; }
    constructor() { super("CANVAS"); }
  }

  function findAll(root: MockNode, pred: (n: MockNode) => boolean, out: MockNode[] = []): MockNode[] {
    if (pred(root)) { out.push(root); }
    for (const c of root.children) { findAll(c, pred, out); }
    return out;
  }

  function mountVm(
    decodeImpl: () => Promise<unknown>,
    opts?: { throwAudioCtx?: boolean; throwAtob?: boolean },
  ) {
    const stageEl = new MockNode("MAIN");
    const byId: Record<string, MockNode> = {
      "a-stage": stageEl,
      "a-pill": new MockNode("SPAN"),
      "a-path": new MockNode("SPAN"),
      "a-stats": new MockNode("SPAN"),
      "a-github": new MockNode("A"),
    };
    const docListeners = new Map<string, Array<(e: Record<string, unknown>) => void>>();
    const winListeners = new Map<string, Array<(e: Record<string, unknown>) => void>>();
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let urlSeq = 0;
    let rafSeq = 0;
    const rafCallbacks = new Map<number, () => void>();
    const postMessage = vi.fn();
    const closeAudioCtx = vi.fn().mockResolvedValue(undefined);
    const decodeAudioData = vi.fn(decodeImpl);
    const getComputedStyleSpy = vi.fn(() => ({ getPropertyValue: () => "#2ea043" }));
    const disconnectThemeObserver = vi.fn();
    let onThemeMutate: (() => void) | null = null;
    class MockMutationObserver {
      constructor(cb: () => void) { onThemeMutate = cb; }
      observe = vi.fn();
      disconnect = disconnectThemeObserver;
    }
    class MockAudioContext {
      decodeAudioData = decodeAudioData;
      close = closeAudioCtx;
      constructor() {
        if (opts?.throwAudioCtx) { throw new Error("audio hardware unavailable"); }
      }
    }

    const html = renderAudioPreviewHtml({
      revision: "rev-1",
      changeType: "MODIFIED",
      displayPath: "sfx/hit.wav",
      isRenamed: false,
      sides: [
        { side: "base", label: "Base", path: "sfx/hit.wav", url: "https://github.com/acme/repo/blob/base/sfx/hit.wav", status: "loading" },
        { side: "head", label: "Head", path: "sfx/hit.wav", url: "https://github.com/acme/repo/blob/head/sfx/hit.wav", status: "loading" },
      ],
    }, "vm-nonce");
    const script = html.split('<script nonce="vm-nonce">')[1].split("</script>")[0];

    runInNewContext(script, {
      acquireVsCodeApi: () => ({ postMessage }),
      atob: (b64: string) => {
        if (opts?.throwAtob) { throw new Error("InvalidCharacterError"); }
        return Buffer.from(b64, "base64").toString("binary");
      },
      Blob: class MockBlob { constructor(public parts: unknown[], public opts: { type?: string }) {} },
      URL: {
        createObjectURL: () => { const u = `blob:test/${++urlSeq}`; createdUrls.push(u); return u; },
        revokeObjectURL: (u: string) => { revokedUrls.push(u); },
      },
      AudioContext: MockAudioContext,
      MutationObserver: MockMutationObserver,
      ResizeObserver: class { observe = vi.fn(); disconnect = vi.fn(); },
      getComputedStyle: getComputedStyleSpy,
      requestAnimationFrame: (cb: () => void) => {
        const id = ++rafSeq;
        rafCallbacks.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id: number) => { rafCallbacks.delete(id); },
      document: {
        documentElement: {},
        body: {},
        getElementById: (id: string) => byId[id] ?? null,
        createElement: (tag: string) => {
          const upper = tag.toUpperCase();
          if (upper === "AUDIO") { return new MockAudioNode(); }
          if (upper === "CANVAS") { return new MockCanvasNode(); }
          return new MockNode(upper);
        },
        addEventListener: (ev: string, fn: (e: Record<string, unknown>) => void) => {
          const list = docListeners.get(ev) ?? [];
          list.push(fn);
          docListeners.set(ev, list);
        },
      },
      window: {
        AudioContext: MockAudioContext,
        devicePixelRatio: 2,
        addEventListener: (ev: string, fn: (e: Record<string, unknown>) => void) => {
          const list = winListeners.get(ev) ?? [];
          list.push(fn);
          winListeners.set(ev, list);
        },
      },
    });

    const emitState = (snapshot: IAudioPreviewSnapshot) => {
      for (const fn of winListeners.get("message") ?? []) { fn({ data: { command: "state", snapshot } }); }
    };
    const emitKey = (e: Record<string, unknown>) => {
      for (const fn of docListeners.get("keydown") ?? []) { fn(e); }
    };
    const emitPagehide = () => {
      for (const fn of winListeners.get("pagehide") ?? []) { fn({}); }
    };
    const flushRaf = () => {
      const pending = [...rafCallbacks.entries()];
      rafCallbacks.clear();
      for (const [, cb] of pending) { cb(); }
    };
    const triggerThemeChange = () => { onThemeMutate?.(); };
    return {
      stageEl, byId, postMessage, createdUrls, revokedUrls, closeAudioCtx, decodeAudioData,
      getComputedStyleSpy, disconnectThemeObserver, flushRaf, triggerThemeChange,
      emitState, emitKey, emitPagehide, MockNodeRef: MockNode,
    };
  }

  it("handles Blob URLs, A/B exclusive playback, waveform seek, loop/speed/volume/Space, and pagehide cleanup", async () => {
    const vm = mountVm(async () => ({
      duration: 2.5,
      sampleRate: 48000,
      numberOfChannels: 2,
      length: 4,
      getChannelData: () => new Float32Array([0.1, -0.6, 0.4, -0.2]),
    }));

    expect(vm.postMessage).toHaveBeenCalledExactlyOnceWith({ command: "ready" });
    vm.emitState({
      revision: "rev-1",
      changeType: "MODIFIED",
      displayPath: "sfx/hit.wav",
      isRenamed: false,
      sides: [
        { side: "base", label: "Base", path: "sfx/hit.wav", url: "https://github.com/acme/repo/blob/base/sfx/hit.wav", status: "ready", base64: Buffer.from("base-wav").toString("base64"), mime: "audio/wav", format: "WAV", size: 2048 },
        { side: "head", label: "Head", path: "sfx/hit.wav", url: "https://github.com/acme/repo/blob/head/sfx/hit.wav", status: "ready", base64: Buffer.from("head-wav").toString("base64"), mime: "audio/wav", format: "WAV", size: 3072 },
      ],
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(vm.createdUrls).toEqual(["blob:test/1", "blob:test/2"]);
    const audios = findAll(vm.stageEl, (n) => n instanceof MockAudioNode) as MockAudioNode[];
    expect(audios).toHaveLength(2);
    expect(audios[0].src).toBe("blob:test/1");
    expect(audios[1].src).toBe("blob:test/2");

    const canvases = findAll(vm.stageEl, (n) => n instanceof MockCanvasNode) as MockCanvasNode[];
    expect(vm.decodeAudioData).toHaveBeenCalledTimes(2);
    expect(canvases).toHaveLength(2);
    expect(canvases[0].ctx.setTransform).toHaveBeenCalled();
    expect(canvases[0].ctx.fillRect).toHaveBeenCalled();
    expect(vm.stageEl.children[0].children[1].children[0].children[1].children[0].textContent).toContain("48 kHz · Stereo · 0:02.5 · 3.0 KB");

    // A/B exclusive playback: play Base then play Head -> Base auto-pauses
    const playBtns = findAll(vm.stageEl, (n) => n.className.includes("play-btn"));
    playBtns[0].emit("click");
    await Promise.resolve();
    expect(audios[0].paused).toBe(false);
    playBtns[1].emit("click");
    await Promise.resolve();
    expect(audios[1].paused).toBe(false);
    expect(audios[0].paused).toBe(true);

    // Space toggles currently focused track (Head)
    const spaceEvt = { code: "Space", key: " ", target: null, preventDefault: vi.fn() };
    vm.emitKey(spaceEvt);
    expect(spaceEvt.preventDefault).toHaveBeenCalledOnce();
    expect(audios[1].paused).toBe(true);

    // Loop, playback speed (2x), mute toggle, and waveform click seek
    const loopBtns = findAll(vm.stageEl, (n) => n.className.includes("loop-btn"));
    loopBtns[1].emit("click");
    expect(audios[1].loop).toBe(true);
    expect(loopBtns[1].getAttribute("aria-pressed")).toBe("true");

    const speed2x = findAll(vm.stageEl, (n) => n.tagName === "BUTTON" && n.textContent === "2x")[1];
    speed2x.emit("click");
    expect(audios[1].playbackRate).toBe(2);

    const volSlider = findAll(vm.stageEl, (n) => n.className.includes("vol-slider"))[1];
    volSlider.value = "0.4";
    volSlider.emit("input");
    expect(audios[1].volume).toBe(0.4);

    const waveWraps = findAll(vm.stageEl, (n) => n.className.includes("wave-wrap"));
    waveWraps[1].emit("pointerdown", { button: 0, clientX: 240, pointerId: 1 });
    expect(audios[1].currentTime).toBeCloseTo(1.25, 4);

    // Cleanup on pagehide revokes both Blob URLs and closes AudioContext
    vm.emitPagehide();
    expect(vm.revokedUrls).toEqual(["blob:test/1", "blob:test/2"]);
    expect(vm.closeAudioCtx).toHaveBeenCalledOnce();
  });

  it("avoids per-frame playBtn innerHTML rebuilds and getComputedStyle reads, caches theme changes via MutationObserver, and guards Space keys", async () => {
    const vm = mountVm(async () => ({
      duration: 2.5, sampleRate: 48000, numberOfChannels: 1, length: 4,
      getChannelData: () => new Float32Array([0.1, -0.6, 0.4, -0.2]),
    }));
    expect(vm.getComputedStyleSpy).toHaveBeenCalledOnce();

    vm.emitState({
      revision: "rev-1",
      changeType: "MODIFIED",
      displayPath: "sfx/hit.wav",
      isRenamed: false,
      sides: [
        { side: "head", label: "Head", path: "sfx/hit.wav", url: "https://github.com/acme/repo/blob/head/sfx/hit.wav", status: "ready", base64: Buffer.from("head-wav").toString("base64"), mime: "audio/wav", format: "WAV", size: 3072 },
      ],
    });
    await new Promise((r) => setTimeout(r, 10));

    const playBtn = findAll(vm.stageEl, (n) => n.className.includes("play-btn"))[0];
    const volSlider = findAll(vm.stageEl, (n) => n.className.includes("vol-slider"))[0];
    const audio = findAll(vm.stageEl, (n) => n instanceof MockAudioNode)[0] as MockAudioNode;

    // P1 #3: playing across 5 rAF frames writes playBtn.innerHTML only on state transition, never per-frame; getComputedStyle stays at 1
    const writesBeforePlay = playBtn.innerHTMLWrites;
    playBtn.emit("click");
    await Promise.resolve();
    expect(playBtn.innerHTMLWrites).toBe(writesBeforePlay + 1);

    for (let f = 1; f <= 5; f++) {
      audio.currentTime = f * 0.2;
      vm.flushRaf();
    }
    expect(playBtn.innerHTMLWrites).toBe(writesBeforePlay + 1);
    expect(vm.getComputedStyleSpy).toHaveBeenCalledOnce();

    // Theme class mutation refreshes theme cache once and redraws
    vm.triggerThemeChange();
    expect(vm.getComputedStyleSpy).toHaveBeenCalledTimes(2);

    // P1 #1 Space guards: repeat, <audio>, descendant of <button>, and text <input> are ignored; <input type="range"> toggles playback
    const childSpan = new MockNode("SPAN");
    childSpan.parentNode = playBtn;
    const textInput = new MockNode("INPUT");
    textInput.type = "text";

    const repeatEvt = { code: "Space", key: " ", repeat: true, target: null, preventDefault: vi.fn() };
    const audioEvt = { code: "Space", key: " ", target: audio, preventDefault: vi.fn() };
    const btnChildEvt = { code: "Space", key: " ", target: childSpan, preventDefault: vi.fn() };
    const textEvt = { code: "Space", key: " ", target: textInput, preventDefault: vi.fn() };
    [repeatEvt, audioEvt, btnChildEvt, textEvt].forEach((ev) => {
      vm.emitKey(ev);
      expect(ev.preventDefault).not.toHaveBeenCalled();
    });
    expect(audio.paused).toBe(false);

    const sliderEvt = { code: "Space", key: " ", target: volSlider, preventDefault: vi.fn() };
    vm.emitKey(sliderEvt);
    expect(sliderEvt.preventDefault).toHaveBeenCalledOnce();
    expect(audio.paused).toBe(true);
    expect(playBtn.innerHTMLWrites).toBe(writesBeforePlay + 2);

    vm.emitPagehide();
    expect(vm.disconnectThemeObserver).toHaveBeenCalledOnce();
  });

  it("degrades to native player hiding custom controls, pauses other native tracks, ignores stale events/decode, and handles AudioContext/atob errors", async () => {
    let resolveLateDecode!: (v: unknown) => void;
    const decodePromise = new Promise((r) => { resolveLateDecode = r; });
    const vm = mountVm(() => decodePromise);
    vm.emitState({
      revision: "rev-2",
      changeType: "MODIFIED",
      displayPath: "sfx/exotic.opus",
      isRenamed: false,
      sides: [
        { side: "base", label: "Base", path: "sfx/exotic.opus", url: "https://github.com/acme/repo/blob/base/sfx/exotic.opus", status: "ready", base64: Buffer.from("opus-b").toString("base64"), mime: "audio/opus", format: "OPUS", size: 400 },
        { side: "head", label: "Head", path: "sfx/exotic.opus", url: "https://github.com/acme/repo/blob/head/sfx/exotic.opus", status: "ready", base64: Buffer.from("opus-h").toString("base64"), mime: "audio/opus", format: "OPUS", size: 512 },
      ],
    });

    // Reject decode -> P1 #1 native fallback hides BOTH waveWrap and custom controls
    const vmFail = mountVm(async () => { throw new Error("unsupported codec"); });
    vmFail.emitState({
      revision: "rev-2",
      changeType: "MODIFIED",
      displayPath: "sfx/exotic.opus",
      isRenamed: false,
      sides: [
        { side: "base", label: "Base", path: "sfx/exotic.opus", url: "https://github.com/acme/repo/blob/base/sfx/exotic.opus", status: "ready", base64: Buffer.from("opus-b").toString("base64"), mime: "audio/opus", format: "OPUS", size: 400 },
        { side: "head", label: "Head", path: "sfx/exotic.opus", url: "https://github.com/acme/repo/blob/head/sfx/exotic.opus", status: "ready", base64: Buffer.from("opus-h").toString("base64"), mime: "audio/opus", format: "OPUS", size: 512 },
      ],
    });
    await new Promise((r) => setTimeout(r, 10));

    const waveWraps = findAll(vmFail.stageEl, (n) => n.className.includes("wave-wrap"));
    const controlsRows = findAll(vmFail.stageEl, (n) => n.className.includes("controls-row"));
    const fallbackNotes = findAll(vmFail.stageEl, (n) => n.className.includes("wave-fallback"));
    const audios = findAll(vmFail.stageEl, (n) => n instanceof MockAudioNode) as MockAudioNode[];

    expect(waveWraps[0].hidden).toBe(true);
    expect(controlsRows[0].hidden).toBe(true);
    expect(fallbackNotes[0].hidden).toBe(false);
    expect(audios[0].hidden).toBe(false);
    expect(audios[0].controls).toBe(true);

    // P1 #1 native fallback maintains A/B mutual exclusion when native <audio> plays
    audios[0].paused = false;
    audios[0].emit("play");
    audios[1].paused = false;
    audios[1].emit("play");
    expect(audios[0].pause).toHaveBeenCalledOnce();

    // P1 #2: playback error calls audio.load(), revokes URL, nulls entry.audio so Space & stale events are ignored
    const deadHeadAudio = audios[1];
    deadHeadAudio.emit("error");
    expect(deadHeadAudio.load).toHaveBeenCalledOnce();
    expect(vmFail.revokedUrls).toEqual(["blob:test/2"]);
    vmFail.emitKey({ code: "Space", key: " ", target: null, preventDefault: vi.fn() });
    expect(deadHeadAudio.play).not.toHaveBeenCalled();
    deadHeadAudio.emit("timeupdate");
    deadHeadAudio.emit("play");
    expect(findAll(vmFail.stageEl, (n) => n.className.includes("state-title"))[0].textContent).toBe("This audio format could not be decoded or played.");

    // Late decode resolution after switching revision must be dropped cleanly
    vm.emitState({
      revision: "rev-3",
      changeType: "ADDED",
      displayPath: "sfx/new.wav",
      isRenamed: false,
      sides: [{ side: "head", label: "Head", path: "sfx/new.wav", url: "https://github.com/acme/repo/blob/head/sfx/new.wav", status: "loading" }],
    });
    resolveLateDecode({ duration: 9, sampleRate: 44100, numberOfChannels: 1, length: 4, getChannelData: () => new Float32Array(4) });
    await Promise.resolve();
    expect(findAll(vm.stageEl, (n) => n instanceof MockAudioNode)).toHaveLength(0);

    // P2 #3: throwing AudioContext constructor falls back cleanly to native player; invalid base64 shows error state
    const vmCtxThrow = mountVm(async () => ({}), { throwAudioCtx: true });
    vmCtxThrow.emitState({
      revision: "rev-4",
      changeType: "ADDED",
      displayPath: "sfx/no-ctx.wav",
      isRenamed: false,
      sides: [{ side: "head", label: "Head", path: "sfx/no-ctx.wav", url: "https://github.com/acme/repo/blob/head/sfx/no-ctx.wav", status: "ready", base64: Buffer.from("ok").toString("base64"), mime: "audio/wav", format: "WAV", size: 12 }],
    });
    expect(findAll(vmCtxThrow.stageEl, (n) => n.className.includes("controls-row"))[0].hidden).toBe(true);
    expect((findAll(vmCtxThrow.stageEl, (n) => n instanceof MockAudioNode)[0] as MockAudioNode).controls).toBe(true);

    const vmBadB64 = mountVm(async () => ({}), { throwAtob: true });
    expect(() => vmBadB64.emitState({
      revision: "rev-5",
      changeType: "ADDED",
      displayPath: "sfx/bad-b64.wav",
      isRenamed: false,
      sides: [{ side: "head", label: "Head", path: "sfx/bad-b64.wav", url: "https://github.com/acme/repo/blob/head/sfx/bad-b64.wav", status: "ready", base64: "!!bad!!", mime: "audio/wav", format: "WAV", size: 12 }],
    })).not.toThrow();
    expect(findAll(vmBadB64.stageEl, (n) => n.className.includes("state-title"))[0].textContent).toBe("This audio format could not be decoded or played.");
  });
});

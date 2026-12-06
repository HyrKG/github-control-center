import {
  DEFAULT_AUDIO_VIEWER_STRINGS,
  type IAudioPreviewSnapshot,
  type IAudioViewerStrings,
} from "../core/audioMedia";
import { escapeHtml } from "../core/html";
import {
  changeTypeStatus,
  DECODE_BASE64_SCRIPT,
  FORMAT_BYTES_SCRIPT,
  IMAGE_VIEWER_ICONS,
  IMAGE_VIEWER_SHARED_CSS,
  MEDIA_PREVIEW_BASE_CSS,
  MEDIA_PREVIEW_HELPERS_SCRIPT,
  safeJsonForScript,
} from "../core/imageViewer";
import { AUDIO_PREVIEW_CLIENT_SCRIPT } from "./PrAudioPreviewScript";

const AUDIO_ICONS = {
  play: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 3.2a.7.7 0 0 1 1.07-.59l7.7 4.8a.7.7 0 0 1 0 1.18l-7.7 4.8A.7.7 0 0 1 4 12.8V3.2Z"/></svg>',
  pause: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3" width="3.2" height="10" rx="0.8"/><rect x="9.3" y="3" width="3.2" height="10" rx="0.8"/></svg>',
  loop: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 3.5l2 2-2 2"/><path d="M2.5 8V6.5a1 1 0 0 1 1-1h10"/><path d="M4.5 12.5l-2-2 2-2"/><path d="M13.5 8v1.5a1 1 0 0 1-1 1h-10"/></svg>',
  volume: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.2h2.6l3.4-2.8v9.2L5.1 9.8H2.5V6.2Z"/><path d="M11 5.6a3.4 3.4 0 0 1 0 4.8"/><path d="M12.9 3.9a5.8 5.8 0 0 1 0 8.2"/></svg>',
  muted: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.2h2.6l3.4-2.8v9.2L5.1 9.8H2.5V6.2Z"/><path d="M11 6l3.2 4M14.2 6L11 10"/></svg>',
  externalLink: IMAGE_VIEWER_ICONS.externalLink,
  alert: IMAGE_VIEWER_ICONS.alert,
} as const;

const AUDIO_PREVIEW_STYLE = `
  ${MEDIA_PREVIEW_BASE_CSS}
  :root {
    --audio-card-bg: var(--vscode-editorWidget-background, #1e1e21);
    --audio-well-bg: rgba(255, 255, 255, 0.045);
    --audio-wave-unplayed: rgba(255, 255, 255, 0.24);
    --audio-wave-base: var(--vscode-charts-red, #f85149);
    --audio-wave-head: var(--vscode-charts-green, #2ea043);
    --audio-playhead: #ffffff;
    --audio-accent: var(--vscode-focusBorder, #007fd4);
  }
  body.vscode-light,
  body.vscode-high-contrast-light {
    --audio-card-bg: var(--vscode-editorWidget-background, #ffffff);
    --audio-well-bg: rgba(0, 0, 0, 0.045);
    --audio-wave-unplayed: rgba(0, 0, 0, 0.28);
    --audio-wave-base: #cf222e;
    --audio-wave-head: #1a7f37;
    --audio-playhead: #1f2328;
  }
  html, body { min-height: 100%; overflow-x: hidden; }
  ${IMAGE_VIEWER_SHARED_CSS}
  .pr-audio-app { min-height: 100vh; }
  .pr-audio-toolbar { min-height: 40px; flex: 0 0 auto; padding: 6px 14px; }
  .pr-audio-stage { flex: 1; padding: 18px; display: flex; align-items: flex-start; justify-content: center; background: var(--ghcc-canvas-bg); min-width: 0; }
  .audio-grid { width: 100%; max-width: 1200px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; min-width: 0; }
  .audio-grid.single { max-width: 720px; grid-template-columns: minmax(0, 1fr); }
  @media (max-width: 760px) {
    .audio-grid { grid-template-columns: minmax(0, 1fr); }
    .pr-audio-stage { padding: 12px; }
  }
  .audio-card {
    display: flex; flex-direction: column; min-width: 0; border-radius: 8px; overflow: hidden;
    border: 1px solid var(--gr-border); background: var(--audio-card-bg);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08); transition: border-color 0.12s ease;
  }
  .audio-card.focused { border-color: var(--audio-accent); }
  .audio-card.playing.side-base { border-color: var(--audio-wave-base); }
  .audio-card.playing.side-head { border-color: var(--audio-wave-head); }
  .card-head { min-height: 36px; padding: 6px 12px; font-size: 12px; }
  .card-head-left { gap: 7px; }
  .side-dot { width: 8px; height: 8px; }
  .side-dot.base { background: var(--audio-wave-base); }
  .side-dot.head { background: var(--audio-wave-head); }
  .fmt-badge {
    font-family: var(--gr-mono); font-size: 10px; font-weight: 600; padding: 1px 6px; border-radius: 4px;
    border: 1px solid var(--gr-border); background: var(--audio-well-bg); color: var(--vscode-foreground); flex-shrink: 0;
  }
  .card-head-right { min-width: 0; font-size: 11px; }
  .card-meta-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .card-ext-link { padding: 3px; border-radius: 4px; }
  .card-body { padding: 14px; display: flex; flex-direction: column; gap: 12px; min-width: 0; }
  .wave-wrap { position: relative; height: 112px; border-radius: 6px; background: var(--audio-well-bg); border: 1px solid var(--gr-border); overflow: hidden; cursor: pointer; touch-action: none; }
  .wave-canvas { width: 100%; height: 100%; display: block; }
  .wave-fallback { padding: 8px 10px; border-radius: 6px; border: 1px dashed var(--gr-border); background: var(--audio-well-bg); color: var(--gr-muted); font-size: 12px; }
  .native-audio { width: 100%; display: block; }
  .controls-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; min-width: 0; }
  .controls-group { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap; }
  .play-btn {
    width: 32px; height: 32px; padding: 0; border-radius: 50%; border: 1px solid var(--gr-border);
    background: var(--vscode-button-background, var(--audio-accent)); color: var(--vscode-button-foreground, #ffffff);
    cursor: pointer; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .play-btn:hover { background: var(--vscode-button-hoverBackground, var(--audio-accent)); }
  .play-btn svg { width: 15px; height: 15px; }
  .time-readout { font-family: var(--gr-mono); font-size: 12px; font-variant-numeric: tabular-nums; color: var(--vscode-foreground); min-width: 96px; white-space: nowrap; }
  .loop-btn { height: 26px; padding: 0 8px; font-size: 11px; }
  .vol-group { display: inline-flex; align-items: center; gap: 4px; }
  .vol-slider { width: 72px; accent-color: var(--audio-accent); cursor: pointer; }
  .state-empty { min-height: 176px; display: flex; align-items: center; justify-content: center; padding: 20px; border-radius: 6px; background: var(--audio-well-bg); }
`;

const AUDIO_DOM_BUILDERS_SCRIPT = `
  function formatAudioTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) { return "0:00.0"; }
    const t = Math.floor(sec * 10 + 1e-6);
    const s = Math.floor(t / 10);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const tail = String(s % 60).padStart(2, "0") + "." + (t % 10);
    return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + tail;
  }

  function createAudioCardShell(side, isFocused, onFocus) {
    const badge = el("span", "fmt-badge", { hidden: !side.format, textContent: side.format || "" });
    const metaEl = el("span", "card-meta-text");
    const extLink = el("a", "card-ext-link", {
      href: side.url, target: "_blank", rel: "noreferrer", "aria-label": STRINGS.openGitHub, innerHTML: ICONS.externalLink,
    });
    const body = el("div", "card-body");
    const card = el("section", "audio-card side-" + side.side + (isFocused ? " focused" : ""), null, [
      el("div", "card-head", null, [
        el("div", "card-head-left", null, [el("span", "side-dot " + side.side), el("span", "card-side-name", { textContent: side.label }), badge]),
        el("div", "card-head-right", null, [metaEl, extLink]),
      ]),
      body,
    ]);
    card.addEventListener("pointerdown", () => onFocus(side.side));
    return {
      sideName: side.side, card, badge, metaEl, extLink, body, statusKey: "", gen: 0,
      objectUrl: null, audio: null, canvas: null, rafId: 0, observer: null,
      decodedDuration: 0, sampleRate: 0, channels: 0, peaks: null, hoverRatio: null,
    };
  }

  function createTrackBody(entry, side, objectUrl, isAlive, onFocus, onTogglePlay, onSync) {
    const audio = el("audio", "native-audio", { preload: "auto", hidden: true, src: objectUrl });
    const canvas = el("canvas", "wave-canvas");
    const waveWrap = el("div", "wave-wrap", {
      role: "slider", "aria-label": STRINGS.waveform, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": "0", tabIndex: 0,
    }, [canvas]);
    const fallbackNote = el("div", "wave-fallback", { hidden: true, textContent: STRINGS.waveformFallback });

    const ratioAt = (x) => {
      const r = waveWrap.getBoundingClientRect();
      return r.width > 0 ? Math.max(0, Math.min(1, (x - r.left) / r.width)) : null;
    };
    const seekTo = (ratio) => {
      const dur = trackDuration(entry);
      if (isAlive() && ratio !== null && dur > 0) {
        audio.currentTime = ratio * dur;
        onSync();
      }
    };
    let scrubbing = false;
    waveWrap.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !isAlive()) { return; }
      onFocus(side.side);
      scrubbing = true;
      waveWrap.setPointerCapture?.(e.pointerId);
      seekTo(ratioAt(e.clientX));
    });
    waveWrap.addEventListener("pointermove", (e) => {
      if (!isAlive()) { return; }
      const ratio = ratioAt(e.clientX);
      if (ratio !== null) { entry.hoverRatio = ratio; }
      if (scrubbing) { seekTo(ratio); } else { drawWaveform(entry); }
    });
    ["pointerup", "pointercancel"].forEach((ev) => waveWrap.addEventListener(ev, () => { scrubbing = false; }));
    waveWrap.addEventListener("pointerleave", () => { if (isAlive()) { entry.hoverRatio = null; drawWaveform(entry); } });
    waveWrap.addEventListener("keydown", (e) => {
      const dur = trackDuration(entry);
      if (!isAlive() || !(dur > 0) || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) { return; }
      e.preventDefault();
      const step = e.shiftKey ? Math.max(1, dur * 0.1) : Math.min(1, dur * 0.05);
      audio.currentTime = Math.max(0, Math.min(dur, audio.currentTime + (e.key === "ArrowRight" ? step : -step)));
      onSync();
    });
    if (typeof ResizeObserver !== "undefined") {
      entry.observer = new ResizeObserver(() => { if (isAlive()) { drawWaveform(entry); } });
      entry.observer.observe(waveWrap);
    }

    const playBtn = el("button", "play-btn", { type: "button", innerHTML: ICONS.play, "aria-label": STRINGS.play });
    playBtn.addEventListener("click", () => { if (isAlive()) { onTogglePlay(); } });
    const timeEl = el("span", "time-readout", { textContent: "0:00.0 / 0:00.0" });
    const loopBtn = el("button", "ghcc-btn loop-btn", {
      type: "button", "aria-pressed": "false", "aria-label": STRINGS.loop, innerHTML: ICONS.loop,
    }, [el("span", "", { textContent: STRINGS.loop })]);
    loopBtn.addEventListener("click", () => {
      if (!isAlive()) { return; }
      onFocus(side.side);
      audio.loop = !audio.loop;
      loopBtn.setAttribute("aria-pressed", String(audio.loop));
    });

    const speedSeg = el("div", "ghcc-seg", { role: "group", "aria-label": STRINGS.speed });
    const speedBtns = SPEEDS.map((rate) => {
      const btn = el("button", "", { type: "button", textContent: rate + "x", "aria-pressed": String(rate === 1) });
      btn.addEventListener("click", () => {
        if (!isAlive()) { return; }
        onFocus(side.side);
        audio.playbackRate = rate;
        speedBtns.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      });
      speedSeg.appendChild(btn);
      return btn;
    });

    let lastVolume = 1;
    const muteBtn = el("button", "ghcc-btn", { type: "button", innerHTML: ICONS.volume, "aria-label": STRINGS.mute });
    const volSlider = el("input", "vol-slider", { type: "range", min: "0", max: "1", step: "0.02", value: "1", "aria-label": STRINGS.volume });
    const applyVol = (muted, vol) => {
      audio.muted = muted;
      audio.volume = vol;
      if (!muted && vol > 0) { lastVolume = vol; }
      const off = audio.muted || audio.volume === 0;
      muteBtn.innerHTML = off ? ICONS.muted : ICONS.volume;
      muteBtn.setAttribute("aria-label", off ? STRINGS.unmute : STRINGS.mute);
      volSlider.value = off ? "0" : String(audio.volume);
    };
    muteBtn.addEventListener("click", () => {
      if (!isAlive()) { return; }
      onFocus(side.side);
      const unmuting = audio.muted || audio.volume === 0;
      if (!unmuting && audio.volume > 0) { lastVolume = audio.volume; }
      applyVol(!unmuting, unmuting ? (lastVolume > 0 ? lastVolume : 1) : audio.volume);
    });
    volSlider.addEventListener("input", () => {
      if (!isAlive()) { return; }
      onFocus(side.side);
      const val = Number(volSlider.value);
      applyVol(val === 0, val);
    });

    const controls = el("div", "controls-row", null, [
      el("div", "controls-group", null, [playBtn, timeEl, loopBtn]),
      el("div", "controls-group", null, [speedSeg, el("div", "vol-group", null, [muteBtn, volSlider])]),
    ]);
    return { waveWrap, canvas, fallbackNote, audio, controls, playBtn, timeEl };
  }
`;

export function renderAudioPreviewHtml(
  snapshot: IAudioPreviewSnapshot,
  nonce: string,
  strings: IAudioViewerStrings = DEFAULT_AUDIO_VIEWER_STRINGS,
  language = "en",
  documentTitle = "PR audio preview",
): string {
  const pill = changeTypeStatus(snapshot.changeType, strings);
  const defaultUrl = snapshot.sides.find((side) => side.side === "head")?.url ?? snapshot.sides[0]?.url ?? "#";
  return `<!DOCTYPE html>
<html lang="${escapeHtml(language)}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src blob: data:; style-src 'unsafe-inline'; script-src 'nonce-${escapeHtml(nonce)}';">
  <title>${escapeHtml(documentTitle)}</title>
  <style>${AUDIO_PREVIEW_STYLE}</style>
</head>
<body>
  <div class="pr-audio-app">
    <header class="pr-audio-toolbar">
      <div class="pr-audio-meta">
        <span class="ghcc-pill ${pill.css}" id="a-pill">${escapeHtml(pill.label)}</span>
        <span class="pr-audio-path" id="a-path" title="${escapeHtml(snapshot.displayPath)}">${escapeHtml(snapshot.displayPath)}</span>
        <span class="pr-audio-stats" id="a-stats"></span>
      </div>
      <a class="ghcc-btn" id="a-github" href="${escapeHtml(defaultUrl)}" target="_blank" rel="noreferrer" aria-label="${escapeHtml(strings.openGitHub)}" data-tooltip="${escapeHtml(strings.openGitHub)}" data-tooltip-align="right">${AUDIO_ICONS.externalLink}</a>
    </header>
    <main class="pr-audio-stage" id="a-stage"></main>
  </div>
  <script nonce="${escapeHtml(nonce)}">
    (() => {
      "use strict";
      const vscodeApi = acquireVsCodeApi();
      const BOOT = ${safeJsonForScript({ snapshot, strings })};
      const ICONS = ${safeJsonForScript(AUDIO_ICONS)};
      const STRINGS = BOOT.strings;
      const SPEEDS = [0.5, 1, 1.5, 2];
      ${FORMAT_BYTES_SCRIPT}
      ${DECODE_BASE64_SCRIPT}
      ${MEDIA_PREVIEW_HELPERS_SCRIPT}
      ${AUDIO_DOM_BUILDERS_SCRIPT}
      ${AUDIO_PREVIEW_CLIENT_SCRIPT}
    })();
  </script>
</body>
</html>`;
}

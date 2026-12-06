import {
  DEFAULT_AUDIO_VIEWER_STRINGS,
  type IAudioPreviewSnapshot,
  type IAudioViewerStrings,
} from "../core/audioMedia";
import { escapeHtml } from "../core/html";
import {
  changeTypeStatus,
  IMAGE_VIEWER_ICONS,
  IMAGE_VIEWER_SHARED_CSS,
  safeJsonForScript,
} from "../core/imageViewer";
import { AUDIO_CONTROLS_SCRIPT } from "./PrAudioControlsScript";
import { AUDIO_PREVIEW_CLIENT_SCRIPT } from "./PrAudioPreviewScript";
import { AUDIO_WAVEFORM_SCRIPT } from "./PrAudioWaveformScript";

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
  :root {
    --gr-green: var(--vscode-charts-green, #2ea043);
    --gr-red: var(--vscode-charts-red, #f85149);
    --gr-purple: var(--vscode-charts-purple, #8957e5);
    --gr-yellow: var(--vscode-charts-yellow, #d0a215);
    --gr-muted: var(--vscode-descriptionForeground, #9d9d9d);
    --gr-border: var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
    --gr-box-bg: var(--vscode-editorWidget-background, #232325);
    --gr-mono: var(--vscode-editor-font-family, monospace);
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
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html, body {
    margin: 0; padding: 0; min-height: 100%; overflow-x: hidden;
    font-family: var(--vscode-font-family); font-size: 13px;
    color: var(--vscode-foreground); background: var(--vscode-editor-background);
    line-height: 1.5; -webkit-font-smoothing: antialiased;
  }
  a { color: var(--vscode-textLink-foreground); text-decoration: none; }
  a:hover { text-decoration: underline; }
  a:focus-visible, button:focus-visible, input:focus-visible, [tabindex]:focus-visible {
    outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px;
  }
  ${IMAGE_VIEWER_SHARED_CSS}
  .pr-audio-app { display: flex; flex-direction: column; min-height: 100vh; min-width: 0; }
  .pr-audio-toolbar {
    min-height: 40px; flex: 0 0 auto; display: flex; align-items: center;
    justify-content: space-between; gap: 10px; padding: 6px 14px;
    background: var(--ghcc-surface-elevated); border-bottom: 1px solid var(--gr-border);
    user-select: none; min-width: 0;
  }
  .pr-audio-meta { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1 1 auto; }
  .pr-audio-path {
    font-family: var(--gr-mono); font-size: 12px; color: var(--vscode-foreground);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
  }
  .pr-audio-stats {
    font-family: var(--gr-mono); font-size: 11px; color: var(--gr-muted);
    white-space: nowrap; flex-shrink: 0; font-variant-numeric: tabular-nums;
  }
  .pr-audio-stage {
    flex: 1; padding: 18px; display: flex; align-items: flex-start;
    justify-content: center; background: var(--ghcc-canvas-bg); min-width: 0;
  }
  .audio-grid {
    width: 100%; max-width: 1200px; display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; min-width: 0;
  }
  .audio-grid.single { max-width: 720px; grid-template-columns: minmax(0, 1fr); }
  @media (max-width: 760px) {
    .audio-grid { grid-template-columns: minmax(0, 1fr); }
    .pr-audio-stage { padding: 12px; }
  }
  .audio-card {
    display: flex; flex-direction: column; min-width: 0; border-radius: 8px;
    border: 1px solid var(--gr-border); background: var(--audio-card-bg);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08); overflow: hidden;
    transition: border-color 0.12s ease;
  }
  .audio-card.focused { border-color: var(--audio-accent); }
  .audio-card.playing.side-base { border-color: var(--audio-wave-base); }
  .audio-card.playing.side-head { border-color: var(--audio-wave-head); }
  .card-head {
    min-height: 36px; display: flex; align-items: center; justify-content: space-between;
    gap: 8px; padding: 6px 12px; background: var(--ghcc-surface-elevated);
    border-bottom: 1px solid var(--gr-border); font-size: 12px; user-select: none; min-width: 0;
  }
  .card-head-left { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .side-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
  .side-dot.base { background: var(--audio-wave-base); }
  .side-dot.head { background: var(--audio-wave-head); }
  .card-side-name { font-weight: 600; color: var(--vscode-foreground); white-space: nowrap; }
  .fmt-badge {
    font-family: var(--gr-mono); font-size: 10px; font-weight: 600; padding: 1px 6px;
    border-radius: 4px; border: 1px solid var(--gr-border);
    background: var(--audio-well-bg); color: var(--vscode-foreground); flex-shrink: 0;
  }
  .card-head-right {
    display: flex; align-items: center; gap: 6px; min-width: 0; color: var(--gr-muted);
    font-family: var(--gr-mono); font-size: 11px; font-variant-numeric: tabular-nums;
  }
  .card-meta-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .card-ext-link {
    color: var(--gr-muted); display: inline-flex; align-items: center; padding: 3px;
    border-radius: 4px; flex-shrink: 0;
  }
  .card-ext-link:hover {
    color: var(--vscode-textLink-foreground);
    background: var(--vscode-toolbar-hoverBackground, rgba(90, 93, 94, 0.31));
    text-decoration: none;
  }
  .card-ext-link svg { width: 13px; height: 13px; }
  .card-body { padding: 14px; display: flex; flex-direction: column; gap: 12px; min-width: 0; }
  .wave-wrap {
    position: relative; height: 112px; border-radius: 6px; background: var(--audio-well-bg);
    border: 1px solid var(--gr-border); overflow: hidden; cursor: pointer; touch-action: none;
  }
  .wave-canvas { width: 100%; height: 100%; display: block; }
  .wave-fallback {
    padding: 8px 10px; border-radius: 6px; border: 1px dashed var(--gr-border);
    background: var(--audio-well-bg); color: var(--gr-muted); font-size: 12px;
  }
  .native-audio { width: 100%; height: 36px; display: block; }
  .controls-row {
    display: flex; align-items: center; justify-content: space-between;
    flex-wrap: wrap; gap: 8px; min-width: 0;
  }
  .controls-group { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap; }
  .play-btn {
    width: 32px; height: 32px; padding: 0; border-radius: 50%;
    border: 1px solid var(--gr-border); background: var(--vscode-button-background, var(--audio-accent));
    color: var(--vscode-button-foreground, #ffffff); cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .play-btn:hover { background: var(--vscode-button-hoverBackground, var(--audio-accent)); }
  .play-btn svg { width: 15px; height: 15px; }
  .time-readout {
    font-family: var(--gr-mono); font-size: 12px; font-variant-numeric: tabular-nums;
    color: var(--vscode-foreground); min-width: 96px; white-space: nowrap;
  }
  .loop-btn { height: 26px; padding: 0 8px; font-size: 11px; }
  .speed-seg button { height: 22px; padding: 0 6px; font-family: var(--gr-mono); font-size: 11px; }
  .vol-group { display: inline-flex; align-items: center; gap: 4px; }
  .vol-slider { width: 72px; accent-color: var(--audio-accent); cursor: pointer; }
  .state-empty {
    min-height: 176px; display: flex; align-items: center; justify-content: center;
    padding: 20px; border-radius: 6px; background: var(--audio-well-bg);
  }
  .state-card {
    max-width: 340px; display: flex; flex-direction: column; align-items: center;
    gap: 10px; text-align: center;
  }
  .state-card svg { width: 24px; height: 24px; color: var(--gr-muted); }
  .state-card.error svg { color: var(--gr-red); }
  .state-card.warn svg { color: var(--gr-yellow); }
  .state-title { font-size: 13px; font-weight: 500; color: var(--vscode-foreground); margin: 0; }
  .state-action {
    height: 28px; padding: 0 12px; border-radius: 4px;
    background: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.25));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    font-size: 12px; display: inline-flex; align-items: center; gap: 6px;
  }
  .state-action:hover {
    background: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.35));
    text-decoration: none;
  }
  @keyframes ghcc-spin { to { transform: rotate(360deg); } }
  .ghcc-spinner {
    width: 20px; height: 20px; border: 2px solid var(--gr-border);
    border-top-color: var(--audio-accent); border-radius: 50%;
    animation: ghcc-spin 0.8s linear infinite;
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
  const defaultUrl =
    snapshot.sides.find((side) => side.side === "head")?.url ?? snapshot.sides[0]?.url ?? "#";
  const payload = safeJsonForScript({ snapshot, strings });
  const iconsJson = safeJsonForScript(AUDIO_ICONS);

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
      const BOOT = ${payload};
      const ICONS = ${iconsJson};
      ${AUDIO_WAVEFORM_SCRIPT}
      ${AUDIO_CONTROLS_SCRIPT}
      ${AUDIO_PREVIEW_CLIENT_SCRIPT}
    })();
  </script>
</body>
</html>`;
}

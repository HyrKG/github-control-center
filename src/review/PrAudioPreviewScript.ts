export const AUDIO_PREVIEW_CLIENT_SCRIPT = `
const STRINGS = BOOT.strings;
const SPEEDS = [0.5, 1, 1.5, 2];

const stageEl = document.getElementById("a-stage");
const pillEl = document.getElementById("a-pill");
const pathEl = document.getElementById("a-path");
const statsEl = document.getElementById("a-stats");
const githubLink = document.getElementById("a-github");

const STATUS_MAP = {
  ADDED: ["added", STRINGS.statusAdded],
  MODIFIED: ["modified", STRINGS.statusModified],
  DELETED: ["deleted", STRINGS.statusDeleted],
  RENAMED: ["renamed", STRINGS.statusRenamed],
  COPIED: ["copied", STRINGS.statusCopied],
  CHANGED: ["changed", STRINGS.statusChanged],
};

let currentSnapshot = BOOT.snapshot;
let lastRevision = BOOT.snapshot.revision;
let focusedSide = BOOT.snapshot.sides.find((s) => s.side === "head")?.side || BOOT.snapshot.sides[0]?.side || "head";
let audioCtx = null;
let disposed = false;
const tracks = new Map();

function sideKey(side) {
  return [side.status, side.url, side.mime || "", side.format || "", side.size ?? "", side.message || "", Boolean(side.base64)].join("|");
}

function decodeBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) { out[i] = bin.charCodeAt(i); }
  return out;
}

function revokeEntry(entry) {
  if (!entry) { return; }
  if (entry.rafId) { cancelAnimationFrame(entry.rafId); entry.rafId = 0; }
  if (entry.observer) { entry.observer.disconnect(); entry.observer = null; }
  if (entry.audio) { entry.audio.pause(); entry.audio.removeAttribute("src"); }
  if (entry.objectUrl) { URL.revokeObjectURL(entry.objectUrl); entry.objectUrl = null; }
}

function setFocusedSide(sideName) {
  focusedSide = sideName;
  tracks.forEach((entry, key) => entry.card?.classList.toggle("focused", key === focusedSide));
}

function pauseOthers(activeSide) {
  tracks.forEach((entry, key) => {
    if (key !== activeSide && entry.audio && !entry.audio.paused) { entry.audio.pause(); }
  });
}

function togglePlayEntry(entry) {
  if (!entry?.audio) { return; }
  setFocusedSide(entry.sideName);
  if (entry.audio.paused || entry.audio.ended) {
    pauseOthers(entry.sideName);
    Promise.resolve(entry.audio.play()).catch(() => {});
  } else {
    entry.audio.pause();
  }
}

function updateCardMeta(entry, side) {
  const parts = [];
  if (entry.sampleRate) { parts.push((Math.round(entry.sampleRate / 100) / 10) + " kHz"); }
  if (entry.channels) { parts.push(formatChannels(entry.channels, STRINGS)); }
  const dur = entry.audio && Number.isFinite(entry.audio.duration) && entry.audio.duration > 0 ? entry.audio.duration : entry.decodedDuration;
  if (dur > 0) { parts.push(formatAudioTime(dur)); }
  if (side.size != null) { parts.push(formatAudioBytes(side.size)); }
  if (entry.metaEl) { entry.metaEl.textContent = parts.filter(Boolean).join(" · "); }
  updateToolbar();
}

function updateToolbar() {
  const status = STATUS_MAP[currentSnapshot.changeType] || STATUS_MAP.MODIFIED;
  pillEl.className = "ghcc-pill " + status[0];
  pillEl.textContent = status[1];
  pathEl.textContent = currentSnapshot.displayPath;
  pathEl.title = currentSnapshot.displayPath;
  const preferred = currentSnapshot.sides.find((s) => s.side === "head") || currentSnapshot.sides[0];
  githubLink.href = preferred?.url || "#";

  const ready = currentSnapshot.sides.filter((s) => s.status === "ready");
  if (ready.length === 2) {
    const base = currentSnapshot.sides.find((s) => s.side === "base");
    const head = currentSnapshot.sides.find((s) => s.side === "head");
    const delta = (head.size ?? 0) - (base.size ?? 0);
    const deltaText = (delta > 0 ? "+" : "") + formatAudioBytes(delta);
    const bd = tracks.get("base")?.decodedDuration || tracks.get("base")?.audio?.duration || 0;
    const hd = tracks.get("head")?.decodedDuration || tracks.get("head")?.audio?.duration || 0;
    const durText = bd > 0 && hd > 0 ? formatAudioTime(bd) + " → " + formatAudioTime(hd) : "";
    statsEl.textContent = [durText, deltaText].filter(Boolean).join(" · ");
  } else if (ready.length === 1) {
    statsEl.textContent = [ready[0].format, formatAudioBytes(ready[0].size)].filter(Boolean).join(" · ");
  } else {
    statsEl.textContent = "";
  }
}

function bindReadyTrack(entry, side) {
  const body = entry.body;
  body.textContent = "";
  const bytes = decodeBase64(side.base64);
  const objectUrl = URL.createObjectURL(new Blob([bytes], { type: side.mime || "audio/mpeg" }));
  entry.objectUrl = objectUrl;
  entry.decodedDuration = 0;
  entry.sampleRate = 0;
  entry.channels = 0;
  entry.peaks = null;
  entry.hoverRatio = null;

  const waveWrap = el("div", "wave-wrap");
  waveWrap.setAttribute("role", "slider");
  waveWrap.setAttribute("aria-label", STRINGS.waveform);
  waveWrap.setAttribute("aria-valuemin", "0");
  waveWrap.setAttribute("aria-valuemax", "100");
  waveWrap.setAttribute("aria-valuenow", "0");
  waveWrap.tabIndex = 0;
  const canvas = el("canvas", "wave-canvas");
  waveWrap.appendChild(canvas);
  entry.canvas = canvas;

  const fallbackNote = el("div", "wave-fallback");
  fallbackNote.hidden = true;
  fallbackNote.textContent = STRINGS.waveformFallback;

  const audio = el("audio", "native-audio");
  audio.preload = "auto";
  audio.hidden = true;
  audio.src = objectUrl;
  entry.audio = audio;

  const { controls, playBtn, timeEl } = createTrackControls(
    audio, side.side, SPEEDS, STRINGS, ICONS, setFocusedSide, () => togglePlayEntry(entry),
  );
  body.append(waveWrap, fallbackNote, audio, controls);

  const syncPlaybackUi = () => {
    const playing = !audio.paused && !audio.ended;
    playBtn.innerHTML = playing ? ICONS.pause : ICONS.play;
    playBtn.setAttribute("aria-label", playing ? STRINGS.pause : STRINGS.play);
    entry.card?.classList.toggle("playing", playing);
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : entry.decodedDuration;
    timeEl.textContent = formatAudioTime(audio.currentTime) + " / " + formatAudioTime(dur);
    if (dur > 0) { waveWrap.setAttribute("aria-valuenow", String(Math.round((audio.currentTime / dur) * 100))); }
    drawWaveform(entry);
  };
  const tick = () => {
    if (disposed || tracks.get(side.side) !== entry) { return; }
    syncPlaybackUi();
    entry.rafId = !audio.paused && !audio.ended ? requestAnimationFrame(tick) : 0;
  };
  const stopTick = () => { if (entry.rafId) { cancelAnimationFrame(entry.rafId); entry.rafId = 0; } syncPlaybackUi(); };

  audio.addEventListener("play", () => {
    pauseOthers(side.side);
    setFocusedSide(side.side);
    if (!entry.rafId) { entry.rafId = requestAnimationFrame(tick); }
    syncPlaybackUi();
  });
  audio.addEventListener("pause", stopTick);
  audio.addEventListener("ended", stopTick);
  audio.addEventListener("loadedmetadata", () => { updateCardMeta(entry, side); syncPlaybackUi(); });
  audio.addEventListener("timeupdate", syncPlaybackUi);
  audio.addEventListener("error", () => {
    if (disposed || tracks.get(side.side) !== entry) { return; }
    revokeEntry(entry);
    entry.statusKey = "play-error";
    body.textContent = "";
    body.appendChild(createStateBox("error", STRINGS.playFailed, side.url, STRINGS, ICONS));
  });

  bindWaveformSeek(entry, waveWrap, side.side, setFocusedSide, syncPlaybackUi);
  updateCardMeta(entry, side);

  const showNativeFallback = () => {
    waveWrap.hidden = true;
    fallbackNote.hidden = false;
    audio.hidden = false;
    audio.controls = true;
  };
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) { showNativeFallback(); return; }
  if (!audioCtx) { audioCtx = new AudioCtx(); }
  // Slice a copy so decodeAudioData detaching its buffer never affects other views.
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  Promise.resolve(audioCtx.decodeAudioData(copy)).then((decoded) => {
    if (disposed || tracks.get(side.side) !== entry || entry.objectUrl !== objectUrl) { return; }
    entry.decodedDuration = decoded.duration;
    entry.sampleRate = decoded.sampleRate;
    entry.channels = decoded.numberOfChannels;
    entry.peaks = extractPeaks(decoded, WAVE_BARS);
    updateCardMeta(entry, side);
    syncPlaybackUi();
  }, () => {
    if (disposed || tracks.get(side.side) !== entry || entry.objectUrl !== objectUrl) { return; }
    showNativeFallback();
  });
}

function renderSnapshot(snapshot) {
  const revisionChanged = snapshot.revision !== lastRevision;
  lastRevision = snapshot.revision;
  currentSnapshot = snapshot;
  if (revisionChanged && !snapshot.sides.some((s) => s.side === focusedSide)) {
    focusedSide = snapshot.sides.find((s) => s.side === "head")?.side || snapshot.sides[0]?.side || "head";
  }

  if (revisionChanged || !stageEl.firstElementChild) {
    tracks.forEach(revokeEntry);
    tracks.clear();
    stageEl.textContent = "";
    const grid = el("div", "audio-grid" + (snapshot.sides.length <= 1 ? " single" : ""));
    snapshot.sides.forEach((side) => {
      const entry = createAudioCardShell(side, side.side === focusedSide, STRINGS, ICONS, setFocusedSide);
      grid.appendChild(entry.card);
      tracks.set(side.side, entry);
    });
    stageEl.appendChild(grid);
  }

  snapshot.sides.forEach((side) => {
    const entry = tracks.get(side.side);
    if (!entry) { return; }
    entry.badge.hidden = !side.format;
    entry.badge.textContent = side.format || "";
    entry.extLink.href = side.url;
    const key = sideKey(side);
    if (entry.statusKey === key) { return; }
    entry.statusKey = key;
    revokeEntry(entry);
    if (side.status === "ready" && side.base64) {
      bindReadyTrack(entry, side);
    } else {
      entry.metaEl.textContent = side.size != null ? formatAudioBytes(side.size) : "";
      entry.body.textContent = "";
      entry.body.appendChild(createStateBox(side.status, side.message, side.url, STRINGS, ICONS));
    }
  });
  updateToolbar();
}

function disposeAll() {
  disposed = true;
  tracks.forEach(revokeEntry);
  tracks.clear();
  if (audioCtx && typeof audioCtx.close === "function") { Promise.resolve(audioCtx.close()).catch(() => {}); }
  audioCtx = null;
}

document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) { return; }
  if (e.code === "Space" || e.key === " ") {
    if (e.target?.closest?.("button, a, input:not([type='range']), textarea, select")) { return; }
    const entry = tracks.get(focusedSide) || [...tracks.values()][0];
    if (!entry?.audio) { return; }
    e.preventDefault();
    togglePlayEntry(entry);
  }
});

window.addEventListener("resize", () => tracks.forEach(drawWaveform));
window.addEventListener("pagehide", disposeAll);
window.addEventListener("unload", disposeAll);
window.addEventListener("message", (event) => {
  if (event.data?.command === "state" && event.data.snapshot) { renderSnapshot(event.data.snapshot); }
});

renderSnapshot(BOOT.snapshot);
vscodeApi.postMessage({ command: "ready" });
`;

export const AUDIO_PREVIEW_CLIENT_SCRIPT = `
const WAVE_BARS = 136;
const [stageEl, pillEl, pathEl, statsEl, githubLink] =
  ["a-stage", "a-pill", "a-path", "a-stats", "a-github"].map((id) => document.getElementById(id));
const defaultSide = (sides) => sides.find((s) => s.side === "head") || sides[0];
const trackDuration = (e) => (e?.audio && Number.isFinite(e.audio.duration) && e.audio.duration > 0 ? e.audio.duration : e?.decodedDuration || 0);
const sideKey = (s) => [s.status, s.url, s.mime || "", s.format || "", s.size ?? "", s.message || "", Boolean(s.base64)].join("|");
const stopRaf = (entry) => { if (entry.rafId) { cancelAnimationFrame(entry.rafId); entry.rafId = 0; } };

let currentSnapshot = BOOT.snapshot;
let lastRevision = BOOT.snapshot.revision;
let focusedSide = defaultSide(BOOT.snapshot.sides)?.side || "head";
let audioCtx = null;
let disposed = false;
const tracks = new Map();

function refreshThemeColors() {
  const s = getComputedStyle(document.body || document.documentElement);
  const v = (prop, fb) => s.getPropertyValue(prop).trim() || fb;
  return {
    base: v("--audio-wave-base", "#f85149"),
    head: v("--audio-wave-head", "#2ea043"),
    unplayed: v("--audio-wave-unplayed", "rgba(128,128,128,0.28)"),
    playhead: v("--audio-playhead", "#ffffff"),
  };
}
let themeColors = refreshThemeColors();
let themeObserver = typeof MutationObserver !== "undefined" && document.body
  ? new MutationObserver(() => { themeColors = refreshThemeColors(); tracks.forEach(drawWaveform); })
  : null;
themeObserver?.observe(document.body, { attributes: true, attributeFilter: ["class"] });

function extractPeaks(audioBuffer, count) {
  const peaks = new Float32Array(count);
  const len = audioBuffer.length;
  const step = Math.max(1, Math.floor(len / count));
  for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
    const data = audioBuffer.getChannelData(ch);
    for (let i = 0; i < count; i++) {
      const start = Math.floor((i * len) / count);
      const end = Math.min(len, Math.max(start + 1, start + step));
      const stride = Math.max(1, Math.floor((end - start) / 64));
      for (let j = start; j < end; j += stride) {
        peaks[i] = Math.max(peaks[i], Math.min(1, Math.abs(data[j])));
      }
    }
  }
  return peaks;
}

function drawWaveform(entry) {
  const canvas = entry.canvas;
  if (!canvas || !entry.peaks) { return; }
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const [w, h] = [Math.max(1, canvas.clientWidth || 480), Math.max(1, canvas.clientHeight || 110)];
  const [pw, ph] = [Math.round(w * dpr), Math.round(h * dpr)];
  if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
  const ctx = canvas.getContext("2d");
  if (!ctx) { return; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const dur = trackDuration(entry);
  const ratio = dur > 0 && entry.audio ? Math.max(0, Math.min(1, entry.audio.currentTime / dur)) : 0;
  const played = entry.sideName === "base" ? themeColors.base : themeColors.head;
  const n = entry.peaks.length;
  const slot = w / n;
  const barW = Math.max(1.5, slot * 0.62);
  for (let i = 0; i < n; i++) {
    const barH = Math.max(2, entry.peaks[i] * (h - 16));
    ctx.fillStyle = (i + 0.5) / n <= ratio ? played : themeColors.unplayed;
    ctx.fillRect(i * slot + (slot - barW) / 2, (h - barH) / 2, barW, barH);
  }
  ctx.fillStyle = themeColors.playhead;
  ctx.fillRect(Math.max(1, Math.min(w - 1, ratio * w)) - 1, 4, 2, h - 8);
  if (entry.hoverRatio !== null) {
    ctx.fillStyle = themeColors.unplayed;
    ctx.fillRect(Math.max(0, Math.min(w - 1, entry.hoverRatio * w)), 4, 1, h - 8);
  }
}

function revokeEntry(entry) {
  if (!entry) { return; }
  entry.gen += 1;
  stopRaf(entry);
  entry.observer?.disconnect();
  entry.observer = null;
  if (entry.audio) {
    entry.audio.pause();
    entry.audio.removeAttribute("src");
    entry.audio.load?.();
    entry.audio = null;
  }
  if (entry.objectUrl) { URL.revokeObjectURL(entry.objectUrl); entry.objectUrl = null; }
  Object.assign(entry, { canvas: null, peaks: null, decodedDuration: 0, sampleRate: 0, channels: 0, hoverRatio: null });
  entry.card?.classList.toggle("playing", false);
}

const setFocusedSide = (sideName) => {
  focusedSide = sideName;
  tracks.forEach((entry, key) => entry.card?.classList.toggle("focused", key === focusedSide));
};

const pauseOthers = (activeSide) => {
  tracks.forEach((entry, key) => { if (key !== activeSide && entry.audio && !entry.audio.paused) { entry.audio.pause(); } });
};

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

function updateToolbar() {
  syncToolbarMeta(currentSnapshot, defaultSide(currentSnapshot.sides), STRINGS, pillEl, pathEl, githubLink);
  const ready = currentSnapshot.sides.filter((s) => s.status === "ready");
  if (ready.length === 2) {
    const [base, head] = ["base", "head"].map((n) => currentSnapshot.sides.find((s) => s.side === n));
    const delta = (head.size ?? 0) - (base.size ?? 0);
    const [bd, hd] = [trackDuration(tracks.get("base")), trackDuration(tracks.get("head"))];
    const durText = bd > 0 && hd > 0 ? formatAudioTime(bd) + " → " + formatAudioTime(hd) : "";
    statsEl.textContent = [durText, (delta > 0 ? "+" : "") + formatImageBytes(delta)].filter(Boolean).join(" · ");
  } else {
    statsEl.textContent = ready.length === 1 ? [ready[0].format, formatImageBytes(ready[0].size)].filter(Boolean).join(" · ") : "";
  }
}

function updateCardMeta(entry, side) {
  const ch = entry.channels === 1 ? STRINGS.channelMono : entry.channels === 2 ? STRINGS.channelStereo
    : entry.channels > 0 ? STRINGS.channelMulti.replace("{0}", String(entry.channels)) : "";
  const dur = trackDuration(entry);
  const parts = [entry.sampleRate ? (Math.round(entry.sampleRate / 100) / 10) + " kHz" : "", ch, dur > 0 ? formatAudioTime(dur) : "", side.size != null ? formatImageBytes(side.size) : ""];
  if (entry.metaEl) { entry.metaEl.textContent = parts.filter(Boolean).join(" · "); }
  updateToolbar();
}

function renderSideCard(entry, status, message, url, size) {
  if (entry.metaEl && size !== undefined) { entry.metaEl.textContent = size != null ? formatImageBytes(size) : ""; }
  entry.body.textContent = "";
  entry.body.appendChild(createMediaStateCard(status, message, url, STRINGS, ICONS.alert));
}

function bindReadyTrack(entry, side) {
  const gen = ++entry.gen;
  entry.body.textContent = "";
  const showPlayError = () => {
    revokeEntry(entry);
    entry.statusKey = "play-error";
    renderSideCard(entry, "error", STRINGS.playFailed, side.url);
  };

  let bytes;
  let objectUrl;
  try {
    bytes = decodeBase64Bytes(side.base64);
    objectUrl = URL.createObjectURL(new Blob([bytes], { type: side.mime || "audio/mpeg" }));
  } catch {
    showPlayError();
    return;
  }

  const { waveWrap, canvas, fallbackNote, audio, controls, playBtn, timeEl } = createTrackBody(
    entry, side, objectUrl, () => isAlive(), setFocusedSide, () => togglePlayEntry(entry), () => syncPlaybackUi(),
  );
  Object.assign(entry, { objectUrl, audio, canvas });
  const isAlive = () => !disposed && tracks.get(side.side) === entry && entry.gen === gen && entry.audio === audio;
  entry.body.append(waveWrap, fallbackNote, audio, controls);

  let nativeFallback = false;
  let lastPlaying = false;
  const syncPlaybackUi = () => {
    if (!isAlive()) { return; }
    const playing = !audio.paused && !audio.ended;
    if (playing !== lastPlaying) {
      lastPlaying = playing;
      entry.card?.classList.toggle("playing", playing);
      if (!nativeFallback) {
        playBtn.innerHTML = playing ? ICONS.pause : ICONS.play;
        playBtn.setAttribute("aria-label", playing ? STRINGS.pause : STRINGS.play);
      }
    }
    if (nativeFallback) { return; }
    const dur = trackDuration(entry);
    timeEl.textContent = formatAudioTime(audio.currentTime) + " / " + formatAudioTime(dur);
    if (dur > 0) { waveWrap.setAttribute("aria-valuenow", String(Math.round((audio.currentTime / dur) * 100))); }
    drawWaveform(entry);
  };
  const tick = () => {
    if (!isAlive() || nativeFallback) { entry.rafId = 0; return; }
    syncPlaybackUi();
    entry.rafId = !audio.paused && !audio.ended ? requestAnimationFrame(tick) : 0;
  };
  const stopTick = () => { stopRaf(entry); syncPlaybackUi(); };

  audio.addEventListener("play", () => {
    if (!isAlive()) { return; }
    pauseOthers(side.side);
    setFocusedSide(side.side);
    if (!nativeFallback && !entry.rafId) { entry.rafId = requestAnimationFrame(tick); }
    syncPlaybackUi();
  });
  ["pause", "ended"].forEach((ev) => audio.addEventListener(ev, stopTick));
  audio.addEventListener("loadedmetadata", () => { if (isAlive()) { updateCardMeta(entry, side); syncPlaybackUi(); } });
  audio.addEventListener("timeupdate", syncPlaybackUi);
  audio.addEventListener("error", () => { if (isAlive()) { showPlayError(); } });

  updateCardMeta(entry, side);
  const showNativeFallback = () => {
    if (!isAlive()) { return; }
    nativeFallback = true;
    stopRaf(entry);
    waveWrap.hidden = controls.hidden = true;
    fallbackNote.hidden = audio.hidden = false;
    audio.controls = true;
  };
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) { throw 0; }
    if (!audioCtx) { audioCtx = new AudioCtx(); }
    // Slice a copy so decodeAudioData detaching its buffer never affects other views.
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    Promise.resolve(audioCtx.decodeAudioData(copy)).then((decoded) => {
      if (!isAlive()) { return; }
      Object.assign(entry, {
        decodedDuration: decoded.duration, sampleRate: decoded.sampleRate,
        channels: decoded.numberOfChannels, peaks: extractPeaks(decoded, WAVE_BARS),
      });
      updateCardMeta(entry, side);
      syncPlaybackUi();
    }, showNativeFallback);
  } catch {
    showNativeFallback();
  }
}

function renderSnapshot(snapshot) {
  const revisionChanged = snapshot.revision !== lastRevision;
  lastRevision = snapshot.revision;
  currentSnapshot = snapshot;
  if (revisionChanged && !snapshot.sides.some((s) => s.side === focusedSide)) { focusedSide = defaultSide(snapshot.sides)?.side || "head"; }
  if (revisionChanged || !stageEl.firstElementChild) {
    tracks.forEach(revokeEntry);
    tracks.clear();
    stageEl.textContent = "";
    const cards = snapshot.sides.map((side) => {
      const entry = createAudioCardShell(side, side.side === focusedSide, setFocusedSide);
      tracks.set(side.side, entry);
      return entry.card;
    });
    stageEl.appendChild(el("div", "audio-grid" + (snapshot.sides.length <= 1 ? " single" : ""), null, cards));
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
    if (side.status === "ready" && side.base64) { bindReadyTrack(entry, side); }
    else { renderSideCard(entry, side.status, side.message, side.url, side.size ?? null); }
  });
  updateToolbar();
}

function disposeAll() {
  disposed = true;
  themeObserver?.disconnect();
  themeObserver = null;
  tracks.forEach(revokeEntry);
  tracks.clear();
  if (audioCtx?.close) { Promise.resolve(audioCtx.close()).catch(() => {}); }
  audioCtx = null;
}

document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.repeat || (e.code !== "Space" && e.key !== " ")) { return; }
  if (e.target?.closest?.("audio, button, a, input:not([type='range']), textarea, select")) { return; }
  const entry = tracks.get(focusedSide) || [...tracks.values()][0];
  if (!entry?.audio) { return; }
  e.preventDefault();
  togglePlayEntry(entry);
});
window.addEventListener("resize", () => tracks.forEach(drawWaveform));
["pagehide", "unload"].forEach((ev) => window.addEventListener(ev, disposeAll));
window.addEventListener("message", ({ data }) => { if (data?.command === "state" && data.snapshot) { renderSnapshot(data.snapshot); } });

renderSnapshot(BOOT.snapshot);
vscodeApi.postMessage({ command: "ready" });
`;

export const AUDIO_WAVEFORM_SCRIPT = `
const WAVE_BARS = 136;

function formatAudioBytes(bytes) {
  if (bytes == null || Number.isNaN(bytes)) { return ""; }
  const sign = bytes < 0 ? "-" : "";
  const abs = Math.abs(bytes);
  if (abs < 1024) { return sign + abs + " B"; }
  if (abs < 1024 * 1024) { return sign + (abs / 1024).toFixed(abs < 10240 ? 1 : 0) + " KB"; }
  return sign + (abs / (1024 * 1024)).toFixed(2) + " MB";
}

function formatAudioTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) { return "0:00.0"; }
  const tenths = Math.floor(sec * 10 + 1e-6);
  const totalSec = Math.floor(tenths / 10);
  const d = tenths % 10;
  const s = String(totalSec % 60).padStart(2, "0");
  const m = Math.floor(totalSec / 60);
  const h = Math.floor(m / 60);
  return h > 0 ? h + ":" + String(m % 60).padStart(2, "0") + ":" + s + "." + d : m + ":" + s + "." + d;
}

function formatChannels(count, strings) {
  if (count === 1) { return strings.channelMono; }
  if (count === 2) { return strings.channelStereo; }
  return count > 0 ? strings.channelMulti.replace("{0}", String(count)) : "";
}

function extractPeaks(audioBuffer, count) {
  const channels = audioBuffer.numberOfChannels;
  const len = audioBuffer.length;
  const step = Math.max(1, Math.floor(len / count));
  const peaks = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * len) / count);
    const end = Math.min(len, Math.max(start + 1, start + step));
    let peak = 0;
    for (let ch = 0; ch < channels; ch++) {
      const data = audioBuffer.getChannelData(ch);
      const stride = Math.max(1, Math.floor((end - start) / 64));
      for (let j = start; j < end; j += stride) {
        const amp = Math.abs(data[j]);
        if (amp > peak) { peak = amp; }
      }
    }
    peaks[i] = Math.min(1, peak);
  }
  return peaks;
}

function readThemeVar(name, fallback) {
  const val = getComputedStyle(document.body || document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

function drawWaveform(entry) {
  const canvas = entry.canvas;
  if (!canvas || !entry.peaks) { return; }
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = Math.max(1, canvas.clientWidth || 480);
  const h = Math.max(1, canvas.clientHeight || 110);
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) { return; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const dur = entry.audio && Number.isFinite(entry.audio.duration) && entry.audio.duration > 0 ? entry.audio.duration : entry.decodedDuration;
  const ratio = dur > 0 && entry.audio ? Math.max(0, Math.min(1, entry.audio.currentTime / dur)) : 0;
  const playedColor = readThemeVar(entry.sideName === "base" ? "--audio-wave-base" : "--audio-wave-head", "#2ea043");
  const unplayedColor = readThemeVar("--audio-wave-unplayed", "rgba(128,128,128,0.28)");
  const playheadColor = readThemeVar("--audio-playhead", "#ffffff");
  const n = entry.peaks.length;
  const slot = w / n;
  const barW = Math.max(1.5, slot * 0.62);
  const maxBarH = h - 16;
  const midY = h / 2;

  for (let i = 0; i < n; i++) {
    const x = i * slot + (slot - barW) / 2;
    const barH = Math.max(2, entry.peaks[i] * maxBarH);
    ctx.fillStyle = (i + 0.5) / n <= ratio ? playedColor : unplayedColor;
    ctx.fillRect(x, midY - barH / 2, barW, barH);
  }

  const px = Math.max(1, Math.min(w - 1, ratio * w));
  ctx.fillStyle = playheadColor;
  ctx.fillRect(px - 1, 4, 2, h - 8);
  if (entry.hoverRatio !== null) {
    ctx.fillStyle = unplayedColor;
    ctx.fillRect(Math.max(0, Math.min(w - 1, entry.hoverRatio * w)), 4, 1, h - 8);
  }
}

function bindWaveformSeek(entry, waveWrap, sideName, setFocusedSide, syncPlaybackUi) {
  const seekByClientX = (clientX) => {
    const rect = waveWrap.getBoundingClientRect();
    const dur = Number.isFinite(entry.audio.duration) && entry.audio.duration > 0 ? entry.audio.duration : entry.decodedDuration;
    if (!(rect.width > 0) || !(dur > 0)) { return; }
    entry.audio.currentTime = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * dur;
    syncPlaybackUi();
  };
  let scrubbing = false;
  waveWrap.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) { return; }
    setFocusedSide(sideName);
    scrubbing = true;
    waveWrap.setPointerCapture?.(e.pointerId);
    seekByClientX(e.clientX);
  });
  waveWrap.addEventListener("pointermove", (e) => {
    const rect = waveWrap.getBoundingClientRect();
    if (rect.width > 0) {
      entry.hoverRatio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    }
    if (scrubbing) { seekByClientX(e.clientX); } else { drawWaveform(entry); }
  });
  const endScrub = () => { scrubbing = false; };
  waveWrap.addEventListener("pointerup", endScrub);
  waveWrap.addEventListener("pointercancel", endScrub);
  waveWrap.addEventListener("pointerleave", () => { entry.hoverRatio = null; drawWaveform(entry); });
  waveWrap.addEventListener("keydown", (e) => {
    const dur = Number.isFinite(entry.audio.duration) && entry.audio.duration > 0 ? entry.audio.duration : entry.decodedDuration;
    if (!(dur > 0)) { return; }
    const step = e.shiftKey ? Math.max(1, dur * 0.1) : Math.min(1, dur * 0.05);
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      entry.audio.currentTime = Math.max(0, entry.audio.currentTime - step);
      syncPlaybackUi();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      entry.audio.currentTime = Math.min(dur, entry.audio.currentTime + step);
      syncPlaybackUi();
    }
  });
  if (typeof ResizeObserver !== "undefined") {
    entry.observer = new ResizeObserver(() => drawWaveform(entry));
    entry.observer.observe(waveWrap);
  }
}
`;

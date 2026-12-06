export const AUDIO_CONTROLS_SCRIPT = `
function el(tag, className) {
  const node = document.createElement(tag);
  if (className) { node.className = className; }
  return node;
}

function createStateBox(status, message, url, strings, icons) {
  const wrap = el("div", "state-empty");
  const card = el("div", "state-card" + (status === "error" ? " error" : status === "toolarge" || status === "lfs" ? " warn" : ""));
  if (status === "loading") {
    const spin = el("div", "ghcc-spinner");
    const title = el("p", "state-title");
    title.textContent = message || strings.loading;
    card.append(spin, title);
  } else {
    const icon = el("span");
    icon.innerHTML = icons.alert;
    const title = el("p", "state-title");
    title.textContent = message || strings.loadFailed;
    card.append(icon.firstElementChild || icon, title);
    if (url && /^https?:\\/\\//i.test(url)) {
      const link = el("a", "state-action");
      link.href = url;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.textContent = strings.openGitHub + " ↗";
      card.append(link);
    }
  }
  wrap.appendChild(card);
  return wrap;
}

function createAudioCardShell(side, isFocused, strings, icons, onFocus) {
  const card = el("section", "audio-card side-" + side.side + (isFocused ? " focused" : ""));
  card.addEventListener("pointerdown", () => onFocus(side.side));
  const head = el("div", "card-head");
  const left = el("div", "card-head-left");
  const dot = el("span", "side-dot " + side.side);
  const name = el("span", "card-side-name");
  name.textContent = side.label;
  const badge = el("span", "fmt-badge");
  badge.hidden = !side.format;
  badge.textContent = side.format || "";
  left.append(dot, name, badge);

  const right = el("div", "card-head-right");
  const metaEl = el("span", "card-meta-text");
  const extLink = el("a", "card-ext-link");
  extLink.href = side.url;
  extLink.target = "_blank";
  extLink.rel = "noreferrer";
  extLink.setAttribute("aria-label", strings.openGitHub);
  extLink.innerHTML = icons.externalLink;
  right.append(metaEl, extLink);
  head.append(left, right);
  const body = el("div", "card-body");
  card.append(head, body);
  return { sideName: side.side, card, badge, metaEl, extLink, body, statusKey: "", objectUrl: null, audio: null, rafId: 0, observer: null };
}

function createTrackControls(audio, sideName, speeds, strings, icons, setFocusedSide, onTogglePlay) {
  const controls = el("div", "controls-row");
  const leftGrp = el("div", "controls-group");

  const playBtn = el("button", "play-btn");
  playBtn.type = "button";
  playBtn.innerHTML = icons.play;
  playBtn.setAttribute("aria-label", strings.play);
  playBtn.addEventListener("click", onTogglePlay);

  const timeEl = el("span", "time-readout");
  timeEl.textContent = "0:00.0 / 0:00.0";

  const loopBtn = el("button", "ghcc-btn loop-btn");
  loopBtn.type = "button";
  loopBtn.setAttribute("aria-pressed", "false");
  loopBtn.setAttribute("aria-label", strings.loop);
  loopBtn.innerHTML = icons.loop;
  const loopLabel = el("span");
  loopLabel.textContent = strings.loop;
  loopBtn.appendChild(loopLabel);
  loopBtn.addEventListener("click", () => {
    setFocusedSide(sideName);
    audio.loop = !audio.loop;
    loopBtn.setAttribute("aria-pressed", String(audio.loop));
  });
  leftGrp.append(playBtn, timeEl, loopBtn);

  const rightGrp = el("div", "controls-group");
  const speedSeg = el("div", "ghcc-seg");
  speedSeg.setAttribute("role", "group");
  speedSeg.setAttribute("aria-label", strings.speed);
  const speedBtns = speeds.map((rate) => {
    const btn = el("button");
    btn.type = "button";
    btn.textContent = rate + "x";
    btn.setAttribute("aria-pressed", String(rate === 1));
    btn.addEventListener("click", () => {
      setFocusedSide(sideName);
      audio.playbackRate = rate;
      speedBtns.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
    });
    speedSeg.appendChild(btn);
    return btn;
  });

  const volGrp = el("div", "vol-group");
  let lastVolume = 1;
  const muteBtn = el("button", "ghcc-btn");
  muteBtn.type = "button";
  muteBtn.innerHTML = icons.volume;
  muteBtn.setAttribute("aria-label", strings.mute);
  const volSlider = el("input", "vol-slider");
  volSlider.type = "range";
  volSlider.min = "0";
  volSlider.max = "1";
  volSlider.step = "0.02";
  volSlider.value = "1";
  volSlider.setAttribute("aria-label", strings.volume);

  const syncVolumeUi = () => {
    const muted = audio.muted || audio.volume === 0;
    muteBtn.innerHTML = muted ? icons.muted : icons.volume;
    muteBtn.setAttribute("aria-label", muted ? strings.unmute : strings.mute);
    volSlider.value = muted ? "0" : String(audio.volume);
  };
  muteBtn.addEventListener("click", () => {
    setFocusedSide(sideName);
    if (audio.muted || audio.volume === 0) {
      audio.muted = false;
      audio.volume = lastVolume > 0 ? lastVolume : 1;
    } else {
      lastVolume = audio.volume;
      audio.muted = true;
    }
    syncVolumeUi();
  });
  volSlider.addEventListener("input", () => {
    setFocusedSide(sideName);
    const val = Number(volSlider.value);
    audio.volume = val;
    audio.muted = val === 0;
    if (val > 0) { lastVolume = val; }
    syncVolumeUi();
  });
  volGrp.append(muteBtn, volSlider);
  rightGrp.append(speedSeg, volGrp);
  controls.append(leftGrp, rightGrp);
  return { controls, playBtn, timeEl };
}
`;

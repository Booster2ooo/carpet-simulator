// Carpet simulator: state, UI wiring, interactions.
(function () {
  "use strict";
  const G = window.Geometry;

  const CONFIG = {
    areaCm: [240, 240], // [along the cyan constraint line, across it]
    endLabels: { far: "window side", near: "camera side" },
    maxCarpetPx: 3000, // carpet photos are downscaled to this many pixels on their long side
    maxCarpetCm: 600, // sanity limit per side; carpets may be larger than the area (they then overhang it)
    snapCm: 3, // dragging the carpet snaps to the cyan line and to the center within this distance
    // Pictures from a web address are fetched directly when the website allows it (CORS), else through this
    // public image proxy, which adds the header browsers need. {url} = the picture's address. "" = no proxy.
    imageProxy: "https://wsrv.nl/?url={url}&w=3000&h=3000&fit=inside&we",
    urlTimeoutMs: 25000,
    defaults: { light: 0.6, exposure: 1, shadow: 0.5, xray: false, showArea: true, showOutline: true },
    // Corners measured by hand on the bundled masks, in floor order (0,0) (240,0) (240,240) (0,240). Self-test only.
    expectedCorners: [[2858, 1136], [2814, 1844], [1410, 1408], [2019, 1037]],
  };
  const UNIT_SQUARE = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const LS_SETTINGS = "carpetSim.settings.v2";
  const LS_ACTIVE = "carpetSim.active";
  const MAX_VIEW_SCALE = 8;

  const els = {};
  const state = {
    room: null,
    renderer: null,
    maxTextureSize: 4096,
    picker: null,
    carpets: [],
    active: null, // { rec, source, pointsOk }
    view: { s: 1, tx: 0, ty: 0, mode: "fit" }, // mode: fit | area | free
    stage: { w: 1, h: 1, dpr: 1 },
    settings: { ...CONFIG.defaults },
    compare: false,
    editorOpen: false,
  };
  const pendingSources = new Map();
  let activationToken = 0;

  // ---- small utilities ---------------------------------------------------------------------------

  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const fmt = (n) => String(Math.round(n * 10) / 10);
  const num = (s, dflt) => {
    const v = parseFloat(s);
    return Number.isFinite(v) ? v : dflt;
  };
  const uid = () =>
    (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } };
  const baseName = (n) => (n || "").replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  // names cameras and apps give photos ("image", "IMG 1234", "PXL 20261212 ...", "1702400000000"): not worth keeping
  const genericPhotoName = (n) =>
    !n || /^(image|photo|picture|img \d+.*|pxl \d+.*|dsc[fn]? ?\d+.*|\d[\d .]*|whatsapp image.*|screenshot.*|capture.*)$/i.test(n);
  const media = (q) => !!(window.matchMedia && window.matchMedia(q).matches);
  const isTouch = () => media("(pointer: coarse)");

  function toast(msg, kind = "info", ms = 4500) {
    const t = document.createElement("div");
    t.className = `toast ${kind}`;
    t.textContent = msg;
    els.toasts.appendChild(t);
    setTimeout(() => t.classList.add("hide"), ms);
    setTimeout(() => t.remove(), ms + 400);
  }

  function setLoading(text) {
    els.loadingText.textContent = text;
  }

  function showFatal(err) {
    console.error(err);
    els.loading.hidden = false;
    els.loading.classList.add("error");
    els.loadingText.textContent = err && err.message ? err.message : String(err);
  }

  // ---- settings --------------------------------------------------------------------------------------

  function loadSettings(params) {
    try {
      const saved = JSON.parse(lsGet(LS_SETTINGS) || "{}");
      for (const k of Object.keys(CONFIG.defaults)) if (k in saved) state.settings[k] = saved[k];
    } catch { /* ignore */ }
    const s = state.settings;
    if (params.has("light")) s.light = clamp(num(params.get("light"), s.light), 0, 1);
    if (params.has("exposure")) s.exposure = clamp(num(params.get("exposure"), s.exposure), 0.5, 1.5);
    if (params.has("shadow")) s.shadow = clamp(num(params.get("shadow"), s.shadow), 0, 1);
    if (params.has("xray")) s.xray = params.get("xray") === "1";
    if (params.has("area")) s.showArea = params.get("area") !== "0";
    if (params.has("outline")) s.showOutline = params.get("outline") !== "0";
    if (params.has("lines")) s.showArea = s.showOutline = params.get("lines") !== "0";
  }

  function saveSettings() {
    lsSet(LS_SETTINGS, JSON.stringify(state.settings));
  }

  // ---- placement ---------------------------------------------------------------------------------------

  /**
   * Affine map carpet (s,t) -> floor (u,v) for rotation k (quarter turns), length L, width W,
   * offset o along the cyan line and gap g away from it.
   */
  function rotationMatrix(k, L, W, o, g) {
    switch (k & 3) {
      case 0: return [L, 0, o, 0, W, g, 0, 0, 1];
      case 1: return [0, -W, o + W, L, 0, g, 0, 0, 1];
      case 2: return [-L, 0, o + L, 0, -W, W + g, 0, 0, 1];
      default: return [0, W, o, -L, 0, L + g, 0, 0, 1];
    }
  }

  /**
   * Where the carpet goes. It always starts at the cyan line (v >= 0).
   *  - Along the line: a carpet shorter than the line slides between its two ends (o in [0, A - along]);
   *    a longer one covers the whole line and overhangs its ends (o in [A - along, 0]). Default: centered.
   *  - Away from the line: a carpet shallower than the area can be moved up to its far side (g in [0, B - across]);
   *    a deeper one stays against the line and extends past the far side of the area.
   */
  function placementOf(rec) {
    const [A, B] = state.room.areaCm;
    const L = Number(rec.lengthCm), W = Number(rec.widthCm), k = (rec.rotation || 0) & 3;
    const along = k % 2 ? W : L, across = k % 2 ? L : W;
    let error = null;
    if (!(L > 0) || !(W > 0)) error = "Enter the carpet's length and width in cm.";
    else if (L > CONFIG.maxCarpetCm || W > CONFIG.maxCarpetCm) error = `Up to ${CONFIG.maxCarpetCm} cm per side.`;
    const oMin = Math.min(0, A - along), oMax = Math.max(0, A - along), maxG = Math.max(0, B - across);
    const o = rec.offsetCm == null ? (A - along) / 2 : clamp(rec.offsetCm, oMin, oMax);
    const g = clamp(Number(rec.gapCm) || 0, 0, maxG);
    return {
      L, W, k, along, across, o, oMin, oMax, g, maxG, A, B, error, valid: !error,
      overAlong: Math.max(0, along - A), overAcross: Math.max(0, across - B),
      R: rotationMatrix(k, L, W, o, g),
    };
  }

  /**
   * Shares of the carpet's footprint that are not drawn: 'unpainted' lies in the photo on floor the masks
   * don't cover; 'outside' lies beyond the photo's edges (or behind the camera).
   */
  function coverageOf(place) {
    const r = state.room, m = r.mask.data, M = G.mul3(r.Hf, place.R), N = 24;
    const wSign = Math.sign(G.apply3(r.Hf, place.A / 2, place.B / 2)[2]) || 1;
    let unpainted = 0, outside = 0;
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        const [x, y, w] = G.apply3(M, (i + 0.5) / N, (j + 0.5) / N);
        if (w * wSign <= 0 || x < 0 || y < 0 || x >= r.width || y >= r.height) { outside++; continue; }
        const k = (Math.floor(y) * r.width + Math.floor(x)) * 4;
        if (m[k] + m[k + 1] < 128) unpainted++;
      }
    }
    return { unpainted: unpainted / (N * N), outside: outside / (N * N) };
  }

  function drawablePlacement() {
    const act = state.active;
    if (!act || !act.pointsOk) return null;
    const p = placementOf(act.rec);
    return p.valid ? p : null;
  }

  // ---- rendering -----------------------------------------------------------------------------------------

  let frameQueued = false;
  function invalidate() {
    if (frameQueued) return;
    frameQueued = true;
    requestAnimationFrame(() => { frameQueued = false; render(); });
  }

  function carpetParams(place) {
    if (!place) return { has: false };
    const M = G.mul3(state.room.Hf, place.R);
    let inv = G.inv3(M);
    const c = G.apply3(M, 0.5, 0.5);
    inv = G.scale3(inv, 1 / (inv[6] * c[0] + inv[7] * c[1] + inv[8])); // w = 1 at the carpet centre
    return {
      has: true,
      pxToSt: inv,
      stToUv: G.homography(UNIT_SQUARE, state.active.rec.points),
      carpetCm: [place.L, place.W],
    };
  }

  function renderParams(place) {
    const s = state.settings, d = state.stage.dpr, v = state.view;
    return {
      ...carpetParams(place),
      light: s.light, exposure: s.exposure, shadow: s.shadow, xray: s.xray ? 0.35 : 0,
      compare: state.compare,
      view: { s: v.s * d, tx: v.tx * d, ty: v.ty * d },
    };
  }

  function render() {
    if (!state.room) return;
    const place = drawablePlacement();
    if (state.renderer) state.renderer.draw(renderParams(place));
    drawOverlay(place);
    updateEditorStatus();
    syncToolbar();
  }

  function drawOverlay(place) {
    const c = els.overlay, ctx = c.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    if (state.compare) return;
    const d = state.stage.dpr, v = state.view;
    Overlay.draw(ctx, {
      room: state.room, s: v.s * d, tx: v.tx * d, ty: v.ty * d, unit: 1 / v.s,
      place, showArea: state.settings.showArea, showOutline: state.settings.showOutline,
    });
  }

  function setCompare(on) {
    if (state.compare === on) return;
    state.compare = on;
    els.btnCompare.classList.toggle("active", on);
    render();
  }

  const linesOn = () => !!(state.settings.showArea || state.settings.showOutline);

  function syncToolbar() {
    const on = linesOn();
    els.btnLines.classList.toggle("active", on);
    els.btnLines.setAttribute("aria-pressed", String(on));
    els.btnRotateStage.disabled = !state.active;
  }

  function setLines(on) {
    const s = state.settings;
    s.showArea = s.showOutline = on;
    els.showArea.checked = els.showOutline.checked = on;
    saveSettings();
    invalidate();
  }

  // ---- view (zoom / pan) ---------------------------------------------------------------------------------

  function resizeStage() {
    const r = els.stage.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    state.stage = { w: Math.max(1, r.width), h: Math.max(1, r.height), dpr };
    for (const c of [els.gl, els.overlay]) {
      const w = Math.round(state.stage.w * dpr), h = Math.round(state.stage.h * dpr);
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    }
    if (!state.room) return;
    applyViewMode();
    render();
  }

  function applyViewMode() {
    if (state.view.mode === "fit") fitView();
    else if (state.view.mode === "area") focusArea();
    else clampView();
  }

  const fitScale = () => Math.min(state.stage.w / state.room.width, state.stage.h / state.room.height);

  function fitView() {
    const s = fitScale();
    state.view = { s, tx: (state.stage.w - state.room.width * s) / 2, ty: (state.stage.h - state.room.height * s) / 2, mode: "fit" };
  }

  function focusArea() {
    const xs = state.room.corners.map((p) => p[0]), ys = state.room.corners.map((p) => p[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const m = 0.1;
    const bw = (x1 - x0) * (1 + 2 * m), bh = (y1 - y0) * (1 + 2 * m);
    const st = state.stage;
    const s = Math.min(st.w / bw, st.h / bh);
    let tx = st.w / 2 - ((x0 + x1) / 2) * s, ty = st.h / 2 - ((y0 + y1) / 2) * s;
    // the area touches the bottom of the photo: slide so the photo fills the view instead of leaving a dark band
    const pw = state.room.width * s, ph = state.room.height * s;
    if (pw >= st.w) tx = clamp(tx, st.w - pw, 0);
    if (ph >= st.h) ty = clamp(ty, st.h - ph, 0);
    state.view = { s, tx, ty, mode: "area" };
  }

  function toggleAreaFit() {
    if (state.view.mode === "area") fitView(); else focusArea();
    render();
  }

  function clampView() {
    const v = state.view, st = state.stage, m = 80;
    const W = state.room.width * v.s, H = state.room.height * v.s;
    v.tx = clamp(v.tx, Math.min(m, st.w / 2) - W, st.w - Math.min(m, st.w / 2));
    v.ty = clamp(v.ty, Math.min(m, st.h / 2) - H, st.h - Math.min(m, st.h / 2));
  }

  function zoomAt(cx, cy, k) {
    const v = state.view;
    const s1 = clamp(v.s * k, fitScale() * 0.5, MAX_VIEW_SCALE);
    const kk = s1 / v.s;
    v.tx = cx - (cx - v.tx) * kk;
    v.ty = cy - (cy - v.ty) * kk;
    v.s = s1;
    v.mode = "free";
    clampView();
    render();
  }

  function stageXY(e) {
    const r = els.stage.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  function floorAt(x, y) {
    const v = state.view;
    const [u, w2, w] = G.apply3(state.room.HfInv, (x - v.tx) / v.s, (y - v.ty) / v.s);
    return w > 0 ? [u, w2] : null;
  }

  function hitCarpet(x, y) {
    const place = drawablePlacement();
    if (!place) return null;
    const f = floorAt(x, y);
    if (!f) return null;
    const tol = 2;
    const inside = f[0] >= place.o - tol && f[0] <= place.o + place.along + tol &&
      f[1] >= place.g - tol && f[1] <= place.g + place.across + tol;
    return inside ? { place, f } : null;
  }

  /** Moves the carpet with the pointer, in both directions, snapping to the cyan line and to the center. */
  function moveCarpetTo(drag, x, y) {
    const f = floorAt(x, y);
    if (!f || !state.active) return;
    const rec = state.active.rec, place = placementOf(rec);
    if (!place.valid) return;
    const snap = CONFIG.snapCm;
    if (place.oMax > place.oMin) {
      const o = clamp(drag.o0 + f[0] - drag.f0[0], place.oMin, place.oMax);
      rec.offsetCm = Math.abs(o - (place.oMin + place.oMax) / 2) < snap ? null : Math.round(o * 2) / 2;
    }
    if (place.maxG > 0) {
      const g = clamp(drag.g0 + f[1] - drag.f0[1], 0, place.maxG);
      rec.gapCm = g < snap ? 0 : Math.round(g * 2) / 2;
    }
    invalidate();
  }

  function bindStage() {
    const target = els.overlay;
    const pointers = new Map();
    let g = null, lastTap = null;
    const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

    function startPinch() {
      // a second finger means zoom: undo whatever the first finger had started moving
      if (g && g.mode === "carpet" && state.active) {
        state.active.rec.offsetCm = g.before.offsetCm;
        state.active.rec.gapCm = g.before.gapCm;
      }
      const [a, b] = [...pointers.values()];
      const m = mid(a, b), v = state.view;
      g = { mode: "pinch", d0: dist(a, b) || 1, s0: v.s, img: [(m[0] - v.tx) / v.s, (m[1] - v.ty) / v.s] };
      invalidate();
    }

    function handleTap(x, y) {
      const now = performance.now();
      if (lastTap && now - lastTap.t < 350 && Math.hypot(x - lastTap.x, y - lastTap.y) < 30) {
        lastTap = null;
        toggleAreaFit(); // double-tap / double-click: whole photo <-> carpet area
      } else {
        lastTap = { t: now, x, y };
      }
    }

    target.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 1) return;
      const [x, y] = stageXY(e);
      pointers.set(e.pointerId, [x, y]);
      try { target.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      e.preventDefault();
      if (pointers.size === 2) { startPinch(); return; }
      if (pointers.size > 2) return;
      const hit = e.button === 0 ? hitCarpet(x, y) : null;
      if (hit) {
        const rec = state.active.rec;
        g = { mode: "carpet", x0: x, y0: y, f0: hit.f, o0: hit.place.o, g0: hit.place.g,
          before: { offsetCm: rec.offsetCm, gapCm: rec.gapCm }, moved: false };
      } else {
        g = { mode: "pan", x0: x, y0: y, tx0: state.view.tx, ty0: state.view.ty, moved: false };
      }
      target.style.cursor = g.mode === "carpet" ? "grabbing" : "move";
    });

    target.addEventListener("pointermove", (e) => {
      const [x, y] = stageXY(e);
      if (!pointers.has(e.pointerId)) {
        if (e.pointerType === "mouse") target.style.cursor = hitCarpet(x, y) ? "grab" : "default";
        return;
      }
      pointers.set(e.pointerId, [x, y]);
      if (!g) return;
      const v = state.view;
      if (g.mode === "pinch") {
        if (pointers.size < 2) return;
        const [a, b] = [...pointers.values()];
        const m = mid(a, b);
        v.s = clamp((g.s0 * dist(a, b)) / g.d0, fitScale() * 0.5, MAX_VIEW_SCALE);
        v.tx = m[0] - g.img[0] * v.s;
        v.ty = m[1] - g.img[1] * v.s;
        v.mode = "free";
        clampView();
        invalidate();
        return;
      }
      if (!g.moved && Math.hypot(x - g.x0, y - g.y0) < 4) return;
      g.moved = true;
      if (g.mode === "carpet") {
        moveCarpetTo(g, x, y);
      } else {
        v.tx = g.tx0 + (x - g.x0);
        v.ty = g.ty0 + (y - g.y0);
        v.mode = "free";
        clampView();
        invalidate();
      }
    });

    const end = (e) => {
      if (!pointers.has(e.pointerId)) return;
      const [x, y] = stageXY(e);
      pointers.delete(e.pointerId);
      if (!g) return;
      if (g.mode === "pinch") {
        if (pointers.size === 1) {
          const [p] = [...pointers.values()];
          g = { mode: "pan", x0: p[0], y0: p[1], tx0: state.view.tx, ty0: state.view.ty, moved: true };
        } else if (!pointers.size) {
          g = null;
        }
        return;
      }
      if (pointers.size) return;
      const done = g;
      g = null;
      target.style.cursor = "default";
      if (done.mode === "carpet" && done.moved) scheduleSave();
      if (!done.moved && e.type === "pointerup") handleTap(x, y);
    };
    target.addEventListener("pointerup", end);
    target.addEventListener("pointercancel", end);

    els.stage.addEventListener("wheel", (e) => {
      e.preventDefault();
      const [x, y] = stageXY(e);
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
      zoomAt(x, y, Math.exp(-dy * 0.0015));
    }, { passive: false });

    els.btnFit.addEventListener("click", () => { fitView(); render(); });
    els.btnFocus.addEventListener("click", () => { focusArea(); render(); });
    els.btnLines.addEventListener("click", () => setLines(!linesOn()));
    els.btnRotateStage.addEventListener("click", rotate);
    els.btnExpand.addEventListener("click", () => setExpanded(!document.body.classList.contains("stage-full")));
    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && document.body.classList.contains("stage-full")) setExpanded(false);
    });

    const on = (e) => { e.preventDefault(); setCompare(true); }, off = () => setCompare(false);
    els.btnCompare.addEventListener("pointerdown", on);
    els.btnCompare.addEventListener("pointerup", off);
    els.btnCompare.addEventListener("pointerleave", off);
    els.btnCompare.addEventListener("pointercancel", off);
    els.btnCompare.addEventListener("contextmenu", (e) => e.preventDefault());
  }

  function setExpanded(on) {
    document.body.classList.toggle("stage-full", on);
    els.btnExpand.classList.toggle("active", on);
    els.btnExpand.title = on ? "Leave full screen (X or Esc)" : "Full screen (X)";
    // on phones, also hide the browser's own bars when the browser allows it
    if (isTouch() && document.fullscreenEnabled) {
      if (on && !document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
      if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
    }
  }

  // ---- carpet sources ------------------------------------------------------------------------------

  async function decodeToCanvas(blob) {
    if (!blob) throw new Error("image data missing");
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const max = Math.min(CONFIG.maxCarpetPx, state.maxTextureSize);
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.naturalWidth * k));
      c.height = Math.max(1, Math.round(img.naturalHeight * k));
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, c.width, c.height);
      c.downscaled = k < 1;
      c.wasTranslucent = !/jpe?g/i.test(blob.type || "") && flattenAlpha(c);
      return c;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /**
   * Makes the carpet image opaque. Some shop images are saved partly transparent, which made the floor show
   * through the carpet (the picker preview hid it, being drawn on a dark background). Semi-transparent pixels
   * keep their colour; fully transparent ones (a cut-out background) become light grey.
   * Returns true when the image had transparency in more than a few pixels.
   */
  function flattenAlpha(c) {
    const ctx = c.getContext("2d");
    const img = ctx.getImageData(0, 0, c.width, c.height), d = img.data;
    let partial = 0, changed = false;
    for (let i = 3; i < d.length; i += 4) {
      const a = d[i];
      if (a === 255) continue;
      changed = true;
      if (a === 0) { d[i - 3] = d[i - 2] = d[i - 1] = 235; } else partial++;
      d[i] = 255;
    }
    if (changed) ctx.putImageData(img, 0, 0);
    return partial > (d.length >> 2) * 0.01;
  }

  const canvasToBlob = (c, type, q) => new Promise((resolve) => c.toBlob(resolve, type, q));

  /** A synthetic carpet with a 10/50 cm grid, labels and arrows: handy to check perspective and orientation. */
  function makeGrid(L, W) {
    const ppc = Math.min(8, 2048 / Math.max(L, W));
    const w = Math.max(8, Math.round(L * ppc)), h = Math.max(8, Math.round(W * ppc));
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const x = c.getContext("2d");
    x.fillStyle = "#efe6d2";
    x.fillRect(0, 0, w, h);
    x.fillStyle = "#e0d2b2";
    for (let i = 0; i * 50 < L; i++) for (let j = 0; j * 50 < W; j++) if ((i + j) % 2) x.fillRect(i * 50 * ppc, j * 50 * ppc, 50 * ppc, 50 * ppc);
    const line = (x0, y0, x1, y1) => { x.beginPath(); x.moveTo(x0, y0); x.lineTo(x1, y1); x.stroke(); };
    x.strokeStyle = "rgba(90,75,50,0.5)";
    x.lineWidth = Math.max(1, 0.3 * ppc);
    for (let u = 10; u < L; u += 10) if (u % 50) line(u * ppc, 0, u * ppc, h);
    for (let v = 10; v < W; v += 10) if (v % 50) line(0, v * ppc, w, v * ppc);
    x.strokeStyle = "#3a2f22";
    x.lineWidth = Math.max(2, 0.8 * ppc);
    for (let u = 50; u < L; u += 50) line(u * ppc, 0, u * ppc, h);
    for (let v = 50; v < W; v += 50) line(0, v * ppc, w, v * ppc);
    x.strokeStyle = "#c0392b";
    x.lineWidth = 3 * ppc;
    x.strokeRect(1.5 * ppc, 1.5 * ppc, w - 3 * ppc, h - 3 * ppc);
    x.fillStyle = "#3a2f22";
    x.font = `700 ${5 * ppc}px system-ui, sans-serif`;
    x.textBaseline = "top";
    x.textAlign = "left";
    for (let u = 50; u < L; u += 50) x.fillText(String(u), u * ppc + ppc, 4 * ppc);
    for (let v = 50; v < W; v += 50) x.fillText(String(v), 4 * ppc, v * ppc + ppc);
    x.textAlign = "center";
    x.textBaseline = "middle";
    x.fillStyle = "#b45309";
    x.font = `800 ${8 * ppc}px system-ui, sans-serif`;
    x.fillText("LENGTH →", w / 2, 13 * ppc);
    x.save();
    x.translate(13 * ppc, h / 2);
    x.rotate(Math.PI / 2);
    x.fillStyle = "#0f766e";
    x.fillText("WIDTH →", 0, 0);
    x.restore();
    x.fillStyle = "rgba(58,47,34,0.8)";
    x.font = `800 ${Math.min(12 * ppc, w / 8)}px system-ui, sans-serif`;
    x.fillText(`${fmt(L)} × ${fmt(W)} cm`, w / 2, h / 2);
    x.beginPath();
    x.arc(9 * ppc, 9 * ppc, 4.5 * ppc, 0, Math.PI * 2);
    x.fillStyle = "#1d4ed8";
    x.fill();
    x.fillStyle = "#fff";
    x.font = `800 ${5 * ppc}px system-ui, sans-serif`;
    x.fillText("1", 9 * ppc, 9.3 * ppc);
    return c;
  }

  function setCarpetTexture(source) {
    if (state.renderer) state.renderer.setCarpet(source);
  }

  // ---- library -------------------------------------------------------------------------------------

  function newRecord(fields) {
    const now = Date.now();
    return {
      id: uid(), kind: "photo", name: "Carpet", lengthCm: 200, widthCm: 140,
      rotation: 0, offsetCm: null, gapCm: 0, points: UNIT_SQUARE.map((p) => p.slice()),
      thumb: "", sizeConfirmed: false, createdAt: now, updatedAt: now,
      ...fields,
    };
  }

  async function startLibrary() {
    const ok = await Library.init();
    els.storageNote.textContent = ok ? "saved in this browser" : "not saved: memory only";
    if (!ok) toast("This browser does not allow saving here: carpets are kept until you close the tab.", "warn", 9000);
    // an installed app (home screen) can ask not to have its carpets evicted when the phone runs low on space
    if (ok && media("(display-mode: standalone)") && navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }
    try {
      state.carpets = (await Library.list()).sort((a, b) => a.createdAt - b.createdAt);
    } catch (e) {
      console.error(e);
      state.carpets = [];
    }
    renderList();
    const last = lsGet(LS_ACTIVE);
    const target = state.carpets.find((r) => r.id === last) || state.carpets[state.carpets.length - 1];
    if (target) await activate(target.id);
    else showEditor(false);
  }

  async function startDemo(params) {
    const rec = newRecord({
      kind: "grid", name: "Test grid (demo)",
      lengthCm: num(params.get("L"), 200), widthCm: num(params.get("W"), 160), sizeConfirmed: true,
    });
    rec.rotation = (parseInt(params.get("rot"), 10) || 0) & 3;
    if (params.has("offset")) rec.offsetCm = num(params.get("offset"), null);
    if (params.has("gap")) rec.gapCm = num(params.get("gap"), 0);
    rec.transient = true;
    state.carpets = [rec];
    els.storageNote.textContent = "demo: not saved";
    renderList();
    await activate(rec.id);
  }

  function renderList() {
    els.list.textContent = "";
    for (const rec of state.carpets) {
      const li = document.createElement("li");
      li.className = "carpet" + (state.active && state.active.rec.id === rec.id ? " active" : "");
      li.tabIndex = 0;
      const img = document.createElement("img");
      img.alt = "";
      if (rec.thumb) img.src = rec.thumb;
      const meta = document.createElement("div");
      meta.className = "meta";
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = rec.name || "Carpet";
      const dims = document.createElement("div");
      dims.className = "dims";
      dims.textContent = `${fmt(rec.lengthCm || 0)} × ${fmt(rec.widthCm || 0)} cm` + (rec.kind === "grid" ? " · test grid" : "");
      meta.append(name, dims);
      const del = document.createElement("button");
      del.className = "icon del";
      del.title = "Delete this carpet";
      del.setAttribute("aria-label", `Delete ${rec.name || "this carpet"}`);
      del.textContent = "×";
      del.addEventListener("click", (e) => { e.stopPropagation(); deleteCarpet(rec.id); });
      li.append(img, meta, del);
      li.addEventListener("click", () => activate(rec.id));
      li.addEventListener("keydown", (e) => { if (e.key === "Enter") activate(rec.id); });
      els.list.appendChild(li);
    }
    els.libraryEmpty.hidden = state.carpets.length > 0;
  }

  /**
   * Adds carpet photos to the library, then opens the last one in the editor. Returns how many were added.
   * opts.throwOnError: report an unreadable image by throwing (the web-address dialog shows it) instead of a toast.
   */
  async function addFiles(fileList, nameOverride, opts = {}) {
    const files = [...fileList].filter((f) => f && (/^image\//.test(f.type) || /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(f.name || "")));
    if (!files.length) {
      if (opts.throwOnError) throw new Error("That isn't a picture.");
      toast("That doesn't look like an image file.", "warn");
      return 0;
    }
    let lastId = null, added = 0;
    for (const f of files) {
      let source;
      try {
        source = await decodeToCanvas(f);
      } catch (e) {
        if (opts.throwOnError) throw new Error("The picture could not be read. JPEG, PNG and WebP work.");
        toast(`Could not read ${f.name || "the image"}. Use JPEG, PNG or WebP.`, "error");
        continue;
      }
      if (source.wasTranslucent) {
        toast(`${nameOverride || f.name || "This image"} is partly transparent: it is shown fully opaque, like a real carpet.`, "info", 6500);
      }
      const aspect = source.width / source.height;
      const L = aspect >= 1 ? 200 : clamp(Math.round((200 * aspect) / 5) * 5, 20, 240);
      const W = aspect >= 1 ? clamp(Math.round(200 / aspect / 5) * 5, 20, 240) : 200;
      const named = nameOverride || baseName(f.name);
      const rec = newRecord({ kind: "photo", name: genericPhotoName(named) ? `Carpet ${state.carpets.length + 1}` : named, lengthCm: L, widthCm: W });
      // phone photos are big: keep the downscaled copy rather than the original (faster to reopen, less storage)
      let stored = f;
      if (source.downscaled || f.size > 6e6) {
        const type = /png|webp|gif/i.test(f.type) ? "image/png" : "image/jpeg";
        stored = (await canvasToBlob(source, type, 0.92)) || f;
      }
      try {
        await Library.putImage(rec.id, stored);
        await Library.put(rec);
      } catch (e) {
        console.error(e);
        toast("Could not save the carpet in the browser storage.", "error");
      }
      state.carpets.push(rec);
      pendingSources.set(rec.id, source);
      lastId = rec.id;
      added++;
    }
    renderList();
    if (lastId) {
      if (els.urlDialog.open) els.urlDialog.close();
      await activate(lastId);
      openEditor(); // a new photo always needs its corners and size
    }
    return added;
  }

  // ---- pictures from a web address ----------------------------------------------------------------------

  /** The first http(s) or data:image address in a piece of text (a pasted message may carry other words). */
  function findImageAddress(textIn) {
    const t = String(textIn || "").trim();
    if (/^data:image\//i.test(t)) return t;
    const m = t.match(/https?:\/\/[^\s"'<>]+/i);
    if (m) return m[0];
    if (/^\/\/[^\s]+$/.test(t)) return "https:" + t; // protocol-relative, as found in page sources
    if (/^[\w-]+(\.[\w-]+)+\/\S*$/.test(t)) return "https://" + t; // "shop.com/img/rug.jpg"
    return null;
  }

  /** A readable carpet name from the picture's address: "…/blue-berber-rug_1024x1024.jpg?v=3" → "Blue berber rug". */
  function nameFromUrl(url) {
    try {
      const u = new URL(url);
      let last = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
      last = last.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_-]?\d{2,5}x\d{0,5}$/i, "").replace(/[_+-]+/g, " ").trim();
      const useless = !last || last.length > 60 || !/[a-z]{3}/i.test(last) || /^[0-9a-f\s]{10,}$/i.test(last) || genericPhotoName(last);
      if (!useless) return last.charAt(0).toUpperCase() + last.slice(1);
      return `Carpet from ${u.hostname.replace(/^www\./, "")}`;
    } catch {
      return "";
    }
  }

  async function fetchWithTimeout(url, init, signal) {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ctl.abort(), CONFIG.urlTimeoutMs);
    try {
      return await fetch(url, { ...init, signal: ctl.signal });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  const PAGE_NOT_PICTURE = "That address is a web page, not a picture. Use the address of the picture itself " +
    "(right-click it → Copy image address; on a phone, long-press it → Copy, then Paste here).";

  /**
   * Downloads a picture. Browsers only let a page read another site's picture when that site allows it (CORS):
   * many shop image servers do, others don't, so those go through the image proxy.
   */
  async function fetchImage(url, signal) {
    const isImage = (b) => b && b.size > 0 && (/^image\//i.test(b.type) || !b.type || /octet-stream/i.test(b.type));
    // 1. directly
    try {
      const r = await fetchWithTimeout(url, { mode: "cors", credentials: "omit", referrerPolicy: "no-referrer" }, signal);
      if (r.ok) {
        const b = await r.blob();
        if (isImage(b)) return b;
        if (/html|xml|json|text/i.test(b.type)) throw new Error(PAGE_NOT_PICTURE);
      }
    } catch (e) {
      if (e.message === PAGE_NOT_PICTURE || (signal && signal.aborted)) throw e;
      // blocked (CORS), mixed content, unreachable...: try the proxy
    }
    if (/^data:/i.test(url)) throw new Error("That pasted picture could not be read.");
    if (!CONFIG.imageProxy) throw new Error("This website doesn't let other sites use its pictures. Save the picture, then use Choose photo….");
    // 2. through the image proxy
    let r;
    try {
      r = await fetchWithTimeout(CONFIG.imageProxy.replace("{url}", encodeURIComponent(url)), { credentials: "omit", referrerPolicy: "no-referrer" }, signal);
    } catch (e) {
      if (signal && signal.aborted) throw e;
      throw new Error(navigator.onLine === false ? "No internet connection." : "The picture could not be downloaded. Check the address and the connection.");
    }
    if (r.ok) {
      const b = await r.blob();
      if (isImage(b)) return b;
    }
    let detail = "";
    try { detail = String((await r.json()).message || ""); } catch { /* not JSON */ }
    if (/unsupported image|valid image/i.test(detail)) throw new Error(PAGE_NOT_PICTURE);
    if (/unresolvable|dns/i.test(detail)) throw new Error("That website could not be found: check the address.");
    if (/error: (404|410)\b/.test(detail) || (!detail && (r.status === 404 || r.status === 410))) {
      throw new Error("Nothing found at that address (it may have changed): copy it again.");
    }
    if (/error: (401|403)\b/.test(detail)) {
      throw new Error("That website refuses to share the picture. Save it on the device, then use Choose photo….");
    }
    throw new Error(`The picture could not be downloaded (${detail || `error ${r.status}`}).`);
  }

  let urlJob = null; // AbortController of the download in progress

  function setUrlStatus(msg, kind = "") {
    els.urlStatus.textContent = msg;
    els.urlStatus.className = `hint${kind ? " " + kind : ""}`;
  }

  function setUrlBusy(busy) {
    for (const b of [els.btnUrlLoad, els.btnUrlPaste]) b.disabled = busy;
    els.inUrl.readOnly = busy;
  }

  /** Opens the web-address dialog; with an address, starts loading it right away. */
  function openUrlDialog(address) {
    if (state.editorOpen) closeEditor();
    if (!els.urlDialog.open) els.urlDialog.showModal();
    setUrlStatus("");
    setUrlBusy(false);
    if (address != null) {
      els.inUrl.value = address;
      addFromUrl(address);
    } else if (!isTouch()) {
      els.inUrl.focus();
      els.inUrl.select();
    }
  }

  async function addFromUrl(raw) {
    const url = findImageAddress(raw);
    if (!url) {
      setUrlStatus("Enter the full address of the picture, starting with https://", "error");
      return false;
    }
    if (urlJob) urlJob.abort();
    const job = (urlJob = new AbortController());
    setUrlBusy(true);
    setUrlStatus("Downloading the picture…", "busy");
    try {
      const blob = await fetchImage(url, job.signal);
      if (job.signal.aborted) return false;
      const isData = /^data:/i.test(url);
      const name = isData ? nextPastedName() : nameFromUrl(url);
      const type = /^image\//i.test(blob.type) ? blob.type : "image/jpeg";
      const file = new File([blob], `${name || "carpet"}.${(type.split("/")[1] || "jpg").replace("jpeg", "jpg")}`, { type });
      setUrlStatus("Opening it…", "busy");
      return (await addFiles([file], name, { throwOnError: true })) > 0;
    } catch (e) {
      if (!job.signal.aborted) setUrlStatus(e && e.message ? e.message : "The picture could not be downloaded.", "error");
      return false;
    } finally {
      if (urlJob === job) { urlJob = null; setUrlBusy(false); }
    }
  }

  /** What the clipboard holds: { blob, type } for a picture, { text } otherwise, null when it can't be read. */
  async function readClipboard() {
    const clip = navigator.clipboard;
    if (clip && clip.read) {
      try {
        const items = await clip.read();
        for (const it of items) {
          const type = it.types.find((t) => /^image\//i.test(t));
          if (type) return { blob: await it.getType(type), type };
        }
        for (const it of items) {
          const type = it.types.find((t) => t === "text/uri-list" || t === "text/plain");
          if (type) return { text: await (await it.getType(type)).text() };
        }
        return { text: "" };
      } catch { /* refused or not supported: try plain text */ }
    }
    if (clip && clip.readText) {
      try { return { text: await clip.readText() }; } catch { /* refused */ }
    }
    return null;
  }

  /** Paste button: a copied picture is used as is; a copied address is downloaded. */
  async function pasteIntoUrlDialog() {
    setUrlStatus("");
    const got = await readClipboard();
    if (!got) {
      setUrlStatus("The clipboard can't be read here: paste into the field instead (long-press it, then Paste).", "error");
      return;
    }
    if (got.blob) {
      const name = nextPastedName();
      setUrlBusy(true);
      setUrlStatus("Opening the pasted picture…", "busy");
      try {
        await addFiles([new File([got.blob], `${name}.png`, { type: got.type })], name, { throwOnError: true });
      } catch (e) {
        setUrlStatus(e.message, "error");
      } finally {
        setUrlBusy(false);
      }
      return;
    }
    const url = findImageAddress(got.text);
    if (!url) {
      setUrlStatus("The clipboard has no picture and no web address.", "error");
      return;
    }
    els.inUrl.value = url;
    await addFromUrl(url);
  }

  const nextPastedName = () => `Pasted carpet ${state.carpets.filter((r) => /^Pasted carpet/.test(r.name)).length + 1}`;

  function bindUrlDialog() {
    els.btnUrl.addEventListener("click", () => openUrlDialog());
    els.btnUrlPaste.hidden = !(navigator.clipboard && (navigator.clipboard.read || navigator.clipboard.readText));
    els.btnUrlPaste.addEventListener("click", pasteIntoUrlDialog);
    els.btnUrlCancel.addEventListener("click", () => els.urlDialog.close());
    els.urlForm.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!urlJob) addFromUrl(els.inUrl.value);
    });
    els.inUrl.addEventListener("input", () => { if (!urlJob) setUrlStatus(""); });
    els.urlDialog.addEventListener("close", () => {
      if (urlJob) { urlJob.abort(); urlJob = null; }
      setUrlBusy(false);
    });
    // a click on the backdrop closes it
    els.urlDialog.addEventListener("click", (e) => { if (e.target === els.urlDialog) els.urlDialog.close(); });
  }

  async function addGrid() {
    const rec = newRecord({ kind: "grid", name: "Test grid", lengthCm: 200, widthCm: 140, sizeConfirmed: true });
    await Library.put(rec).catch((e) => console.error(e));
    state.carpets.push(rec);
    renderList();
    await activate(rec.id);
  }

  async function activate(id) {
    if (state.active && state.active.rec.id === id) return;
    const token = ++activationToken;
    const rec = state.carpets.find((r) => r.id === id);
    if (!rec) return;
    if (saveTarget) flushSave(); // the thumbnail must be taken before the picker switches image
    let source = pendingSources.get(id);
    pendingSources.delete(id);
    try {
      if (!source) source = rec.kind === "grid" ? makeGrid(rec.lengthCm, rec.widthCm) : await decodeToCanvas(await Library.getImage(id));
    } catch (e) {
      console.error(e);
      toast(`Could not open "${rec.name}": ${e.message}`, "error");
      return;
    }
    if (token !== activationToken) return;
    if (rec.gapCm == null) rec.gapCm = 0; // carpets saved before the gap existed
    state.active = { rec, source, pointsOk: true };
    setCarpetTexture(source);
    state.picker.setImage(source, rec.points);
    state.picker.setSize(rec.lengthCm, rec.widthCm);
    state.active.pointsOk = state.picker.isConvex();
    fillEditor(rec);
    showEditor(true);
    renderList();
    if (!rec.transient) lsSet(LS_ACTIVE, id);
    invalidate();
    if (!rec.thumb) {
      if (rec.transient) { rec.thumb = state.picker.thumbnail(); renderList(); }
      else scheduleSave(50);
    }
  }

  async function deleteCarpet(id) {
    const rec = state.carpets.find((r) => r.id === id);
    if (!rec || !confirm(`Delete "${rec.name}" from the library?`)) return;
    if (saveTarget && saveTarget.rec.id === id) { clearTimeout(saveTimer); saveTarget = null; }
    try { await Library.remove(id); } catch (e) { console.error(e); }
    state.carpets = state.carpets.filter((r) => r.id !== id);
    if (state.active && state.active.rec.id === id) {
      closeEditor();
      state.active = null;
      state.picker.clear();
      showEditor(false);
      const next = state.carpets[state.carpets.length - 1];
      if (next) await activate(next.id);
    }
    renderList();
    invalidate();
  }

  let saveTimer = null, saveTarget = null;
  function scheduleSave(delay = 400) {
    const act = state.active;
    if (!act || act.rec.transient) return;
    if (saveTarget && saveTarget !== act) flushSave();
    saveTarget = act;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, delay);
  }

  async function flushSave() {
    clearTimeout(saveTimer);
    const act = saveTarget;
    saveTarget = null;
    if (!act) return;
    if (state.active === act) act.rec.thumb = state.picker.thumbnail();
    act.rec.updatedAt = Date.now();
    try { await Library.put(act.rec); } catch (e) { console.error(e); toast("Saving failed.", "error"); }
    renderList();
  }

  // ---- editor (sidebar panel, or the large dialog) ---------------------------------------------------

  function showEditor(on) {
    els.panelEditor.hidden = !on;
    els.panelPlacement.hidden = !on;
    if (on) state.picker.redraw();
  }

  function openEditor() {
    if (!state.active || state.editorOpen) return;
    state.editorOpen = true;
    els.editorSlot.appendChild(els.editorBody);
    els.editorModal.hidden = false;
    document.body.classList.add("modal-open");
    state.picker.redraw();
    els.picker.focus({ preventScroll: true });
  }

  function closeEditor() {
    if (!state.editorOpen) return;
    state.editorOpen = false;
    els.panelEditor.appendChild(els.editorBody);
    els.editorModal.hidden = true;
    document.body.classList.remove("modal-open");
    if (document.activeElement && els.editorBody.contains(document.activeElement)) document.activeElement.blur();
    state.picker.resetZoom();
    state.picker.redraw();
    if (saveTarget) flushSave();
    if (media("(max-width: 760px), (orientation: portrait) and (max-width: 1100px)")) window.scrollTo({ top: 0 });
    invalidate();
  }

  function fillEditor(rec) {
    els.name.value = rec.name || "";
    els.length.value = Number.isFinite(rec.lengthCm) ? rec.lengthCm : "";
    els.width.value = Number.isFinite(rec.widthCm) ? rec.widthCm : "";
    els.btnResetCorners.disabled = rec.kind === "grid";
  }

  function updateEditorStatus() {
    const act = state.active;
    if (!act) return;
    const rec = act.rec, place = placementOf(rec), room = state.room;
    els.sizeError.textContent = place.error || "";
    els.sizeHint.hidden = !!rec.sizeConfirmed || !!place.error;
    els.pickerWarning.textContent = act.pointsOk ? "" : "The handles must form a convex 4-sided shape: check their order.";
    els.orientation.textContent = place.k % 2 === 0 ? "Length runs along the cyan line" : "Width runs along the cyan line";
    els.editorSubtitle.textContent = `${rec.name || "Carpet"} · ${place.valid ? `${fmt(place.L)} × ${fmt(place.W)} cm` : "size missing"}`;

    const slides = place.oMax > place.oMin;
    els.offset.min = String(place.oMin);
    els.offset.max = String(place.oMax);
    els.offset.value = String(place.o);
    els.offset.disabled = !place.valid || !slides;
    els.btnCenter.disabled = !place.valid || !slides || rec.offsetCm == null;
    els.gap.max = String(place.maxG);
    els.gap.value = String(place.g);
    els.gap.disabled = !place.valid || place.maxG <= 0;
    els.btnToLine.disabled = !place.valid || place.g <= 0;
    updateSizeNote(place);
    if (!place.valid) {
      els.offsetValue.textContent = "";
      els.gapValue.textContent = "";
      els.gaps.textContent = "";
      return;
    }
    const centered = rec.offsetCm == null ? " (centered)" : "";
    const before = -place.o, after = place.o + place.along - place.A; // overhang past each end of the line
    els.offsetValue.textContent = !slides
      ? "fills the whole line"
      : place.overAlong > 0
        ? (before > 0 ? `${fmt(before)} cm past the ${room.u0Label}` : `flush with the ${room.u0Label}`) + centered
        : `${fmt(place.o)} cm from the ${room.u0Label}` + centered;
    els.gapValue.textContent = place.g > 0 ? `${fmt(place.g)} cm` : place.maxG > 0 ? "0 cm (against it)" : "against it";
    const alongText = !slides
      ? "It fills the whole length of the line."
      : place.overAlong > 0
        ? `Longer than the line: it goes ${fmt(before)} cm past the ${room.u0Label} and ${fmt(after)} cm past the ${room.uMaxLabel}.`
        : `Gaps: ${fmt(place.o)} cm on the ${room.u0Label}, ${fmt(-after)} cm on the ${room.uMaxLabel}.`;
    const acrossText = place.overAcross > 0
      ? `Against the cyan line, ${fmt(place.overAcross)} cm deeper than the area.`
      : (place.g > 0 ? `${fmt(place.g)} cm from the cyan line, ` : "Against the cyan line, ") +
        `${fmt(place.B - place.g - place.across)} cm of depth left free.`;
    els.gaps.textContent = `${alongText} ${acrossText}`;
  }

  /** Bigger than the area: say how much of the carpet lands on floor the masks don't cover (that part is not drawn). */
  let sizeNoteKey = "";
  function updateSizeNote(place) {
    const over = place.valid && (place.overAlong > 0 || place.overAcross > 0);
    const key = over ? place.R.join(",") : "";
    if (key === sizeNoteKey) return;
    sizeNoteKey = key;
    if (!over) { els.sizeNote.hidden = true; return; }
    const cov = coverageOf(place);
    const unpainted = Math.round(cov.unpainted * 100), outside = Math.round(cov.outside * 100);
    let text = `Larger than the ${fmt(place.A)} × ${fmt(place.B)} cm area.`;
    if (outside >= 1) text += ` About ${outside}% of it is beyond the edge of the photo.`;
    if (unpainted >= 1) {
      text += ` About ${unpainted}% lands on floor that isn't painted in the masks, so that part isn't drawn` +
        ` (dashed outline). To see it, paint more floor in visible_area.png / hidden_area.png and rebuild (see README).`;
    } else if (outside < 1) {
      text += " All of it lands on floor painted in the masks, so it is drawn in full.";
    }
    els.sizeNote.textContent = text;
    els.sizeNote.hidden = false;
  }

  let gridTimer = null;
  function onSizeChanged() {
    const act = state.active;
    if (!act) return;
    act.rec.sizeConfirmed = true;
    state.picker.setSize(act.rec.lengthCm, act.rec.widthCm);
    if (act.rec.kind === "grid") {
      clearTimeout(gridTimer);
      gridTimer = setTimeout(() => {
        const { lengthCm: L, widthCm: W } = act.rec;
        if (state.active !== act || !(L > 0 && W > 0)) return;
        act.source = makeGrid(L, W);
        setCarpetTexture(act.source);
        state.picker.setImage(act.source, act.rec.points);
        invalidate();
      }, 150);
    }
    renderList();
    invalidate();
    scheduleSave();
  }

  function onPickerChange(final) {
    const act = state.active;
    if (!act) return;
    act.rec.points = state.picker.getPoints();
    act.pointsOk = state.picker.isConvex();
    invalidate();
    if (final) scheduleSave();
  }

  function rotate() {
    const act = state.active;
    if (!act) return;
    act.rec.rotation = ((act.rec.rotation || 0) + 1) & 3;
    invalidate();
    scheduleSave();
  }

  /** Arrow keys: move the carpet 'step' cm in the on-screen direction (dx, dy), along or away from the line. */
  function nudgeDir(dx, dy, step) {
    const act = state.active;
    if (!act) return;
    const place = placementOf(act.rec);
    if (!place.valid) return;
    const P = (u, v) => G.apply3(state.room.Hf, u, v);
    const uc = place.o + place.along / 2, vc = place.g + place.across / 2;
    const c = P(uc, vc), pu = P(uc + 1, vc), pv = P(uc, vc + 1);
    const nrm = (x, y) => { const l = Math.hypot(x, y) || 1; return [x / l, y / l]; };
    const du = nrm(pu[0] - c[0], pu[1] - c[1]), dv = nrm(pv[0] - c[0], pv[1] - c[1]);
    const a = dx * du[0] + dy * du[1], b = dx * dv[0] + dy * dv[1];
    if (Math.abs(a) >= Math.abs(b)) {
      if (place.oMax <= place.oMin) return;
      act.rec.offsetCm = clamp(place.o + Math.sign(a) * step, place.oMin, place.oMax);
    } else {
      if (place.maxG <= 0) return;
      act.rec.gapCm = clamp(place.g + Math.sign(b) * step, 0, place.maxG);
    }
    invalidate();
    scheduleSave();
  }

  function bindEditor() {
    els.name.addEventListener("input", () => {
      if (!state.active) return;
      state.active.rec.name = els.name.value;
      renderList();
      scheduleSave();
    });
    const sizeInput = (field, input) => input.addEventListener("input", () => {
      if (!state.active) return;
      state.active.rec[field] = parseFloat(input.value);
      onSizeChanged();
    });
    sizeInput("lengthCm", els.length);
    sizeInput("widthCm", els.width);
    els.length.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); els.width.focus(); } });
    els.width.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); els.width.blur(); } });
    els.btnSwap.addEventListener("click", () => {
      const rec = state.active && state.active.rec;
      if (!rec) return;
      [rec.lengthCm, rec.widthCm] = [rec.widthCm, rec.lengthCm];
      fillEditor(rec);
      onSizeChanged();
    });
    els.btnResetCorners.addEventListener("click", () => state.picker.reset());
    els.btnEditorOpen.addEventListener("click", openEditor);
    // On touch screens the small picker in the sidebar is only a preview: the page must stay scrollable
    // over it (see the CSS), and a tap opens the large editor.
    els.picker.parentElement.addEventListener("pointerdown", (e) => {
      if (!state.editorOpen && e.pointerType === "touch" && e.target === els.picker) e.stopPropagation();
    }, true);
    els.picker.addEventListener("click", () => { if (!state.editorOpen && isTouch()) openEditor(); });
    els.btnEditorDone.addEventListener("click", closeEditor);
    els.editorModal.addEventListener("pointerdown", (e) => { if (e.target === els.editorModal) closeEditor(); });

    els.btnRotate.addEventListener("click", rotate);
    els.offset.addEventListener("input", () => {
      if (!state.active) return;
      state.active.rec.offsetCm = parseFloat(els.offset.value);
      invalidate();
      scheduleSave();
    });
    els.gap.addEventListener("input", () => {
      if (!state.active) return;
      state.active.rec.gapCm = parseFloat(els.gap.value);
      invalidate();
      scheduleSave();
    });
    els.btnCenter.addEventListener("click", () => {
      if (!state.active) return;
      state.active.rec.offsetCm = null;
      invalidate();
      scheduleSave();
    });
    els.btnToLine.addEventListener("click", () => {
      if (!state.active) return;
      state.active.rec.gapCm = 0;
      invalidate();
      scheduleSave();
    });
  }

  function bindViewControls() {
    const s = state.settings;
    const sliders = [
      ["light", els.light, els.lightValue, (v) => `${Math.round(v * 100)}%`],
      ["exposure", els.exposure, els.exposureValue, (v) => `×${v.toFixed(2)}`],
      ["shadow", els.shadow, els.shadowValue, (v) => `${Math.round(v * 100)}%`],
    ];
    for (const [key, input, out, f] of sliders) {
      input.value = String(s[key]);
      out.textContent = f(s[key]);
      input.addEventListener("input", () => {
        s[key] = parseFloat(input.value);
        out.textContent = f(s[key]);
        saveSettings();
        invalidate();
      });
    }
    const toggles = [["showArea", els.showArea], ["showOutline", els.showOutline], ["xray", els.xray]];
    for (const [key, input] of toggles) {
      input.checked = !!s[key];
      input.addEventListener("change", () => { s[key] = input.checked; saveSettings(); invalidate(); });
    }
    els.btnResetView.addEventListener("click", () => {
      Object.assign(s, { light: CONFIG.defaults.light, exposure: CONFIG.defaults.exposure, shadow: CONFIG.defaults.shadow });
      for (const [key, input, out, f] of sliders) { input.value = String(s[key]); out.textContent = f(s[key]); }
      saveSettings();
      invalidate();
    });

    els.btnDownload.addEventListener("click", downloadImage);
    els.btnShare.hidden = !canShareFiles();
    els.btnShare.addEventListener("click", shareImage);
  }

  // ---- export ----------------------------------------------------------------------------------------

  function exportCanvas() {
    const place = drawablePlacement();
    const out = state.renderer.renderFullRes({ ...renderParams(place), compare: false });
    Overlay.draw(out.getContext("2d"), {
      room: state.room, s: out.scale || 1, tx: 0, ty: 0, unit: Math.max(1, state.room.width / 1600),
      place, showArea: state.settings.showArea, showOutline: state.settings.showOutline,
    });
    return out;
  }

  const exportName = () =>
    `${(state.active && state.active.rec.name ? state.active.rec.name : "living room").replace(/[\\/:*?"<>|]+/g, "_")} - simulation.jpg`;

  function downloadImage() {
    if (!state.renderer) return;
    exportCanvas().toBlob((blob) => {
      if (!blob) { toast("Export failed.", "error"); return; }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = exportName();
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }, "image/jpeg", 0.92);
  }

  function canShareFiles() {
    try {
      return !!(navigator.share && navigator.canShare &&
        navigator.canShare({ files: [new File([new Blob(["x"])], "x.jpg", { type: "image/jpeg" })] }));
    } catch { return false; }
  }

  function dataUrlToBlob(url) {
    const comma = url.indexOf(",");
    const mime = /data:([^;,]+)/.exec(url.slice(0, comma))[1];
    const bin = atob(url.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function shareImage() {
    if (!state.renderer) return;
    // encoded synchronously: browsers only allow sharing right after the tap
    const blob = dataUrlToBlob(exportCanvas().toDataURL("image/jpeg", 0.9));
    const file = new File([blob], exportName(), { type: "image/jpeg" });
    const title = state.active ? `${state.active.rec.name} in the living room` : "Living room";
    navigator.share({ files: [file], title }).catch((e) => {
      if (e && e.name !== "AbortError") toast(`Sharing failed: ${e.message}`, "error");
    });
  }

  // ---- adding photos -----------------------------------------------------------------------------------

  function bindLibrary() {
    els.btnAdd.addEventListener("click", () => els.fileInput.click());
    els.btnCamera.addEventListener("click", () => els.cameraInput.click());
    for (const input of [els.fileInput, els.cameraInput]) {
      input.addEventListener("change", () => {
        const files = input.files;
        if (files && files.length) addFiles(files);
        input.value = "";
      });
    }
    els.btnGrid.addEventListener("click", addGrid);
    bindUrlDialog();

    // drop an image file, or a picture dragged from another browser tab (that comes as its address)
    const droppable = (e) => !!e.dataTransfer && [...e.dataTransfer.types].some((t) => t === "Files" || t === "text/uri-list");
    let depth = 0;
    window.addEventListener("dragenter", (e) => { if (droppable(e)) { depth++; els.dropHint.hidden = false; } });
    window.addEventListener("dragleave", (e) => { if (droppable(e) && --depth <= 0) { depth = 0; els.dropHint.hidden = true; } });
    window.addEventListener("dragover", (e) => { if (droppable(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } });
    window.addEventListener("drop", (e) => {
      if (!droppable(e)) return;
      e.preventDefault();
      depth = 0;
      els.dropHint.hidden = true;
      const dt = e.dataTransfer;
      if (dt.files && dt.files.length) { addFiles(dt.files); return; }
      const html = dt.getData("text/html") || "";
      const src = (html.match(/<img[^>]+src\s*=\s*["']([^"']+)["']/i) || [])[1];
      const url = findImageAddress(src || (dt.getData("text/uri-list") || "").split(/\r?\n/).find((l) => l && l[0] !== "#"));
      if (url) openUrlDialog(url);
    });

    // paste an image (screenshot, "Copy image"), or the address of one
    window.addEventListener("paste", (e) => {
      const t = e.target;
      const cd = e.clipboardData;
      const items = [...((cd && cd.items) || [])].filter((i) => i.kind === "file" && /^image\//.test(i.type));
      const inField = t && (t.tagName === "TEXTAREA" || (t.tagName === "INPUT" && t.type !== "file"));
      if (items.length) {
        if (inField && t !== els.inUrl) return; // e.g. the carpet name: let the field have it
        e.preventDefault();
        addFiles(items.map((i) => i.getAsFile()).filter(Boolean), nextPastedName());
        return;
      }
      if (inField) return;
      const raw = (cd && cd.getData("text/plain")) || "";
      const url = /https?:\/\/|^\s*data:image\//i.test(raw) ? findImageAddress(raw) : null;
      if (url && !state.editorOpen) {
        e.preventDefault();
        openUrlDialog(url);
      }
    });
  }

  function bindKeyboard() {
    window.addEventListener("keydown", (e) => {
      if (els.urlDialog.open) return; // the dialog handles its own keys (Esc closes it)
      if (e.key === "Escape") {
        if (state.editorOpen) { e.preventDefault(); closeEditor(); return; }
        if (document.body.classList.contains("stage-full")) { e.preventDefault(); setExpanded(false); return; }
      }
      if (state.editorOpen) return;
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code === "Space") {
        e.preventDefault();
        if (t && t.tagName === "BUTTON") t.blur();
        if (!e.repeat) setCompare(true);
        return;
      }
      const step = e.shiftKey ? 10 : 1;
      switch (e.key) {
        case "r": case "R": rotate(); break;
        case "ArrowLeft": nudgeDir(-1, 0, step); break;
        case "ArrowRight": nudgeDir(1, 0, step); break;
        case "ArrowUp": nudgeDir(0, -1, step); break;
        case "ArrowDown": nudgeDir(0, 1, step); break;
        case "f": case "F": fitView(); render(); break;
        case "a": case "A": focusArea(); render(); break;
        case "g": case "G": setLines(!linesOn()); break;
        case "x": case "X": setExpanded(!document.body.classList.contains("stage-full")); break;
        default: return;
      }
      e.preventDefault();
    });
    window.addEventListener("keyup", (e) => { if (e.code === "Space") setCompare(false); });
    window.addEventListener("blur", () => setCompare(false));
    window.addEventListener("pagehide", () => { if (saveTarget) flushSave(); });
    document.addEventListener("visibilitychange", () => { if (document.hidden && saveTarget) flushSave(); });
  }

  // ---- self-test ---------------------------------------------------------------------------------------

  function runSelftest() {
    const lines = [];
    const check = (name, ok, detail) => lines.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  [" + detail + "]" : ""}`);
    const d2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const room = state.room;
    const [A, B] = room.areaCm;
    const sq = [[0, 0], [A, 0], [A, B], [0, B]];
    const span = (pl) => {
      const us = UNIT_SQUARE.map((p) => G.apply3(pl.R, p[0], p[1]));
      return {
        u: [Math.min(...us.map((p) => p[0])), Math.max(...us.map((p) => p[0]))],
        v: [Math.min(...us.map((p) => p[1])), Math.max(...us.map((p) => p[1]))],
      };
    };
    try {
      const H = G.homography(sq, CONFIG.expectedCorners);
      const e1 = Math.max(...sq.map((p, i) => d2(G.apply3(H, p[0], p[1]), CONFIG.expectedCorners[i])));
      check("homography maps the 4 corners exactly", e1 < 1e-6, `max error ${e1.toExponential(2)} px`);
      const Hi = G.inv3(H);
      let e2 = 0;
      for (let i = 0; i < 200; i++) {
        const u = Math.random() * A, v = Math.random() * B;
        const p = G.apply3(H, u, v), q = G.apply3(Hi, p[0], p[1]);
        e2 = Math.max(e2, d2(q, [u, v]));
      }
      check("inverse homography round-trips", e2 < 1e-6, `max error ${e2.toExponential(2)} cm`);

      const e3 = Math.max(...room.corners.map((c, i) => d2(c, CONFIG.expectedCorners[i])));
      check("detected area corners within 3 px of the hand-measured ones", e3 < 3,
        `max ${e3.toFixed(2)} px; detected ${room.corners.map((c) => `(${c[0].toFixed(1)}, ${c[1].toFixed(1)})`).join(" ")}`);

      const cw = room.constraintSeg.map((p) => G.apply3(room.HfInv, p[0], p[1])).sort((a, b) => a[0] - b[0]);
      check("cyan line starts at floor (0, 0)", d2(cw[0], [0, 0]) < 3, `(${cw[0][0].toFixed(2)}, ${cw[0][1].toFixed(2)}) cm`);
      check(`cyan line ends at floor (${A}, 0)`, d2(cw[1], [A, 0]) < 3, `(${cw[1][0].toFixed(2)}, ${cw[1][1].toFixed(2)}) cm`);
      check("far end of the line is the window side", room.u0Label === CONFIG.endLabels.far, room.u0Label);

      const pl0 = placementOf({ lengthCm: 200, widthCm: 160, rotation: 0, offsetCm: null });
      const a0 = G.apply3(pl0.R, 0, 0), b0 = G.apply3(pl0.R, 1, 1);
      check("200×160 centered spans u 20..220, v 0..160", d2(a0, [20, 0]) < 1e-9 && d2(b0, [220, 160]) < 1e-9,
        `(${a0[0]}, ${a0[1]}) → (${b0[0]}, ${b0[1]})`);
      const s1 = span(placementOf({ lengthCm: 200, widthCm: 160, rotation: 1, offsetCm: null }));
      check("rotated 90°: spans u 40..200, v 0..200", s1.u[0] === 40 && s1.u[1] === 200 && s1.v[0] === 0 && s1.v[1] === 200,
        `u ${s1.u.join("..")}, v ${s1.v.join("..")}`);
      let gapOk = true;
      const gapDetail = [];
      for (let k = 0; k < 4; k++) {
        const s = span(placementOf({ lengthCm: 200, widthCm: 160, rotation: k, offsetCm: 0, gapCm: 30 }));
        const across = k % 2 ? 200 : 160;
        gapOk = gapOk && s.v[0] === 30 && s.v[1] === 30 + across && s.u[0] === 0;
        gapDetail.push(`k${k}: v ${s.v.join("..")}`);
      }
      check("30 cm away from the cyan line, every rotation", gapOk, gapDetail.join(", "));
      const sg = span(placementOf({ lengthCm: 200, widthCm: 160, rotation: 0, offsetCm: null, gapCm: 500 }));
      check("gap is limited to the area", sg.v[0] === 80 && sg.v[1] === 240, `v ${sg.v.join("..")}`);
      const sb = span(placementOf({ lengthCm: 300, widthCm: 200, rotation: 0, offsetCm: null }));
      check("300×200 centered overhangs both ends: u -30..270, v 0..200",
        sb.u[0] === -30 && sb.u[1] === 270 && sb.v[0] === 0 && sb.v[1] === 200, `u ${sb.u.join("..")}, v ${sb.v.join("..")}`);
      const sd = span(placementOf({ lengthCm: 200, widthCm: 300, rotation: 0, offsetCm: null, gapCm: 50 }));
      check("deeper than the area: stays against the line", sd.v[0] === 0 && sd.v[1] === 300 && sd.u[0] === 20,
        `u ${sd.u.join("..")}, v ${sd.v.join("..")}`);
      const huge = placementOf({ lengthCm: 700, widthCm: 100, rotation: 0, offsetCm: null });
      check(`sides over ${CONFIG.maxCarpetCm} cm are rejected`, !huge.valid, huge.error || "");

      const c = G.apply3(room.Hf, A / 2, B / 2), cu = G.apply3(room.Hf, A / 2 + 1, B / 2), cv = G.apply3(room.Hf, A / 2, B / 2 + 1);
      const cross = (cu[0] - c[0]) * (cv[1] - c[1]) - (cu[1] - c[1]) * (cv[0] - c[0]);
      check("floor frame is not mirrored", cross > 0, `cross ${cross.toFixed(3)}`);

      const sh = room.shade;
      check("lighting map is plausible", sh.samples > 1000 && sh.p05 > 0.1 && sh.p95 < 2,
        `${sh.w}×${sh.h}, floor p05 ${sh.p05.toFixed(2)}, p95 ${sh.p95.toFixed(2)}`);
      check("window reflections barely brighten the carpet", sh.maxOut < 1.25,
        `carpet light factor ${sh.minOut.toFixed(2)}..${sh.maxOut.toFixed(2)}`);
      lines.push(`info  anisotropy ${state.renderer.info.anisotropy}, max texture ${state.renderer.info.maxTextureSize}, ` +
        `hull ${room.diagnostics.hullSize} pts, area ${room.diagnostics.areaPixels} px, cyan ${room.diagnostics.cyanPixels} px`);
    } catch (e) {
      lines.push(`FAIL  exception: ${e && e.stack ? e.stack : e}`);
    }
    els.selftest.hidden = false;
    els.selftest.textContent = lines.join("\n");
    console.log(lines.join("\n"));
  }

  // ---- boot --------------------------------------------------------------------------------------------

  function cacheEls() {
    const ids = {
      stage: "stage", gl: "gl", overlay: "overlay", loading: "loading", loadingText: "loading-text", toasts: "toasts",
      list: "carpet-list", libraryEmpty: "library-empty", storageNote: "storage-note", btnAdd: "btn-add",
      btnCamera: "btn-camera", btnGrid: "btn-grid", fileInput: "file-input", cameraInput: "camera-input", dropHint: "drop-hint",
      btnUrl: "btn-url", urlDialog: "url-dialog", urlForm: "url-form", inUrl: "in-url", urlStatus: "url-status",
      btnUrlPaste: "btn-url-paste", btnUrlCancel: "btn-url-cancel", btnUrlLoad: "btn-url-load",
      panelEditor: "panel-editor", panelPlacement: "panel-placement", editorBody: "editor-body", name: "carpet-name",
      picker: "picker", preview: "preview", btnResetCorners: "btn-reset-corners", pickerWarning: "picker-warning",
      length: "in-length", width: "in-width", btnSwap: "btn-swap", sizeError: "size-error", sizeHint: "size-hint", sizeNote: "size-note",
      btnEditorOpen: "btn-editor-open", editorModal: "editor-modal", editorSlot: "editor-slot",
      btnEditorDone: "btn-editor-done", editorSubtitle: "editor-subtitle",
      btnRotate: "btn-rotate", orientation: "orientation", offset: "in-offset", offsetValue: "offset-value",
      gap: "in-gap", gapValue: "gap-value", btnCenter: "btn-center", btnToLine: "btn-to-line", gaps: "gaps",
      light: "in-light", lightValue: "light-value", exposure: "in-exposure", exposureValue: "exposure-value",
      shadow: "in-shadow", shadowValue: "shadow-value", showArea: "in-show-area", showOutline: "in-show-outline",
      xray: "in-xray", btnResetView: "btn-reset-view", btnCompare: "btn-compare", btnDownload: "btn-download",
      btnShare: "btn-share", btnFit: "btn-fit", btnFocus: "btn-focus", btnLines: "btn-lines",
      btnRotateStage: "btn-rotate-stage", btnExpand: "btn-expand", selftest: "selftest",
    };
    for (const [k, id] of Object.entries(ids)) {
      els[k] = document.getElementById(id);
      if (!els[k]) throw new Error(`Missing element #${id}`);
    }
  }

  function getAssets() {
    if (window.CARPET_ASSETS) return window.CARPET_ASSETS;
    if (/^https?:$/.test(location.protocol)) {
      return {
        room: "living_room.png", entire: "entire_area.png", visible: "visible_area.png",
        hidden: "hidden_area.png", constraint: "constraint.png",
      };
    }
    throw new Error("assets.js is missing. Run `node build-assets.mjs` in this folder, then reload the page.");
  }

  /** Installable app + offline use, when served over http(s). Opened from disk, none of this applies. */
  function setupPwa() {
    if (!/^https?:$/.test(location.protocol)) return;
    const link = document.createElement("link");
    link.rel = "manifest";
    link.href = "manifest.webmanifest";
    document.head.appendChild(link);
    if ("serviceWorker" in navigator && window.isSecureContext) {
      navigator.serviceWorker.register("sw.js").catch((e) => console.warn("Offline mode unavailable:", e));
    }
  }

  function bindContextLoss() {
    // phones may drop the GPU context (app in the background, memory pressure): rebuild it when it comes back
    els.gl.addEventListener("webglcontextlost", (e) => { e.preventDefault(); state.renderer = null; });
    els.gl.addEventListener("webglcontextrestored", () => {
      try {
        state.renderer = Renderer.create(els.gl, state.room);
        if (state.active) state.renderer.setCarpet(state.active.source);
        render();
      } catch (e) { showFatal(e); }
    });
  }

  async function boot() {
    cacheEls();
    setupPwa();
    const params = new URLSearchParams(location.search);
    loadSettings(params);
    bindViewControls();
    try {
      setLoading("Loading the room…");
      state.room = await Room.load(getAssets(), CONFIG, setLoading);
      state.renderer = Renderer.create(els.gl, state.room);
      state.maxTextureSize = state.renderer.maxTextureSize;
    } catch (e) {
      showFatal(e);
      return;
    }
    state.picker = Picker.create(els.picker, els.preview, onPickerChange);
    bindContextLoss();
    bindStage();
    bindEditor();
    bindLibrary();
    bindKeyboard();
    const r = els.stage.getBoundingClientRect();
    state.view.mode = params.get("view") === "area" || (params.get("view") !== "fit" && r.width < 700) ? "area" : "fit";
    new ResizeObserver(resizeStage).observe(els.stage);
    resizeStage();
    els.loading.hidden = true;

    if (params.has("demo")) await startDemo(params);
    else await startLibrary();
    if (params.has("selftest")) runSelftest();
    render();
    // read-only snapshot for automated tests and debugging from the console
    window.carpetSimDebug = () => ({
      view: { ...state.view }, editorOpen: state.editorOpen, settings: { ...state.settings },
      active: state.active ? { ...state.active.rec, thumb: undefined, placement: placementOf(state.active.rec) } : null,
      gpu: state.renderer ? state.renderer.info : null,
      room: { Hf: state.room.Hf, width: state.room.width, height: state.room.height, areaCm: state.room.areaCm },
      floorAt, // screen (css px) -> floor cm, or null
      maskAt: (x, y) => { // screen (css px) -> [visible, hidden] in 0..255
        const v = state.view, r = state.room;
        const X = Math.floor((x - v.tx) / v.s), Y = Math.floor((y - v.ty) / v.s);
        if (X < 0 || Y < 0 || X >= r.width || Y >= r.height) return null;
        const k = (Y * r.width + X) * 4;
        return [r.mask.data[k], r.mask.data[k + 1]];
      },
    });
    requestAnimationFrame(() => { document.body.dataset.ready = "1"; });
  }

  window.addEventListener("DOMContentLoaded", () => {
    boot().catch(showFatal);
  });
})();

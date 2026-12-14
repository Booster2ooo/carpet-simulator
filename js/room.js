// Room loading: decodes the photo + colour masks and derives everything the renderer needs:
//  - the floor homography (cm on the floor -> photo pixels) from the magenta area and the cyan constraint
//  - an RGBA mask texture (R = visible floor, G = floor hidden by furniture, B = whole area)
//  - a lighting map (how bright the floor is lit at each spot, relative to the median)
(function (global) {
  "use strict";
  const G = global.Geometry;

  const tick = () => new Promise((r) => setTimeout(r, 0));

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Cannot load image " + (String(src).startsWith("data:") ? "(embedded)" : src)));
      img.src = src;
    });
  }

  function readPixels(img, w, h) {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    c.width = c.height = 0; // release the canvas memory right away (matters on phones)
    return data;
  }

  // Soft colour scores in [0,255]. Anti-aliased mask edges give intermediate values.
  const SCORERS = {
    magenta: (r, g, b) => Math.min(r, b) - g,
    cyan: (r, g, b) => Math.min(g, b) - r,
    green: (r, g, b) => g - Math.max(r, b),
    red: (r, g, b) => r - Math.max(g, b),
  };

  function colourScore(px, kind) {
    const f = SCORERS[kind];
    const n = px.length >> 2;
    const out = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const s = f(px[j], px[j + 1], px[j + 2]);
      out[i] = s <= 0 ? 0 : Math.round((s * px[j + 3]) / 255);
    }
    return out;
  }

  /** Points on the boundary of a (convex) mask: left/right extremes of each row and top/bottom extremes of each column. */
  function boundarySamples(mask, w, h, thr = 128) {
    const colMin = new Int32Array(w).fill(-1), colMax = new Int32Array(w).fill(-1);
    const pts = [];
    let count = 0;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let x0 = -1, x1 = -1;
      for (let x = 0; x < w; x++) {
        if (mask[row + x] >= thr) {
          if (x0 < 0) x0 = x;
          x1 = x;
          if (colMin[x] < 0) colMin[x] = y;
          colMax[x] = y;
          count++;
        }
      }
      if (x0 >= 0) { pts.push([x0, y + 0.5]); pts.push([x1 + 1, y + 0.5]); }
    }
    for (let x = 0; x < w; x++) {
      if (colMin[x] >= 0) { pts.push([x + 0.5, colMin[x]]); pts.push([x + 0.5, colMax[x] + 1]); }
    }
    return { pts, count };
  }

  function pixelCenters(mask, w, h, thr = 128) {
    const pts = [];
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) if (mask[row + x] >= thr) pts.push([x + 0.5, y + 0.5]);
    }
    return pts;
  }

  // ---- lighting map ----------------------------------------------------------------------------

  const SRGB_TO_LINEAR = (() => {
    const t = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const c = i / 255;
      t[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
    return t;
  })();

  function boxBlur(a, w, h, r) {
    const tmp = new Float32Array(a.length);
    const norm = 1 / (2 * r + 1);
    // horizontal
    for (let y = 0; y < h; y++) {
      const o = y * w;
      let acc = 0;
      for (let x = 0; x <= r && x < w; x++) acc += a[o + x];
      for (let x = 0; x < w; x++) {
        tmp[o + x] = acc * norm;
        const add = x + r + 1, sub = x - r;
        if (add < w) acc += a[o + add];
        if (sub >= 0) acc -= a[o + sub];
      }
    }
    // vertical
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let y = 0; y <= r && y < h; y++) acc += tmp[y * w + x];
      for (let y = 0; y < h; y++) {
        a[y * w + x] = acc * norm;
        const add = y + r + 1, sub = y - r;
        if (add < h) acc += tmp[add * w + x];
        if (sub >= 0) acc -= tmp[sub * w + x];
      }
    }
  }

  /**
   * Relative floor illumination: luminance of the visible floor, blurred with a mask-normalised blur
   * (so furniture never leaks in and grout lines vanish), divided by the median floor luminance.
   *
   * Shadows (darker than the median) are kept as they are. Bright spots are mostly the windows reflected
   * by the glossy tiles: a matte carpet does not reflect them, and copying them onto the carpet makes it
   * look see-through. So brightening only follows a much wider blur (the overall falloff from the window)
   * and is scaled down by HIGHLIGHT_GAIN.
   */
  const HIGHLIGHT_GAIN = 0.35;
  function lightingMap(roomImg, visible, W, H, f = 4, radius = 10, wideRadius = 40) {
    const lw = Math.ceil(W / f), lh = Math.ceil(H / f);
    const rgb = readPixels(roomImg, lw, lh);

    // block-average the visible mask down to the low resolution
    const m = new Float32Array(lw * lh), cnt = new Float32Array(lw * lh);
    for (let y = 0; y < H; y++) {
      const ly = (y / f) | 0, row = y * W;
      for (let x = 0; x < W; x++) {
        const i = ly * lw + ((x / f) | 0);
        m[i] += visible[row + x];
        cnt[i] += 255;
      }
    }
    for (let i = 0; i < m.length; i++) m[i] = cnt[i] ? m[i] / cnt[i] : 0;

    // erode by one low-res pixel so hand-drawn mask edges don't pick up furniture pixels
    const wgt = new Float32Array(lw * lh);
    for (let y = 0; y < lh; y++) {
      for (let x = 0; x < lw; x++) {
        let mn = 1;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = Math.min(lh - 1, Math.max(0, y + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const xx = Math.min(lw - 1, Math.max(0, x + dx));
            mn = Math.min(mn, m[yy * lw + xx]);
          }
        }
        wgt[y * lw + x] = mn;
      }
    }

    const S = new Float32Array(lw * lh), N = new Float32Array(lw * lh), Y = new Float32Array(lw * lh);
    for (let i = 0, j = 0; i < Y.length; i++, j += 4) {
      Y[i] = 0.2126 * SRGB_TO_LINEAR[rgb[j]] + 0.7152 * SRGB_TO_LINEAR[rgb[j + 1]] + 0.0722 * SRGB_TO_LINEAR[rgb[j + 2]];
      S[i] = Y[i] * wgt[i];
      N[i] = wgt[i];
    }
    const S2 = S.slice(), N2 = N.slice();
    for (let pass = 0; pass < 3; pass++) {
      boxBlur(S, lw, lh, radius); boxBlur(N, lw, lh, radius);
      boxBlur(S2, lw, lh, wideRadius); boxBlur(N2, lw, lh, wideRadius);
    }

    // reference = median luminance over the (eroded) visible floor
    const samples = [];
    for (let i = 0; i < Y.length; i++) if (wgt[i] > 0.5 && N[i] > 0.02) samples.push(S[i] / N[i]);
    const sorted = Float32Array.from(samples).sort();
    const pick = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 1);
    const ref = pick(0.5) || 1;

    const data = new Uint8Array(lw * lh);
    let maxOut = 0, minOut = 2;
    for (let i = 0; i < data.length; i++) {
      const local = N[i] > 0.02 ? S[i] / N[i] / ref : 1;
      const wide = N2[i] > 0.02 ? S2[i] / N2[i] / ref : 1;
      let s = local <= 1 ? local : 1 + HIGHLIGHT_GAIN * (Math.max(1, Math.min(local, wide)) - 1);
      s = Math.min(1.6, Math.max(0.3, s));
      data[i] = Math.round((s / 2) * 255);
      if (wgt[i] > 0.5) { maxOut = Math.max(maxOut, s); minOut = Math.min(minOut, s); }
    }
    return { data, w: lw, h: lh, ref, p05: pick(0.05) / ref, p95: pick(0.95) / ref, maxOut, minOut, samples: sorted.length };
  }

  // ---- geometry ordering -------------------------------------------------------------------------

  /**
   * Orders the area corners as floor coordinates (0,0), (A,0), (A,B), (0,B):
   * u runs along the constraint edge (from its far end, higher in the photo), v goes into the area.
   * If that frame would be mirrored with respect to the photo, u is reversed so carpets never appear mirrored.
   */
  function orderArea(quad, seg, endLabels) {
    let best = 0, bestCost = Infinity;
    for (let i = 0; i < 4; i++) {
      const a = quad[i], b = quad[(i + 1) % 4];
      const cost = G.distPointSegment(seg[0], a, b) + G.distPointSegment(seg[1], a, b);
      if (cost < bestCost) { bestCost = cost; best = i; }
    }
    const a = quad[best], b = quad[(best + 1) % 4], c = quad[(best + 2) % 4], d = quad[(best + 3) % 4];
    let far, near, nearOther, farOther;
    if (a[1] <= b[1]) { far = a; near = b; nearOther = c; farOther = d; }
    else { far = b; near = a; nearOther = d; farOther = c; }
    let corners = [far, near, nearOther, farOther];
    let u0Label = endLabels.far, uMaxLabel = endLabels.near;
    const du = [near[0] - far[0], near[1] - far[1]], dv = [farOther[0] - far[0], farOther[1] - far[1]];
    if (du[0] * dv[1] - du[1] * dv[0] < 0) {
      corners = [near, far, farOther, nearOther];
      [u0Label, uMaxLabel] = [uMaxLabel, u0Label];
    }
    return { corners, constraintCost: bestCost / 2, u0Label, uMaxLabel };
  }

  // ---- main ----------------------------------------------------------------------------------------

  async function load(assets, cfg, progress = () => {}) {
    progress("Decoding the room photo…");
    const roomImg = await loadImage(assets.room);
    const W = roomImg.naturalWidth, H = roomImg.naturalHeight;
    const [entireImg, visibleImg, hiddenImg, constraintImg] = await Promise.all(
      [assets.entire, assets.visible, assets.hidden, assets.constraint].map(loadImage)
    );

    progress("Reading the area masks…");
    await tick();
    const entire = colourScore(readPixels(entireImg, W, H), "magenta");
    const visible = colourScore(readPixels(visibleImg, W, H), "green");
    const hidden = colourScore(readPixels(hiddenImg, W, H), "red");
    const constraint = colourScore(readPixels(constraintImg, W, H), "cyan");

    progress("Locating the carpet area…");
    await tick();
    const { pts: samples, count } = boundarySamples(entire, W, H);
    if (count < 100) throw new Error("No magenta area found in entire_area.png");
    const hull = G.convexHull(samples);
    const quadRaw = G.reduceToQuad(hull);
    const quad = G.refineQuad(quadRaw, samples);

    const cyan = pixelCenters(constraint, W, H);
    if (cyan.length < 10) throw new Error("No cyan line found in constraint.png");
    const constraintSeg = G.segmentFromPoints(cyan);

    const ordered = orderArea(quad, constraintSeg, cfg.endLabels);
    const [A, B] = cfg.areaCm;
    const world = [[0, 0], [A, 0], [A, B], [0, B]];
    const Hf = G.homography(world, ordered.corners);
    let HfInv = G.inv3(Hf);
    const c = G.apply3(Hf, A / 2, B / 2);
    const wc = HfInv[6] * c[0] + HfInv[7] * c[1] + HfInv[8];
    HfInv = G.scale3(HfInv, 1 / wc); // w > 0 on the floor side of the horizon

    progress("Estimating the room lighting…");
    await tick();
    const shade = lightingMap(roomImg, visible, W, H);

    // RGBA mask texture
    const mask = new Uint8Array(W * H * 4);
    for (let i = 0, j = 0; i < W * H; i++, j += 4) {
      mask[j] = visible[i];
      mask[j + 1] = hidden[i];
      mask[j + 2] = entire[i];
      mask[j + 3] = 255;
    }

    // half-resolution alpha canvas of the visible floor (used to clip overlay outlines)
    const vw = Math.ceil(W / 2), vh = Math.ceil(H / 2);
    const visCanvas = document.createElement("canvas");
    visCanvas.width = vw; visCanvas.height = vh;
    const vctx = visCanvas.getContext("2d");
    const vimg = vctx.createImageData(vw, vh);
    for (let y = 0; y < vh; y++) {
      for (let x = 0; x < vw; x++) {
        const x0 = 2 * x, y0 = 2 * y, x1 = Math.min(W - 1, x0 + 1), y1 = Math.min(H - 1, y0 + 1);
        const v = (visible[y0 * W + x0] + visible[y0 * W + x1] + visible[y1 * W + x0] + visible[y1 * W + x1]) >> 2;
        const j = (y * vw + x) * 4;
        vimg.data[j] = vimg.data[j + 1] = vimg.data[j + 2] = 255;
        vimg.data[j + 3] = v;
      }
    }
    vctx.putImageData(vimg, 0, 0);

    return {
      width: W,
      height: H,
      image: roomImg,
      areaCm: [A, B],
      corners: ordered.corners,
      Hf,
      HfInv,
      constraintSeg,
      u0Label: ordered.u0Label,
      uMaxLabel: ordered.uMaxLabel,
      mask: { data: mask, w: W, h: H },
      shade,
      visCanvas,
      diagnostics: { hullSize: hull.length, quadRaw, areaPixels: count, cyanPixels: cyan.length, constraintCost: ordered.constraintCost },
    };
  }

  global.Room = { load };
})(window);

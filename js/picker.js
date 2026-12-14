// Carpet corner picker: 4 draggable handles on the carpet photo, zoom/pan (wheel, pinch, double-tap),
// a magnifier next to the pointer while dragging, and a rectified preview showing the carpet the way
// the simulator will lay it down.
(function (global) {
  "use strict";
  const G = global.Geometry;

  const COLORS = { length: "#f5b942", width: "#2dd4bf" };
  const UNIT_SQUARE = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const EDGES = [[0, 1, "length"], [1, 2, "width"], [2, 3, "length"], [3, 0, "width"]];
  const MARGIN = 18;       // css px around the photo at zoom 1, so corner handles stay grabbable
  const MAX_ZOOM = 12;
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const coarse = () => !!(global.matchMedia && global.matchMedia("(pointer: coarse)").matches);

  function create(canvas, preview, onChange) {
    const ctx = canvas.getContext("2d");
    const pctx = preview.getContext("2d");
    let src = null;        // image source (canvas)
    let small = null;      // { data, w, h } downscaled pixels for the preview
    let pts = null;        // corners in source pixels
    let fit = { s: 1 };    // scale that shows the whole photo
    let zoom = 1;          // relative to fit
    let center = null;     // photo point shown at the canvas centre
    let cam = { s: 1, ox: 0, oy: 0 }; // photo px -> css px
    let selected = 0, hover = -1;
    let size = { L: 200, W: 140 };
    let previewQueued = false;
    const pointers = new Map();
    let gesture = null;
    let lastTap = null;

    const dpr = () => window.devicePixelRatio || 1;
    const handleR = () => (coarse() ? 11 : 8);

    function layout() {
      const cw = canvas.clientWidth, ch = canvas.clientHeight;
      const d = dpr();
      if (canvas.width !== Math.round(cw * d) || canvas.height !== Math.round(ch * d)) {
        canvas.width = Math.round(cw * d);
        canvas.height = Math.round(ch * d);
      }
      if (!src) return;
      fit = { s: Math.max(1e-6, Math.min((cw - 2 * MARGIN) / src.width, (ch - 2 * MARGIN) / src.height)) };
      updateCam();
    }

    function updateCam() {
      const cw = canvas.clientWidth, ch = canvas.clientHeight;
      if (zoom <= 1.0001 || !center) { zoom = 1; center = [src.width / 2, src.height / 2]; }
      const s = fit.s * zoom, m = MARGIN / s;
      const lim = (c, half, size) => {
        const lo = half - m, hi = size - half + m;
        return lo <= hi ? clamp(c, lo, hi) : size / 2;
      };
      center = [lim(center[0], cw / 2 / s, src.width), lim(center[1], ch / 2 / s, src.height)];
      cam = { s, ox: cw / 2 - center[0] * s, oy: ch / 2 - center[1] * s };
    }

    const toCss = (p) => [p[0] * cam.s + cam.ox, p[1] * cam.s + cam.oy];
    const toImg = (x, y) => [(x - cam.ox) / cam.s, (y - cam.oy) / cam.s];

    function zoomTo(z, x, y) {
      if (!src) return;
      const cw = canvas.clientWidth, ch = canvas.clientHeight;
      const before = toImg(x, y);
      zoom = clamp(z, 1, MAX_ZOOM);
      const s = fit.s * zoom;
      center = [before[0] - (x - cw / 2) / s, before[1] - (y - ch / 2) / s];
      updateCam();
      draw();
    }

    function strokeEdges(c, P, lw) {
      for (const [i, j, kind] of EDGES) {
        c.beginPath();
        c.moveTo(P[i][0], P[i][1]);
        c.lineTo(P[j][0], P[j][1]);
        c.strokeStyle = "rgba(0,0,0,0.6)";
        c.lineWidth = lw * 2;
        c.stroke();
        c.strokeStyle = COLORS[kind];
        c.lineWidth = lw;
        c.stroke();
      }
    }

    function draw() {
      const d = dpr(), cw = canvas.clientWidth, ch = canvas.clientHeight;
      ctx.setTransform(d, 0, 0, d, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      if (!src) return;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(src, cam.ox, cam.oy, src.width * cam.s, src.height * cam.s);
      const c = pts.map(toCss);

      // dim everything outside the quad
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, cw, ch);
      ctx.moveTo(c[0][0], c[0][1]);
      for (let i = 1; i < 4; i++) ctx.lineTo(c[i][0], c[i][1]);
      ctx.closePath();
      ctx.fillStyle = "rgba(0,0,0,0.5)";
      ctx.fill("evenodd");
      ctx.restore();

      strokeEdges(ctx, c, 2);

      // edge labels
      const big = coarse() || Math.min(cw, ch) > 400;
      const lr = big ? 10 : 8;
      ctx.font = `600 ${big ? 12 : 11}px system-ui, -apple-system, 'Segoe UI', sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const [i, j, kind] of EDGES) {
        const mx = (c[i][0] + c[j][0]) / 2, my = (c[i][1] + c[j][1]) / 2;
        ctx.fillStyle = "rgba(10,12,16,0.85)";
        ctx.beginPath();
        ctx.arc(mx, my, lr, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = COLORS[kind];
        ctx.fillText(kind === "length" ? "L" : "W", mx, my + 0.5);
      }

      // handles
      const R = handleR();
      const dragging = gesture && gesture.kind === "handle" ? gesture.i : -1;
      c.forEach((p, i) => {
        ctx.beginPath();
        ctx.arc(p[0], p[1], R, 0, Math.PI * 2);
        ctx.fillStyle = i === selected ? "rgba(122,162,255,0.55)" : "rgba(0,0,0,0.35)";
        ctx.fill();
        ctx.lineWidth = i === hover || i === dragging ? 2.5 : 1.8;
        ctx.strokeStyle = "#fff";
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(p[0], p[1], 1.5, 0, Math.PI * 2);
        ctx.fillStyle = "#fff";
        ctx.fill();
        if (i === 0) {
          ctx.fillStyle = "#fff";
          ctx.font = "700 12px system-ui, sans-serif";
          const o = R + 7;
          const ox = p[0] < cw / 2 ? o : -o, oy = p[1] < ch / 2 ? o : -o;
          ctx.fillText("1", p[0] + ox, p[1] + oy);
        }
      });

      if (dragging >= 0) drawLoupe(dragging, gesture.at, gesture.touch);
    }

    /** Magnifier centred on handle i, drawn next to the pointer (above a finger, so it is not hidden). */
    function drawLoupe(i, at, touch) {
      const cw = canvas.clientWidth, ch = canvas.clientHeight;
      const R = clamp(Math.min(cw, ch) * 0.17, 40, 72);
      const p = pts[i];
      const anchor = at || toCss(p);
      const off = R + (touch ? 52 : 30);
      let cx = anchor[0], cy = anchor[1] - off;
      if (cy - R < 4) cy = anchor[1] + off;
      cx = clamp(cx, R + 4, cw - R - 4);
      cy = clamp(cy, R + 4, ch - R - 4);
      const k = Math.max(cam.s, Math.min(cam.s * 4, 8));
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = "#000";
      ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
      ctx.translate(cx, cy);
      ctx.scale(k, k);
      ctx.translate(-p[0], -p[1]);
      ctx.imageSmoothingEnabled = k < 1.5;
      ctx.drawImage(src, 0, 0);
      strokeEdges(ctx, pts, 1.5 / k);
      ctx.restore();
      ctx.strokeStyle = "rgba(255,255,255,0.9)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx - 10, cy); ctx.lineTo(cx + 10, cy);
      ctx.moveTo(cx, cy - 10); ctx.lineTo(cx, cy + 10);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // ---- rectified preview ----
    function queuePreview() {
      if (previewQueued) return;
      previewQueued = true;
      requestAnimationFrame(() => { previewQueued = false; renderPreview(); });
    }

    function renderPreview() {
      if (!src || !small) return;
      const d = dpr();
      const maxW = preview.parentElement.clientWidth || 300;
      const maxH = parseFloat(getComputedStyle(preview).getPropertyValue("--max-h")) || 170;
      const ratio = size.L > 0 && size.W > 0 ? size.W / size.L : 0.7;
      let w = maxW, h = w * ratio;
      if (h > maxH) { h = maxH; w = h / ratio; }
      preview.style.width = `${Math.round(w)}px`;
      preview.style.height = `${Math.round(h)}px`;
      const pw = Math.max(1, Math.round(w * d)), ph = Math.max(1, Math.round(h * d));
      if (preview.width !== pw || preview.height !== ph) { preview.width = pw; preview.height = ph; }
      const k = small.w / src.width;
      let H;
      try { H = G.homography(UNIT_SQUARE, pts.map((p) => [p[0] * k, p[1] * k])); } catch { return; }
      const out = pctx.createImageData(pw, ph);
      const o = out.data, sd = small.data, sw = small.w, shh = small.h;
      for (let y = 0; y < ph; y++) {
        const t = (y + 0.5) / ph;
        for (let x = 0; x < pw; x++) {
          const s = (x + 0.5) / pw;
          const wv = H[6] * s + H[7] * t + H[8];
          let X = (H[0] * s + H[1] * t + H[2]) / wv - 0.5;
          let Y = (H[3] * s + H[4] * t + H[5]) / wv - 0.5;
          X = Math.min(sw - 1.001, Math.max(0, X));
          Y = Math.min(shh - 1.001, Math.max(0, Y));
          const x0 = X | 0, y0 = Y | 0, fx = X - x0, fy = Y - y0;
          const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
          const j = (y * pw + x) * 4;
          for (let c = 0; c < 4; c++) {
            const a = sd[i00 + c] + (sd[i10 + c] - sd[i00 + c]) * fx;
            const b = sd[i01 + c] + (sd[i11 + c] - sd[i01 + c]) * fx;
            o[j + c] = a + (b - a) * fy;
          }
        }
      }
      pctx.putImageData(out, 0, 0);
    }

    // ---- interaction ----
    function localXY(e) {
      const r = canvas.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    }

    function nearest(x, y, touch) {
      if (!pts) return -1;
      let best = -1, bd = touch ? 30 : handleR() + 8;
      pts.forEach((p, i) => {
        const c = toCss(p);
        const dd = Math.hypot(c[0] - x, c[1] - y);
        if (dd < bd) { bd = dd; best = i; }
      });
      return best;
    }

    function clampPt(p) {
      return [Math.min(src.width, Math.max(0, p[0])), Math.min(src.height, Math.max(0, p[1]))];
    }

    const twoPointers = () => [...pointers.values()].slice(0, 2);
    const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

    function startPinch() {
      // a second finger never moves a handle: put back the one the first finger had started to drag
      if (gesture && gesture.kind === "handle") { pts[gesture.i] = gesture.orig; queuePreview(); onChange(false); }
      const [a, b] = twoPointers();
      const m = mid(a, b);
      gesture = { kind: "pinch", d0: dist(a, b) || 1, z0: zoom, img: toImg(m[0], m[1]) };
      draw();
    }

    function handleTap(x, y) {
      const now = performance.now();
      if (lastTap && now - lastTap.t < 350 && Math.hypot(x - lastTap.x, y - lastTap.y) < 30) {
        lastTap = null;
        zoomTo(zoom > 1.01 ? 1 : 3, x, y); // double-tap / double-click: zoom in there, or back out
      } else {
        lastTap = { t: now, x, y };
      }
    }

    canvas.addEventListener("pointerdown", (e) => {
      if (!src) return;
      if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 1) return;
      const [x, y] = localXY(e);
      pointers.set(e.pointerId, [x, y]);
      try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      canvas.focus({ preventScroll: true });
      e.preventDefault();
      if (pointers.size === 2) { startPinch(); return; }
      if (pointers.size > 2) return;
      const touch = e.pointerType !== "mouse";
      const i = e.button === 0 ? nearest(x, y, touch) : -1;
      if (i >= 0) {
        const c = toCss(pts[i]);
        selected = i;
        gesture = { kind: "handle", i, dx: c[0] - x, dy: c[1] - y, orig: pts[i].slice(), at: [x, y], touch, moved: false, x0: x, y0: y };
      } else {
        gesture = { kind: "pan", x0: x, y0: y, c0: center ? center.slice() : null, moved: false };
        canvas.style.cursor = zoom > 1 ? "grabbing" : "default";
      }
      draw();
    });

    canvas.addEventListener("pointermove", (e) => {
      if (!src) return;
      const [x, y] = localXY(e);
      if (!pointers.has(e.pointerId)) {
        if (e.pointerType === "mouse") {
          const h = nearest(x, y, false);
          if (h !== hover) { hover = h; draw(); }
          canvas.style.cursor = h >= 0 ? "grab" : zoom > 1 ? "move" : "default";
        }
        return;
      }
      pointers.set(e.pointerId, [x, y]);
      if (!gesture) return;
      if (gesture.kind === "pinch") {
        if (pointers.size < 2) return;
        const [a, b] = twoPointers();
        const m = mid(a, b);
        const cw = canvas.clientWidth, ch = canvas.clientHeight;
        zoom = clamp(gesture.z0 * dist(a, b) / gesture.d0, 1, MAX_ZOOM);
        const s = fit.s * zoom;
        center = [gesture.img[0] - (m[0] - cw / 2) / s, gesture.img[1] - (m[1] - ch / 2) / s];
        updateCam();
        draw();
        return;
      }
      if (!gesture.moved && Math.hypot(x - gesture.x0, y - gesture.y0) < 2) return;
      gesture.moved = true;
      if (gesture.kind === "handle") {
        pts[gesture.i] = clampPt(toImg(x + gesture.dx, y + gesture.dy));
        gesture.at = [x, y];
        draw();
        queuePreview();
        onChange(false);
      } else if (gesture.kind === "pan" && zoom > 1 && gesture.c0) {
        center = [gesture.c0[0] - (x - gesture.x0) / cam.s, gesture.c0[1] - (y - gesture.y0) / cam.s];
        updateCam();
        draw();
      }
    });

    const endPointer = (e) => {
      if (!pointers.has(e.pointerId)) return;
      const [x, y] = localXY(e);
      pointers.delete(e.pointerId);
      if (!gesture) return;
      if (gesture.kind === "pinch") {
        if (pointers.size === 1) {
          const [p] = [...pointers.values()];
          gesture = { kind: "pan", x0: p[0], y0: p[1], c0: center.slice(), moved: true };
        } else if (!pointers.size) gesture = null;
        return;
      }
      const g = gesture;
      gesture = null;
      canvas.style.cursor = "default";
      if (g.kind === "handle") {
        draw();
        queuePreview();
        if (g.moved) onChange(true);
      } else if (g.kind === "pan" && !g.moved && e.type === "pointerup") {
        handleTap(x, y);
      }
    };
    canvas.addEventListener("pointerup", endPointer);
    canvas.addEventListener("pointercancel", endPointer);

    canvas.addEventListener("wheel", (e) => {
      if (!src) return;
      e.preventDefault();
      const [x, y] = localXY(e);
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
      zoomTo(zoom * Math.exp(-dy * 0.0015), x, y);
    }, { passive: false });

    canvas.addEventListener("keydown", (e) => {
      if (!src) return;
      const step = e.shiftKey ? 10 : 1;
      const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      if (moves[e.key]) {
        const [dx, dy] = moves[e.key];
        pts[selected] = clampPt([pts[selected][0] + dx / cam.s, pts[selected][1] + dy / cam.s]);
        draw();
        queuePreview();
        onChange(true);
      } else if (/^[1-4]$/.test(e.key)) {
        selected = Number(e.key) - 1;
        draw();
      } else if (e.key === "+" || e.key === "=" || e.key === "-") {
        const c = toCss(pts[selected]);
        zoomTo(zoom * (e.key === "-" ? 1 / 1.5 : 1.5), c[0], c[1]);
      } else if (e.key === "0") {
        zoomTo(1, 0, 0);
      } else {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
    });

    new ResizeObserver(() => { layout(); draw(); queuePreview(); }).observe(canvas);

    // ---- API ----
    function setImage(source, normPoints) {
      src = source;
      const k = Math.min(1, 900 / Math.max(src.width, src.height));
      const c = document.createElement("canvas");
      c.width = Math.max(2, Math.round(src.width * k));
      c.height = Math.max(2, Math.round(src.height * k));
      const cx = c.getContext("2d", { willReadFrequently: true });
      cx.imageSmoothingQuality = "high";
      cx.drawImage(src, 0, 0, c.width, c.height);
      small = { data: cx.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height };
      pts = (normPoints || UNIT_SQUARE).map((p) => [p[0] * src.width, p[1] * src.height]);
      selected = 0; hover = -1; gesture = null; pointers.clear();
      zoom = 1; center = null;
      layout();
      draw();
      renderPreview();
    }

    function clear() {
      src = null; small = null; pts = null; gesture = null; pointers.clear();
      layout();
      draw();
    }

    function getPoints() {
      return pts ? pts.map((p) => [p[0] / src.width, p[1] / src.height]) : UNIT_SQUARE.map((p) => p.slice());
    }

    function reset() {
      if (!src) return;
      pts = UNIT_SQUARE.map((p) => [p[0] * src.width, p[1] * src.height]);
      zoom = 1;
      updateCam();
      draw();
      renderPreview();
      onChange(true);
    }

    function setSize(L, W) {
      size = { L, W };
      queuePreview();
    }

    function isConvex() {
      return !!pts && G.isConvexQuad(pts);
    }

    function thumbnail() {
      if (!src) return "";
      renderPreview();
      const tw = 112, th = 80;
      const c = document.createElement("canvas");
      c.width = tw; c.height = th;
      const cx = c.getContext("2d");
      cx.fillStyle = "#1d2127";
      cx.fillRect(0, 0, tw, th);
      const k = Math.min((tw - 8) / preview.width, (th - 8) / preview.height);
      const w = preview.width * k, h = preview.height * k;
      cx.imageSmoothingQuality = "high";
      cx.drawImage(preview, (tw - w) / 2, (th - h) / 2, w, h);
      return c.toDataURL("image/jpeg", 0.85);
    }

    return {
      setImage, clear, getPoints, reset, setSize, isConvex, thumbnail,
      redraw: () => { layout(); draw(); queuePreview(); },
      resetZoom: () => { if (src) { zoom = 1; updateCam(); draw(); } },
      get zoom() { return zoom; },
    };
  }

  global.Picker = { create };
})(window);

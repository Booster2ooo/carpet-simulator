// WebGL2 compositor (room photo + projected carpet) and the 2D annotation overlay.
(function (global) {
  "use strict";
  const G = global.Geometry;

  const VS = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

  // Everything happens per screen pixel: screen -> room pixel -> carpet (s,t) -> carpet texture.
  // Textures are sRGB, so sampling, mip-mapping and blending happen in linear light.
  const FS = `#version 300 es
precision highp float;
uniform sampler2D uRoom;
uniform sampler2D uMask;     // R visible floor, G hidden floor, B area
uniform sampler2D uShade;    // relative floor illumination / 2
uniform sampler2D uCarpet;
uniform vec2 uSize;          // room image size in px
uniform vec3 uView;          // device px = room px * uView.x + uView.yz
uniform float uCanvasH;
uniform mat3 uPxToSt;        // room px -> carpet (s,t) in [0,1]^2
uniform mat3 uStToUv;        // carpet (s,t) -> carpet texture uv
uniform vec2 uCarpetCm;      // size of the s and t axes in cm
uniform float uHasCarpet, uLight, uExposure, uShadow, uXray, uCompare;
uniform vec3 uBg;
out vec4 outColor;

vec3 toSrgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
  vec2 frag = vec2(gl_FragCoord.x, uCanvasH - gl_FragCoord.y);
  vec2 px = (frag - uView.yz) / uView.x;
  vec2 uv = px / uSize;

  vec3 room = texture(uRoom, uv).rgb;
  vec4 mask = texture(uMask, uv);
  float lightMap = texture(uShade, uv).r * 2.0;

  vec3 p = uPxToSt * vec3(px, 1.0);
  float front = step(1e-6, p.z);              // 0 beyond the horizon
  vec2 st = p.xy / p.z;
  vec2 fw = max(fwidth(st), vec2(1e-7));
  vec3 q = uStToUv * vec3(st, 1.0);
  vec4 carpet = texture(uCarpet, q.xy / q.z);  // sampled unconditionally: keeps mip selection valid

  float enabled = uHasCarpet * (1.0 - uCompare) * front;
  vec2 d = min(st, 1.0 - st);                  // > 0 inside the carpet
  vec2 c2 = clamp(d / fw + 0.5, 0.0, 1.0);     // analytic anti-aliasing of the carpet edges
  float cov = c2.x * c2.y * enabled;

  float vis = mask.r, hid = mask.g;

  // soft contact shadow on the visible floor right outside the carpet
  float distCm = length(max(-d, 0.0) * uCarpetCm);
  float sh = uShadow * 0.45 * exp(-distCm / 1.5) * vis * (1.0 - cov) * enabled;
  vec3 col = room * (1.0 - sh);

  vec3 carpetCol = carpet.rgb * mix(1.0, lightMap, uLight) * uExposure;
  // a carpet is opaque: the photo's own alpha is ignored (some shop images are saved partly transparent)
  float a = clamp(cov * (vis + hid * uXray), 0.0, 1.0);
  col = mix(col, carpetCol, a);

  float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
  outColor = vec4(toSrgb(mix(uBg, col, inside)), 1.0);
}`;

  const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];

  function srgbToLinear(c) {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function create(canvas, room) {
    const gl = canvas.getContext("webgl2", {
      antialias: false, alpha: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error("WebGL2 is not available in this browser. Please use a recent Chrome, Edge, Firefox or Safari.");

    const dbgInfo = gl.getExtension("WEBGL_debug_renderer_info");
    const gpuName = dbgInfo ? String(gl.getParameter(dbgInfo.UNMASKED_RENDERER_WEBGL)) : "unknown";
    const aniso = gl.getExtension("EXT_texture_filter_anisotropic");
    const maxAniso = aniso ? gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) : 1;
    const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);

    function compile(type, src) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error("Shader error: " + gl.getShaderInfoLog(s));
      return s;
    }
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
    gl.bindAttribLocation(prog, 0, "aPos");
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error("Program error: " + gl.getProgramInfoLog(prog));
    const U = {};
    for (const name of ["uRoom", "uMask", "uShade", "uCarpet", "uSize", "uView", "uCanvasH", "uPxToSt", "uStToUv",
      "uCarpetCm", "uHasCarpet", "uLight", "uExposure", "uShadow", "uXray", "uCompare", "uBg"]) {
      U[name] = gl.getUniformLocation(prog, name);
    }

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    function texParams(mip, anisotropic) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      if (mip) gl.generateMipmap(gl.TEXTURE_2D);
      if (aniso && anisotropic) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(16, maxAniso));
    }

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    const roomTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, roomTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, room.image);
    texParams(true, true);

    const maskTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, room.mask.w, room.mask.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, room.mask.data);
    texParams(true, false);

    const shadeTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, shadeTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, room.shade.w, room.shade.h, 0, gl.RED, gl.UNSIGNED_BYTE, room.shade.data);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    texParams(false, false);

    const carpetTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, carpetTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    texParams(false, false);

    function setCarpet(source) {
      gl.bindTexture(gl.TEXTURE_2D, carpetTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
      texParams(true, true);
    }

    const bg = [srgbToLinear(15), srgbToLinear(17), srgbToLinear(20)];

    /** params: { view:{s,tx,ty} in device px, has, pxToSt, stToUv, carpetCm, light, exposure, shadow, xray, compare } */
    function draw(params) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(prog);
      gl.bindVertexArray(vao);
      const units = [roomTex, maskTex, shadeTex, carpetTex];
      ["uRoom", "uMask", "uShade", "uCarpet"].forEach((name, i) => {
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, units[i]);
        gl.uniform1i(U[name], i);
      });
      const v = params.view;
      gl.uniform2f(U.uSize, room.width, room.height);
      gl.uniform3f(U.uView, v.s, v.tx, v.ty);
      gl.uniform1f(U.uCanvasH, canvas.height);
      gl.uniformMatrix3fv(U.uPxToSt, true, new Float32Array(params.has ? params.pxToSt : IDENTITY));
      gl.uniformMatrix3fv(U.uStToUv, true, new Float32Array(params.has ? params.stToUv : IDENTITY));
      gl.uniform2f(U.uCarpetCm, params.carpetCm ? params.carpetCm[0] : 1, params.carpetCm ? params.carpetCm[1] : 1);
      gl.uniform1f(U.uHasCarpet, params.has ? 1 : 0);
      gl.uniform1f(U.uLight, params.light);
      gl.uniform1f(U.uExposure, params.exposure);
      gl.uniform1f(U.uShadow, params.shadow);
      gl.uniform1f(U.uXray, params.xray);
      gl.uniform1f(U.uCompare, params.compare ? 1 : 0);
      gl.uniform3f(U.uBg, bg[0], bg[1], bg[2]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    /**
     * Renders at the photo's native resolution (or as close as the GPU allows) and returns a 2D canvas
     * with the result; out.scale is the output size relative to the photo.
     */
    function renderFullRes(params) {
      const pw = canvas.width, ph = canvas.height;
      canvas.width = room.width;
      canvas.height = room.height;
      // some phones cannot allocate a drawing buffer that large and silently give a smaller one
      const scale = Math.min(1, gl.drawingBufferWidth / room.width, gl.drawingBufferHeight / room.height);
      const ow = Math.round(room.width * scale), oh = Math.round(room.height * scale);
      canvas.width = ow;
      canvas.height = oh;
      draw({ ...params, view: { s: scale, tx: 0, ty: 0 } });
      const out = document.createElement("canvas");
      out.width = ow;
      out.height = oh;
      out.getContext("2d").drawImage(canvas, 0, 0);
      out.scale = scale;
      canvas.width = pw;
      canvas.height = ph;
      draw(params);
      return out;
    }

    return {
      draw, setCarpet, renderFullRes, maxTextureSize,
      info: { anisotropy: aniso ? Math.min(16, maxAniso) : 0, maxTextureSize, gpu: gpuName },
    };
  }

  // ---- overlay -----------------------------------------------------------------------------------

  const COLORS = { area: "#ff5fd2", constraint: "#22d3ee", outline: "#ffffff", label: "#ffffff", dim: "#ffd479" };
  let clipCanvas = null;

  function fmt(n) {
    return String(Math.round(n * 10) / 10);
  }

  function pillSize(ctx, text, unit) {
    ctx.font = `600 ${12 * unit}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    return [ctx.measureText(text).width + 12 * unit, 19 * unit];
  }

  /**
   * Labels collide on small screens, where the far end of the area is only a few pixels deep. Each label
   * has candidate positions (best first); take the first that does not overlap a label already placed.
   */
  function labelPlacer(ctx, unit) {
    const placed = [];
    const pad = 3 * unit;
    const hits = (r) => placed.some((p) => r[0] < p[2] + pad && r[2] + pad > p[0] && r[1] < p[3] + pad && r[3] + pad > p[1]);
    return (candidates, text, color) => {
      if (!candidates.length) return;
      const [w, h] = pillSize(ctx, text, unit);
      const rectAt = (c) => [c[0] - w / 2, c[1] - h / 2, c[0] + w / 2, c[1] + h / 2];
      const c = candidates.find((q) => !hits(rectAt(q))) || candidates[0];
      placed.push(rectAt(c));
      pill(ctx, c[0], c[1], text, unit, color);
    };
  }

  function pill(ctx, x, y, text, unit, color) {
    const [w, h] = pillSize(ctx, text, unit);
    ctx.fillStyle = "rgba(12,14,18,0.82)";
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x - w / 2, y - h / 2, w, h, 6 * unit);
    else ctx.rect(x - w / 2, y - h / 2, w, h);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, x, y + 0.5 * unit);
  }

  /**
   * Keeps the part of a floor polygon (cm) that is in front of the camera. A carpet longer than the area can
   * reach past the camera, and projecting those points would draw them mirrored above the horizon.
   */
  function clipInFront(Hf, pts, wSign) {
    const wOf = (p) => (Hf[6] * p[0] + Hf[7] * p[1] + Hf[8]) * wSign - 0.03;
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length], wa = wOf(a), wb = wOf(b);
      if (wa >= 0) out.push(a);
      if (wa >= 0 !== wb >= 0) {
        const t = wa / (wa - wb);
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
    return out;
  }

  function pathOf(ctx, pts, close) {
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
    if (close) ctx.closePath();
  }

  function haloStroke(ctx, unit, width, color, dash) {
    ctx.setLineDash(dash ? dash.map((d) => d * unit) : []);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(0,0,0,0.55)";
    ctx.lineWidth = (width + 2) * unit;
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.lineWidth = width * unit;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /**
   * o: { room, s, tx, ty (device px per room px + offset), unit (room px per UI px),
   *      place (valid placement or null), showArea, showOutline }
   */
  function drawOverlay(ctx, o) {
    const { room, unit } = o;
    const P = (u, v) => G.apply3(room.Hf, u, v);
    const [A, B] = room.areaCm;
    ctx.save();
    ctx.setTransform(o.s, 0, 0, o.s, o.tx, o.ty);

    if (o.showArea) {
      pathOf(ctx, [P(0, 0), P(A, 0), P(A, B), P(0, B)], true);
      haloStroke(ctx, unit, 1.5, COLORS.area, [7, 5]);
      pathOf(ctx, [P(0, 0), P(A, 0)], false);
      haloStroke(ctx, unit, 3, COLORS.constraint);
    }

    const pl = o.place;
    if (pl && o.showOutline) {
      const a = pl.along, b = pl.across, u0 = pl.o, g = pl.g || 0;
      const wSign = Math.sign(G.apply3(room.Hf, A / 2, B / 2)[2]) || 1;
      const floorCorners = clipInFront(room.Hf, [[u0, g], [u0 + a, g], [u0 + a, g + b], [u0, g + b]], wSign);
      const corners = floorCorners.map((q) => P(q[0], q[1]));
      // label spots must be in front of the camera and inside the photo
      const onPhoto = (q) => q[2] * wSign > 0.03 && q[0] >= 0 && q[1] >= 0 && q[0] <= room.width && q[1] <= room.height;

      // full outline, dashed (shows the parts hidden under furniture)
      pathOf(ctx, corners, true);
      haloStroke(ctx, unit, 1.2, "rgba(255,255,255,0.85)", [4, 4]);

      // solid outline where the floor is visible
      const cw = ctx.canvas.width, ch = ctx.canvas.height;
      if (!clipCanvas) clipCanvas = document.createElement("canvas");
      if (clipCanvas.width !== cw || clipCanvas.height !== ch) { clipCanvas.width = cw; clipCanvas.height = ch; }
      const c2 = clipCanvas.getContext("2d");
      c2.setTransform(1, 0, 0, 1, 0, 0);
      c2.clearRect(0, 0, cw, ch);
      c2.setTransform(o.s, 0, 0, o.s, o.tx, o.ty);
      pathOf(c2, corners, true);
      haloStroke(c2, unit, 2.2, COLORS.outline);
      c2.globalCompositeOperation = "destination-in";
      c2.drawImage(room.visCanvas, 0, 0, room.width, room.height);
      c2.globalCompositeOperation = "source-over";
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(clipCanvas, 0, 0);
      ctx.restore();

      // dimension lines for the gaps; the distance from the cyan line is drawn in cyan (it is the reference)
      const dims = [];
      if (u0 > 0.5) dims.push([[0, g + b * 0.3], [u0, g + b * 0.3], `${fmt(u0)} cm`, COLORS.dim]);
      if (A - (u0 + a) > 0.5) dims.push([[u0 + a, g + b * 0.3], [A, g + b * 0.3], `${fmt(A - u0 - a)} cm`, COLORS.dim]);
      if (g > 0.5) dims.push([[u0 + a * 0.5, 0], [u0 + a * 0.5, g], `${fmt(g)} cm`, COLORS.constraint]);
      if (B - g - b > 0.5) dims.push([[u0 + a * 0.75, g + b], [u0 + a * 0.75, B], `${fmt(B - g - b)} cm`, COLORS.dim]);
      for (const [p, q, , color] of dims) {
        const P1 = P(p[0], p[1]), P2 = P(q[0], q[1]);
        pathOf(ctx, [P1, P2], false);
        haloStroke(ctx, unit, 1.2, color, [3, 3]);
        for (const e of [P1, P2]) {
          ctx.beginPath();
          ctx.arc(e[0], e[1], 2.5 * unit, 0, Math.PI * 2);
          ctx.fillStyle = color;
          ctx.fill();
        }
      }

      // labels: carpet sizes on its free edges first, then the gaps
      const place = labelPlacer(ctx, unit);
      place([0.4, 0.25, 0.55, 0.15, 0.7].map((t) => P(u0 + a * t, g + b)).filter(onPhoto), `${fmt(a)} cm`, COLORS.label);
      // the width label sits on the camera-side end; a carpet overhanging that end gets it on the window side
      place([[u0 + a, 0.6], [u0 + a, 0.45], [u0 + a, 0.75], [u0 + a, 0.3], [u0, 0.6], [u0, 0.4]]
        .map(([u, t]) => P(u, g + b * t)).filter(onPhoto), `${fmt(b)} cm`, COLORS.label);
      for (const [p, q, text, color] of dims) {
        const at = (t) => P(p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t);
        place([0.5, 0.35, 0.65, 0.2, 0.8].map(at), text, color);
      }
    }
    ctx.restore();
  }

  global.Renderer = { create };
  global.Overlay = { draw: drawOverlay, fmt };
})(window);

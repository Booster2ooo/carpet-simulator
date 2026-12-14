// Geometry helpers: 3x3 matrices, homographies, hull / quad extraction, line fitting.
// 3x3 matrices are row-major arrays of 9 numbers: [a b c; d e f; g h i].
(function (global) {
  "use strict";

  function mul3(A, B) {
    const r = new Array(9);
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        r[i * 3 + j] = A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j];
      }
    }
    return r;
  }

  function inv3(m) {
    const [a, b, c, d, e, f, g, h, i] = m;
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
    const det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-300) throw new Error("Singular matrix");
    const k = 1 / det;
    return [
      A * k, -(b * i - c * h) * k, (b * f - c * e) * k,
      B * k, (a * i - c * g) * k, -(a * f - c * d) * k,
      C * k, -(a * h - b * g) * k, (a * e - b * d) * k,
    ];
  }

  function scale3(m, k) {
    return m.map((v) => v * k);
  }

  /** Projects (x, y) through m. Returns [X, Y, w] (w = homogeneous divisor, sign tells the side of the horizon). */
  function apply3(m, x, y) {
    const w = m[6] * x + m[7] * y + m[8];
    return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w, w];
  }

  /** Solves A x = b (A: n x n array of rows) by Gaussian elimination with partial pivoting. */
  function solve(A, b) {
    const n = b.length;
    const M = A.map((row, i) => [...row, b[i]]);
    for (let col = 0; col < n; col++) {
      let piv = col;
      for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
      if (Math.abs(M[piv][col]) < 1e-12) throw new Error("Degenerate point configuration");
      [M[col], M[piv]] = [M[piv], M[col]];
      for (let r = col + 1; r < n; r++) {
        const f = M[r][col] / M[col][col];
        if (f === 0) continue;
        for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
      }
    }
    const x = new Array(n);
    for (let r = n - 1; r >= 0; r--) {
      let s = M[r][n];
      for (let c = r + 1; c < n; c++) s -= M[r][c] * x[c];
      x[r] = s / M[r][r];
    }
    return x;
  }

  /** Similarity transform that moves points to their centroid and scales mean distance to sqrt(2) (Hartley normalization). */
  function normalizer(pts) {
    let cx = 0, cy = 0;
    for (const p of pts) { cx += p[0]; cy += p[1]; }
    cx /= pts.length; cy /= pts.length;
    let d = 0;
    for (const p of pts) d += Math.hypot(p[0] - cx, p[1] - cy);
    d /= pts.length;
    const s = d > 0 ? Math.SQRT2 / d : 1;
    return [s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1];
  }

  /** Homography H such that H * src[i] ~ dst[i] for 4 point pairs. */
  function homography(src, dst) {
    const Ts = normalizer(src), Td = normalizer(dst);
    const s = src.map((p) => apply3(Ts, p[0], p[1]));
    const d = dst.map((p) => apply3(Td, p[0], p[1]));
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = s[i], [X, Y] = d[i];
      A.push([x, y, 1, 0, 0, 0, -x * X, -y * X]); b.push(X);
      A.push([0, 0, 0, x, y, 1, -x * Y, -y * Y]); b.push(Y);
    }
    const h = solve(A, b);
    const Hn = [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
    const H = mul3(inv3(Td), mul3(Hn, Ts));
    return scale3(H, 1 / H[8]);
  }

  /** Convex hull (Andrew's monotone chain). Returns vertices in cyclic order. */
  function convexHull(points) {
    const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (pts.length < 3) return pts;
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [];
    for (const p of pts) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
      lower.push(p);
    }
    const upper = [];
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
      upper.push(p);
    }
    upper.pop(); lower.pop();
    return lower.concat(upper);
  }

  function triArea(a, b, c) {
    return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2;
  }

  function polygonArea(pts) {
    let s = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      s += a[0] * b[1] - b[0] * a[1];
    }
    return s / 2;
  }

  /** Greedily removes the hull vertex whose removal loses the least area until 4 remain. */
  function reduceToQuad(hull) {
    const pts = hull.slice();
    while (pts.length > 4) {
      const n = pts.length;
      let best = 0, bestA = Infinity;
      for (let i = 0; i < n; i++) {
        const a = triArea(pts[(i - 1 + n) % n], pts[i], pts[(i + 1) % n]);
        if (a < bestA) { bestA = a; best = i; }
      }
      pts.splice(best, 1);
    }
    return pts;
  }

  /** Least-squares (PCA) line through points: { cx, cy, dx, dy } with unit direction. */
  function fitLine(pts) {
    let mx = 0, my = 0;
    for (const p of pts) { mx += p[0]; my += p[1]; }
    mx /= pts.length; my /= pts.length;
    let sxx = 0, sxy = 0, syy = 0;
    for (const p of pts) {
      const dx = p[0] - mx, dy = p[1] - my;
      sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
    }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    return { cx: mx, cy: my, dx: Math.cos(ang), dy: Math.sin(ang) };
  }

  function intersectLines(l1, l2) {
    const cr = l1.dx * l2.dy - l1.dy * l2.dx;
    if (Math.abs(cr) < 1e-9) return null;
    const a = ((l2.cx - l1.cx) * l2.dy - (l2.cy - l1.cy) * l2.dx) / cr;
    return [l1.cx + a * l1.dx, l1.cy + a * l1.dy];
  }

  /**
   * Sub-pixel refinement of a quad: fits a line to the boundary samples along each side
   * (ignoring the ends, where corners are rounded or clipped) and intersects neighbouring lines.
   */
  function refineQuad(quad, samples, tol = 2.5) {
    const lines = [];
    for (let i = 0; i < 4; i++) {
      const a = quad[i], b = quad[(i + 1) % 4];
      const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
      const ux = dx / len, uy = dy / len;
      const sel = [];
      for (const p of samples) {
        const rx = p[0] - a[0], ry = p[1] - a[1];
        const t = (rx * ux + ry * uy) / len;
        const d = Math.abs(rx * uy - ry * ux);
        if (t > 0.08 && t < 0.92 && d < tol) sel.push(p);
      }
      lines.push(sel.length >= 8 ? fitLine(sel) : { cx: a[0], cy: a[1], dx: ux, dy: uy });
    }
    const out = [];
    for (let i = 0; i < 4; i++) {
      const p = intersectLines(lines[(i + 3) % 4], lines[i]);
      out.push(p && Math.hypot(p[0] - quad[i][0], p[1] - quad[i][1]) < 20 ? p : quad[i].slice());
    }
    return out;
  }

  /** End points of the principal axis of a point cloud. */
  function segmentFromPoints(pts) {
    const l = fitLine(pts);
    let tmin = Infinity, tmax = -Infinity;
    for (const p of pts) {
      const t = (p[0] - l.cx) * l.dx + (p[1] - l.cy) * l.dy;
      if (t < tmin) tmin = t;
      if (t > tmax) tmax = t;
    }
    return [
      [l.cx + tmin * l.dx, l.cy + tmin * l.dy],
      [l.cx + tmax * l.dx, l.cy + tmax * l.dy],
    ];
  }

  function distPointSegment(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  }

  /** True if the 4 points form a strictly convex quad (either winding). */
  function isConvexQuad(pts) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = pts[i], b = pts[(i + 1) % 4], c = pts[(i + 2) % 4];
      const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      if (Math.abs(cr) < 1e-12) return false;
      const s = Math.sign(cr);
      if (sign === 0) sign = s;
      else if (s !== sign) return false;
    }
    return true;
  }

  global.Geometry = {
    mul3, inv3, scale3, apply3, solve, homography,
    convexHull, reduceToQuad, refineQuad, fitLine, intersectLines,
    segmentFromPoints, distPointSegment, isConvexQuad, polygonArea,
  };
})(window);

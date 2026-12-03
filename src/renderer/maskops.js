'use strict';
/**
 * Operações sobre máscaras (Uint8Array W*H, 0 = removido, 255 = mantido).
 * Todas trabalham na resolução original da imagem.
 */
const MaskOps = (() => {
  /** Níveis: remapeia [low, high] -> [0, 255]. */
  function levels(src, dst, low, high) {
    if (low <= 0 && high >= 255) { dst.set(src); return dst; }
    const lut = new Uint8Array(256);
    const range = Math.max(1, high - low);
    for (let v = 0; v < 256; v++) lut[v] = Math.max(0, Math.min(255, Math.round(((v - low) / range) * 255)));
    for (let i = 0; i < src.length; i++) dst[i] = lut[src[i]];
    return dst;
  }

  /** Mínimo/máximo 1D (van Herk / Gil-Werman) em O(n), qualquer raio. */
  function minmax1D(line, n, r, isMax, pad, g, h, out) {
    const k = 2 * r + 1;
    const m = n + 2 * r;
    // linha com bordas preenchidas
    for (let j = 0; j < m; j++) {
      const i = j - r;
      pad[j] = i < 0 || i >= n ? (isMax ? 0 : 255) : line[i];
    }
    for (let j = 0; j < m; j++) {
      if (j % k === 0) g[j] = pad[j];
      else g[j] = isMax ? (pad[j] > g[j - 1] ? pad[j] : g[j - 1]) : (pad[j] < g[j - 1] ? pad[j] : g[j - 1]);
    }
    for (let j = m - 1; j >= 0; j--) {
      if (j === m - 1 || j % k === k - 1) h[j] = pad[j];
      else h[j] = isMax ? (pad[j] > h[j + 1] ? pad[j] : h[j + 1]) : (pad[j] < h[j + 1] ? pad[j] : h[j + 1]);
    }
    for (let i = 0; i < n; i++) {
      const a = h[i], b = g[i + k - 1];
      out[i] = isMax ? (a > b ? a : b) : (a < b ? a : b);
    }
  }

  /** Expande (r > 0) ou contrai (r < 0) a máscara. Elemento estruturante aproximadamente circular (2 passes). */
  function morph(mask, W, H, r) {
    if (!r) return mask;
    const isMax = r > 0;
    let rad = Math.abs(Math.round(r));
    // duas passagens com raios menores (quadrado + "diamante" aproxima melhor um círculo)
    const passes = rad >= 3 ? [Math.ceil(rad * 0.6), rad - Math.ceil(rad * 0.6)] : [rad];
    let cur = mask;
    for (const pr of passes) {
      if (pr <= 0) continue;
      cur = morphSquare(cur, W, H, pr, isMax);
    }
    return cur;
  }

  function morphSquare(src, W, H, r, isMax) {
    const L = Math.max(W, H);
    const pad = new Uint8Array(L + 2 * r), g = new Uint8Array(L + 2 * r), h = new Uint8Array(L + 2 * r);
    const line = new Uint8Array(L), out = new Uint8Array(L);
    const tmp = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const row = src.subarray(y * W, y * W + W);
      minmax1D(row, W, r, isMax, pad, g, h, out);
      tmp.set(out.subarray(0, W), y * W);
    }
    const dst = new Uint8Array(W * H);
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) line[y] = tmp[y * W + x];
      minmax1D(line, H, r, isMax, pad, g, h, out);
      for (let y = 0; y < H; y++) dst[y * W + x] = out[y];
    }
    return dst;
  }

  /** Raios de 3 caixas que aproximam uma gaussiana com sigma s. */
  function boxesForGauss(sigma, n = 3) {
    const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
    let wl = Math.floor(wIdeal);
    if (wl % 2 === 0) wl--;
    const wu = wl + 2;
    const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
    const m = Math.round(mIdeal);
    const sizes = [];
    for (let i = 0; i < n; i++) sizes.push(((i < m ? wl : wu) - 1) / 2);
    return sizes;
  }

  /** Média em caixa 1D com bordas replicadas, sobre Float32Array (in: src, out: dst), por linha ou coluna. */
  function boxH(src, dst, W, H, r) {
    if (r <= 0) { dst.set(src); return; }
    const inv = 1 / (2 * r + 1);
    for (let y = 0; y < H; y++) {
      const o = y * W;
      let acc = src[o] * (r + 1);
      for (let i = 1; i <= r; i++) acc += src[o + Math.min(i, W - 1)];
      for (let x = 0; x < W; x++) {
        dst[o + x] = acc * inv;
        const add = src[o + Math.min(x + r + 1, W - 1)];
        const sub = src[o + Math.max(x - r, 0)];
        acc += add - sub;
      }
    }
  }
  function boxV(src, dst, W, H, r) {
    if (r <= 0) { dst.set(src); return; }
    const inv = 1 / (2 * r + 1);
    const acc = new Float64Array(W);
    for (let x = 0; x < W; x++) {
      let a = src[x] * (r + 1);
      for (let i = 1; i <= r; i++) a += src[Math.min(i, H - 1) * W + x];
      acc[x] = a;
    }
    for (let y = 0; y < H; y++) {
      const o = y * W;
      const addRow = Math.min(y + r + 1, H - 1) * W;
      const subRow = Math.max(y - r, 0) * W;
      for (let x = 0; x < W; x++) {
        dst[o + x] = acc[x] * inv;
        acc[x] += src[addRow + x] - src[subRow + x];
      }
    }
  }
  /** Filtro de média (2D) */
  function boxMean(src, W, H, r, tmp, dst) {
    tmp = tmp || new Float32Array(W * H);
    dst = dst || new Float32Array(W * H);
    boxH(src, tmp, W, H, r);
    boxV(tmp, dst, W, H, r);
    return dst;
  }

  /** Desfoque gaussiano aproximado sobre a máscara. */
  function feather(mask, W, H, sigma) {
    if (sigma <= 0) return mask;
    const a = Float32Array.from(mask);
    const b = new Float32Array(W * H);
    for (const r of boxesForGauss(sigma)) {
      boxH(a, b, W, H, r);
      boxV(b, a, W, H, r);
    }
    const out = new Uint8Array(W * H);
    for (let i = 0; i < out.length; i++) out[i] = a[i] + 0.5;
    return out;
  }

  /** Pipeline de ajustes: níveis -> contrair/expandir -> suavizar */
  function adjust(base, W, H, { low, high, shift, featherPx }) {
    let m = levels(base, new Uint8Array(base.length), low, high);
    if (shift) m = morph(m, W, H, shift);
    if (featherPx > 0) m = feather(m, W, H, featherPx);
    return m;
  }

  /**
   * Filtro guiado colorido (He et al.), calculado numa escala reduzida e aplicado na resolução total.
   * Faz a borda da máscara "grudar" nas bordas reais da imagem (cabelo, pelos, contornos finos).
   * Só altera pixels próximos da borda (onde a máscara não é 0 nem 255 na vizinhança).
   */
  function guidedRefine(rgba, mask, W, H, radius, eps) {
    const s = Math.max(1, Math.ceil(Math.max(W, H) / 1600));
    const w = Math.ceil(W / s), h = Math.ceil(H / s), n = w * h;
    const r = Math.max(1, Math.round(radius / s));

    // Redução por média de área
    const R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n), P = new Float32Array(n);
    const cnt = new Float32Array(n);
    for (let y = 0; y < H; y++) {
      const ly = Math.floor(y / s) * w;
      for (let x = 0; x < W; x++) {
        const li = ly + Math.floor(x / s);
        const i = y * W + x;
        R[li] += rgba[i * 4];
        G[li] += rgba[i * 4 + 1];
        B[li] += rgba[i * 4 + 2];
        P[li] += mask[i];
        cnt[li]++;
      }
    }
    for (let i = 0; i < n; i++) {
      const c = 1 / (255 * cnt[i]);
      R[i] *= c; G[i] *= c; B[i] *= c; P[i] *= c;
    }

    const tmp = new Float32Array(n);
    const prod = new Float32Array(n);
    const mean = (src) => boxMean(src, w, h, r, tmp);
    const meanProd = (a, b) => { for (let i = 0; i < n; i++) prod[i] = a[i] * b[i]; return boxMean(prod, w, h, r, tmp); };

    const mR = mean(R), mG = mean(G), mB = mean(B), mP = mean(P);
    const mRP = meanProd(R, P), mGP = meanProd(G, P), mBP = meanProd(B, P);
    const vRR = meanProd(R, R), vRG = meanProd(R, G), vRB = meanProd(R, B);
    const vGG = meanProd(G, G), vGB = meanProd(G, B), vBB = meanProd(B, B);

    const aR = new Float32Array(n), aG = new Float32Array(n), aB = new Float32Array(n), bb = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const mr = mR[i], mg = mG[i], mb = mB[i], mp = mP[i];
      const cR = mRP[i] - mr * mp, cG = mGP[i] - mg * mp, cB = mBP[i] - mb * mp;
      const s11 = vRR[i] - mr * mr + eps, s12 = vRG[i] - mr * mg, s13 = vRB[i] - mr * mb;
      const s22 = vGG[i] - mg * mg + eps, s23 = vGB[i] - mg * mb, s33 = vBB[i] - mb * mb + eps;
      // inversa da matriz 3x3 simétrica
      const i11 = s22 * s33 - s23 * s23, i12 = s13 * s23 - s12 * s33, i13 = s12 * s23 - s13 * s22;
      const i22 = s11 * s33 - s13 * s13, i23 = s13 * s12 - s11 * s23, i33 = s11 * s22 - s12 * s12;
      const det = s11 * i11 + s12 * i12 + s13 * i13;
      const id = det !== 0 ? 1 / det : 0;
      const ar = (i11 * cR + i12 * cG + i13 * cB) * id;
      const ag = (i12 * cR + i22 * cG + i23 * cB) * id;
      const ab = (i13 * cR + i23 * cG + i33 * cB) * id;
      aR[i] = ar; aG[i] = ag; aB[i] = ab;
      bb[i] = mp - ar * mr - ag * mg - ab * mb;
    }
    const AR = Float32Array.from(mean(aR)), AG = Float32Array.from(mean(aG)), AB = Float32Array.from(mean(aB));
    const BB = Float32Array.from(mean(bb));
    const MP = mP; // média da máscara: define a faixa de borda

    // Pré-cálculo de índices/pesos bilineares por coluna
    const x0 = new Int32Array(W), x1 = new Int32Array(W), wx = new Float32Array(W);
    for (let x = 0; x < W; x++) {
      let fx = (x + 0.5) / s - 0.5;
      if (fx < 0) fx = 0;
      const ix = Math.min(Math.floor(fx), w - 1);
      x0[x] = ix; x1[x] = Math.min(ix + 1, w - 1); wx[x] = Math.min(1, fx - ix);
    }
    const out = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      let fy = (y + 0.5) / s - 0.5;
      if (fy < 0) fy = 0;
      const iy = Math.min(Math.floor(fy), h - 1);
      const r0 = iy * w, r1 = Math.min(iy + 1, h - 1) * w;
      const wy = Math.min(1, fy - iy);
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const a = r0 + x0[x], b = r0 + x1[x], c = r1 + x0[x], d = r1 + x1[x];
        const fx = wx[x];
        const w00 = (1 - fx) * (1 - wy), w01 = fx * (1 - wy), w10 = (1 - fx) * wy, w11 = fx * wy;
        const mp = MP[a] * w00 + MP[b] * w01 + MP[c] * w10 + MP[d] * w11;
        if (mp <= 0.003 || mp >= 0.997) { out[i] = mask[i]; continue; }
        const ar = AR[a] * w00 + AR[b] * w01 + AR[c] * w10 + AR[d] * w11;
        const ag = AG[a] * w00 + AG[b] * w01 + AG[c] * w10 + AG[d] * w11;
        const ab = AB[a] * w00 + AB[b] * w01 + AB[c] * w10 + AB[d] * w11;
        const bv = BB[a] * w00 + BB[b] * w01 + BB[c] * w10 + BB[d] * w11;
        let q = (ar * rgba[i * 4] + ag * rgba[i * 4 + 1] + ab * rgba[i * 4 + 2]) / 255 + bv;
        // transição suave entre a faixa de borda e as áreas sólidas
        const band = Math.min(1, Math.min(mp, 1 - mp) / 0.05);
        q = q * band + (mask[i] / 255) * (1 - band);
        out[i] = q <= 0 ? 0 : q >= 1 ? 255 : Math.round(q * 255);
      }
    }
    return out;
  }

  /** Seleção por cor (varinha mágica). Retorna { sel: Uint8Array, x0,y0,x1,y1 } */
  function colorSelect(rgba, W, H, sx, sy, tol, contiguous) {
    const sel = new Uint8Array(W * H);
    const si = (sy * W + sx) * 4;
    const r0 = rgba[si], g0 = rgba[si + 1], b0 = rgba[si + 2];
    const match = (p) => {
      const o = p * 4;
      return Math.abs(rgba[o] - r0) <= tol && Math.abs(rgba[o + 1] - g0) <= tol && Math.abs(rgba[o + 2] - b0) <= tol;
    };
    let X0 = W, Y0 = H, X1 = -1, Y1 = -1;
    const mark = (p) => {
      sel[p] = 255;
      const x = p % W, y = (p / W) | 0;
      if (x < X0) X0 = x; if (x > X1) X1 = x; if (y < Y0) Y0 = y; if (y > Y1) Y1 = y;
    };
    if (!contiguous) {
      for (let p = 0; p < W * H; p++) if (match(p)) mark(p);
    } else {
      let stack = new Int32Array(1 << 16), sp = 0;
      const visited = new Uint8Array(W * H);
      const push = (p) => {
        if (sp >= stack.length) { const ns = new Int32Array(stack.length * 2); ns.set(stack); stack = ns; }
        stack[sp++] = p;
      };
      push(sy * W + sx); visited[sy * W + sx] = 1;
      while (sp) {
        const p = stack[--sp];
        if (!match(p)) continue;
        mark(p);
        const x = p % W;
        if (x > 0 && !visited[p - 1]) { visited[p - 1] = 1; push(p - 1); }
        if (x < W - 1 && !visited[p + 1]) { visited[p + 1] = 1; push(p + 1); }
        if (p >= W && !visited[p - W]) { visited[p - W] = 1; push(p - W); }
        if (p < W * (H - 1) && !visited[p + W]) { visited[p + W] = 1; push(p + W); }
      }
    }
    if (X1 < 0) return null;
    return { sel, x0: X0, y0: Y0, x1: X1, y1: Y1 };
  }

  /** Remove manchas soltas pequenas e fecha furos pequenos. */
  function removeIslands(mask, W, H, minArea) {
    const N = W * H;
    const out = new Uint8Array(mask);
    const visited = new Uint8Array(N);
    const list = new Int32Array(N);
    for (const fg of [true, false]) {
      visited.fill(0);
      for (let start = 0; start < N; start++) {
        if (visited[start] || (out[start] >= 128) !== fg) continue;
        let len = 0, head = 0, touchesBorder = false;
        list[len++] = start; visited[start] = 1;
        while (head < len) {
          const p = list[head++];
          const x = p % W, y = (p / W) | 0;
          if (x === 0 || y === 0 || x === W - 1 || y === H - 1) touchesBorder = true;
          const nb = [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1];
          for (const q of nb) {
            if (q < 0 || visited[q] || (out[q] >= 128) !== fg) continue;
            visited[q] = 1; list[len++] = q;
          }
        }
        if (len < minArea && (fg || !touchesBorder)) {
          const v = fg ? 0 : 255;
          for (let k = 0; k < len; k++) out[list[k]] = v;
        }
      }
    }
    return out;
  }

  /**
   * Descontaminação de cores: nas bordas semitransparentes, a cor do fundo antigo "vaza" para o objeto.
   * Estima a cor do objeto propagando as cores de pixels opacos vizinhos para dentro da faixa de borda.
   */
  function decontaminate(rgba, mask, W, H, maxDist = 16) {
    const N = W * H;
    const out = new Uint8ClampedArray(rgba);
    const pure = new Uint8ClampedArray(rgba); // cores "puras" estimadas do objeto (usadas na propagação)
    const known = new Uint8Array(N);
    const OPAQUE = 245;
    for (let i = 0; i < N; i++) if (mask[i] >= OPAQUE) known[i] = 1;
    const inBand = (i) => mask[i] > 0 && mask[i] < OPAQUE;
    // primeira camada: pixels da faixa vizinhos de pixels conhecidos
    let layer = [];
    const queued = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      if (!inBand(i)) continue;
      const x = i % W, y = (i / W) | 0;
      if ((x > 0 && known[i - 1]) || (x < W - 1 && known[i + 1]) || (y > 0 && known[i - W]) || (y < H - 1 && known[i + W])) {
        layer.push(i); queued[i] = 1;
      }
    }
    const est = new Float32Array(4);
    for (let d = 0; d < maxDist && layer.length; d++) {
      const colors = new Uint8ClampedArray(layer.length * 3);
      for (let k = 0; k < layer.length; k++) {
        const i = layer[k], x = i % W, y = (i / W) | 0;
        est[0] = est[1] = est[2] = est[3] = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= H) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx; if (xx < 0 || xx >= W || (!dx && !dy)) continue;
            const j = yy * W + xx;
            if (!known[j]) continue;
            const wgt = (mask[j] + 1) / 256;
            est[0] += pure[j * 4] * wgt; est[1] += pure[j * 4 + 1] * wgt; est[2] += pure[j * 4 + 2] * wgt; est[3] += wgt;
          }
        }
        if (est[3] > 0) {
          colors[k * 3] = est[0] / est[3]; colors[k * 3 + 1] = est[1] / est[3]; colors[k * 3 + 2] = est[2] / est[3];
        } else {
          colors[k * 3] = out[i * 4]; colors[k * 3 + 1] = out[i * 4 + 1]; colors[k * 3 + 2] = out[i * 4 + 2];
        }
      }
      const next = [];
      for (let k = 0; k < layer.length; k++) {
        const i = layer[k];
        const a = mask[i] / 255;
        pure[i * 4] = colors[k * 3]; pure[i * 4 + 1] = colors[k * 3 + 1]; pure[i * 4 + 2] = colors[k * 3 + 2];
        // mistura: quanto mais transparente, mais usamos a cor estimada do objeto
        out[i * 4] = colors[k * 3] * (1 - a) + rgba[i * 4] * a;
        out[i * 4 + 1] = colors[k * 3 + 1] * (1 - a) + rgba[i * 4 + 1] * a;
        out[i * 4 + 2] = colors[k * 3 + 2] * (1 - a) + rgba[i * 4 + 2] * a;
        known[i] = 1;
      }
      for (const i of layer) {
        const x = i % W, y = (i / W) | 0;
        const nb = [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1];
        for (const q of nb) if (q >= 0 && !queued[q] && !known[q] && inBand(q)) { queued[q] = 1; next.push(q); }
      }
      layer = next;
    }
    return out;
  }

  return { levels, morph, feather, adjust, guidedRefine, colorSelect, removeIslands, decontaminate };
})();

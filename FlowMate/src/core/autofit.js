/* Automatic axis framing.
 *
 * A parameter's transform type (lin / log / logicle / arcsinh) is global — it is a property
 * of the channel. Its range is per plot: each view is framed on the population it shows,
 * pooled across every well, so opening a gate zooms onto the events inside it.
 */
(function (FM) {
  'use strict';
  const T = FM.transforms;

  function niceFloor(v) {
    if (!(v > 0)) return 0;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    const m = v / p;
    const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    let best = 1;
    for (const s of steps) if (s <= m + 1e-9) best = s;
    return best * p;
  }

  /** Round up to a readable axis end with finer steps than niceCeil (1.4M, 700K, 1.8M…). */
  function fineCeil(v) {
    if (!(v > 0)) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    const m = v / p;
    const steps = [1, 1.2, 1.4, 1.5, 1.6, 1.8, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 9, 10];
    for (const s of steps) if (m <= s + 1e-9) return s * p;
    return 10 * p;
  }

  /**
   * Values of `param` in population `popId`, pooled across wells (excluded wells skipped),
   * subsampled to about `cap` values in total, sorted ascending.
   */
  function pooled(ws, popId, param, cap) {
    cap = cap || 60000;
    const S = ws.samples.filter(s => !ws.wellInfo(s.key).excluded && s.data[param]);
    const out = [];
    if (!S.length) return out;
    const per = Math.max(200, Math.floor(cap / S.length));
    S.forEach(s => {
      const idx = ws.indices(s, popId);
      const col = s.data[param];
      const step = Math.max(1, Math.floor(idx.length / per));
      for (let i = 0; i < idx.length; i += step) {
        const v = col[idx[i]];
        if (Number.isFinite(v)) out.push(v);
      }
    });
    return out.sort((a, b) => a - b);
  }

  /** A spec of `type` framing the sorted `values`. `base` supplies non-range settings. */
  function fitSpec(type, values, base) {
    const q = p => T.quantile(values, p);
    if (!values.length) return null;
    if (type === 'lin') {
      // frame the bulk: long scatter tails (aggregates, clumps) would otherwise squash the
      // population into a corner; events past the edge pile on the frame and stay gateable
      const lo = q(0.002), hi = q(0.975) * 1.12;
      const span = Math.max(hi - lo, Math.abs(hi) * 1e-3, 1e-9);
      // keep the origin in view when the data start near it (scatter convention, and the
      // singlet diagonal runs through it); otherwise frame the population tightly
      const min = lo >= 0 && lo < 0.35 * hi ? 0 : (lo >= 0 ? niceFloor(lo - 0.08 * span) : -T.niceCeil(-(lo - 0.08 * span)));
      const max = fineCeil(hi + 0.04 * (hi - min));
      return { type: 'lin', min, max: max > min ? max : min + 1 };
    }
    if (type === 'log') {
      const pos = values.filter(v => v > 0);
      if (!pos.length) return { type: 'log', min: 1, max: 1e5 };
      const lo = T.quantile(pos, 0.005), hi = T.quantile(pos, 0.999);
      return { type: 'log', min: Math.pow(10, Math.floor(Math.log10(lo / 2))), max: Math.pow(10, Math.ceil(Math.log10(hi * 1.2))) };
    }
    if (type === 'logicle') {
      const hi = q(0.999);
      const Tt = T.niceCeil(Math.max(hi * 1.3, 10));
      const pos = values.filter(v => v > 0);
      const neg = values.filter(v => v < 0);
      let W = neg.length >= 20 ? T.autoLogicleW(values, Tt, 4.5) : 0.5;
      // the lowest decade worth showing: a little below the bottom of the positive data
      const lowPos = pos.length ? T.quantile(pos, 0.005) / 4 : 1;
      const decades = Math.log10(Tt / Math.max(1, lowPos));
      let M = Math.max(2.5, Math.min(8, Math.round((decades + W) * 10) / 10));
      if (neg.length >= 20) {
        // negative spread: widen the linear region so the compensated negatives stay readable
        W = Math.min(M / 2 - 0.05, T.autoLogicleW(values, Tt, M));
      }
      W = Math.max(0, Math.min(W, M / 2 - 0.05));
      return { type: 'logicle', T: Tt, W: Math.round(W * 100) / 100, M, A: 0 };
    }
    if (type === 'asinh') {
      const lo = q(0.001), hi = q(0.999);
      return { type: 'asinh', cofactor: (base && base.cofactor) || 150, min: Math.min(0, lo), max: T.niceCeil(hi * 1.2) };
    }
    return null;
  }

  /** Framed spec for `param` in population `popId`, keeping the parameter's global type. */
  /** Frame `param` on population `popId`, in the channel's transform or in `type` (a plot's own). */
  function fitScale(ws, popId, param, type) {
    const g = ws.scaleSpec(param);
    const vals = pooled(ws, popId, param);
    if (vals.length < 30) return null;
    const spec = fitSpec(type || g.type, vals, type && type !== g.type ? {} : g);
    if (spec && spec.type === 'logicle') {
      try { new T.Logicle(spec.T, spec.W, spec.M, spec.A || 0); } catch (_) { return null; }
    }
    return spec;
  }

  /** The smallest and largest finite value of `param` in population `popId`, over every event
   *  of every included well (no subsampling, so the true extremes are found). `posOnly` skips
   *  values ≤ 0 (for a log axis). */
  function extremes(ws, popId, param, posOnly) {
    let lo = Infinity, hi = -Infinity;
    ws.samples.forEach(s => {
      const col = s.data[param];
      if (!col || ws.wellInfo(s.key).excluded) return;
      const idx = ws.indices(s, popId);
      for (let i = 0; i < idx.length; i++) {
        const v = col[idx[i]];
        if (!Number.isFinite(v) || (posOnly && v <= 0)) continue;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    });
    return hi >= lo ? { lo, hi } : null;
  }

  /**
   * Frame a plot tightly on every event of population `popId`, both axes at once: the smallest
   * value sits exactly at the plot's lower-left corner and the largest `pad` (default 1%) of the
   * axis span short of the far edge.
   *
   * Linear, log and arcsinh axes get that range outright (log and arcsinh measured on the plot).
   * A logicle, hyperlog or biex axis has its bottom fixed by the transform's shape, so its top is
   * set to the largest value and the plot is framed with a zoom window from the smallest one.
   *
   * → { specs: { [param]: spec }, win: { x0, x1, y0, y1 } | null } — win null when the ranges
   *   alone do it; null when there are no events.
   */
  function fitCorner(ws, popId, params, pad) {
    pad = pad == null ? 0.01 : pad;
    const specs = {}, wins = [];
    let needWin = false;
    for (const param of params) {
      const spec = ws.viewScale(popId, param);
      if (!spec) return null;
      const e = extremes(ws, popId, param, spec.type === 'log');
      if (!e) return null;
      const out = Object.assign({}, spec);
      const t = spec.type;
      if (t === 'lin') {
        const span = Math.max(e.hi - e.lo, Math.abs(e.hi) * 1e-3, 1e-9);
        out.min = e.lo; out.max = e.lo + span * (1 + pad);
        wins.push([0, 1]);
      } else if (t === 'log') {
        const a = Math.log10(e.lo), b = Math.log10(e.hi), span = Math.max(b - a, 1e-3);
        out.min = e.lo; out.max = Math.pow(10, a + span * (1 + pad));
        wins.push([0, 1]);
      } else if (t === 'asinh') {
        const c = spec.cofactor || 150;
        const a = Math.asinh(e.lo / c), b = Math.asinh(e.hi / c), span = Math.max(b - a, 1e-6);
        out.min = e.lo; out.max = c * Math.sinh(a + span * (1 + pad));
        wins.push([0, 1]);
      } else if (t === 'logicle' || t === 'hyperlog' || t === 'biex') {
        if (!(e.hi > 0)) return null;
        if (t === 'biex') out.max = e.hi; else out.T = e.hi;
        if (t === 'logicle') {
          // a lower top can leave W or A out of range for M: shrink them until it is valid
          for (let k = 0; k < 40; k++) {
            try { new T.Logicle(out.T, out.W, out.M, out.A || 0); break; } catch (_) { out.W = Math.max(0, out.W * 0.8); out.A = (out.A || 0) * 0.8; }
          }
        }
        const sc = T.makeScale(out);
        const t0 = sc.fwd(e.lo), t1 = sc.fwd(e.hi);
        wins.push([t0, t0 + (t1 - t0) * (1 + pad)]);
        needWin = true;
      } else return null;
      specs[param] = out;
    }
    const win = needWin ? { x0: wins[0][0], x1: wins[0][1], y0: wins[1] ? wins[1][0] : 0, y1: wins[1] ? wins[1][1] : 1 } : null;
    return { specs, win };
  }

  /** A logicle, hyperlog or biex spec with its top moved to `hi` (logicle W and A shrunk until valid). */
  function withTop(spec, hi) {
    const out = Object.assign({}, spec);
    if (!(hi > 0)) return out;
    if (spec.type === 'biex') out.max = hi; else out.T = hi;
    if (spec.type === 'logicle') {
      for (let k = 0; k < 40; k++) {
        try { new T.Logicle(out.T, out.W, out.M, out.A || 0); break; } catch (_) { out.W = Math.max(0, out.W * 0.8); out.A = (out.A || 0) * 0.8; }
      }
    }
    return out;
  }

  /**
   * The scales for a box drawn on the plot: each axis then shows exactly the box's span.
   * box: { x0, x1, y0, y1 } in plot (display) units of the current scales, as P.fromPx gives them;
   * a histogram's box is read on x only. Linear, log and arcsinh axes get the box's values as
   * their range; a logicle, hyperlog or biex axis gets its top there and a zoom window for the rest.
   * → { specs: { [param]: spec }, win } like fitCorner; null when a spec is missing.
   */
  function scaleToBox(ws, popId, params, box) {
    const specs = {}, wins = [];
    let needWin = false;
    for (let i = 0; i < params.length; i++) {
      const param = params[i], spec = ws.viewScale(popId, param);
      if (!spec) return null;
      const t0 = Math.min(i ? box.y0 : box.x0, i ? box.y1 : box.x1), t1 = Math.max(i ? box.y0 : box.x0, i ? box.y1 : box.x1);
      const sc = T.makeScale(spec);
      const lo = sc.inv(t0), hi = sc.inv(t1);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > lo)) return null;
      let out;
      if (spec.type === 'lin' || spec.type === 'log' || spec.type === 'asinh') {
        out = Object.assign({}, spec, { min: lo, max: hi });
        wins.push([0, 1]);
      } else {
        out = withTop(spec, hi);
        const s2 = T.makeScale(out);
        wins.push([s2.fwd(lo), s2.fwd(hi)]);
        needWin = true;
      }
      specs[param] = out;
    }
    const win = needWin ? { x0: wins[0][0], x1: wins[0][1], y0: wins[1] ? wins[1][0] : 0, y1: wins[1] ? wins[1][1] : 1 } : null;
    return { specs, win };
  }

  FM.autofit = { pooled, fitSpec, fitScale, niceFloor, extremes, fitCorner, scaleToBox };
})(FM);

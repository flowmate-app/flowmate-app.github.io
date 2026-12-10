/* Export an analysis as a Python script that repeats it with FlowKit.
 *
 * FlowKit (White et al., Front. Immunol. 2021; github.com/whitews/FlowKit) is the open-source
 * Python library that implements the ISAC Gating-ML 2.0 standard. The script it gets is meant to
 * be read: one setting to edit (where the FCS files are), then numbered sections in the order of
 * a flow analysis — samples, compensation, scales, gates, gating, statistics — each commented.
 *
 * What makes the numbers the same as FlowMate's:
 *   - gates are written in instrument units, each with the scale it was drawn on; FlowKit
 *     evaluates a polygon or an ellipse on that scale, as FlowMate does. FlowMate's scales are
 *     FlowKit's transforms up to a straight-line rescaling (biex: FlowKit's channel = 4096 × ours),
 *     so a shape drawn on one is the same shape on the other.
 *   - compensation: the files' own matrices ('FCS'), none, or the analysis's matrix with any hand
 *     corrections folded in (S' = (I + A) S); spectral unmixing is written out in NumPy.
 *   - statistics use the definitions in stats.js (linear-interpolated quantiles, SD with n − 1,
 *     geometric mean over positive values, FlowJo's robust CV).
 *
 * exportPython(ws) → { code, filename, warnings }
 */
(function (FM) {
  'use strict';

  // ------------------------------------------------------------- literals
  /** A Python string literal. JSON's escapes are all valid in Python. */
  const str = s => JSON.stringify(String(s));
  /** A Python number literal; None for a missing value. */
  function num(v) {
    if (v == null || Number.isNaN(v)) return 'None';
    if (v === Infinity) return 'float("inf")';
    if (v === -Infinity) return '-float("inf")';
    const s = String(+(+v).toPrecision(12));
    return s.indexOf('e') >= 0 ? s.replace('e+', 'e') : s;
  }
  const list = (a, f) => '[' + a.map(f || num).join(', ') + ']';
  const pad = (s, n) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
  const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'analysis';

  // --------------------------------------------------------------- scales
  const SCALE_WORD = { lin: 'linear', log: 'log', logicle: 'logicle', asinh: 'arcsinh', hyperlog: 'hyperlog', biex: 'biex' };

  /** The FlowKit transform for a FlowMate scale, as Python source; null for linear. */
  function transformCode(spec) {
    if (!spec || spec.type === 'lin') return null;
    if (spec.type === 'log') return 'fk.transforms.LogTransform(param_t=' + num(spec.max) + ', param_m=' + num(Math.log10(spec.max / spec.min)) + ')';
    if (spec.type === 'logicle') return 'fk.transforms.LogicleTransform(param_t=' + num(spec.T) + ', param_w=' + num(spec.W) + ', param_m=' + num(spec.M) + ', param_a=' + num(spec.A || 0) + ')';
    if (spec.type === 'hyperlog') return 'fk.transforms.HyperlogTransform(param_t=' + num(spec.T) + ', param_w=' + num(spec.W) + ', param_m=' + num(spec.M) + ', param_a=' + num(spec.A || 0) + ')';
    if (spec.type === 'asinh') {
      // FlowMate's arcsinh (cofactor c, from min to max) is Gating-ML's fasinh with these parameters
      const c = spec.cofactor;
      return 'fk.transforms.AsinhTransform(param_t=' + num(spec.max) + ', param_m=' + num(Math.asinh(spec.max / c) / Math.LN10) + ', param_a=' + num(-Math.asinh(spec.min / c) / Math.LN10) + ')';
    }
    if (spec.type === 'biex') return 'fk.transforms.WSPBiexTransform(negative=' + num(spec.neg || 0) + ', width=' + num(spec.width) + ', positive=' + num(spec.pos) + ', max_value=' + num(spec.max) + ')';
    return undefined;
  }

  /** FlowMate's plot position t = a · z + b, where z is FlowKit's transformed value. */
  function affine(spec) {
    if (!spec || spec.type === 'lin') { const w = (spec && spec.max - spec.min) || 1; return { a: 1 / w, b: -(spec ? spec.min : 0) / w }; }
    if (spec.type === 'biex') return { a: 1 / 4096, b: 0 };
    return { a: 1, b: 0 };
  }

  function describeScale(spec) {
    if (!spec || spec.type === 'lin') return 'linear';
    const f = v => String(+(+v).toPrecision(4));
    if (spec.type === 'logicle') return 'logicle (T ' + f(spec.T) + ', W ' + f(spec.W) + ', M ' + f(spec.M) + (spec.A ? ', A ' + f(spec.A) : '') + ')';
    if (spec.type === 'log') return 'log (' + f(spec.min) + ' to ' + f(spec.max) + ')';
    if (spec.type === 'asinh') return 'arcsinh (cofactor ' + f(spec.cofactor) + ')';
    if (spec.type === 'biex') return 'biex (width ' + f(spec.width) + ', ' + f(spec.pos) + ' decades)';
    return SCALE_WORD[spec.type] || spec.type;
  }

  // --------------------------------------------------------------- export
  function exportPython(ws, opts) {
    opts = opts || {};
    const doc = ws.doc;
    const warnings = [];
    const L = [];                       // the script, line by line
    const w = (...lines) => { lines.forEach(l => L.push(l)); };
    const today = opts.date || new Date().toISOString().slice(0, 10);
    const samples = ws.samples;
    const fileOf = s => s.name;
    const groupName = id => (ws.group(id) || {}).name || id;

    // ---- populations: path strings, the FlowJo way ("Cells/Singlets/CD4+")
    const gates = doc.gates.slice();
    const byId = new Map(gates.map(g => [g.id, g]));
    const pathOf = id => (id ? ws.gatePath(id).map(g => g.name).join('/') : 'All events');
    if (gates.some(g => g.name.indexOf('/') >= 0)) warnings.push('A population name holds "/", which also separates the levels of a population path in the script; the names are kept as they are.');

    // order: a gate after its parent and after the gates a Boolean gate combines
    const ordered = [], seen = new Set();
    const visit = g => {
      if (!g || seen.has(g.id)) return;
      seen.add(g.id);
      if (g.parent) visit(byId.get(g.parent));
      if (g.type === 'bool') g.bool.terms.forEach(t => visit(byId.get(t.id)));
      ordered.push(g);
    };
    gates.forEach(visit);

    // ---- compensation
    const comp = doc.comp || FM.comp.defaultComp();
    const mat = comp.active !== 'file' && comp.active !== 'none' ? FM.comp.matrixById(ws, comp.active) : null;
    const mode = comp.active === 'none' || (!mat && comp.active !== 'file') ? 'none' : mat ? (mat.kind === 'spectral' ? 'spectral' : 'matrix') : 'file';
    const fileSpillChannels = new Set();
    samples.forEach(s => { if (s.spill) s.spill.params.forEach(p => fileSpillChannels.add(p)); });
    const noFileMatrix = mode === 'file' && !fileSpillChannels.size;
    const compMode = noFileMatrix ? 'none' : mode;

    // ---- scales used by polygons and ellipses (rectangles, ranges and quadrants need none)
    const scales = [];                  // { id, spec, code }
    function scaleId(param, spec) {
      const code = transformCode(spec);
      if (code == null) return null;
      if (code === undefined) { warnings.push('The ' + spec.type + ' scale of ' + param + ' has no FlowKit equivalent.'); return null; }
      let s = scales.find(x => x.code === code && x.param === param);
      if (!s) {
        const base = param + ' ' + (SCALE_WORD[spec.type] || spec.type);
        let id = base, k = 2;
        while (scales.some(x => x.id === id)) id = base + ' ' + (k++);
        s = { id, param, spec, code };
        scales.push(s);
      }
      return s.id;
    }

    // ---- gates as Python
    const gateBlocks = [];
    const custom = [];                  // per-well copies
    const scoped = [];
    const doneQuads = new Set();

    function dimCode(param, opt) {
      opt = opt || {};
      const args = [str(param)];
      if (opt.scale) args.push('scale=' + str(opt.scale));
      if (opt.low != null && Number.isFinite(opt.low)) args.push('low=' + num(opt.low));
      if (opt.high != null && Number.isFinite(opt.high)) args.push('high=' + num(opt.high));
      if (opt.raw) args.push('compensated=False');
      return 'axis(' + args.join(', ') + ')';
    }
    const rawAxis = (g, which) => !!(g.uncomp && g.uncomp.indexOf(which) >= 0);
    const extraDims = g => (g.extra || []).map(c => dimCode(c.p, { low: c.lo, high: c.hi }));

    /** The FlowKit gate for g (with geometry `geo`, a per-well copy or the shared gate) as Python lines. */
    function shapeCode(g, geo, name) {
      const out = [];
      const comp = g.outside ? ', use_complement=True' : '';
      if (geo.type === 'range') {
        const [lo, hi] = FM.gating.span(geo.range.lo, geo.range.hi);
        out.push('fk.gates.RectangleGate(' + str(name) + ', dimensions=[',
          '    ' + [dimCode(g.x, { low: lo, high: hi, raw: rawAxis(g, 'x') })].concat(extraDims(g)).join(',\n    ') + ']' + comp + ')');
      } else if (geo.type === 'rect') {
        const [x0, x1] = FM.gating.span(geo.rect.x0, geo.rect.x1), [y0, y1] = FM.gating.span(geo.rect.y0, geo.rect.y1);
        out.push('fk.gates.RectangleGate(' + str(name) + ', dimensions=[',
          '    ' + [dimCode(g.x, { low: x0, high: x1, raw: rawAxis(g, 'x') }), dimCode(g.y, { low: y0, high: y1, raw: rawAxis(g, 'y') })].concat(extraDims(g)).join(',\n    ') + ']' + comp + ')');
      } else if (geo.type === 'quad') {
        const right = geo.corner === 'UR' || geo.corner === 'LR', upper = geo.corner === 'UR' || geo.corner === 'UL';
        out.push('fk.gates.RectangleGate(' + str(name) + ', dimensions=[',
          '    ' + dimCode(g.x, right ? { low: geo.quad.cx, raw: rawAxis(g, 'x') } : { high: geo.quad.cx, raw: rawAxis(g, 'x') }) + ',',
          '    ' + dimCode(g.y, upper ? { low: geo.quad.cy, raw: rawAxis(g, 'y') } : { high: geo.quad.cy, raw: rawAxis(g, 'y') }) + '])');
      } else if (geo.type === 'polygon') {
        const sx = scaleId(g.x, geo.xScale), sy = scaleId(g.y, geo.yScale);
        const pts = geo.verts.map(v => '(' + num(v[0]) + ', ' + num(v[1]) + ')');
        const rows = [];
        for (let i = 0; i < pts.length; i += 4) rows.push('        ' + pts.slice(i, i + 4).join(', ') + ',');
        out.push('fk.gates.PolygonGate(' + str(name) + ',',
          '    dimensions=[' + dimCode(g.x, { scale: sx, raw: rawAxis(g, 'x') }) + ', ' + dimCode(g.y, { scale: sy, raw: rawAxis(g, 'y') }) + '],',
          sx || sy ? '    vertices=on_scales(' + (sx ? str(sx) : 'None') + ', ' + (sy ? str(sy) : 'None') + ', [' : '    vertices=[',
          ...rows,
          (sx || sy ? '    ])' : '    ]') + comp + ')');
      } else if (geo.type === 'ellipse') {
        const sx = scaleId(g.x, geo.xScale), sy = scaleId(g.y, geo.yScale);
        // FlowMate holds the ellipse on the plot (t, from 0 to 1); FlowKit wants it in the
        // transform's own units z, where t = a·z + b on each axis
        const d = FM.gating.ellipseDisplay(geo);
        const ax = affine(sx ? geo.xScale : geo.xScale), ay = affine(sy ? geo.yScale : geo.yScale);
        const c = Math.cos(d.angle), s = Math.sin(d.angle);
        const A = d.rx * d.rx * c * c + d.ry * d.ry * s * s, B = (d.rx * d.rx - d.ry * d.ry) * c * s, C = d.rx * d.rx * s * s + d.ry * d.ry * c * c;
        const mx = (d.tcx - ax.b) / ax.a, my = (d.tcy - ay.b) / ay.a;
        out.push('fk.gates.EllipsoidGate(' + str(name) + ',',
          '    dimensions=[' + dimCode(g.x, { scale: sx, raw: rawAxis(g, 'x') }) + ', ' + dimCode(g.y, { scale: sy, raw: rawAxis(g, 'y') }) + '],',
          '    coordinates=[' + num(mx) + ', ' + num(my) + '],          # centre, on the scales above',
          '    covariance_matrix=[[' + num(A / (ax.a * ax.a)) + ', ' + num(B / (ax.a * ay.a)) + '],',
          '                       [' + num(B / (ax.a * ay.a)) + ', ' + num(C / (ay.a * ay.a)) + ']],',
          '    distance_square=1)');
      }
      return out;
    }

    /** "polygon on FSC-A (linear) × FSC-H (linear)" */
    function shapeWords(g) {
      const kind = { polygon: 'polygon', rect: 'rectangle', range: 'range', ellipse: 'ellipse', quad: 'quadrant' }[g.type] || g.type;
      const ax = (p, spec) => p + (spec && (g.type === 'polygon' || g.type === 'ellipse') ? ' (' + describeScale(spec) + ')' : '');
      return kind + ' on ' + ax(g.x, g.xScale) + (g.y ? ' × ' + ax(g.y, g.yScale) : '') + (g.outside ? ' — the events outside it' : '');
    }

    ordered.forEach(g => {
      const parent = pathOf(g.parent);
      const block = [];
      if (FM.scope.isScoped(g)) {
        const sc = g.scope;
        scoped.push('ONLY_IN[' + str(pathOf(g.id)) + '] = {"conditions": ' + list((sc.groups || []).map(groupName), str) + ', "files": ' + list((sc.samples || []).map(k => fileOf(ws.sample(k) || { name: k })), str) + '}');
      }
      if (g.type === 'bool') {
        const terms = g.bool.terms;
        const not1 = terms.length === 1 && terms[0].not;
        const type = not1 ? 'not' : g.bool.op === 'or' ? 'or' : 'and';
        const refs = terms.map(t => 'ref(' + str(pathOf(t.id)) + (t.not && !not1 ? ', complement=True' : '') + ')');
        const words = not1 ? 'NOT ' + pathOf(terms[0].id) : terms.map(t => (t.not ? 'NOT ' : '') + pathOf(t.id)).join(type === 'or' ? ' OR ' : ' AND ');
        block.push('# ' + pathOf(g.id) + ' = ' + words,
          'add(fk.gates.BooleanGate(' + str(g.name) + ', bool_type=' + str(type) + ', gate_refs=[' + refs.join(', ') + ']),',
          '    parent=' + str(parent) + ')');
        gateBlocks.push(block);
        return;
      }
      if (g.type === 'quad') {
        if (doneQuads.has(g.link)) return;
        doneQuads.add(g.link);
        const set = gates.filter(q => q.link === g.link);
        block.push('# Quadrants on ' + g.x + ' × ' + g.y + ', split at ' + g.x + ' = ' + num(g.quad.cx) + ' and ' + g.y + ' = ' + num(g.quad.cy) + '.',
          '# The four quadrants share the split; each is written as a rectangle open on two sides.');
        set.forEach(q => {
          const code = shapeCode(q, q, q.name);
          block.push('add(' + code[0], ...code.slice(1, -1), code[code.length - 1] + ',', '    parent=' + str(parent) + ')');
        });
        gateBlocks.push(block);
        set.forEach(q => perWell(q, parent));
        return;
      }
      if (g.type === 'ellipse' && g.outside) {
        // FlowKit's ellipse has no "outside" switch: the ellipse, then NOT of it
        const shape = Object.assign({}, g, { outside: false });
        const code = shapeCode(shape, shape, g.name + ' (shape)');
        block.push('# ' + pathOf(g.id) + ': ' + shapeWords(g),
          'add(' + code[0], ...code.slice(1, -1), code[code.length - 1] + ',', '    parent=' + str(parent) + ')',
          'add(fk.gates.BooleanGate(' + str(g.name) + ', bool_type="not", gate_refs=[ref(' + str((parent === 'All events' ? '' : parent + '/') + g.name + ' (shape)') + ')]),',
          '    parent=' + str(parent) + ')');
        gateBlocks.push(block);
        if (g.perWell && Object.keys(g.perWell).length) warnings.push(g.name + ': the per-well copies of an "outside" ellipse were not exported.');
        return;
      }
      if ((g.type === 'polygon' || g.type === 'ellipse') && g.extra && g.extra.length) warnings.push(g.name + ': its extra bounds on other channels were left out (FlowKit polygons and ellipses have two axes).');
      const code = shapeCode(g, g, g.name);
      block.push('# ' + pathOf(g.id) + ': ' + shapeWords(g),
        'add(' + code[0], ...code.slice(1, -1), code[code.length - 1] + ',', '    parent=' + str(parent) + ')');
      gateBlocks.push(block);
      perWell(g, parent);
    });

    function perWell(g, parent) {
      if (!g.perWell) return;
      Object.keys(g.perWell).forEach(key => {
        const s = ws.sample(key);
        if (!s || !FM.gating.overrideOf(g, key)) return;
        const geo = FM.gating.gateFor(g, key);
        const code = shapeCode(g, geo, g.name);
        custom.push(['# ' + pathOf(g.id) + ' in ' + (s.well || s.name) + ' only',
          'add(' + code[0], ...code.slice(1, -1), code[code.length - 1] + ',', '    parent=' + str(parent) + ', file=' + str(fileOf(s)) + ')']);
      });
    }

    // ---- statistics: Measure tables, then metrics
    const tables = (doc.tables || []).filter(t => (t.columns || []).length);
    const STAT_FN = { count: 'count', freq_parent: 'percent_of_parent', freq_total: 'percent_of', freq_of: 'percent_of' };
    function statCall(c) {
      const pop = str(pathOf(c.pop));
      if (c.pop && !byId.get(c.pop)) return 'float("nan")';
      if (c.stat === 'count') return 'count(f, ' + pop + ')';
      if (c.stat === 'freq_parent') return 'percent_of_parent(f, ' + pop + ')';
      if (c.stat === 'freq_total') return 'percent_of(f, ' + pop + ', "All events")';
      if (c.stat === 'freq_of') return 'percent_of(f, ' + pop + ', ' + str(pathOf(c.of || null)) + ')';
      return 'statistic(f, ' + pop + ', ' + str(c.param || '') + ', ' + str(c.stat) + ')';
    }
    const usesEvents = tables.some(t => t.columns.some(c => !FM.statTables.isFormula(c) && !STAT_FN[c.stat])) ||
      (doc.metrics || []).some(m => { try { return FM.expr.references(m.expr).params.size > 0; } catch (_) { return false; } });

    // Python precedence: + - 1, * / 2, unary minus 3, ** 4, atoms 5
    const PREC = { '+': 1, '-': 1, '*': 2, '/': 2, '^': 4 };
    const precOf = n => (n.k === 'bin' ? PREC[n.op] : n.k === 'neg' ? 3 : n.k === 'num' && n.v < 0 ? 3 : 5);
    function binary(n, go) {
      const p = PREC[n.op];
      const wrap = (c, right) => {
        const q = precOf(c);
        const need = n.op === '^' ? q <= 4 : (q < p || (right && q === p && (n.op === '-' || n.op === '/')));
        return need ? '(' + go(c) + ')' : go(c);
      };
      return wrap(n.a, false) + ' ' + (n.op === '^' ? '**' : n.op) + ' ' + wrap(n.b, true);
    }
    // formula column → pandas expression over the table's columns, named by their letters
    function formulaPy(tree, label) {
      const go = n => {
        switch (n.k) {
          case 'num': return num(n.v);
          case 'ref': return label(n.id);
          case 'neg': return '-' + (precOf(n.a) < 3 ? '(' + go(n.a) + ')' : go(n.a));
          case 'bin': return binary(n, go);
          case 'fn1': return { log: 'np.log10', log10: 'np.log10', ln: 'np.log', log2: 'np.log2', sqrt: 'np.sqrt', abs: 'np.abs', exp: 'np.exp' }[n.name] + '(' + go(n.a) + ')';
          case 'fnv': return n.args.slice(1).reduce((acc, a) => (n.name === 'min' ? 'np.minimum(' : 'np.maximum(') + acc + ', ' + go(a) + ')', go(n.args[0]));
          case 'round': return 'round_half_away(' + go(n.args[0]) + ', ' + (n.args[1] ? go(n.args[1]) : '0') + ')';
          case 'gmean': return 'condition_mean(table, ' + label(n.id) + ', ' + str(n.group) + ')';
        }
        return 'float("nan")';
      };
      return go(tree);
    }
    // metric expression → Python over one file f
    function metricPy(ast) {
      const popPath = nm => {
        if (FM.expr.ROOT_NAMES.includes(String(nm).trim().toLowerCase())) return 'All events';
        const id = ws.popIdByName(nm);
        return id ? pathOf(id) : nm;
      };
      const go = n => {
        switch (n.k) {
          case 'num': return num(n.v);
          case 'neg': return '-' + (precOf(n.a) < 3 ? '(' + go(n.a) + ')' : go(n.a));
          // FlowMate's a / b is empty when b is 0; a literal non-zero divisor needs no guard
          case 'bin': return n.op === '/' && !(n.b.k === 'num' && n.b.v !== 0) ? 'divide(' + go(n.a) + ', ' + go(n.b) + ')' : binary(n, go);
          case 'call': {
            const a = n.args;
            if (n.fn === 'count') return 'count(f, ' + str(popPath(a[0].v)) + ')';
            if (n.fn === 'pct') return 'percent_of_parent(f, ' + str(popPath(a[0].v)) + ')';
            if (n.fn === 'pctTotal') return 'percent_of(f, ' + str(popPath(a[0].v)) + ', "All events")';
            if (n.fn === 'pctOf') return 'percent_of(f, ' + str(popPath(a[0].v)) + ', ' + str(popPath(a[1].v)) + ')';
            if (FM.expr.STAT_FNS[n.fn]) return 'statistic(f, ' + str(popPath(a[0].v)) + ', ' + str(a[1].v) + ', ' + str(n.fn) + ')';
            const m = { log: 'np.log', ln: 'np.log', log10: 'np.log10', log2: 'np.log2', sqrt: 'np.sqrt', abs: 'np.abs', exp: 'np.exp', min: 'min', max: 'max' }[n.fn];
            return m + '(' + a.map(go).join(', ') + ')';
          }
        }
        return 'float("nan")';
      };
      return go(ast);
    }

    // =================================================================== script
    const title = doc.name || 'Untitled experiment';
    const fname = slug(title) + '_flowkit.py';
    const nGates = gates.length;
    const outputs = [['populations.csv', 'every population in every sample: events, % of parent, % of total']];
    tables.forEach(t => outputs.push([slug(t.name || 'table') + '.csv', 'the Measure table “' + (t.name || 'Table') + '”']));
    if ((doc.metrics || []).length) outputs.push(['metrics.csv', 'the metrics defined in FlowMate']);

    w('#!/usr/bin/env python3',
      '"""',
      title,
      '='.repeat(Math.min(78, Math.max(8, title.length))),
      'The gating and statistics of this FlowMate analysis, repeated in Python with FlowKit.',
      '',
      'Exported from ' + (FM.appName || 'FlowMate') + ' ' + (FM.version || '') + ' on ' + today + ': ' + samples.length + ' FCS file' + (samples.length === 1 ? '' : 's') + ', ' + nGates + ' gate' + (nGates === 1 ? '' : 's') + '.',
      '',
      'FlowKit is an open-source Python library for flow cytometry that implements the',
      'ISAC Gating-ML 2.0 standard (White et al., Frontiers in Immunology 2021,',
      'https://github.com/whitews/FlowKit). With the same FCS files, this script gives the',
      'same numbers as FlowMate, so anyone can check or reuse the analysis.',
      '',
      'HOW TO RUN',
      '  1. Install Python 3.9 or newer, then the two libraries:',
      '         pip install flowkit pandas',
      '  2. Set FCS_FOLDER below to the folder that holds the FCS files.',
      '  3. Run the script:',
      '         python ' + fname,
      '     (or give the folder on the command line:  python ' + fname + ' path/to/fcs/folder)',
      '',
      'WHAT IT WRITES (into OUTPUT_FOLDER)',
      ...outputs.map(([f, d]) => '  ' + pad(f, 22) + d),
      '',
      'THE STEPS',
      '  1. Settings       where the FCS files are',
      '  2. Samples        which file is which well and condition',
      '  3. Compensation   ' + { none: 'none: the data are used as recorded', file: 'each file\'s own spillover matrix ($SPILLOVER)', matrix: 'one spillover matrix for every file', spectral: 'spectral unmixing by least squares' }[compMode],
      '  4. Scales         the axis scales the gates were drawn on',
      '  5. Gates          the gating strategy, from the top of the hierarchy down',
      '  6. Gating         every file is read and gated',
      '  7. Statistics     counts, frequencies and channel statistics, saved as CSV',
      '"""',
      '',
      'import os',
      'import sys',
      '',
      'import numpy as np',
      'import pandas as pd',
      'import flowkit as fk',
      '',
      '',
      '# =============================================================================',
      '# 1. Settings',
      '# =============================================================================',
      '',
      '# The folder that holds the FCS files. This is the only line you need to change.',
      'FCS_FOLDER = r"' + (opts.folder || 'C:/path/to/your/fcs/files') + '"',
      '',
      '# Where the result tables are written (created if needed).',
      'OUTPUT_FOLDER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "' + slug(title) + '_results")',
      '',
      'if len(sys.argv) > 1:          # a folder given on the command line wins',
      '    FCS_FOLDER = sys.argv[1]',
      '',
      '',
      '# =============================================================================',
      '# 2. Samples',
      '# =============================================================================',
      '',
      '# Every FCS file of the analysis, the plate well it came from and its condition.',
      '# Excluded files are still gated; they are marked in the results.');
    const fw = Math.max(12, ...samples.map(s => str(fileOf(s)).length + 1));
    w('SAMPLES = pd.DataFrame([',
      '    # ' + pad('file', fw - 2) + '  ' + pad('well', 7) + pad('condition', 22) + 'excluded');
    samples.forEach(s => {
      const g = ws.groupOf(s.key), info = ws.wellInfo(s.key);
      w('    (' + pad(str(fileOf(s)) + ',', fw) + ' ' + pad((s.well ? str(s.well) : 'None') + ',', 7) + pad((g ? str(g.name) : 'None') + ',', 22) + (info.excluded ? 'True' : 'False') + '),' + (info.excluded && info.reason ? '   # ' + String(info.reason).replace(/[\r\n]+/g, ' ') : ''));
    });
    w('], columns=["file", "well", "condition", "excluded"])',
      '');

    // ---- 3. compensation
    w('',
      '# =============================================================================',
      '# 3. Compensation',
      '# =============================================================================',
      '');
    if (compMode === 'none') {
      w(noFileMatrix ? '# None of these files carries a spillover matrix ($SPILLOVER), so the values are' : '# No compensation: gates and statistics use the values as recorded.',
        ...(noFileMatrix ? ['# used as recorded.'] : []),
        'COMPENSATION = None',
        'COMPENSATED_CHANNELS = []');
    } else if (compMode === 'file') {
      w('# Each file is compensated with the spillover matrix the cytometer saved in it',
        '# ($SPILLOVER). Gating-ML calls this reference "FCS". These channels are compensated:',
        'COMPENSATION = "FCS"',
        'COMPENSATED_CHANNELS = ' + list([...fileSpillChannels], str));
    } else if (compMode === 'matrix') {
      const k = mat.params.length;
      let S = mat.spill;
      if (mat.adjust && mat.adjust.some(r => r.some(v => v))) {
        // compensated = raw · S⁻¹ · (I + A)⁻¹ = raw · ((I + A) S)⁻¹
        const IA = FM.unmix.identity(k).map((row, i) => row.map((v, j) => (i === j ? 1 : (mat.adjust[i] && Number.isFinite(mat.adjust[i][j]) ? mat.adjust[i][j] : 0))));
        S = FM.unmix.mul(IA, mat.spill);
        w('# The spillover matrix “' + mat.name + '”, with the corrections made by hand in FlowMate',
          '# already folded in. Row i: how much of the dye read in detector i spills into each detector.');
      } else {
        w('# The spillover matrix “' + mat.name + '”. Row i: how much of the dye read in detector i',
          '# spills into each detector (1 on the diagonal).');
      }
      const cw = Math.max(...S.flat().map(v => num(v).length));
      w('SPILLOVER_DETECTORS = ' + list(mat.params, str),
        'SPILLOVER = fk.Matrix(np.array([',
        ...S.map(row => '    [' + row.map(v => num(v).padStart(cw)).join(', ') + '],'),
        ']), detectors=SPILLOVER_DETECTORS, fluorochromes=SPILLOVER_DETECTORS)',
        'COMPENSATION = "spillover"',
        'COMPENSATED_CHANNELS = SPILLOVER_DETECTORS');
    } else {
      const k = mat.dyes.length;
      const names = mat.dyes.map(d => FM.comp.outName(samples[0] ? (samples[0].raw || samples[0].data) : {}, d.label));
      w('# Spectral unmixing: each event is fitted as a mix of the dyes\' signatures (how each',
        '# dye\'s light spreads over the detectors, measured on single-stain controls) by',
        '# ordinary least squares. Each dye becomes a new channel, named after the dye.',
        'UNMIX_DETECTORS = ' + list(mat.params, str),
        'DYES = ' + list(names, str),
        'SIGNATURES = np.array([          # one row per dye, one column per detector, peak = 1',
        ...mat.dyes.map(d => '    ' + list(d.signature) + ',   # ' + d.label),
        '])');
      const A = mat.adjust && mat.adjust.some(r => r.some(v => v)) ? mat.adjust : null;
      w('# Corrections made by hand in FlowMate: row i, column j = the share of dye i still',
        '# showing in dye j after unmixing (zero when none were made).',
        'CORRECTIONS = np.array([',
        ...Array.from({ length: k }, (_, i) => '    ' + list(Array.from({ length: k }, (__, j) => (i === j || !A || !A[i] || !Number.isFinite(A[i][j]) ? 0 : A[i][j]))) + ','),
        '])',
        '',
        'def unmix(sample):',
        '    """A new FlowKit Sample with one unmixed channel per dye added to the recorded ones."""',
        '    events = sample.as_dataframe(source="raw")',
        '    events.columns = sample.pnn_labels',
        '    M = SIGNATURES                                    # dyes × detectors',
        '    W = M.T @ np.linalg.inv(M @ M.T)                  # least-squares unmixing matrix',
        '    W = W @ np.linalg.inv(np.eye(len(DYES)) + CORRECTIONS)',
        '    dyes = events[UNMIX_DETECTORS].to_numpy() @ W',
        '    for j, dye in enumerate(DYES):',
        '        events[dye] = dyes[:, j]',
        '    return fk.Sample(events, sample_id=sample.id)',
        '',
        'COMPENSATION = None              # the unmixed channels are already free of spillover',
        'COMPENSATED_CHANNELS = []');
    }
    if (usesEvents) {
      w('', '',
        'def compensated_events(sample):',
        '    """Every event of a sample, compensated as the gates see it: a table with one',
        '    column per channel, for the channel statistics in step 7."""');
      if (compMode === 'file') {
        w('    meta = sample.get_metadata()',
          '    spill = meta.get("spillover", meta.get("spill"))',
          '    if spill is None:',
          '        values = sample.get_events(source="raw")',
          '    else:',
          '        detectors = [sample.pnn_labels[i] for i in sample.fluoro_indices]',
          '        fluorochromes = [sample.pns_labels[i] for i in sample.fluoro_indices]',
          '        values = fk.Matrix(spill, detectors, fluorochromes).apply(sample)');
      } else if (compMode === 'matrix') {
        w('    values = SPILLOVER.apply(sample)');
      } else {
        w('    values = sample.get_events(source="raw")');
      }
      w('    return pd.DataFrame(values, columns=sample.pnn_labels)');
    }

    // ---- 4. scales
    w('', '',
      '# =============================================================================',
      '# 4. Scales',
      '# =============================================================================',
      '',
      '# Polygon and ellipse gates are tested on the scale they were drawn on: a straight',
      '# edge on a logicle plot is a curve in instrument units. These are those scales.',
      '# Rectangles, ranges and quadrants do not depend on the scale, so they need none.');
    if (scales.length) {
      w('SCALES = {');
      scales.forEach(s => w('    ' + str(s.id) + ': ' + s.code + ','));
      w('}');
    } else w('SCALES = {}');

    // ---- 5. gates
    w('', '',
      '# =============================================================================',
      '# 5. Gates',
      '# =============================================================================',
      '',
      '# A population is named by its path from the top, the way FlowJo names it:',
      '# "Cells/Singlets/CD4+" is CD4+ inside Singlets inside Cells. "All events" is the top.',
      '# Gate positions are in instrument units, as FlowMate shows them on the axes.',
      '',
      'gating_strategy = fk.GatingStrategy()',
      'for scale_id, transform in SCALES.items():',
      '    gating_strategy.add_transform(scale_id, transform)');
    if (compMode === 'matrix') w('gating_strategy.add_comp_matrix(COMPENSATION, SPILLOVER)');
    w('',
      'POPULATIONS = {"All events": ("root", ())}     # path → (gate name, FlowKit gate path)',
      'ONLY_IN = {}                                   # populations gated in some samples only',
      '',
      '',
      'def axis(channel, scale=None, low=None, high=None, compensated=True):',
      '    """One axis of a gate: its channel, the scale it was drawn on and, for a',
      '    rectangle or range, its bounds (an event counts if low <= value < high)."""',
      '    if not compensated or COMPENSATION is None or channel not in COMPENSATED_CHANNELS:',
      '        compensation = "uncompensated"',
      '    else:',
      '        compensation = COMPENSATION',
      '    return fk.Dimension(channel, compensation_ref=compensation, transformation_ref=scale,',
      '                        range_min=low, range_max=high)',
      '',
      '',
      'def on_scales(x_scale, y_scale, points):',
      '    """Gate corners in instrument units → positions on the plot\'s scales, which is',
      '    where FlowKit tests a polygon."""',
      '    xy = np.array(points, dtype=float)',
      '    for k, scale in enumerate((x_scale, y_scale)):',
      '        if scale is not None:',
      '            xy[:, k] = SCALES[scale].apply(xy[:, [k]]).ravel()',
      '    return xy.tolist()',
      '',
      '',
      'def add(gate, parent="All events", file=None):',
      '    """Add a gate under its parent population. With a file, the gate replaces the',
      '    shared one in that file only (a well whose gate was adjusted by hand)."""',
      '    parent_name, parent_path = POPULATIONS[parent]',
      '    gate_path = parent_path + (parent_name,)',
      '    gating_strategy.add_gate(gate, gate_path=gate_path, sample_id=file)',
      '    path = gate.gate_name if parent == "All events" else parent + "/" + gate.gate_name',
      '    POPULATIONS[path] = (gate.gate_name, gate_path)',
      '',
      '',
      'def ref(population, complement=False):',
      '    """A population used inside a Boolean gate (complement=True: NOT that population)."""',
      '    name, gate_path = POPULATIONS[population]',
      '    return {"ref": name, "path": gate_path, "complement": complement}',
      '');
    if (!gateBlocks.length) w('# (This analysis has no gates yet.)', '');
    gateBlocks.forEach(b => { w('', ...b); });
    if (custom.length) {
      w('', '',
        '# Wells whose gate was adjusted by hand: in these files the gate below replaces the',
        '# shared one. Everything else about the gate (name, parent, axes) stays the same.');
      custom.forEach(b => { w('', ...b); });
    }
    if (scoped.length) {
      w('', '',
        '# Populations gated in some conditions or files only. Elsewhere they have no number',
        '# (an empty cell, not 0 %), and neither does anything inside them.',
        ...scoped);
    }

    // ---- 6. gating
    w('', '',
      '# =============================================================================',
      '# 6. Gating',
      '# =============================================================================',
      '',
      'results = {}         # file → FlowKit gating results',
      'total_events = {}    # file → events in the file, before any gate');
    if (usesEvents) w('events = {}          # file → compensated event values, for channel statistics');
    w('',
      'for file in SAMPLES["file"]:',
      '    path = os.path.join(FCS_FOLDER, file)',
      '    if not os.path.exists(path):',
      '        print("Missing:", path)',
      '        continue',
      '    # FlowKit applies the file\'s own scaling on reading ($PnE log amplification,',
      '    # $PnG gain, and the $TIMESTEP of the time channel), as FlowMate does.',
      '    sample = fk.Sample(path, sample_id=file, ignore_offset_error=True)');
    if (mode === 'spectral') w('    sample = unmix(sample)');
    w('    total_events[file] = sample.event_count',
      '    results[file] = gating_strategy.gate_sample(sample)');
    if (usesEvents) {
      w('    events[file] = compensated_events(sample)');
    }
    w('    print("Gated", file)',
      '',
      'if not results:',
      '    sys.exit("No FCS files found in " + FCS_FOLDER + " - check FCS_FOLDER at the top of this script.")');

    // ---- 7. statistics
    w('', '',
      '# =============================================================================',
      '# 7. Statistics',
      '# =============================================================================',
      '',
      'def applies(file, population):',
      '    """False where a population (or one above it) is gated in other samples only."""',
      '    row = SAMPLES.set_index("file").loc[file]',
      '    parts = population.split("/")',
      '    for k in range(1, len(parts) + 1):',
      '        scope = ONLY_IN.get("/".join(parts[:k]))',
      '        if scope and row["condition"] not in scope["conditions"] and file not in scope["files"]:',
      '            return False',
      '    return True',
      '',
      '',
      'def count(file, population):',
      '    """Events in a population."""',
      '    if file not in results or not applies(file, population):',
      '        return np.nan',
      '    if population == "All events":',
      '        return total_events[file]',
      '    name, gate_path = POPULATIONS[population]',
      '    return int(results[file].get_gate_count(name, gate_path=gate_path))',
      '',
      '',
      'def parent_of(population):',
      '    return population.rsplit("/", 1)[0] if "/" in population else "All events"',
      '',
      '',
      'def percent_of(file, population, ancestor):',
      '    """Events in a population as a percentage of an ancestor population."""',
      '    whole = count(file, ancestor)',
      '    return 100.0 * count(file, population) / whole if whole else np.nan',
      '',
      '',
      'def percent_of_parent(file, population):',
      '    """% of parent: events in a population as a percentage of the one it was gated in."""',
      '    return percent_of(file, population, parent_of(population))');
    if (usesEvents) {
      w('',
        '',
        'def statistic(file, population, channel, which):',
        '    """A channel statistic over the events of a population:',
        '    mean, median, gmean (geometric mean of the positive values), sd (n - 1),',
        '    cv (100 × sd / mean) or rcv (robust CV, FlowJo\'s: half the 15.87th–84.13th',
        '    percentile spread over the median, × 100). Quantiles interpolate linearly."""',
        '    if file not in results or not applies(file, population) or channel not in events[file]:',
        '        return np.nan',
        '    values = events[file][channel].to_numpy(dtype=float)',
        '    if population != "All events":',
        '        name, gate_path = POPULATIONS[population]',
        '        values = values[results[file].get_gate_membership(name, gate_path=gate_path)]',
        '    if len(values) == 0:',
        '        return np.nan',
        '    if which == "mean":',
        '        return values.mean()',
        '    if which == "median":',
        '        return np.median(values)',
        '    if which == "gmean":',
        '        positive = values[values > 0]',
        '        return np.exp(np.log(positive).mean()) if len(positive) else np.nan',
        '    sd = values.std(ddof=1) if len(values) > 1 else np.nan',
        '    if which == "sd":',
        '        return sd',
        '    if which == "cv":',
        '        mean = values.mean()',
        '        return 100 * sd / abs(mean) if mean != 0 else np.nan',
        '    if which == "rcv":',
        '        median = np.median(values)',
        '        p16, p84 = np.quantile(values, [0.1587, 0.8413])',
        '        return 100 * 0.5 * (p84 - p16) / abs(median) if median != 0 else np.nan',
        '    raise ValueError("Unknown statistic " + which)');
    }
    const usesRound = tables.some(t => t.columns.some(c => FM.statTables.isFormula(c) && /round\s*\(/i.test(c.expr)));
    const usesCond = tables.some(t => t.columns.some(c => FM.statTables.isFormula(c) && /groupmean\s*\(/i.test(c.expr)));
    if (tables.some(t => t.columns.some(c => FM.statTables.isFormula(c)))) {
      w('', '',
        'def finite(values):',
        '    """A formula\'s result, with infinity (a division by zero) left empty, as in FlowMate."""',
        '    return np.where(np.isinf(values), np.nan, values)');
    }
    if (usesRound) {
      w('', '',
        'def round_half_away(x, decimals):',
        '    """Round half away from zero, as a spreadsheet does (numpy rounds half to even)."""',
        '    scale = 10.0 ** decimals',
        '    return np.sign(x) * np.floor(np.abs(x) * scale + 0.5) / scale');
    }
    if (usesCond) {
      w('', '',
        'def condition_mean(table, column, condition):',
        '    """The mean of a column over the wells of one condition, excluded wells left out."""',
        '    rows = (table["condition"].str.lower() == condition.lower()) & ~table["excluded"].astype(bool)',
        '    return column[rows].mean()');
    }
    if ((doc.metrics || []).length) {
      w('', '',
        'def divide(a, b):',
        '    """a / b, empty when b is 0 (as in FlowMate)."""',
        '    return a / b if b != 0 else np.nan');
    }

    w('', '',
      '# FlowMate leaves a cell empty where a number cannot be computed (a division by zero,',
      '# the log of a negative value); here those are NaN, written as empty CSV fields.',
      'np.seterr(divide="ignore", invalid="ignore")',
      'os.makedirs(OUTPUT_FOLDER, exist_ok=True)',
      '',
      '# Every population in every sample.',
      'rows = []',
      'for file in results:',
      '    info = SAMPLES.set_index("file").loc[file]',
      '    for population in POPULATIONS:',
      '        rows.append({"file": file, "well": info["well"], "condition": info["condition"],',
      '                     "excluded": info["excluded"], "population": population,',
      '                     "events": count(file, population),',
      '                     "% of parent": percent_of_parent(file, population) if population != "All events" else np.nan,',
      '                     "% of total": percent_of(file, population, "All events")})',
      'populations = pd.DataFrame(rows)',
      'populations.to_csv(os.path.join(OUTPUT_FOLDER, "populations.csv"), index=False)',
      'print("Wrote populations.csv")');

    tables.forEach(t => {
      const cols = t.columns;
      const ids = cols.map(c => c.id);
      const labels = cols.map(c => FM.statTables.columnLabel(ws, c, t));
      const letterOf = id => FM.formula.letter(ids.indexOf(id));
      const file = slug(t.name || 'table') + '.csv';
      const rowsCond = t.rows && t.rows !== 'samples' ? groupName(t.rows) : null;
      const hasFormula = cols.some(c => FM.statTables.isFormula(c));
      w('', '',
        '# Measure table “' + (t.name || 'Table') + '”: one row per ' + (rowsCond ? 'well of ' + rowsCond : 'sample') + ', one column per statistic' + (hasFormula ? '.' : '.'),
        ...(hasFormula ? ['# Columns are lettered as in FlowMate (A is the first); the formulas use the letters.'] : []),
        'table = SAMPLES[SAMPLES["file"].isin(results)].copy()');
      cols.forEach((c, j) => {
        if (FM.statTables.isFormula(c)) return;
        w('table[' + str(labels[j]) + '] = [' + statCall(c) + ' for f in table["file"]]' + (hasFormula ? '   # ' + FM.formula.letter(j) : ''));
      });
      if (hasFormula) {
        const { order, cyclic } = FM.formula.order(cols);
        const used = new Set();
        const parsed = {};
        order.forEach(j => {
          try { if (!cyclic.has(cols[j].id)) { parsed[j] = FM.formula.parse(cols[j].expr); FM.formula.compile(cols[j].expr).refs.forEach(r => used.add(r)); } } catch (_) { /* reported below */ }
        });
        const defined = new Set();
        const define = id => {
          if (defined.has(id) || ids.indexOf(id) < 0) return;
          defined.add(id);
          w(letterOf(id) + ' = table[' + str(labels[ids.indexOf(id)]) + ']');
        };
        w('');
        cols.forEach(c => { if (!FM.statTables.isFormula(c) && used.has(c.id)) define(c.id); });
        order.forEach(j => {
          const c = cols[j];
          let py = null;
          try { if (parsed[j]) py = formulaPy(parsed[j], letterOf); } catch (_) { py = null; }
          if (!py) { warnings.push('The formula column “' + labels[j] + '” could not be translated; it is left empty.'); py = 'np.nan'; }
          w('table[' + str(labels[j]) + '] = finite(' + py + ')   # ' + FM.formula.letter(j) + ' = ' + FM.statTables.formulaText(t, c));
          if (used.has(c.id)) define(c.id);
        });
      }
      if (rowsCond) w('table = table[table["condition"] == ' + str(rowsCond) + ']');
      w('table.to_csv(os.path.join(OUTPUT_FOLDER, ' + str(file) + '), index=False)',
        'print("Wrote ' + file + '")');
    });

    if ((doc.metrics || []).length) {
      w('', '',
        '# Metrics: one number per sample, from the formulas defined in FlowMate.',
        'metrics = SAMPLES[SAMPLES["file"].isin(results)].copy()');
      doc.metrics.forEach(m => {
        let py;
        try { py = metricPy(FM.expr.parse(m.expr)); } catch (e) { py = null; }
        if (!py) { warnings.push('The metric “' + m.name + '” could not be translated.'); return; }
        w('# ' + m.name + ' = ' + String(m.expr).replace(/[\r\n]+/g, ' '),
          'metrics[' + str(m.name) + '] = [' + py + ' for f in metrics["file"]]');
      });
      w('metrics.to_csv(os.path.join(OUTPUT_FOLDER, "metrics.csv"), index=False)',
        'print("Wrote metrics.csv")');
    }
    w('',
      'print("Results are in", OUTPUT_FOLDER)',
      '');

    return { code: L.join('\n'), filename: fname, warnings };
  }

  FM.pyexport = { exportPython, transformCode };
})(FM);

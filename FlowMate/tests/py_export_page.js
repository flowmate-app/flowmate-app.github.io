/* Dev page for tests/py_export_check.py: loads a dataset into the app, then writes FlowMate's own
 * counts, Measure tables and metrics next to the generated Python script, for the checker to
 * compare with what FlowKit gives. ?set=plate | gml | wsp:<file in public/flowjo> */
window.addEventListener('load', async () => {
  const out = { errors: [] };
  try {
    const set = new URLSearchParams(location.search).get('set') || 'gml';
    const parse = async (url, name) => FM.fcs.parse(await (await fetch(url)).arrayBuffer(), name);
    let folder;
    if (set === 'plate') {
      folder = '../for testing qa/';
      // the 44 files of a real plate, with the phagocytosis preset's gates and conditions, plus
      // what the preset does not use: a Measure table with every statistic and formulas, a
      // metric, a gate adjusted in one well and a gate limited to one condition
      const b = FM.bundle.unpack(await (await fetch(folder + 'ADCP14112026_fixed.flowmate')).arrayBuffer());
      const names = b.head.files || b.recs.map(r => r.name);
      const samples = [];
      for (const n of names) samples.push(await parse(folder + n, n));
      FM.ws.addSamples(samples);
      const ws = FM.ws;
      const p = FM.presets.byId('phagocytosis');
      FM.presets.apply(ws, p, { mapping: FM.presets.autoMap(p, ws.paramNames()), layout: true, replace: true });
      const cells = ws.popIdByName('THP Cells'), beads = ws.popIdByName('THP Cells + Beads');
      const poly = ws.doc.gates.find(g => g.type === 'polygon');
      if (poly) ws.setGateOverride(poly.id, ws.samples[1].key, { verts: poly.verts.map(([x, y]) => [x * 1.05, y * 0.97]) });
      const g0 = ws.doc.groups[0];
      const lim = ws.addGate({ name: 'Bright', parent: cells, type: 'range', x: 'FL1-H', y: null, xScale: ws.scaleSpec('FL1-H'), range: { lo: 2e4, hi: null } });
      if (g0) ws.setGateScope(lim, { groups: [g0.id], samples: [] });
      const t = ws.addTable('Readout');
      const cols = [{ pop: beads, stat: 'count' }, { pop: beads, stat: 'freq_parent' }, { pop: beads, stat: 'freq_total' }, { pop: beads, stat: 'freq_of', of: cells },
        { pop: beads, stat: 'median', param: 'FL1-H' }, { pop: beads, stat: 'mean', param: 'FL1-H' }, { pop: beads, stat: 'gmean', param: 'FL1-H' },
        { pop: beads, stat: 'sd', param: 'FL1-H' }, { pop: beads, stat: 'cv', param: 'FL1-H' }, { pop: beads, stat: 'rcv', param: 'FL1-H' },
        { pop: null, stat: 'median', param: 'SSC-A' }, { pop: lim, stat: 'freq_parent' }];
      ws.addTableColumns(t, cols);
      const ids = ws.table(t).columns.map(c => c.id);
      const f = (name, text) => ({ kind: 'formula', name, expr: FM.formula.toStored(text, ids).src });
      ws.addTableColumns(t, [f('Ratio', 'A / B * 100'), f('Log', 'log2(G) - ln(E)'), f('Rel', 'B / groupmean(B, "' + (g0 ? g0.name : 'x') + '")'), f('Rnd', 'round(F, 1) + max(A, 3)')]);
      ws.addMetric('Index', 'gmean("THP Cells + Beads", "FL1-H") * pct("THP Cells + Beads") / 100');
    } else if (set === 'gml') {
      folder = 'public/gatingml/';
      FM.ws.addSamples([await parse(folder + 'data1.fcs', 'data1.fcs')]);
      FM.gatingml.importInto(FM.ws, await (await fetch(folder + 'gml/gml_all_gates.xml')).text());
    } else if (set === 'spectral' || set === 'spill') {
      // the synthetic demo plate and its single-stain controls, unmixed (spectral, or classic
      // compensation) with a hand correction, a gate on an unmixed dye; the files are handed to
      // the checker as FCS, since they exist only in memory
      FM.loadDemo({ controls: true });
      const ws = FM.ws;
      ws.update('method', d => { d.comp.setup.method = set === 'spectral' ? 'spectral' : 'compensation'; });
      ws.computeUnmix({ name: 'Unmix' });
      const m = ws.doc.comp.matrices.find(x => x.id === ws.doc.comp.active);
      ws.update('adjust', d => { const mm = d.comp.matrices.find(x => x.id === m.id); mm.adjust = mm.adjust.map((r, i) => r.map((v, j) => (i === j ? 0 : 0.01 * (i + 1) - 0.004 * j))); });
      FM.comp.applyAll(ws);
      const dye = set === 'spectral' ? FM.comp.outName(ws.samples[0].raw, m.dyes[0].label) : m.params[0];
      const other = set === 'spectral' ? FM.comp.outName(ws.samples[0].raw, m.dyes[1].label) : m.params[1];
      const spec = FM.transforms.defaultScale(Object.assign({}, ws.paramInfo(dye), { displayHint: 'log' }), FM.autofit.pooled(ws, null, dye));
      const spec2 = FM.transforms.defaultScale(Object.assign({}, ws.paramInfo(other), { displayHint: 'log' }), FM.autofit.pooled(ws, null, other));
      const xs = FM.transforms.makeScale(spec), ys = FM.transforms.makeScale(spec2);
      const verts = [[0.45, 0.2], [0.95, 0.2], [0.95, 0.7], [0.6, 0.8]].map(([a, b]) => [xs.inv(a), ys.inv(b)]);
      const pos = ws.addGate({ name: 'Dye+', parent: null, type: 'polygon', x: dye, y: other, xScale: spec, yScale: spec2, verts });
      ws.addGate({ name: 'Round', parent: null, type: 'ellipse', x: dye, y: other, xScale: spec, yScale: spec2, ellipse: { cx: xs.inv(0.6), cy: ys.inv(0.5), rx: 0.2, ry: 0.1, angle: 0.4 } });
      const t = ws.addTable('Dyes');
      ws.addTableColumns(t, [{ pop: pos, stat: 'freq_parent' }, { pop: pos, stat: 'median', param: dye }, { pop: null, stat: 'mean', param: other }]);
      folder = '__written__/';
      out.files = {};
      ws.samples.forEach(s => {
        const bytes = new Uint8Array(FM.fcs.write(s));
        let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        out.files[s.name] = btoa(bin);
      });
    } else if (set.startsWith('wsp:')) {
      const text = await (await fetch('public/flowjo/' + set.slice(4))).text();
      const parsed = FM.wsp.parse(text);
      const files = [...new Set((parsed.samples || []).map(s => s.file || s.name).filter(Boolean))];
      // the small file is versioned; the large ones live in public_large (see public/README.md)
      folder = /^101_DEN/.test(files[0]) ? 'public_large/8_color/' : /diamond/.test(files[0]) ? 'public_large/flowjo/' : 'public/flowjo/';
      const samples = [];
      for (const f of files) { try { samples.push(await parse(folder + f, f)); } catch (e) { out.errors.push('load ' + f + ': ' + e.message); } }
      FM.ws.addSamples(samples);
      FM.wsp.importInto(FM.ws, text);
    }
    FM.comp.applyAll(FM.ws);
    const ws = FM.ws;
    const r = FM.pyexport.exportPython(ws, { date: '2026-01-01' });
    out.code = r.code; out.warnings = r.warnings; out.folder = folder;
    const path = id => (id ? ws.gatePath(id).map(g => g.name).join('/') : 'All events');
    out.counts = {};
    ws.samples.forEach(s => {
      const c = out.counts[s.name] = { 'All events': ws.count(s, null) };
      ws.doc.gates.forEach(g => { c[path(g.id)] = ws.count(s, g.id); });
    });
    out.tables = (ws.doc.tables || []).filter(t => (t.columns || []).length).map(t => {
      const b = FM.statTables.build(ws, t);
      return { name: t.name, head: b.head, rows: b.rows.map(x => ({ file: (ws.sample(x.key) || {}).name, cells: x.cells })) };
    });
    out.metrics = {};
    (ws.doc.metrics || []).forEach(m => { ws.samples.forEach(s => { (out.metrics[s.name] = out.metrics[s.name] || {})[m.name] = ws.metricValue(s, m.id).value; }); });
    if (new URLSearchParams(location.search).get('keep')) out.keep = true;
  } catch (e) { out.errors.push(e.stack || e.message); }
  const pre = document.createElement('pre'); pre.id = 'pyout'; pre.textContent = JSON.stringify(out); document.body.appendChild(pre);
  document.documentElement.setAttribute('data-done', '1');
});

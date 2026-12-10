/* UI test: the Overlay button opens a picker beside it; ticking wells overlays them in distinct
 * colours; the axis popover's 99% button frames every event. Run with: bash tests/run_ui.sh ui_overlay.js */
(function () {
  'use strict';
  const out = [];
  let pass = 0, fail = 0;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
  const eq = (a, b, m) => assert(a === b, (m ? m + ': ' : '') + 'expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a));
  async function step(name, fn) {
    try { await fn(); pass++; out.push('PASS ' + name); }
    catch (e) { fail++; out.push('FAIL ' + name + '\n     ' + (e && e.message)); }
  }
  async function run() {
    const openedOn = FM.ui.gateLayout;
    FM.ui.gateLayout = 'single';   // these steps drive the one-plot layout; the worksheet is the default
    await wait(300);
    FM.loadDemo();
    const p = FM.presets.byId('phagocytosis');
    FM.presets.apply(FM.ws, p, { mapping: FM.presets.autoMap(p, FM.ws.paramNames()), layout: true, replace: true });
    FM.go('gate'); await wait(300);
    const ws = FM.ws, P = 'SSC-A';
    const btn = () => document.querySelector('.overlay-btn');

    await step('on a dot plot the picker offers to switch to a histogram', async () => {
      assert(btn(), 'an Overlay button'); btn().click(); await wait(200);
      const pop = document.querySelector('.overlay-pop');
      assert(pop && /histogram/i.test(pop.textContent), 'explains overlays need a histogram');
      pop.querySelector('button.primary').click(); await wait(400);
      assert(!FM.views.gate._plotView().model.y, 'now a histogram');
      assert(document.querySelector('.overlay-pop .overlay-list'), 'the well picker opened');
    });
    await step('opening turns overlays on with the replicates; the button shows the count', async () => {
      assert(FM.ui.overlay, 'on');
      const n = FM.overlays.list(FM.currentSample()).length;
      assert(btn().classList.contains('on'), 'button on');
      if (n) eq(btn().querySelector('.overlay-count').textContent, String(n));
    });
    await step('Clear, then ticking two wells overlays exactly those in different colours', async () => {
      const pop = document.querySelector('.overlay-pop');
      [...pop.querySelectorAll('button')].find(b => b.textContent === 'Clear').click(); await wait(200);
      eq(FM.overlays.list(FM.currentSample()).length, 0, 'cleared');
      const boxes = [...document.querySelectorAll('.overlay-pop .overlay-row:not(.me) input')];
      assert(boxes.length >= 2, 'wells to pick');
      boxes[0].click(); await wait(150);
      document.querySelectorAll('.overlay-pop .overlay-row:not(.me) input')[1].click(); await wait(300);
      const pm = FM.views.gate._plotView().plotModel;
      eq(pm.overlays.length, 2, 'two overlays drawn');
      assert(pm.overlays[0].color !== pm.overlays[1].color, 'distinct colours');
      eq(btn().querySelector('.overlay-count').textContent, '2');
    });
    await step('the switch turns overlays off without losing the pick', async () => {
      const sw = () => document.querySelector('.overlay-pop .switch input');
      sw().click(); await wait(300);
      assert(!FM.ui.overlay, 'off');
      eq(FM.views.gate._plotView().plotModel.overlays.length, 0);
      sw().click(); await wait(300);
      eq(FM.views.gate._plotView().plotModel.overlays.length, 2, 'back');
    });
    await step('99% in the plot corner fits both axes: smallest event at the corner, largest 1% inside', async () => {
      const cells = ws.popIdByName('THP Cells');
      ws.setView(cells, { x: 'FSC-A', y: 'SSC-A' }); FM.setUI({ popId: cells, gateId: null }); await wait(300);
      const b = document.querySelector('.corner-fit');
      assert(b && /99%/.test(b.textContent), 'a 99% button');
      const r = b.getBoundingClientRect(), pr = document.querySelector('.plot-host, .plot-wrap, canvas').getBoundingClientRect();
      assert(r.left < pr.left + pr.width / 3 && r.top > pr.top + pr.height / 2, 'in the lower-left corner');
      b.click(); await wait(400);
      ['FSC-A', 'SSC-A'].forEach(p => {
        const e = FM.autofit.extremes(ws, cells, p), sp = ws.viewScale(cells, p);
        if (sp.type === 'lin') {
          assert(Math.abs(sp.min - e.lo) < 1e-6 * Math.abs(e.hi), p + ' starts at the smallest event');
          assert(Math.abs(sp.max - (e.lo + (e.hi - e.lo) * 1.01)) < 1e-6 * Math.abs(e.hi), p + ' ends 1% past the largest');
        }
      });
    });
    await step('Draw: a box dragged on the plot, adjusted, then OK becomes the scales', async () => {
      const cells = ws.popIdByName('THP Cells');
      const pv = FM.views.gate._plotView();
      const draw = document.querySelector('.corner-draw');
      assert(draw && /Draw/.test(draw.textContent), 'a Draw button by Fit 99%');
      draw.click(); await wait(200);
      assert(pv.scaleBox && draw.classList.contains('on'), 'drawing');
      assert(/Drag a box/.test(document.querySelector('.scale-bar').textContent), 'a hint to drag');
      const L = pv.L, cr = pv.overCv.getBoundingClientRect();
      const at = (tx, ty) => { const p = FM.plot.toPx(L, tx, ty); return [cr.left + p[0], cr.top + p[1]]; };
      const ptr = (t, el, xy) => el.dispatchEvent(new PointerEvent(t, { bubbles: true, button: 0, pointerId: 1, clientX: xy[0], clientY: xy[1] }));
      const w = L.win || FM.plot.FULL, T = (f, a, b) => a + (b - a) * f;
      const A = at(T(0.2, w.x0, w.x1), T(0.2, w.y0, w.y1)), B = at(T(0.6, w.x0, w.x1), T(0.7, w.y0, w.y1));
      ptr('pointerdown', pv.overCv, A); ptr('pointermove', pv.overCv, B); ptr('pointerup', pv.overCv, B); await wait(200);
      assert(pv.scaleBox.box, 'a box');
      const bar = document.querySelector('.scale-bar');
      assert(bar.querySelector('.scale-ok'), 'OK beside the box');
      // drag its right edge further right: it resizes like a gate
      const r = pv.scaleBoxRect(), E = [cr.left + r.r, cr.top + (r.t + r.b) / 2], E2 = [E[0] + 40, E[1]];
      ptr('pointerdown', pv.overCv, E); ptr('pointermove', pv.overCv, E2); ptr('pointerup', pv.overCv, E2); await wait(200);
      assert(Math.abs(pv.scaleBoxRect().r - r.r - 40) < 2 && Math.abs(pv.scaleBoxRect().l - r.l) < 1, 'right edge moved only');
      const box = Object.assign({}, pv.scaleBox.box);
      const xs0 = FM.transforms.makeScale(ws.viewScale(cells, pv.model.x)), ys0 = FM.transforms.makeScale(ws.viewScale(cells, pv.model.y));
      const want = { x: [xs0.inv(box.x0), xs0.inv(box.x1)], y: [ys0.inv(box.y0), ys0.inv(box.y1)] };
      bar.querySelector('.scale-ok').click(); await wait(400);
      assert(!pv.scaleBox && !bar.querySelector('.scale-ok'), 'done drawing');
      assert(/every plot/i.test(bar.textContent), 'then offers the scale to every plot');
      // what was at the box's edges is now at the plot's edges
      const xs = FM.transforms.makeScale(ws.viewScale(cells, pv.model.x)), ys = FM.transforms.makeScale(ws.viewScale(cells, pv.model.y));
      const w2 = pv.currentWin() || FM.plot.FULL;
      const close = (a, b) => Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b));
      assert(close(xs.inv(w2.x0), want.x[0]) && close(xs.inv(w2.x1), want.x[1]), 'x is the box: ' + [xs.inv(w2.x0), xs.inv(w2.x1)] + ' vs ' + want.x);
      assert(close(ys.inv(w2.y0), want.y[0]) && close(ys.inv(w2.y1), want.y[1]), 'y is the box');
      // Esc leaves the scales alone
      const before = JSON.stringify(ws.viewScale(cells, pv.model.x));
      draw.isConnected ? draw.click() : document.querySelector('.corner-draw').click(); await wait(100);
      ptr('pointerdown', pv.overCv, A); ptr('pointermove', pv.overCv, B); ptr('pointerup', pv.overCv, B); await wait(100);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(200);
      assert(!pv.scaleBox, 'Esc ends drawing'); eq(JSON.stringify(ws.viewScale(cells, pv.model.x)), before, 'scales untouched');
    });
    // a fit is tight: lin and log axes end 1% past the largest event, never rounded out to a decade
    const tight = (pop, p) => {
      const e = FM.autofit.extremes(ws, pop, p), sp = ws.viewScale(pop, p);
      if (sp.type === 'lin') return Math.abs(sp.max - (e.lo + (e.hi - e.lo) * 1.01)) < 1e-6 * Math.abs(e.hi);
      if (sp.type === 'log') return Math.abs(Math.log10(sp.max) - (Math.log10(e.lo) + (Math.log10(e.hi) - Math.log10(e.lo)) * 1.01)) < 1e-6;
      return true;
    };
    const fitBtn = () => Array.from(document.querySelectorAll('.crumbs button')).find(b => b.textContent.trim() === 'Fit');
    await step('the toolbar Fit is the same tight fit', async () => {
      const cells = ws.popIdByName('THP Cells');
      ws.setViewRange(cells, 'FSC-A', { type: 'lin', min: 0, max: 1e7 }); await wait(200);
      assert(fitBtn(), 'a Fit button'); fitBtn().click(); await wait(400);
      assert(tight(cells, 'FSC-A') && tight(cells, 'SSC-A'), 'both axes tight');
    });
    await step('on the worksheet, Fit fits every plot tightly', async () => {
      const seg = Array.from(document.querySelectorAll('.layout-seg button')).find(b => /Worksheet/.test(b.textContent));
      if (seg) seg.click(); else { FM.ui.gateLayout = 'sheet'; FM.go('gate'); }
      await wait(800);
      const cards = Array.from(FM.gateSheet.views().values()).map(r => r.pv.model).filter(Boolean);
      assert(cards.length >= 2, 'worksheet plots: ' + cards.length);
      cards.forEach(m => [m.x, m.y].filter(Boolean).forEach(p => ws.setViewRange(m.popId || null, p, { type: 'lin', min: 0, max: 1e7 })));
      await wait(300);
      fitBtn().click(); await wait(800);
      const loose = [];
      cards.forEach(m => [m.x, m.y].filter(Boolean).forEach(p => { if (FM.autofit.extremes(ws, m.popId || null, p) && !tight(m.popId || null, p)) loose.push(ws.popName(m.popId) + ' ' + p); }));
      assert(!loose.length, 'loose: ' + loose.join(', '));
      FM.ui.gateLayout = 'single'; FM.go('load'); FM.go('gate'); await wait(500);
    });
    await step('the Gate step opens on the worksheet', async () => { eq(openedOn, 'sheet'); });
    await step('parallelogram: drag a side, click its width; corners and sides keep it a parallelogram', async () => {
      const cells = ws.popIdByName('THP Cells');
      ws.setView(cells, { x: 'FSC-A', y: 'SSC-A' }); FM.setUI({ popId: cells, gateId: null }); await wait(300);
      const pv = FM.views.gate._plotView();
      pv.resetZoom(); await wait(100);
      const tool = Array.from(document.querySelectorAll('.tools button')).find(b => /Parallelogram/.test(b.textContent));
      assert(tool, 'a Parallelogram tool'); tool.click(); await wait(100);
      eq(FM.ui.tool, 'para');
      const cr = pv.overCv.getBoundingClientRect();
      const at = (tx, ty) => { const q = FM.plot.toPx(pv.L, tx, ty); return [cr.left + q[0], cr.top + q[1]]; };
      const ptr = (t, xy) => pv.overCv.dispatchEvent(new PointerEvent(t, { bubbles: true, button: 0, pointerId: 1, clientX: xy[0], clientY: xy[1] }));
      const n0 = ws.doc.gates.length;
      ptr('pointerdown', at(0.2, 0.2)); ptr('pointermove', at(0.6, 0.5)); ptr('pointerup', at(0.6, 0.5)); await wait(50);
      ptr('pointermove', at(0.5, 0.7)); await wait(50);
      ptr('pointerdown', at(0.5, 0.7)); ptr('pointerup', at(0.5, 0.7)); await wait(300);
      eq(ws.doc.gates.length, n0 + 1, 'one gate');
      const id = FM.ui.gateId, g0 = ws.gate(id);
      eq(g0.type, 'polygon'); eq(g0.shape, 'parallelogram'); eq(g0.verts.length, 4);
      const disp = g => { const gx = FM.transforms.makeScale(g.xScale), gy = FM.transforms.makeScale(g.yScale); return g.verts.map(v => [gx.fwd(v[0]), gy.fwd(v[1])]); };
      const isPara = g => { const p = disp(g); return Math.abs(p[0][0] + p[2][0] - p[1][0] - p[3][0]) < 1e-6 && Math.abs(p[0][1] + p[2][1] - p[1][1] - p[3][1]) < 1e-6; };
      assert(isPara(g0), 'a parallelogram');
      const near = (a, b) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
      const d0 = disp(g0);
      assert(near(d0[0], [0.2, 0.2]) && near(d0[1], [0.6, 0.5]) && near(d0[2], [0.5, 0.7]), 'its corners where drawn');
      // drag a corner: the opposite one stays, it stays a parallelogram
      const h = () => pv.handles;
      eq(h().length, 8, 'four corners and four side middles');
      const c0 = h()[2], cr2 = pv.overCv.getBoundingClientRect();
      ptr('pointerdown', [cr2.left + c0[0], cr2.top + c0[1]]); ptr('pointermove', [cr2.left + c0[0] + 30, cr2.top + c0[1] - 20]); ptr('pointerup', [cr2.left + c0[0] + 30, cr2.top + c0[1] - 20]); await wait(300);
      const g1 = ws.gate(id);
      assert(isPara(g1), 'still a parallelogram after a corner');
      assert(near(disp(g1)[0], d0[0]), 'the opposite corner stayed');
      // slide a side by its middle
      const m0 = h()[5];
      ptr('pointerdown', [cr2.left + m0[0], cr2.top + m0[1]]); ptr('pointermove', [cr2.left + m0[0] + 25, cr2.top + m0[1]]); ptr('pointerup', [cr2.left + m0[0] + 25, cr2.top + m0[1]]); await wait(300);
      const g2 = ws.gate(id);
      assert(isPara(g2), 'still a parallelogram after a side');
      assert(near(disp(g2)[0], disp(g1)[0]) && near(disp(g2)[3], disp(g1)[3]), 'the other side stayed');
      assert(ws.count(FM.currentSample(), id) > 0, 'it gates events');
      ws.deleteGate(id);
      FM.setUI({ tool: 'select', gateId: null }); await wait(200);
    });
    await step('after Fit 99%, one click uses that scale in every plot of the channel', async () => {
      const cells = ws.popIdByName('THP Cells'), singles = ws.popIdByName('Singles');
      ws.setView(cells, { x: 'FSC-A', y: 'SSC-A' }); FM.setUI({ popId: cells, gateId: null }); await wait(300);
      ws.setViewRange(singles, 'SSC-A', { type: 'lin', min: 0, max: 5 });
      document.querySelector('.corner-fit').click(); await wait(400);
      const bar = document.querySelector('.plot-host .scale-bar.on, .scale-bar.on');
      assert(bar && /every plot/i.test(bar.textContent), 'the offer');
      const yBtn = bar.querySelector('.every-y');
      assert(yBtn && yBtn.textContent === 'SSC-A', 'a button per axis: ' + bar.textContent + ' / ' + JSON.stringify(FM.views.gate._plotView().model && [FM.views.gate._plotView().model.x, FM.views.gate._plotView().model.y]));
      yBtn.click(); await wait(400);
      const here = ws.viewScale(cells, 'SSC-A'), there = ws.viewScale(singles, 'SSC-A');
      eq(there.min, here.min, 'Singles from'); eq(there.max, here.max, 'Singles to');
      assert(!document.querySelector('.scale-bar.on'), 'the offer is gone');
      FM.ws.undo(); await wait(300);
      eq(ws.viewScale(singles, 'SSC-A').max, 5, 'one undo puts it back');
    });
    await step('the axis panel has "Use in every plot"', async () => {
      const cells = ws.popIdByName('THP Cells'), singles = ws.popIdByName('Singles');
      FM.axisUI.open(document.body, 'FSC-A', cells); await wait(200);
      const b = document.querySelector('.axis-every');
      assert(b, 'the button'); b.click(); await wait(300);
      eq(ws.viewScale(singles, 'FSC-A').max, ws.viewScale(cells, 'FSC-A').max, 'Singles has it');
      FM.dom.closePop && FM.dom.closePop();
    });
    await step('each worksheet card has Fit 99% and Draw', async () => {
      FM.ui.gateLayout = 'sheet'; FM.go('load'); FM.go('gate'); await wait(800);
      const card = Array.from(document.querySelectorAll('.sheet-card[data-pop]')).find(c => c.querySelector('.sheet-draw'));
      assert(card, 'a card with Draw');
      const v = FM.gateSheet.viewOf(card), m = v.model, pop = m.popId || null;
      // Fit 99%
      ws.setViewRange(pop, m.x, { type: 'lin', min: 0, max: 1e7 }); await wait(300);
      document.querySelector('.sheet-card[data-id="' + card.dataset.id + '"] .sheet-fit').click(); await wait(400);
      const e = FM.autofit.extremes(ws, pop, m.x), sp = ws.viewScale(pop, m.x);
      if (sp.type === 'lin') assert(Math.abs(sp.max - (e.lo + (e.hi - e.lo) * 1.01)) < 1e-6 * Math.abs(e.hi), 'tight on ' + m.x);
      // Draw: a box on the card, OK
      const c2 = () => document.querySelector('.sheet-card[data-id="' + card.dataset.id + '"]');
      c2().querySelector('.sheet-draw').click(); await wait(200);
      assert(v.scaleBox && c2().querySelector('.sheet-draw').classList.contains('on'), 'drawing on the card');
      const L = v.L, cr = v.overCv.getBoundingClientRect(), w = L.win || FM.plot.FULL;
      const at = (fx, fy) => { const q = FM.plot.toPx(L, w.x0 + (w.x1 - w.x0) * fx, w.y0 + (w.y1 - w.y0) * fy); return [cr.left + q[0], cr.top + q[1]]; };
      const ptr = (t, el, xy) => el.dispatchEvent(new PointerEvent(t, { bubbles: true, button: 0, pointerId: 1, clientX: xy[0], clientY: xy[1] }));
      ptr('pointerdown', v.overCv, at(0.1, 0.1)); ptr('pointermove', v.overCv, at(0.5, 0.6)); ptr('pointerup', v.overCv, at(0.5, 0.6)); await wait(200);
      const box = Object.assign({}, v.scaleBox.box), xs0 = FM.transforms.makeScale(ws.viewScale(pop, m.x));
      const want = [xs0.inv(box.x0), xs0.inv(box.x1)];
      const ok = c2().querySelector('.scale-ok') || v.host.querySelector('.scale-ok');
      assert(ok, 'OK on the card'); ok.click(); await wait(500);
      const xs = FM.transforms.makeScale(ws.viewScale(pop, m.x)), w2 = v.currentWin() || FM.plot.FULL;
      assert(Math.abs(xs.inv(w2.x0) - want[0]) < 1e-6 * Math.max(1, Math.abs(want[0])) && Math.abs(xs.inv(w2.x1) - want[1]) < 1e-6 * Math.abs(want[1]), 'the card shows the box');
      assert(!v.scaleBox, 'done');
      FM.ui.gateLayout = 'single'; FM.go('load'); FM.go('gate'); await wait(500);
    });
    await step('the line beside the wells panel resizes it, and its arrow closes it', async () => {
      assert(!Array.from(document.querySelectorAll('.crumbs button')).some(b => /Focus/.test(b.textContent)), 'no Focus button');
      const line = document.querySelector('.wells-split'), panel = () => document.querySelector('.wells-panel');
      assert(line && line.querySelector('.wells-close'), 'a line with a close arrow');
      const w0 = panel().getBoundingClientRect().width, r = line.getBoundingClientRect();
      const ev = (t, el, x) => el.dispatchEvent(new PointerEvent(t, { bubbles: true, button: 0, clientX: x, clientY: r.top + 200 }));
      ev('pointerdown', line, r.left + 5); ev('pointermove', document, r.left + 5 - 120); ev('pointerup', document, r.left + 5 - 120);
      await wait(300);
      const w1 = panel().getBoundingClientRect().width;
      assert(Math.abs(w1 - w0 - 120) < 6, 'dragged 120px wider: ' + w0 + ' → ' + w1);
      eq(FM.ui.wellsW, Math.round(w1), 'width saved');
      const pw = document.querySelector('.plot-panel').getBoundingClientRect().width;
      line.querySelector('.wells-close').click(); await wait(400);
      assert(!panel().offsetWidth, 'panel closed');
      assert(document.querySelector('.plot-panel').getBoundingClientRect().width > pw + w1 - 20, 'the plot takes its place');
      const open = document.querySelector('.wells-open');
      assert(open && open.offsetWidth, 'an arrow to reopen it');
      open.click(); await wait(400);
      assert(Math.abs(panel().getBoundingClientRect().width - w1) < 2, 'reopened at the same width');
      line.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); await wait(300);
      assert(Math.abs(panel().getBoundingClientRect().width - w0) < 2, 'double-click resets');
    });
    await step('the populations panel has the same line: drag to resize, its arrow closes it', async () => {
      const line = document.querySelector('.tree-split'), panel = () => document.querySelector('.tree-panel');
      assert(line && line.querySelector('.tree-close'), 'a line with a close arrow');
      const w0 = panel().getBoundingClientRect().width, r = line.getBoundingClientRect();
      const ev = (t, el, x) => el.dispatchEvent(new PointerEvent(t, { bubbles: true, button: 0, clientX: x, clientY: r.top + 200 }));
      ev('pointerdown', line, r.left + 5); ev('pointermove', document, r.left + 5 + 80); ev('pointerup', document, r.left + 5 + 80);
      await wait(300);
      const w1 = panel().getBoundingClientRect().width;
      assert(Math.abs(w1 - w0 - 80) < 6, 'dragged 80px wider: ' + w0 + ' → ' + w1);
      eq(FM.ui.treeW, Math.round(w1), 'width saved');
      const pw = document.querySelector('.plot-panel').getBoundingClientRect().width;
      line.querySelector('.tree-close').click(); await wait(400);
      assert(!panel().offsetWidth, 'panel closed');
      assert(document.querySelector('.plot-panel').getBoundingClientRect().width > pw + w1 - 20, 'the plot takes its place');
      const open = document.querySelector('.tree-open');
      assert(open && open.offsetWidth, 'an arrow to reopen it');
      open.click(); await wait(400);
      assert(Math.abs(panel().getBoundingClientRect().width - w1) < 2, 'reopened at the same width');
      line.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); await wait(300);
      assert(Math.abs(panel().getBoundingClientRect().width - w0) < 2, 'double-click resets');
    });
    await step('the File menu exports a Python script and says how to run it', async () => {
      document.querySelector('.modal-back') && document.querySelector('.modal-back').remove();
      FM.io.exportPython(); await wait(200);
      const m = document.querySelector('.modal');
      assert(m && /Python script saved/.test(m.textContent), 'the dialog');
      assert(/pip install flowkit pandas/.test(m.textContent) && /FCS_FOLDER/.test(m.textContent), 'how to run it');
      document.querySelector('.modal-back').remove();
    });
    await step('the first page offers to download FlowMate', async () => {
      FM.resetAll(); FM.go('load'); await wait(300);
      const card = document.querySelector('.offline-card');
      assert(card && /Download and run locally|Running locally/.test(card.textContent), 'the card');
    });
    await step('no uncaught errors', async () => { assert(!(window.__errors || []).length, (window.__errors || []).join(' | ')); });
    const pre = document.createElement('pre'); pre.id = 'uitest'; pre.textContent = out.join('\n'); document.body.appendChild(pre);
    document.documentElement.setAttribute('data-uitest', 'done pass=' + pass + ' fail=' + fail);
  }
  window.addEventListener('load', () => run().catch(e => document.documentElement.setAttribute('data-uitest', 'crashed ' + e.message)));
})();

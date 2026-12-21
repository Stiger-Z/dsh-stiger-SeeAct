/* 在渲染好的页面里跑，把每个 .slide 里「PPT 能表达的东西」抽成 JSON。
 * 只认：文字块（可含 run 级差异）、纯色矩形、线（1px 高矩形）、线性渐变。
 * 多页支持：一个文件里放多个 .slide，每个各算各的相对坐标。
 * 用 document.body 里塞 <pre id="__OUT__"> 的方式交回，配合 Edge --dump-dom（不需要 CDP）。 */
(function () {
  var slides = document.querySelectorAll('.slide');
  if (!slides.length) { document.title = 'NO_SLIDE'; return; }

  function px(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }

  function hex(c) {
    var m = String(c).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (!m) return null;
    if (m[4] !== undefined && parseFloat(m[4]) < 0.99) return null;
    var h = function (x) { return ('0' + (+x).toString(16)).slice(-2); };
    return (h(m[1]) + h(m[2]) + h(m[3])).toUpperCase();
  }

  function grad(cs) {
    var bi = cs.backgroundImage;
    if (!bi || bi === 'none' || bi.indexOf('gradient') < 0) return null;
    if (bi.indexOf('repeating') >= 0 || bi.indexOf('radial') >= 0) return null;
    var angle = 180;
    var am = bi.match(/gradient\((\d+(?:\.\d+)?)deg/);
    if (am) angle = parseFloat(am[1]);
    var stops = [], re = /rgba?\([^)]+\)/g, mm, seen = {};
    while ((mm = re.exec(bi))) {
      var c = hex(mm[0]);
      if (c && !seen[c]) { seen[c] = 1; stops.push(c); }
    }
    if (stops.length < 2) return null;
    return { angle: angle, stops: stops.slice(0, 2) };
  }

  function runsOf(el) {
    var runs = [];
    (function walk(node, cs) {
      for (var i = 0; i < node.childNodes.length; i++) {
        var ch = node.childNodes[i];
        if (ch.nodeType === 3) {
          var t = ch.textContent;
          if (!t) continue;
          if (!t.replace(/\s+/g, '').length) {
            if (runs.length) runs[runs.length - 1].t += t;
            continue;
          }
          runs.push({
            t: t,
            size: px(cs.fontSize),
            font: cs.fontFamily.indexOf('Serif') >= 0 ? 'serif' : 'sans',
            bold: parseInt(cs.fontWeight, 10) >= 600,
            color: hex(cs.color) || '000000',
            spc: cs.letterSpacing === 'normal' ? 0 : px(cs.letterSpacing)
          });
        } else if (ch.nodeType === 1) {
          if (ch.tagName.toLowerCase() === 'br') { runs.push({ br: 1 }); continue; }
          walk(ch, getComputedStyle(ch));
        }
      }
    })(el, getComputedStyle(el));
    return runs;
  }

  function textBlock(el, cs, r, base) {
    var runs = runsOf(el);
    if (!runs.length) return null;
    var align = cs.textAlign;
    if (align !== 'center' && align !== 'right') align = 'left';
    return {
      k: 'text',
      x: +(r.left - base.left).toFixed(2), y: +(r.top - base.top).toFixed(2),
      w: +r.width.toFixed(2), h: +r.height.toFixed(2),
      align: align,
      wrap: cs.whiteSpace !== 'nowrap',
      lh: cs.lineHeight === 'normal' ? px(cs.fontSize) * 1.2 : px(cs.lineHeight),
      size: px(cs.fontSize),
      runs: runs
    };
  }

  function collect(slide, base) {
    var out = [];

    // .slide 自身的背景色也要算一页纸（深底页就靠它）；必须排在最前面当底层
    var selfBg = hex(getComputedStyle(slide).backgroundColor);
    if (selfBg) {
      out.push({ k: 'rect', x: 0, y: 0, w: +base.width.toFixed(2), h: +base.height.toFixed(2),
                 fill: selfBg, radius: 0 });
    }

    function walk(el) {
      var cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return;
      if (el.hasAttribute && el.hasAttribute('data-skip')) return;
      var r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;

      var hasText = false;
      for (var i = 0; i < el.childNodes.length; i++) {
        var n = el.childNodes[i];
        if (n.nodeType === 3 && n.textContent.replace(/\s+/g, '').length) { hasText = true; break; }
      }
      if (hasText) {
        var tb = textBlock(el, cs, r, base);
        if (tb) out.push(tb);
        return;
      }

      var fill = hex(cs.backgroundColor);
      var g = grad(cs);
      var radius = px(cs.borderTopLeftRadius);
      var X = +(r.left - base.left).toFixed(2), Y = +(r.top - base.top).toFixed(2);
      var Wd = +r.width.toFixed(2), Ht = +r.height.toFixed(2);

      if (g) {
        out.push({ k: 'grad', x: X, y: Y, w: Wd, h: Ht, angle: g.angle, stops: g.stops, radius: radius });
      } else if (fill) {
        out.push({ k: 'rect', x: X, y: Y, w: Wd, h: Ht, fill: fill, radius: radius });
      }

      var bw = px(cs.borderTopWidth);
      if (bw > 0 && cs.borderTopStyle !== 'none') {
        var bc = hex(cs.borderTopColor);
        if (bc) out.push({ k: 'line', x: X, y: Y, w: Wd, h: bw, fill: bc });
      }

      for (var j = 0; j < el.children.length; j++) walk(el.children[j]);
    }

    for (var i = 0; i < slide.children.length; i++) walk(slide.children[i]);
    return out;
  }

  var pages = [];
  for (var p = 0; p < slides.length; p++) {
    var s = slides[p];
    var base = s.getBoundingClientRect();
    pages.push({
      w: +base.width.toFixed(2),
      h: +base.height.toFixed(2),
      items: collect(s, base)
    });
  }

  var pre = document.createElement('pre');
  pre.id = '__OUT__';
  pre.textContent = 'BEGIN_JSON' + JSON.stringify({ pages: pages }) + 'END_JSON';
  document.body.innerHTML = '';
  document.body.appendChild(pre);
})();

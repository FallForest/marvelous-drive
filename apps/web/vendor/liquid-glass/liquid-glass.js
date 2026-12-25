/* iOS 26/27 Liquid Glass — 折射滤镜 + 弹簧引擎 + 手势工具。零依赖。
   用法见 ../references/web.md，参数来源见 ../references/motion.md 与 tokens.md。 */
(function (global) {
  "use strict";

  var NS = "http://www.w3.org/2000/svg";
  var XLINK = "http://www.w3.org/1999/xlink";
  var reducedMotion = global.matchMedia
    ? global.matchMedia("(prefers-reduced-motion: reduce)").matches : false;

  /* 只有 Chromium 内核支持 backdrop-filter: url(#svg)；Safari、Firefox 与 iOS 全系浏览器均不支持。
     不能仅用 CSS.supports() 判定——部分非 Chromium 浏览器对其返回 true 但渲染无效或整块变透。 */
  var ua = (typeof navigator !== "undefined" && navigator.userAgent) ? navigator.userAgent : "";
  var isChromium = !!(typeof navigator !== "undefined" && navigator.userAgentData &&
    navigator.userAgentData.brands &&
    navigator.userAgentData.brands.some(function (b) { return /Chromium/.test(b.brand); })) ||
    (/\b(Chrome|Chromium|Edg)\/\d+/.test(ua) &&
      !/\b(CriOS|FxiOS|EdgiOS)\b/.test(ua) &&
      !/iPhone|iPad|iPod/.test(ua));

  var supportsSVGBackdrop = isChromium && (function () {
    try {
      return !!global.CSS && (CSS.supports("backdrop-filter", "url(#x)") ||
        CSS.supports("-webkit-backdrop-filter", "url(#x)"));
    } catch (e) { return false; }
  })();

  var config = { refraction: supportsSVGBackdrop };
  var mounted = [];

  /* ===================== 物理折射剖面（凸面 squircle + 斯涅尔定律） ===================== */
  var PROFILE_N = 128;
  var profileCache = {};

  function surface(u) {
    return Math.pow(1 - Math.pow(1 - u, 4), 0.25);
  }

  function refractionProfile(thick, n) {
    var key = thick + "|" + n;
    if (profileCache[key]) return profileCache[key];
    var out = new Float32Array(PROFILE_N);
    var max = 0;
    var d = 1e-3;
    for (var i = 0; i < PROFILE_N; i++) {
      var u = Math.min(1 - d, Math.max(d, i / (PROFILE_N - 1)));
      var slope = (surface(u + d) - surface(u - d)) / (2 * d) * thick;
      var t1 = Math.atan(slope);
      var t2 = Math.asin(Math.sin(t1) / n);
      var disp = Math.tan(t1 - t2) * surface(u) * thick;
      out[i] = disp;
      if (disp > max) max = disp;
    }
    for (var j = 0; j < PROFILE_N; j++) out[j] = max ? out[j] / max : 0;
    out[PROFILE_N - 1] = 0;
    profileCache[key] = out;
    return out;
  }

  /* ===================== SVG 滤镜基建 ===================== */
  var svg = null, goo = null, seq = 0, schemeBound = false;

  function ensureSVG() {
    if (!schemeBound && global.matchMedia) {
      schemeBound = true;
      var mq = global.matchMedia("(prefers-color-scheme: dark)");
      if (mq.addEventListener) mq.addEventListener("change", refreshAll);
      else if (mq.addListener) mq.addListener(refreshAll);
    }
    if (svg && svg.isConnected) return;
    svg = document.createElementNS(NS, "svg");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:0;height:0;pointer-events:none";
    var defs = document.createElementNS(NS, "defs");
    svg.appendChild(defs);

    // 融合滤镜：模糊后用 alpha 阈值把靠近的形状连成一块（metaball）
    goo = document.createElementNS(NS, "filter");
    goo.id = "lg-goo";
    goo.setAttribute("x", "-40%"); goo.setAttribute("y", "-40%");
    goo.setAttribute("width", "180%"); goo.setAttribute("height", "180%");
    goo.innerHTML =
      '<feGaussianBlur in="SourceGraphic" stdDeviation="8" result="b"/>' +
      '<feColorMatrix in="b" mode="matrix" ' +
      'values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 22 -10" result="g"/>' +
      '<feBlend in="SourceGraphic" in2="g"/>';
    defs.appendChild(goo);
    document.body.appendChild(svg);
  }

  var mapCache = new Map();
  var filterPool = new Map();
  var decodedUrls = new Map();

  function decodeDataUrl(url) {
    if (!url) return Promise.resolve();
    var cached = decodedUrls.get(url);
    if (cached) return cached;
    var p;
    if (typeof Image === "undefined") {
      p = Promise.resolve();
    } else {
      p = new Promise(function (resolve) {
        var img = new Image();
        var done = false;
        function finish() {
          if (done) return;
          done = true;
          resolve();
        }
        img.onload = finish;
        img.onerror = finish;
        img.src = url;
        if (typeof img.decode === "function") {
          img.decode().then(finish, finish);
        }
      });
    }
    if (decodedUrls.size >= 64) {
      decodedUrls.delete(decodedUrls.keys().next().value);
    }
    decodedUrls.set(url, p);
    return p;
  }

  /* 生成位移贴图 + 镜面高光贴图：
     仅边框带（bezel）内有凸面 squircle 折射与沿法线方向受光的高光；中心区域保持温和凸面微放大。 */
  function buildMaps(w, h, radius, bezel, specAlpha, isSquircle) {
    var MAX = 160;
    var s = Math.min(1, MAX / Math.max(w, h));
    var W = Math.max(2, Math.round(w * s));
    var H = Math.max(2, Math.round(h * s));
    var r = Math.min(radius * s, W / 2, H / 2);
    var b = Math.max(2, Math.min(bezel * s, Math.min(W, H) / 2));
    var alphaScale = Math.max(0, Math.min(1, specAlpha == null ? 0.5 : specAlpha));
    var cacheKey = W + "x" + H + ":" + Math.round(r) + ":" + Math.round(b) + ":" + (isSquircle ? 1 : 0) + ":" + Math.round(alphaScale * 100);
    var hit = mapCache.get(cacheKey);
    if (hit) return hit;

    var profile = refractionProfile(0.8, 1.5);

    var cMap = document.createElement("canvas");
    cMap.width = W; cMap.height = H;
    var ctxMap = cMap.getContext("2d");
    var imgMap = ctxMap.createImageData(W, H);
    var dm = imgMap.data;

    var wantSpec = alphaScale > 0.005;
    var cSpec = wantSpec ? document.createElement("canvas") : null;
    if (wantSpec) { cSpec.width = W; cSpec.height = H; }
    var ctxSpec = wantSpec ? cSpec.getContext("2d") : null;
    var imgSpec = wantSpec ? ctxSpec.createImageData(W, H) : null;
    var ds = imgSpec ? imgSpec.data : null;

    var hw = W / 2, hh = H / 2;

    for (var y = 0; y < H; y++) {
      var py = y + 0.5;
      var sy = py < hh ? -1 : 1;
      for (var x = 0; x < W; x++) {
        var px = x + 0.5;
        var sx = px < hw ? -1 : 1;
        var qx = Math.abs(px - hw) - (hw - r);
        var qy = Math.abs(py - hh) - (hh - r);
        var dist, nx, ny;

        if (qx > 0 && qy > 0) {
          if (isSquircle) {
            /* CSS corner-shape: squircle is superellipse(2) → L4 Lamé curve (qx⁴ + qy⁴)^(1/4) = r.
               Normalize (r - f) by |∇f| so bezel width & specular rim stay uniform in px. */
            var qx2 = qx * qx, qy2 = qy * qy;
            var q4 = qx2 * qx2 + qy2 * qy2;
            var f = Math.sqrt(Math.sqrt(q4)) || 1;
            var gx = qx2 * qx, gy = qy2 * qy;
            var gL = Math.sqrt(gx * gx + gy * gy) || 1;
            var gradNorm = gL / (f * f * f);
            dist = (r - f) / (gradNorm || 1);
            nx = sx * gx / gL;
            ny = sy * gy / gL;
          } else {
            var L = Math.sqrt(qx * qx + qy * qy) || 1;
            dist = r - L;
            nx = sx * qx / L;
            ny = sy * qy / L;
          }
        } else if (qx > qy) {
          dist = r - qx;
          nx = sx;
          ny = 0;
        } else {
          dist = r - qy;
          nx = 0;
          ny = sy;
        }

        var i = (y * W + x) * 4;
        var u = dist / b;
        if (dist <= 0) {
          dm[i] = 128;
          dm[i + 1] = 128;
          dm[i + 2] = 128;
          dm[i + 3] = 255;
          if (ds) { ds[i] = 255; ds[i + 1] = 255; ds[i + 2] = 255; ds[i + 3] = 0; }
        } else if (u >= 1) {
          /* Gentle convex interior meniscus so interior glass
             magnifies/curves subtly instead of reading as a dead flat pane. */
          var dx = (px - hw) / Math.max(1, hw);
          var dy = (py - hh) / Math.max(1, hh);
          dm[i] = Math.round(128 - dx * 10);
          dm[i + 1] = Math.round(128 - dy * 10);
          dm[i + 2] = 128;
          dm[i + 3] = 255;
          if (ds) { ds[i] = 255; ds[i + 1] = 255; ds[i + 2] = 255; ds[i + 3] = 0; }
        } else {
          var mag = profile[Math.min(PROFILE_N - 1, Math.round(u * (PROFILE_N - 1)))];
          /* 向内采样（取负号）：backdrop 输入被裁在元素边框盒内，向外采样会取到透明像素成黑边 */
          dm[i] = Math.round(128 - nx * mag * 127);
          dm[i + 1] = Math.round(128 - ny * mag * 127);
          dm[i + 2] = 128;
          dm[i + 3] = 255;

          if (ds) {
            var rim = Math.pow(1 - u, 9.5);
            /* iOS 27 垂直顶光：仅极薄上下边缘有克制高光，左右边缘几乎无反光 */
            var topGlow = Math.pow(Math.max(0, -ny), 2.2);
            var botGlow = Math.pow(Math.max(0, ny), 2.2) * 0.58;
            var light = topGlow + botGlow;
            ds[i] = 255;
            ds[i + 1] = 255;
            ds[i + 2] = 255;
            ds[i + 3] = Math.round(255 * alphaScale * rim * light);
          }
        }
      }
    }
    ctxMap.putImageData(imgMap, 0, 0);
    var specUrl = null;
    if (wantSpec) {
      ctxSpec.putImageData(imgSpec, 0, 0);
      specUrl = cSpec.toDataURL();
    }
    var out = { map: cMap.toDataURL(), spec: specUrl };
    if (mapCache.size >= 32) {
      mapCache.delete(mapCache.keys().next().value);
    }
    mapCache.set(cacheKey, out);
    return out;
  }

  function readNum(cs, name, fallback) {
    var raw = cs.getPropertyValue(name);
    if (!raw) return fallback;
    var v = parseFloat(raw);
    return isNaN(v) ? fallback : v;
  }

  function acquireFilter(p) {
    ensureSVG();
    var key = [
      p.w, p.h, p.r.toFixed(1), p.b.toFixed(1), p.specAlpha.toFixed(2),
      p.isSquircle ? 1 : 0, p.scaleR.toFixed(1), p.scaleG.toFixed(1),
      p.scaleB.toFixed(1), p.B.toFixed(2), p.SAT.toFixed(2)
    ].join("|");

    var existing = filterPool.get(key);
    if (existing) {
      filterPool.delete(key);
      filterPool.set(key, existing);
      existing.refs++;
      return existing;
    }

    if (filterPool.size >= 24) {
      var iter = filterPool.keys();
      var kObj;
      while (!(kObj = iter.next()).done) {
        var oldKey = kObj.value;
        var oldEntry = filterPool.get(oldKey);
        if (oldEntry && oldEntry.refs <= 0) {
          filterPool.delete(oldKey);
          if (oldEntry.filter && oldEntry.filter.parentNode) {
            oldEntry.filter.parentNode.removeChild(oldEntry.filter);
          }
          break;
        }
      }
    }

    var maps = buildMaps(p.w, p.h, p.r, p.b, p.specAlpha, p.isSquircle);
    var id = "lg-f" + (++seq);
    var filter = document.createElementNS(NS, "filter");
    filter.id = id;
    /* userSpaceOnUse + 像素尺寸，百分比在 backdrop-filter 里经常采不到贴图。
       必须是 sRGB：在 Chrome 实测中，sRGB 下 128 才是零位移；linearRGB 会把 128 转成 ≈0.216，
       导致整面玻璃发生明显偏移与非线性扭曲（2026-12 已对比验证）。 */
    filter.setAttribute("filterUnits", "userSpaceOnUse");
    filter.setAttribute("primitiveUnits", "userSpaceOnUse");
    filter.setAttribute("color-interpolation-filters", "sRGB");
    filter.innerHTML =
      '<feImage result="map" preserveAspectRatio="none"/>' +
      '<feDisplacementMap in="SourceGraphic" in2="map" scale="' + p.scaleR.toFixed(1) + '" xChannelSelector="R" yChannelSelector="G" result="dR"/>' +
      '<feDisplacementMap in="SourceGraphic" in2="map" scale="' + p.scaleG.toFixed(1) + '" xChannelSelector="R" yChannelSelector="G" result="dG"/>' +
      '<feDisplacementMap in="SourceGraphic" in2="map" scale="' + p.scaleB.toFixed(1) + '" xChannelSelector="R" yChannelSelector="G" result="dB"/>' +
      '<feColorMatrix in="dR" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="cR"/>' +
      '<feColorMatrix in="dG" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="cG"/>' +
      '<feColorMatrix in="dB" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="cB"/>' +
      '<feBlend in="cR" in2="cG" mode="screen" result="rg"/>' +
      '<feBlend in="rg" in2="cB" mode="screen" result="rgb"/>' +
      '<feColorMatrix in="rgb" type="saturate" values="' + p.SAT.toFixed(2) + '" result="sat"/>' +
      '<feGaussianBlur in="sat" stdDeviation="' + p.B.toFixed(2) + '" result="blur"/>' +
      (maps.spec ? '<feImage result="spec" preserveAspectRatio="none"/><feComposite in="spec" in2="blur" operator="over"/>' : '');

    var pad = Math.ceil(p.scaleR) + 12;
    filter.setAttribute("x", String(-pad));
    filter.setAttribute("y", String(-pad));
    filter.setAttribute("width", String(p.w + pad * 2));
    filter.setAttribute("height", String(p.h + pad * 2));

    var imgs = filter.querySelectorAll("feImage");
    var mapImg = imgs[0];
    mapImg.setAttribute("href", maps.map);
    mapImg.setAttributeNS(XLINK, "href", maps.map);
    mapImg.setAttribute("x", "0");
    mapImg.setAttribute("y", "0");
    mapImg.setAttribute("width", String(p.w));
    mapImg.setAttribute("height", String(p.h));

    if (maps.spec && imgs[1]) {
      var specImg = imgs[1];
      specImg.setAttribute("href", maps.spec);
      specImg.setAttributeNS(XLINK, "href", maps.spec);
      specImg.setAttribute("x", "0");
      specImg.setAttribute("y", "0");
      specImg.setAttribute("width", String(p.w));
      specImg.setAttribute("height", String(p.h));
    }

    svg.querySelector("defs").appendChild(filter);

    var entry = { id: id, key: key, filter: filter, refs: 1, ready: false, waiters: [] };
    filterPool.set(key, entry);

    Promise.all([decodeDataUrl(maps.map), decodeDataUrl(maps.spec)]).then(function () {
      var raf = global.requestAnimationFrame || function (cb) { return setTimeout(cb, 0); };
      raf(function () {
        entry.ready = true;
        var list = entry.waiters.slice();
        entry.waiters.length = 0;
        for (var k = 0; k < list.length; k++) {
          list[k](entry);
        }
      });
    });

    return entry;
  }

  function mount(el) {
    ensureSVG();
    if (el._lg) return el;

    var currentEntry = null;
    var rafId = 0;

    function applyFallback() {
      el.dataset.lgMode = "fallback";
      el.style.backdropFilter = "";
      el.style.webkitBackdropFilter = "";
    }

    function applyRefract(entry) {
      if (!el.isConnected || !el._lg || el._lg.entry !== entry) return;
      el.dataset.lgMode = "refract";
      el.style.backdropFilter = "url(#" + entry.id + ")";
      el.style.webkitBackdropFilter = "url(#" + entry.id + ")";
    }

    function rebuild() {
      if (!config.refraction || el.classList.contains("lg-popover") || el.hasAttribute("data-lg-no-refract")) {
        applyFallback();
        return;
      }
      var w = el.clientWidth, h = el.clientHeight;
      if (w < 2 || h < 2) return;
      var cs = getComputedStyle(el);
      var shape = (cs.cornerShape || cs.getPropertyValue("corner-shape") || "").trim();
      var isSquircle = shape.indexOf("squircle") !== -1 || shape.indexOf("superellipse(2") !== -1;
      var shortSide = Math.min(w, h);
      var radius = parseFloat(cs.borderTopLeftRadius) || 0;
      if (radius > shortSide / 2) radius = shortSide / 2;

      var peak = Math.min(Math.max(0, readNum(cs, "--lg-refract", 24)), shortSide * 0.34);
      var scale = 2 * peak;
      var dispSpread = Math.max(0, Math.min(0.22, readNum(cs, "--lg-dispersion", 0.11)));
      var scaleR = scale * (1 + dispSpread);
      var scaleG = scale;
      var scaleB = scale * (1 - dispSpread);
      var bezelRaw = readNum(cs, "--lg-bezel", 0);
      var bezel = bezelRaw > 0
        ? bezelRaw
        : Math.max(8, Math.min(36, Math.min(radius, shortSide / 2) * 0.85));
      var blurPx = Math.max(0, readNum(cs, "--lg-blur", 4));
      var B = blurPx <= 0 ? 0 : Math.max(0.2, blurPx);
      var SAT = Math.max(0, readNum(cs, "--lg-saturate", 1.6));
      var specVal = Math.max(0, readNum(cs, "--lg-spec", 1));
      var specAlpha = 0.26 * specVal;

      var prev = currentEntry;
      var entry = acquireFilter({
        w: w, h: h, r: radius, b: bezel, specAlpha: specAlpha, isSquircle: isSquircle,
        scaleR: scaleR, scaleG: scaleG, scaleB: scaleB, B: B, SAT: SAT
      });
      if (prev) {
        /* acquireFilter incremented refs even if prev === entry; keep net ref = 1 */
        prev.refs = Math.max(0, prev.refs - 1);
      }
      currentEntry = entry;
      if (el._lg) {
        el._lg.entry = entry;
        el._lg.filter = entry.filter;
      }

      if (entry.ready) {
        applyRefract(entry);
      } else {
        /* Cold first-time decode: keep CSS backdrop-filter active so Frame 0 is translucent, never opaque */
        applyFallback();
        entry.waiters.push(applyRefract);
      }
    }

    function scheduleRebuild() {
      if (rafId) return;
      rafId = requestAnimationFrame(function () {
        rafId = 0;
        rebuild();
      });
    }

    var ro = new ResizeObserver(scheduleRebuild);
    ro.observe(el);
    /* 不监听 style：按压动画每帧改 transform，监听它会每帧重建贴图 */
    var mo = new MutationObserver(rebuild);
    mo.observe(el, { attributes: true, attributeFilter: ["class", "data-lg"] });
    el._lg = {
      filter: null,
      entry: null,
      ro: ro,
      mo: mo,
      rebuild: rebuild,
      release: function () {
        if (currentEntry) {
          currentEntry.refs = Math.max(0, currentEntry.refs - 1);
          currentEntry = null;
        }
        if (el._lg) {
          el._lg.entry = null;
          el._lg.filter = null;
        }
      },
      cancelRaf: function () { if (rafId) { cancelAnimationFrame(rafId); rafId = 0; } }
    };
    mounted.push(el);
    rebuild();
    return el;
  }

  function unmount(el) {
    if (!el || !el._lg) return;
    el._lg.cancelRaf();
    el._lg.ro.disconnect();
    el._lg.mo.disconnect();
    el._lg.release();
    el.style.backdropFilter = "";
    el.style.webkitBackdropFilter = "";
    delete el.dataset.lgMode;
    mounted = mounted.filter(function (n) { return n !== el; });
    delete el._lg;
  }

  function refreshAll() {
    mounted.forEach(function (el) { if (el._lg) el._lg.rebuild(); });
  }

  /** iOS 27 透明度滑块。t: 0 超清透 → 1 完全着色。会重建折射贴图。 */
  function setOpacity(t) {
    t = Math.max(0, Math.min(1, +t || 0));
    document.documentElement.style.setProperty("--lg-opacity", String(t));
    refreshAll();
    return t;
  }

  function mountAll(root) {
    Array.prototype.forEach.call((root || document).querySelectorAll(".lg-glass"), function (el) {
      if (!el._lg) mount(el);
    });
    Array.prototype.forEach.call((root || document).querySelectorAll(".lg-container"), function (c) {
      if (!c.dataset.lgBound) { bindGoo(c); c.dataset.lgBound = "1"; }
    });
  }

  /* 融合：容器里放一层只含"形状"的克隆，用 goo 滤镜连成一块，
     真元素保持各自的 backdrop 折射。桥接处只有形状没有折射，这是已知局限。 */
  function bindGoo(container) {
    ensureSVG();
    var layer = document.createElement("div");
    layer.className = "lg-goo-layer";
    layer.style.cssText = "position:absolute;inset:0;pointer-events:none;filter:url(#lg-goo)";
    container.insertBefore(layer, container.firstChild);
    function sync() {
      layer.innerHTML = "";
      Array.prototype.forEach.call(container.children, function (el) {
        if (!el.classList.contains("lg-glass")) return;
        var s = document.createElement("div");
        var cs = getComputedStyle(el);
        s.style.cssText = "position:absolute;background:" +
          (cs.getPropertyValue("--lg-tint").trim() || "rgba(255,255,255,.3)") +
          ";border-radius:" + cs.borderRadius + ";left:" + (el.offsetLeft) + "px;top:" +
          (el.offsetTop) + "px;width:" + el.offsetWidth + "px;height:" + el.offsetHeight + "px";
        layer.appendChild(s);
      });
    }
    sync();
    var ro = new ResizeObserver(sync);
    Array.prototype.forEach.call(container.children, function (el) {
      if (el.classList.contains("lg-glass")) ro.observe(el);
    });
    container._lgGoo = { sync: sync };
  }

  /* ===================== 弹簧 ===================== */
  /* Apple (duration, bounce) → k, c。mass = 1。见 motion.md。 */
  function springParams(duration, bounce) {
    var k = Math.pow((2 * Math.PI) / duration, 2);
    var c = bounce >= 0
      ? (4 * Math.PI * (1 - bounce)) / duration
      : (4 * Math.PI) / (duration * (1 + bounce));
    return { k: k, c: c };
  }

  function Spring(state, opts) {
    opts = opts || {};
    this.x = state.value || 0;
    this.v = state.velocity || 0;
    this.target = this.x;
    this.duration = opts.duration || 0.5;
    this.bounce = opts.bounce == null ? 0 : opts.bounce;
    this.listeners = [];
    this._raf = 0;
    this._last = 0;
    this._done = null;
  }
  Spring.prototype.to = function (target, o) {
    o = o || {};
    this.target = target;
    if (o.velocity != null) this.v = o.velocity;
    if (o.duration) this.duration = o.duration;
    if (o.bounce != null) this.bounce = o.bounce;
    this._done = typeof o.onDone === "function" ? o.onDone : null;
    if (reducedMotion) {
      this.x = target; this.v = 0;
      this._emit();
      var rmDone = this._done;
      this._done = null;
      if (rmDone) rmDone();
      return this;
    }
    this._last = 0;
    var self = this;
    if (!this._raf) {
      var tick = function (t) {
        var dt = self._last ? Math.min(0.032, (t - self._last) / 1000) : 1 / 60;
        self._last = t;
        var p = springParams(self.duration, self.bounce);
        // 半隐式欧拉，子步 1/240s
        var steps = Math.max(1, Math.round(dt / (1 / 240)));
        var h = dt / steps;
        for (var i = 0; i < steps; i++) {
          self.v += (-p.k * (self.x - self.target) - p.c * self.v) * h;
          self.x += self.v * h;
        }
        self._emit();
        if (Math.abs(self.x - self.target) < 0.0005 && Math.abs(self.v) < 0.02) {
          self.x = self.target; self.v = 0; self._emit();
          self._raf = 0; self._last = 0;
          var cb = self._done;
          self._done = null;
          if (cb) cb();
        } else {
          self._raf = requestAnimationFrame(tick);
        }
      };
      this._raf = requestAnimationFrame(tick);
    }
    return this;
  };
  Spring.prototype.stop = function () {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._last = 0;
    this._done = null;
    return this;
  };
  Spring.prototype.on = function (fn) { this.listeners.push(fn); return this; };
  Spring.prototype._emit = function () {
    for (var i = 0; i < this.listeners.length; i++) this.listeners[i](this.x, this.v);
  };

  /* ===================== 手势工具 ===================== */
  function VelocityTracker() { this.samples = []; }
  VelocityTracker.prototype.add = function (value) {
    var now = performance.now();
    this.samples.push({ t: now, v: value });
    while (this.samples.length && now - this.samples[0].t > 100) this.samples.shift();
  };
  /** 最近 100ms 的速度（单位/秒），线性回归 */
  VelocityTracker.prototype.velocity = function () {
    var s = this.samples;
    if (s.length < 2) return 0;
    var n = s.length, st = 0, sv = 0;
    for (var i = 0; i < n; i++) { st += s[i].t; sv += s[i].v; }
    var mt = st / n, mv = sv / n, num = 0, den = 0;
    for (var j = 0; j < n; j++) {
      num += (s[j].t - mt) * (s[j].v - mv);
      den += (s[j].t - mt) * (s[j].t - mt);
    }
    return den ? (num / den) * 1000 : 0;
  };

  /** 橡皮筋：超出量 x、尺寸 d、系数 c（默认 0.55） */
  function rubberband(x, d, c) {
    c = c == null ? 0.55 : c;
    var s = x < 0 ? -1 : 1;
    x = Math.abs(x);
    return s * (1 - 1 / (x * c / d + 1)) * d;
  }

  /** 惯性投射：UIScrollView 减速模型。rate 每毫秒，normal=0.998 fast=0.99 */
  function project(position, velocityPerSec, rate) {
    rate = rate == null ? 0.998 : rate;
    var v = velocityPerSec / 1000;
    return position + v * rate / (1 - rate);
  }

  /* ===================== 按压 & 悬停流光交互（CSS 变量驱动，不插 DOM） ===================== */
  function bindPressable(el) {
    if (el.dataset.lgPress) return;
    el.dataset.lgPress = "1";
    var scale = new Spring({ value: 1 }, { duration: 0.3, bounce: 0.25 });
    var sx = new Spring({ value: 0 }, { duration: 0.35, bounce: 0.2 });
    var sy = new Spring({ value: 0 }, { duration: 0.35, bounce: 0.2 });
    var opacity = new Spring({ value: 0 }, { duration: 0.3, bounce: 0 });
    var hoverOpacity = new Spring({ value: 0 }, { duration: 0.25, bounce: 0 });
    var dragLimit = 6;
    function apply() {
      var stretchX = 1 + Math.min(0.03, Math.max(0, (Math.abs(sx.x) / Math.max(4, dragLimit)) * 0.025));
      var stretchY = 1 / stretchX;
      var sX = scale.x * stretchX;
      var sY = scale.x * stretchY;
      el.style.transform = "translate(" + sx.x.toFixed(2) + "px," + sy.x.toFixed(2) +
        "px) scale(" + sX.toFixed(4) + "," + sY.toFixed(4) + ")";
      el.style.setProperty("--lg-glare", Math.max(0, Math.min(1, opacity.x)).toFixed(3));
      el.style.setProperty("--lg-hover", Math.max(0, Math.min(1, hoverOpacity.x)).toFixed(3));
    }
    scale.on(apply); sx.on(apply); sy.on(apply); opacity.on(apply); hoverOpacity.on(apply);

    var pointer = null;
    function down(e) {
      pointer = e.pointerId;
      var r = el.getBoundingClientRect();
      dragLimit = Math.max(4, Math.min(r.width, r.height) * 0.12);
      el.style.setProperty("--lg-px", ((e.clientX - r.left) / r.width * 100) + "%");
      el.style.setProperty("--lg-py", ((e.clientY - r.top) / r.height * 100) + "%");
      scale.to(1.06, { duration: 0.28, bounce: 0.2 });
      opacity.to(1, { duration: 0.25, bounce: 0 });
    }
    function move(e) {
      var r = el.getBoundingClientRect();
      if (e.pointerType === "mouse" && pointer == null) {
        el.style.setProperty("--lg-px", ((e.clientX - r.left) / r.width * 100) + "%");
        el.style.setProperty("--lg-py", ((e.clientY - r.top) / r.height * 100) + "%");
        hoverOpacity.to(1, { duration: 0.22, bounce: 0 });
        return;
      }
      if (e.pointerId !== pointer) return;
      var dx = e.clientX - (r.left + r.width / 2);
      var dy = e.clientY - (r.top + r.height / 2);
      dragLimit = Math.max(4, Math.min(r.width, r.height) * 0.12);
      sx.to(rubberband(dx * 0.12, dragLimit, 0.9));
      sy.to(rubberband(dy * 0.12, dragLimit, 0.9));
    }
    function up(e) {
      if (e.pointerId !== pointer) return;
      pointer = null;
      scale.to(1); sx.to(0); sy.to(0);
      opacity.to(0, { duration: 0.35, bounce: 0 });
    }
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("pointerleave", function (e) {
      if (pointer != null) up(e);
      hoverOpacity.to(0, { duration: 0.28, bounce: 0 });
    });
  }

  function bindPressables(root) {
    Array.prototype.forEach.call((root || document).querySelectorAll(".lg-pressable"), bindPressable);
  }

  /* ===================== 单水滴原地液态形变（菜单 / 浮层从触发器长出） ===================== */
  function menuFrame(el) {
    if (!el || !el.getBoundingClientRect) return { left: 0, top: 0, width: 1, height: 1, radius: 0 };
    el.style.transform = "";
    var rect = el.getBoundingClientRect();
    var raw = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
    return {
      left: rect.left,
      top: rect.top,
      width: Math.max(1, rect.width),
      height: Math.max(1, rect.height),
      radius: Math.min(raw, Math.min(rect.width, rect.height) / 2)
    };
  }

  function createMorph(el, opts) {
    opts = opts || {};
    var duration = opts.duration == null ? 0.44 : opts.duration;
    var bounce = opts.bounce == null ? 0.28 : opts.bounce;
    var content = opts.content || null;
    var trigger = opts.trigger || null;
    if (!el) {
      return {
        open: function () {},
        close: function (doneCb) { if (doneCb) doneCb(); },
        stop: function () {},
        contentProgress: function () { return 0; }
      };
    }

    el.style.transform = "";
    var rect = el.getBoundingClientRect();
    var target = {
      left: rect.left,
      top: rect.top,
      width: Math.max(1, rect.width),
      height: Math.max(1, rect.height)
    };
    var computedR = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 26;
    var targetRadius = Math.min(computedR, Math.min(target.width, target.height) * 0.5);

    var savedBox = {
      width: el.style.width,
      height: el.style.height,
      minWidth: el.style.minWidth,
      minHeight: el.style.minHeight,
      maxWidth: el.style.maxWidth,
      maxHeight: el.style.maxHeight,
      borderRadius: el.style.borderRadius,
      overflow: el.style.overflow,
      contain: el.style.contain
    };
    var savedContent = content
      ? { width: content.style.width, boxSizing: content.style.boxSizing }
      : null;

    var cssAnchorX = 0;
    var cssAnchorY = 0;
    if (target.width > 20 && target.height > 20) {
      el.style.minWidth = "0px";
      el.style.minHeight = "0px";
      el.style.width = (target.width - 10).toFixed(2) + "px";
      el.style.height = (target.height - 10).toFixed(2) + "px";
      var probe = el.getBoundingClientRect();
      el.style.width = savedBox.width;
      el.style.height = savedBox.height;
      el.style.minWidth = savedBox.minWidth;
      el.style.minHeight = savedBox.minHeight;
      var dx = probe.left - target.left;
      var dy = probe.top - target.top;
      if (Math.abs(dx) >= 1 && Math.abs(dx) <= 12) cssAnchorX = Math.min(1, Math.max(0, dx / 10));
      if (Math.abs(dy) >= 1 && Math.abs(dy) <= 12) cssAnchorY = Math.min(1, Math.max(0, dy / 10));
    }

    var SUBSTEP = 1 / 240;
    var axisX = { v: 0, vel: 0, target: 0, duration: duration * 1.26, bounce: Math.min(0.36, bounce + 0.06) };
    var axisY = { v: 0, vel: 0, target: 0, duration: duration * 0.86, bounce: bounce };

    var raf = 0;
    var last = 0;
    var closing = false;
    var done = null;

    var anchorX = 0.5;
    var anchorY = 0;
    var origin = { left: target.left, top: target.top, w: target.width, h: target.height, r: targetRadius };
    var driftX = 0;
    var driftY = 0;
    var contentDir = -1;

    function applyMorphBoxStyles() {
      el.style.minWidth = "0px";
      el.style.minHeight = "0px";
      el.style.maxWidth = "none";
      el.style.maxHeight = "none";
      el.style.overflow = "hidden";
      el.style.contain = "layout style";
      if (content) {
        content.style.width = target.width + "px";
        content.style.boxSizing = "border-box";
      }
    }

    function restoreBoxStyles() {
      el.style.width = savedBox.width;
      el.style.height = savedBox.height;
      el.style.minWidth = savedBox.minWidth;
      el.style.minHeight = savedBox.minHeight;
      el.style.maxWidth = savedBox.maxWidth;
      el.style.maxHeight = savedBox.maxHeight;
      el.style.borderRadius = savedBox.borderRadius;
      el.style.overflow = savedBox.overflow;
      el.style.contain = savedBox.contain;
      if (content && savedContent) {
        content.style.width = savedContent.width;
        content.style.boxSizing = savedContent.boxSizing;
      }
    }

    function tanhApprox(x) {
      if (Math.tanh) return Math.tanh(x);
      var e2x = Math.exp(2 * Math.max(-20, Math.min(20, x)));
      return (e2x - 1) / (e2x + 1);
    }

    function stepAxis(axis, dt) {
      var p = springParams(axis.duration, axis.bounce);
      var steps = Math.max(1, Math.round(dt / SUBSTEP));
      var h = dt / steps;
      for (var i = 0; i < steps; i++) {
        axis.vel += (-p.k * (axis.v - axis.target) - p.c * axis.vel) * h;
        axis.v += axis.vel * h;
      }
      var settled = Math.abs(axis.v - axis.target) < 0.001 && Math.abs(axis.vel) < 0.02;
      if (settled) {
        axis.v = axis.target;
        axis.vel = 0;
      }
      return settled;
    }

    function contentProgress() {
      if (closing) return Math.min(1, Math.max(0, (Math.min(axisX.v, axisY.v) - 0.58) / 0.42));
      return Math.min(1, Math.max(0, (Math.min(axisX.v, axisY.v) - 0.32) / 0.58));
    }

    function clearCompositorHints() {
      el.style.willChange = "";
      if (content) content.style.willChange = "";
    }

    function restoreTrigger() {
      if (!trigger) return;
      trigger.style.opacity = "";
      trigger.style.pointerEvents = "";
    }

    function render() {
      var py = axisY.v;
      var px = axisX.v;
      var waist = closing ? 0 : -0.11 * tanhApprox(axisY.vel * 0.26);
      var curW = Math.max(20, (origin.w + (target.width - origin.w) * px) * (1 + waist));
      var curH = Math.max(20, origin.h + (target.height - origin.h) * py);
      var maxR = Math.min(curW, curH) * 0.5;
      var pClamp = Math.min(1, Math.max(0, px));
      var baseR = origin.r + (targetRadius - origin.r) * pClamp;
      var s = Math.sin(Math.PI * pClamp);
      var tension = s * s;
      var capR = Math.min(maxR, 56);
      var curR = Math.min(maxR, baseR + Math.max(0, capR - baseR) * tension * 0.72);

      var curLeft = target.left + anchorX * (target.width - curW) + driftX * (1 - py);
      var curTop = target.top + anchorY * (target.height - curH) + driftY * (1 - py);
      var layoutLeft = target.left + cssAnchorX * (target.width - curW);
      var layoutTop = target.top + cssAnchorY * (target.height - curH);
      var tx = curLeft - layoutLeft;
      var ty = curTop - layoutTop;

      el.style.width = curW.toFixed(2) + "px";
      el.style.height = curH.toFixed(2) + "px";
      el.style.borderRadius = curR.toFixed(2) + "px";
      el.style.transform = "translate3d(" + tx.toFixed(2) + "px, " + ty.toFixed(2) + "px, 0)";

      if (!closing) {
        var openT = Math.min(1, Math.max(0, py / 0.18));
        el.style.opacity = openT >= 0.999 ? "1" : (openT <= 0.001 ? "0" : openT.toFixed(3));
        if (trigger) {
          var trigA = 1 - openT;
          trigger.style.opacity = trigA <= 0.001 ? "0" : (trigA >= 0.999 ? "1" : trigA.toFixed(3));
        }
      } else {
        var closeT = Math.min(1, Math.max(0, (py - 0.015) / 0.165));
        el.style.opacity = closeT >= 0.999 ? "1" : (closeT <= 0.001 ? "0" : closeT.toFixed(3));
        if (trigger) {
          var trigAC = 1 - closeT;
          trigger.style.opacity = trigAC <= 0.001 ? "0" : (trigAC >= 0.999 ? "" : trigAC.toFixed(3));
        }
      }

      if (content) {
        var cp = contentProgress();
        content.style.opacity = cp >= 0.999 ? "1" : cp.toFixed(3);
        var shiftX = -anchorX * (target.width - curW);
        var shiftY = -anchorY * (target.height - curH) + contentDir * 12 * (1 - cp);
        content.style.transform = cp >= 0.999 && Math.abs(shiftX) < 0.25 && Math.abs(shiftY) < 0.25
          ? ""
          : "translate3d(" + shiftX.toFixed(2) + "px, " + shiftY.toFixed(2) + "px, 0) scale(" + (0.92 + 0.08 * cp).toFixed(4) + ")";
      }
    }

    function stopLoop() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      last = 0;
    }

    function tick(now) {
      var dt = last ? Math.min(0.032, (now - last) / 1000) : 1 / 60;
      last = now;
      var sxDone = stepAxis(axisX, dt);
      var syDone = stepAxis(axisY, dt);
      render();

      var doneNow = closing ? ((sxDone && syDone) || (axisX.v <= 0.012 && axisY.v <= 0.015)) : (sxDone && syDone);
      if (doneNow) {
        raf = 0;
        last = 0;
        if (!closing) {
          restoreBoxStyles();
          el.style.transform = "";
          el.style.opacity = "";
          if (trigger) {
            trigger.style.opacity = "0";
            trigger.style.pointerEvents = "none";
          }
          if (content) {
            content.style.opacity = "";
            content.style.transform = "";
          }
        } else {
          el.style.opacity = "0";
          el.style.pointerEvents = "";
          restoreTrigger();
        }
        clearCompositorHints();
        var cb = done;
        done = null;
        if (cb) cb();
        return;
      }
      raf = requestAnimationFrame(tick);
    }

    function startLoop() {
      last = 0;
      if (!raf) raf = requestAnimationFrame(tick);
    }

    function rectOf(source) {
      var w = Math.max(1, source.width);
      var h = Math.max(1, source.height);
      var r = source.radius != null ? Math.min(source.radius, Math.min(w, h) * 0.5) : Math.min(w, h) * 0.5;
      return { left: source.left, top: source.top, w: w, h: h, r: r };
    }

    return {
      open: function (source) {
        origin = rectOf(source);
        var dw = target.width - origin.w;
        var dh = target.height - origin.h;
        anchorX = Math.abs(dw) > 0.5 ? Math.min(1, Math.max(0, (origin.left - target.left) / dw)) : 0.5;
        anchorY = Math.abs(dh) > 0.5 ? Math.min(1, Math.max(0, (origin.top - target.top) / dh)) : 0;
        var pinnedLeft0 = target.left + anchorX * (target.width - origin.w);
        var pinnedTop0 = target.top + anchorY * (target.height - origin.h);
        driftX = origin.left - pinnedLeft0;
        driftY = origin.top - pinnedTop0;
        contentDir = anchorY > 0.5 ? 1 : -1;

        stopLoop();
        done = null;
        closing = false;

        if (reducedMotion) {
          axisX.v = 1; axisX.vel = 0; axisX.target = 1;
          axisY.v = 1; axisY.vel = 0; axisY.target = 1;
          restoreBoxStyles();
          el.style.transform = "";
          clearCompositorHints();
          restoreTrigger();
          el.style.transition = "opacity 0.2s ease-out";
          el.style.opacity = "0";
          if (content) {
            content.style.opacity = "1";
            content.style.transform = "";
          }
          requestAnimationFrame(function () {
            el.style.opacity = "1";
          });
          return;
        }

        el.style.transition = "";
        el.style.pointerEvents = "";
        el.style.transformOrigin = "0 0";
        el.style.willChange = "transform, opacity";
        applyMorphBoxStyles();
        if (content) {
          content.style.transformOrigin = (anchorX * 100).toFixed(1) + "% " + (anchorY * 100).toFixed(1) + "%";
          content.style.willChange = "transform, opacity";
        }
        if (trigger) trigger.style.pointerEvents = "none";

        axisY.v = 0; axisY.vel = 0; axisY.target = 1;
        axisY.duration = duration * 0.86;
        axisY.bounce = bounce;

        axisX.v = 0; axisX.vel = 0; axisX.target = 1;
        axisX.duration = duration * 1.26;
        axisX.bounce = Math.min(0.36, bounce + 0.06);

        render();
        startLoop();
      },
      close: function (finished) {
        if (closing) {
          if (finished) {
            var prevDone = done;
            done = prevDone ? function () { prevDone(); finished(); } : finished;
          }
          return;
        }
        done = finished || null;
        var finish = function () {
          clearCompositorHints();
          restoreTrigger();
          el.style.pointerEvents = "";
          var f = done;
          done = null;
          if (f) f();
        };
        if (reducedMotion) {
          stopLoop();
          restoreBoxStyles();
          restoreTrigger();
          el.style.pointerEvents = "none";
          el.style.transition = "opacity 0.2s ease-out";
          el.style.opacity = "0";
          setTimeout(finish, 200);
          return;
        }
        closing = true;
        applyMorphBoxStyles();
        el.style.transformOrigin = "0 0";
        el.style.pointerEvents = "none";
        el.style.willChange = "transform, opacity";
        if (content) content.style.willChange = "transform, opacity";
        axisX.target = 0;
        axisX.duration = duration * 0.52;
        axisX.bounce = 0;
        axisY.target = 0;
        axisY.duration = duration * 0.72;
        axisY.bounce = 0;
        render();
        startLoop();
      },
      stop: function () {
        stopLoop();
        done = null;
        closing = false;
        restoreBoxStyles();
        el.style.transform = "";
        el.style.opacity = "";
        el.style.transition = "";
        el.style.pointerEvents = "";
        if (content) {
          content.style.opacity = "";
          content.style.transform = "";
        }
        clearCompositorHints();
        restoreTrigger();
      },
      contentProgress: contentProgress
    };
  }

  /* ===================== 4 弹簧可拖拽滑动胶囊（分段控件 / 顶部居中 Tab 胶囊） ===================== */
  function createPillTrack(trackEl, pillEl, opts) {
    opts = opts || {};
    var itemSelector = opts.itemSelector || "button, [role='tab']";
    var currentIdx = opts.activeIndex == null ? 0 : opts.activeIndex;
    var onSelect = typeof opts.onSelect === "function" ? opts.onSelect : null;
    var draggable = opts.draggable !== false;
    if (!trackEl || !pillEl) {
      return { setActive: function () {}, measure: function () {}, destroy: function () {} };
    }

    var pillX = new Spring({ value: 0 }, { duration: 0.45, bounce: 0.25 });
    var pillW = new Spring({ value: 0 }, { duration: 0.45, bounce: 0.25 });
    var lens = new Spring({ value: 0 }, { duration: 0.25, bounce: 0.15 });
    var pop = new Spring({ value: 0 }, { duration: 0.32, bounce: 0.3 });
    var ready = false;

    function render() {
      var scale = 1 + 0.05 * pop.x;
      pillEl.style.transform = "translate3d(" + pillX.x.toFixed(2) + "px, 0, 0) scale(" + scale.toFixed(4) + ")";
      pillEl.style.width = Math.max(0, pillW.x).toFixed(2) + "px";
      pillEl.style.setProperty("--lg-lens", Math.max(0, Math.min(1, lens.x)).toFixed(3));
    }
    pillX.on(render);
    pillW.on(render);
    lens.on(render);
    pop.on(render);

    function getItems() {
      return Array.prototype.slice.call(trackEl.querySelectorAll(itemSelector));
    }

    function measureIndex(idx) {
      var items = getItems();
      var el = items[idx];
      if (!el) return null;
      return { x: el.offsetLeft || 0, w: el.offsetWidth || 0, idx: idx, el: el };
    }

    function setActive(indexOrEl, moveOpts) {
      moveOpts = moveOpts || {};
      var items = getItems();
      var idx = typeof indexOrEl === "number" ? indexOrEl : items.indexOf(indexOrEl);
      if (idx < 0 || idx >= items.length) return;
      currentIdx = idx;
      var box = measureIndex(idx);
      if (!box || box.w <= 0) return;

      if (moveOpts.jump || !ready) {
        ready = true;
        pillX.stop(); pillX.x = box.x; pillX.target = box.x;
        pillW.stop(); pillW.x = box.w; pillW.target = box.w;
        lens.stop(); lens.x = 0; lens.target = 0;
        pop.stop(); pop.x = 0; pop.target = 0;
        render();
        return;
      }

      lens.to(1, { duration: 0.2, bounce: 0.1 });
      pop.to(1, {
        duration: 0.22,
        bounce: 0.28,
        onDone: function () { pop.to(0, { duration: 0.28, bounce: 0.2 }); }
      });
      pillX.to(box.x, {
        velocity: moveOpts.velocity,
        onDone: function () { lens.to(0, { duration: 0.26, bounce: 0 }); }
      });
      pillW.to(box.w);
    }

    function onResize() {
      setActive(currentIdx, { jump: true });
    }

    var ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
    if (ro) ro.observe(trackEl);

    var dragPtr = null;
    var dragStartX = 0;
    var dragOriginX = 0;
    var tracker = new VelocityTracker();

    function onPointerDown(e) {
      if (!draggable || e.button > 0) return;
      var items = getItems();
      var targetItem = e.target && e.target.closest ? e.target.closest(itemSelector) : null;
      if (!targetItem || items.indexOf(targetItem) !== currentIdx) return;
      dragPtr = e.pointerId;
      dragStartX = e.clientX;
      dragOriginX = pillX.x;
      tracker.samples = [];
      tracker.add(e.clientX);
      if (trackEl.setPointerCapture) {
        try { trackEl.setPointerCapture(e.pointerId); } catch (_) {}
      }
      lens.to(1, { duration: 0.2, bounce: 0.1 });
    }

    function onPointerMove(e) {
      if (dragPtr == null || e.pointerId !== dragPtr) return;
      tracker.add(e.clientX);
      var items = getItems();
      if (!items.length) return;
      var minX = items[0].offsetLeft || 0;
      var last = items[items.length - 1];
      var maxX = Math.max(minX, (last.offsetLeft || 0) + (last.offsetWidth || 0) - pillW.x);
      var raw = dragOriginX + (e.clientX - dragStartX);
      var clamped = raw < minX
        ? minX + rubberband(raw - minX, Math.max(24, trackEl.clientWidth || 120), 0.35)
        : (raw > maxX
          ? maxX + rubberband(raw - maxX, Math.max(24, trackEl.clientWidth || 120), 0.35)
          : raw);
      pillX.stop(); pillX.x = clamped; pillX.target = clamped;
      render();
    }

    function onPointerUp(e) {
      if (dragPtr == null || e.pointerId !== dragPtr) return;
      dragPtr = null;
      var vel = tracker.velocity();
      var projectedCenter = project(pillX.x, vel, 0.992) + pillW.x * 0.5;
      var items = getItems();
      var bestIdx = currentIdx;
      var bestDist = Infinity;
      for (var i = 0; i < items.length; i++) {
        var cx = (items[i].offsetLeft || 0) + (items[i].offsetWidth || 0) * 0.5;
        var d = Math.abs(projectedCenter - cx);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      }
      setActive(bestIdx, { velocity: vel });
      if (bestIdx !== currentIdx && onSelect) onSelect(bestIdx, items[bestIdx]);
    }

    if (draggable) {
      trackEl.addEventListener("pointerdown", onPointerDown);
      trackEl.addEventListener("pointermove", onPointerMove);
      trackEl.addEventListener("pointerup", onPointerUp);
      trackEl.addEventListener("pointercancel", onPointerUp);
    }

    setActive(currentIdx, { jump: true });

    return {
      setActive: setActive,
      measure: onResize,
      destroy: function () {
        if (ro) ro.disconnect();
        if (draggable) {
          trackEl.removeEventListener("pointerdown", onPointerDown);
          trackEl.removeEventListener("pointermove", onPointerMove);
          trackEl.removeEventListener("pointerup", onPointerUp);
          trackEl.removeEventListener("pointercancel", onPointerUp);
        }
        pillX.stop(); pillW.stop(); lens.stop(); pop.stop();
      }
    };
  }

  /* ===================== 导出 ===================== */
  var api = {
    config: config,
    mount: mount,
    unmount: unmount,
    refreshAll: refreshAll,
    setOpacity: setOpacity,
    mountAll: function (root) { mountAll(root); bindPressables(root); },
    bindPressable: bindPressable,
    buildMaps: buildMaps,
    menuFrame: menuFrame,
    createMorph: createMorph,
    createPillTrack: createPillTrack,
    spring: function (state, opts) { return new Spring(state, opts); },
    velocityTracker: function () { return new VelocityTracker(); },
    rubberband: rubberband,
    project: project,
    reducedMotion: reducedMotion,
    supportsRefraction: supportsSVGBackdrop
  };
  global.LiquidGlass = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

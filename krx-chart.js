/* KRX Chart — dependency-free canvas candlestick chart for KOSPI/KOSDAQ/KRX stocks.
   Data (real-time): Cloudflare Worker  GET {RELAY}/kr-chart?code=KOSPI&range=minute|day
           → 09:00~현재까지 한 치도 빠지지 않는 오늘 1분봉 전체 + 일봉 430일 (네이버금융 중계)
           Worker base: window.KRX_RELAY_URL || window.RELAY_URL || ?relay= || DEFAULT_RELAY
   Fallback: /chart-data/krx/{key}.json  (static Naver Finance snapshot, same-origin).
   Live: call ctrl.onQuote({price, open, high, low}) whenever a fresh quote arrives;
         the last candle (minute or daily) extends and new minutes are appended;
         the Worker data is re-polled every 20s so every minute bar stays exact.
   API:  KRXChart.mount(hostEl, {sourceEl, interval}) -> controller
           ctrl.setView(key, interval)   interval: '1'|'5'|'15'|'30'|'60'|'D'
           ctrl.onQuote(q)               live quote update
           ctrl.currentKey() / ctrl.currentInterval() / ctrl.destroy()
   Themes via CSS variables: --text --text-2 --border --border-strong --surface --surface-2
                             --accent --profit --danger                                   */
(function () {
  'use strict';

  var KST = 9 * 3600;
  var BASE = '/chart-data/krx/';
  var PROXY = 'https://api.allorigins.win/raw?url=';
  var DEFAULT_RELAY = 'https://hina-quote-relay.tkdhkclzk.workers.dev';
  var _manifest = null, _manifestP = null;
  var _cache = {};
  var _relayMin = {};   // key -> {date, rows:[[hhmm,o,h,l,c,v]], at}
  var _relayDay = {};   // key -> {rows:[[yyyymmdd,o,h,l,c,v]], at}

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function kstParts(t) {
    var d = new Date((t + KST) * 1000);
    return { Y: d.getUTCFullYear(), M: d.getUTCMonth() + 1, D: d.getUTCDate(), h: d.getUTCHours(), m: d.getUTCMinutes() };
  }

  function kstNow() {
    var d = new Date(Date.now() + KST * 1000);
    var h = d.getUTCHours(), mi = d.getUTCMinutes();
    return {
      ymd: '' + d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate()),
      dow: d.getUTCDay(),
      minutes: h * 60 + mi
    };
  }

  function ymdEpoch(ymd) {
    return Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)) / 1000 - KST;
  }
  function hmEpoch(ymd, hhmm) {
    return ymdEpoch(ymd) + Math.floor(hhmm / 100) * 3600 + (hhmm % 100) * 60;
  }
  function isMarketOpen(now) {
    return now.dow >= 1 && now.dow <= 5 && now.minutes >= 540 && now.minutes <= 930;
  }

  /* ---- Worker 호출 보호 ----
     1) 자동 갱신은 KST 평일 09:00 ≤ 시각 < 15:30(장중)에만. 장외에는 타이머만 돌고 호출하지 않는다.
        (차트 첫 로드·사용자가 누른 ↻ 새로고침 같은 1회성 로드는 장외에도 동작)
     2) 방문자당 하루 Worker 호출 상한 10,000회 (localStorage 날짜별 카운터, KST 날짜가 바뀌면 0으로).
        국내 개별주 카드(3초마다 /kr)를 장중 6.5시간 내내 켜 둬도 7,800회, 코스피·코스닥 차트 20초 갱신 1,170회를 더해 약 9,000회라
        영업시간 내내 켜 둬도 끊기지 않는다. */
  var KRX_AUTO_FROM = 540, KRX_AUTO_TO = 930; /* 09:00 ~ 15:30 미만 */
  var WORKER_QUOTA_KEY = 'hinaKrxWorkerQuota';
  var WORKER_QUOTA_LIMIT = 10000;
  var _quotaNotified = false;

  function krxMarketOpenNow() {
    var n = kstNow();
    return n.dow >= 1 && n.dow <= 5 && n.minutes >= KRX_AUTO_FROM && n.minutes < KRX_AUTO_TO;
  }
  function quotaToday() {
    var n = kstNow();
    return n.ymd.slice(0, 4) + '-' + n.ymd.slice(4, 6) + '-' + n.ymd.slice(6, 8);
  }
  function quotaRead() {
    var today = quotaToday(), o = null;
    try { o = JSON.parse(localStorage.getItem(WORKER_QUOTA_KEY) || 'null'); } catch (e) { o = null; }
    if (!o || o.date !== today || typeof o.count !== 'number' || !isFinite(o.count) || o.count < 0) o = { date: today, count: 0 };
    return o;
  }
  function quotaSave(o) {
    try { localStorage.setItem(WORKER_QUOTA_KEY, JSON.stringify({ date: o.date, count: o.count })); } catch (e) {}
  }
  function quotaUsed() { return quotaRead().count; }
  function quotaLeft() { return Math.max(0, WORKER_QUOTA_LIMIT - quotaUsed()); }
  function quotaExhausted() { return quotaUsed() >= WORKER_QUOTA_LIMIT; }
  function quotaNotify() {
    if (_quotaNotified) return;
    _quotaNotified = true;
    try { window.dispatchEvent(new CustomEvent('hina-krx-quota-reached')); } catch (e) {}
  }
  /* 실제 Worker fetch가 나갈 때마다 1회 소모. 한도가 차 있으면 false.
     force=true(사용자가 직접 누른 차트 새로고침 1회)는 한도 뒤에도 허용하고 카운터에 더한다. */
  function quotaTake(force) {
    var o = quotaRead();
    if (!force && o.count >= WORKER_QUOTA_LIMIT) { quotaNotify(); return false; }
    o.count++;
    quotaSave(o);
    if (o.count >= WORKER_QUOTA_LIMIT) quotaNotify();
    return true;
  }
  try {
    window.__hinaKrxMarketOpen = krxMarketOpenNow;
    window.__hinaKrxWorkerQuota = {
      limit: WORKER_QUOTA_LIMIT, key: WORKER_QUOTA_KEY,
      used: quotaUsed, left: quotaLeft, exhausted: quotaExhausted,
      take: quotaTake, notify: quotaNotify, marketOpen: krxMarketOpenNow
    };
  } catch (e) {}

  function loadManifest() {
    if (!_manifestP) {
      _manifestP = fetch(BASE + 'index.json', { cache: 'no-cache' })
        .then(function (r) { return r.ok ? r.json() : { keys: {} }; })
        .catch(function () { return { keys: {} }; })
        .then(function (j) { _manifest = j || { keys: {} }; return _manifest; });
    }
    return _manifestP;
  }

  /* ============================ chart core ============================ */

  function parseBars(arr) {
    var out = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      var b = arr[i];
      out[i] = { t: b[0], o: b[1], h: b[2], l: b[3], c: b[4], v: b[5] || 0 };
    }
    return out;
  }
  function toArr(bars) {
    var out = new Array(bars.length);
    for (var i = 0; i < bars.length; i++) {
      var b = bars[i];
      out[i] = [b.t, b.o, b.h, b.l, b.c, b.v || 0];
    }
    return out;
  }

  function createChart(canvas, legendEl) {
    var ctx = canvas.getContext('2d');
    var LANG = (document.body.getAttribute('data-lang') || document.documentElement.lang || 'ko').toLowerCase();
    var bars = [];
    var rangeKey = '1D';
    var view = { i0: 0, i1: 0 };
    var hover = null;
    var drag = null;
    var pointers = {};
    var pinch = null;
    var W = 0, H = 0, dpr = 1;
    var css = {};
    var tvStyle = false; /* KOSPI only: Nasdaq-futures (TradingView) look */
    var yScale = 1; /* KOSPI only: price-axis drag vertical scale */
    var axisDrag = null;
    var geom = { plotLeft: 6, plotW: 100, priceTop: 8, priceH: 100, volTop: 120, volH: 20, right: 106 };
    var ro = null;

    function readTheme() {
      var cs = getComputedStyle(document.documentElement);
      function v(name, fb) {
        var val = cs.getPropertyValue(name);
        val = val ? val.trim() : '';
        return val || fb;
      }
      css = {
        text: v('--text', '#e8e8ee'),
        text2: v('--text-2', '#9aa0ab'),
        border: v('--border', '#232329'),
        borderStrong: v('--border-strong', '#2e2e36'),
        surface: v('--surface', '#111114'),
        surface2: v('--surface-2', '#0a0a0c'),
        accent: v('--accent', '#f5c518'),
        up: v('--profit', '#22ab94'),
        down: v('--danger', '#f23645')
      };
    }

    function decimalsFor(maxAbs) {
      if (maxAbs >= 10000) return 0;
      if (maxAbs >= 1) return 2;
      return 4;
    }

    var priceFmt = null;
    var priceFmtDigits = -1;

    function fmtPrice(v, digits) {
      var d = digits === undefined ? priceFmtDigits : digits;
      if (!priceFmt || priceFmtDigits !== d) {
        priceFmtDigits = d;
        try {
          priceFmt = new Intl.NumberFormat(LANG === 'ko' ? 'ko-KR' : (LANG === 'ja' ? 'ja-JP' : 'en-US'), { minimumFractionDigits: d, maximumFractionDigits: d });
        } catch (e) { priceFmt = null; }
      }
      if (priceFmt) return priceFmt.format(v);
      return Number(v).toFixed(d);
    }

    var volFmt = null;
    function fmtVol(v) {
      if (!volFmt) {
        try {
          volFmt = new Intl.NumberFormat(LANG === 'ko' ? 'ko-KR' : (LANG === 'ja' ? 'ja-JP' : 'en-US'), { notation: 'compact', maximumFractionDigits: 1 });
        } catch (e) { volFmt = null; }
      }
      if (volFmt) return volFmt.format(v);
      return String(Math.round(v));
    }

    function fmtTick(t, idx) {
      var p = kstParts(t);
      if (rangeKey === '1D') return pad2(p.h) + ':' + pad2(p.m);
      if (rangeKey === 'DAY') {
        var a = bars[view.i0], b = bars[view.i1 - 1];
        var spanDays = (a && b) ? (b.t - a.t) / 86400 : 0;
        if (spanDays > 150) return String(p.Y).slice(2) + '.' + pad2(p.M);
        return p.M + '.' + p.D;
      }
      if (rangeKey === '1M' || rangeKey === '3M' || rangeKey === '6M') return p.M + '.' + p.D;
      return p.Y + '.' + pad2(p.M);
    }

    function fmtDate(t) {
      var p = kstParts(t);
      if (rangeKey === '1D') return pad2(p.M) + '.' + pad2(p.D) + ' ' + pad2(p.h) + ':' + pad2(p.m);
      return p.Y + '.' + pad2(p.M) + '.' + pad2(p.D);
    }

    function measure() {
      var parent = canvas.parentElement;
      var rect = parent.getBoundingClientRect();
      var nw = Math.max(120, Math.round(rect.width));
      var nh = Math.max(120, Math.round(rect.height));
      dpr = window.devicePixelRatio || 1;
      if (nw !== W || nh !== H || canvas.width !== Math.round(nw * dpr)) {
        W = nw; H = nh;
        canvas.width = Math.round(W * dpr);
        canvas.height = Math.round(H * dpr);
        canvas.style.width = W + 'px';
        canvas.style.height = H + 'px';
      }
      var rightPad = 84;
      var leftPad = 6;
      var legendH = legendEl ? legendEl.offsetHeight : 0;
      var topPad = Math.max(26, legendH + 8);
      var bottomPad = 24;
      var plotW = Math.max(40, W - leftPad - rightPad);
      var plotH = Math.max(60, H - topPad - bottomPad);
      var volH = Math.round(plotH * 0.15);
      var gap = 8;
      var priceH = Math.max(20, plotH - volH - gap);
      geom = {
        plotLeft: leftPad,
        plotW: plotW,
        right: leftPad + plotW,
        priceTop: topPad,
        priceH: priceH,
        volTop: topPad + priceH + gap,
        volH: volH
      };
    }

    function visibleCount() { return Math.max(1, view.i1 - view.i0); }
    function slotW() { return geom.plotW / visibleCount(); }
    function xOf(i) { return geom.plotLeft + (i - view.i0 + 0.5) * slotW(); }
    function indexAt(px) { return Math.floor((px - geom.plotLeft) / slotW()) + view.i0; }

    function priceBounds() {
      var lo = Infinity, hi = -Infinity;
      for (var i = view.i0; i < view.i1; i++) {
        var b = bars[i];
        if (!b) continue;
        if (b.l < lo) lo = b.l;
        if (b.h > hi) hi = b.h;
      }
      if (!isFinite(lo) || !isFinite(hi)) { lo = 0; hi = 1; }
      if (lo === hi) { var d = Math.abs(lo) * 0.01 || 1; lo -= d; hi += d; }
      var padD = (hi - lo) * 0.06;
      lo -= padD; hi += padD;
      if (tvStyle && yScale !== 1) {
        var mid = (lo + hi) / 2, half = (hi - lo) / 2 * yScale;
        lo = mid - half; hi = mid + half;
      }
      return { lo: lo, hi: hi };
    }

    function yOfPrice(p, pb) {
      return geom.priceTop + (pb.hi - p) / (pb.hi - pb.lo) * geom.priceH;
    }

    function roundRect(x, y, w, h, r) {
      var rr = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
      ctx.beginPath();
      ctx.moveTo(x + rr, y);
      ctx.lineTo(x + w - rr, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
      ctx.lineTo(x + w, y + h - rr);
      ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
      ctx.lineTo(x + rr, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
      ctx.lineTo(x, y + rr);
      ctx.quadraticCurveTo(x, y, x + rr, y);
      ctx.closePath();
    }

    function minutesOfDay(t) {
      var p = kstParts(t);
      return p.h * 60 + p.m;
    }

    /* TradingView처럼 깔끔한 시간 간격의 X축 눈금을 고른다.
       장중(rangeKey '1D'): 09:00·10:00 같은 정각/정분에만 눈금을 찍고,
       일봉: 월이 바뀌는 봉에 눈금을 찍는다. */
    function pickTimeTicks(g) {
      var out = [];
      var i0 = view.i0, i1 = view.i1;
      if (i1 <= i0) return out;
      var maxTicks = Math.max(2, Math.floor(g.plotW / 90));
      if (rangeKey === '1D') {
        var a = minutesOfDay(bars[i0].t), b = minutesOfDay(bars[i1 - 1].t);
        if (b <= a) return out;
        var steps = [1, 2, 5, 10, 15, 30, 60, 120];
        var step = 120;
        for (var si = 0; si < steps.length; si++) {
          var stp = steps[si];
          var cnt = Math.floor(b / stp) - Math.ceil(a / stp) + 1;
          if (cnt <= maxTicks + 1) { step = stp; break; }
        }
        var startMark = Math.ceil(a / step) * step;
        var j = i0;
        for (var m = startMark; m <= b; m += step) {
          while (j < i1 && minutesOfDay(bars[j].t) < m) j++;
          if (j >= i1) break;
          if (minutesOfDay(bars[j].t) !== m) continue;
          if (out.length && out[out.length - 1] === j) continue;
          out.push(j);
        }
        return out;
      }
      var monthIdx = [];
      for (var k = i0; k < i1; k++) {
        if (k === i0) { monthIdx.push(k); continue; }
        var pk = kstParts(bars[k].t), pp = kstParts(bars[k - 1].t);
        if (pk.M !== pp.M || pk.Y !== pp.Y) monthIdx.push(k);
      }
      if (monthIdx.length <= 1) {
        var n = Math.max(2, Math.min(maxTicks, 5));
        for (var e = 0; e < n; e++) out.push(i0 + Math.round((i1 - i0 - 1) * (e / (n - 1))));
        return out;
      }
      if (monthIdx.length > maxTicks) {
        var strideM = Math.ceil(monthIdx.length / maxTicks);
        var picked = [];
        for (var q = 0; q < monthIdx.length; q += strideM) picked.push(monthIdx[q]);
        return picked;
      }
      return monthIdx;
    }

    function draw() {
      if (!W || !H) return;
      measure();
      var g = geom;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      if (tvStyle) { ctx.fillStyle = '#000000'; ctx.fillRect(0, 0, W, H); }
      ctx.textBaseline = 'middle';

      if (!bars.length || view.i1 <= view.i0) {
        ctx.fillStyle = css.text2;
        ctx.font = '13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('차트 데이터를 기다리는 중…', W / 2, H / 2);
        ctx.textAlign = 'left';
        if (legendEl) legendEl.innerHTML = '';
        return;
      }

      var pb = priceBounds();
      var maxAbs = Math.max(Math.abs(pb.lo), Math.abs(pb.hi));
      var digits = decimalsFor(maxAbs);

      var volMax = 0;
      for (var i = view.i0; i < view.i1; i++) { if (bars[i].v > volMax) volMax = bars[i].v; }
      if (volMax <= 0) volMax = 1;

      /* horizontal grid + price labels */
      ctx.font = '13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.lineWidth = 1;
      var ticks = tvStyle ? 6 : 4;
      var gridCol = tvStyle ? 'rgba(255,255,255,0.06)' : css.border;
      var axisCol = tvStyle ? '#787b86' : css.text2;
      var upCol = tvStyle ? '#089981' : css.up;
      var downCol = tvStyle ? '#f23645' : css.down;
      ctx.textAlign = 'left';
      var yLastTick = yOfPrice(bars[view.i1 - 1].c, pb);
      /* round-number ticks (like TradingView): while the axis is dragged the
         label values stay round and their positions move with the scale */
      var rawStep = (pb.hi - pb.lo) / ticks;
      var mag = Math.pow(10, Math.floor(Math.log(rawStep) / Math.LN10));
      var norm = rawStep / mag;
      var step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
      var tickDigits = digits;
      if (step < 1) tickDigits = Math.max(digits, Math.min(4, Math.ceil(-Math.log(step) / Math.LN10 - 1e-9)));
      var kFirst = Math.ceil(pb.lo / step - 1e-9), kLast = Math.floor(pb.hi / step + 1e-9);
      for (var k = kFirst; k <= kLast; k++) {
        var p = k * step;
        var y = Math.round(yOfPrice(p, pb)) + 0.5;
        if (y < g.priceTop - 1 || y > g.priceTop + g.priceH + 1) continue;
        ctx.strokeStyle = gridCol;
        ctx.beginPath();
        ctx.moveTo(g.plotLeft, y);
        ctx.lineTo(g.right, y);
        ctx.stroke();
        /* skip the tick label where the last-price tag sits, so they never overlap */
        if (Math.abs(y - yLastTick) < 12) continue;
        ctx.fillStyle = axisCol;
        ctx.fillText(fmtPrice(p, tickDigits), g.right + 6, y);
      }

      ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      /* vertical grid + time labels (round times, TradingView-style) */
      var tickIdxs = pickTimeTicks(g);
      for (var ti = 0; ti < tickIdxs.length; ti++) {
        var idx = tickIdxs[ti];
        if (idx < view.i0 || idx >= view.i1) continue;
        var xi = Math.round(xOf(idx)) + 0.5;
        ctx.strokeStyle = gridCol;
        ctx.beginPath();
        ctx.moveTo(xi, g.priceTop);
        ctx.lineTo(xi, g.volTop + g.volH);
        ctx.stroke();
        ctx.fillStyle = axisCol;
        var nearL = xi < g.plotLeft + 22, nearR = xi > g.right - 22;
        ctx.textAlign = nearL ? 'left' : (nearR ? 'right' : 'center');
        ctx.fillText(fmtTick(bars[idx].t, idx), xi, g.volTop + g.volH + 13);
      }
      ctx.textAlign = 'left';

      /* candles + volume */
      var slot = slotW();
      var bw = Math.max(1, Math.min(Math.round(slot * (tvStyle ? 0.8 : 0.66)), tvStyle ? 28 : 18));
      var half = bw / 2;
      for (var j = view.i0; j < view.i1; j++) {
        var b = bars[j];
        if (!b) continue;
        var x = g.plotLeft + (j - view.i0 + 0.5) * slot;
        var up = b.c >= b.o;
        var col = up ? upCol : downCol;

        var yO = yOfPrice(b.o, pb);
        var yC = yOfPrice(b.c, pb);
        var top = Math.min(yO, yC);
        var hgt = Math.max(1, Math.abs(yC - yO));

        ctx.strokeStyle = col;
        ctx.lineWidth = Math.max(1, Math.min(2, Math.round(slot / 8)));
        var yH = yOfPrice(b.h, pb);
        var yL = yOfPrice(b.l, pb);
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, yH);
        ctx.lineTo(Math.round(x) + 0.5, yL);
        ctx.stroke();

        if (bw <= 1) {
          ctx.fillStyle = col;
          ctx.fillRect(Math.round(x), top, 1, hgt);
        } else {
          ctx.fillStyle = col;
          roundRect(Math.round(x - half), Math.round(top), bw, Math.max(1, Math.round(hgt)), bw > 4 ? 1.5 : 0);
          ctx.fill();
        }

        if (b.v > 0) {
          var vh = Math.max(1, Math.round((b.v / volMax) * (g.volH - 2)));
          ctx.globalAlpha = 0.38;
          ctx.fillStyle = col;
          ctx.fillRect(Math.round(x - half), g.volTop + g.volH - vh, Math.max(1, bw), vh);
          ctx.globalAlpha = 1;
        }
      }

      /* last price line + tag */
      var last = bars[view.i1 - 1];
      var yLast = Math.round(yOfPrice(last.c, pb)) + 0.5;
      var prevIdx = view.i1 - 2;
      var prevC = prevIdx >= 0 && bars[prevIdx] ? bars[prevIdx].c : last.o;
      var lastUp = last.c >= prevC;
      ctx.strokeStyle = lastUp ? upCol : downCol;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(g.plotLeft, yLast);
      ctx.lineTo(g.right, yLast);
      ctx.stroke();
      ctx.setLineDash([]);
      drawTag(fmtPrice(last.c, digits), g.right + 3, yLast, lastUp ? upCol : downCol, '#ffffff', 'left');

      /* crosshair */
      if (hover && hover.x >= g.plotLeft && hover.x <= g.right && hover.y >= g.priceTop && hover.y <= g.volTop + g.volH) {
        var hi = indexAt(hover.x);
        if (hi >= view.i0 && hi < view.i1) {
          var cx = Math.round(xOf(hi)) + 0.5;
          ctx.strokeStyle = css.text2;
          ctx.globalAlpha = 0.75;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(cx, g.priceTop);
          ctx.lineTo(cx, g.volTop + g.volH);
          ctx.stroke();

          if (hover.y >= g.priceTop && hover.y <= g.priceTop + g.priceH) {
            var hy = Math.round(hover.y) + 0.5;
            ctx.beginPath();
            ctx.moveTo(g.plotLeft, hy);
            ctx.lineTo(g.right, hy);
            ctx.stroke();
            var hp = pb.hi - (hover.y - g.priceTop) / g.priceH * (pb.hi - pb.lo);
            drawTag(fmtPrice(hp, digits), g.right + 3, hy, css.text2, css.surface, 'left');
          }
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
          drawTag(fmtDate(bars[hi].t), Math.min(Math.max(cx, g.plotLeft + 46), g.right - 46), g.volTop + g.volH + 13, css.text2, css.surface, 'center');
        }
      }

      var legendIdx = (hover && hover.x >= g.plotLeft && hover.x <= g.right && hover.y >= g.priceTop && hover.y <= g.volTop + g.volH) ? indexAt(hover.x) : view.i1 - 1;
      updateLegend(legendIdx);
    }

    function drawTag(text, x, y, bg, fg, align) {
      ctx.font = '13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      var tw = ctx.measureText(text).width + 10;
      var th = 20;
      var left = align === 'center' ? x - tw / 2 : x;
      /* opaque cover across the axis strip so tick numbers never peek out behind the tag */
      if (align === 'left') {
        ctx.fillStyle = tvStyle ? '#000000' : css.surface;
        ctx.fillRect(left, y - th / 2, W - left, th);
      }
      ctx.fillStyle = bg;
      roundRect(left, y - th / 2, tw, th, 4);
      ctx.fill();
      ctx.fillStyle = fg;
      ctx.textAlign = 'center';
      ctx.fillText(text, left + tw / 2, y + 0.5);
      ctx.textAlign = 'left';
    }

    function updateLegend(i) {
      if (!legendEl) return;
      if (i < 0 || i >= bars.length) { legendEl.innerHTML = ''; return; }
      var b = bars[i];
      var prev = i > 0 ? bars[i - 1].c : b.o;
      var chg = b.c - prev;
      var pct = prev ? (chg / prev) * 100 : 0;
      var up = chg >= 0;
      var d = decimalsFor(Math.max(Math.abs(b.c), Math.abs(b.o)));
      var cls = up ? 'lg-up' : 'lg-down';
      var sign = up ? '+' : '';
      legendEl.innerHTML =
        '<span class="lg-date">' + fmtDate(b.t) + '</span>' +
        '<span class="lg-item">O <b>' + fmtPrice(b.o, d) + '</b></span>' +
        '<span class="lg-item">H <b>' + fmtPrice(b.h, d) + '</b></span>' +
        '<span class="lg-item">L <b>' + fmtPrice(b.l, d) + '</b></span>' +
        '<span class="lg-item">C <b>' + fmtPrice(b.c, d) + '</b></span>' +
        '<span class="lg-item">V <b>' + fmtVol(b.v) + '</b></span>' +
        '<span class="lg-chg ' + cls + '">' + sign + fmtPrice(chg, d) + ' (' + sign + pct.toFixed(2) + '%)</span>';
    }

    /* ---------- view control ---------- */

    function clampView(i0, count) {
      var n = bars.length;
      count = Math.max(4, Math.min(count, n));
      i0 = Math.max(0, Math.min(i0, n - count));
      view.i0 = i0;
      view.i1 = i0 + count;
    }

    function resetView() {
      yScale = 1;
      if (tvStyle && bars.length > 70) {
        view.i0 = bars.length - 70;
        view.i1 = bars.length;
      } else {
        view.i0 = 0;
        view.i1 = bars.length;
      }
      hover = null;
      draw();
    }

    function zoomAt(px, factor) {
      var n = bars.length;
      if (!n) return;
      var count = view.i1 - view.i0;
      var newCount = Math.max(4, Math.min(n, Math.round(count * factor)));
      if (newCount === count) return;
      var frac = Math.max(0, Math.min(1, (px - geom.plotLeft) / geom.plotW));
      var anchor = view.i0 + frac * count;
      clampView(Math.round(anchor - frac * newCount), newCount);
      draw();
    }

    /* ---------- events ---------- */

    function pos(ev) {
      var r = canvas.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    }

    /* Axis strip cursor: ns-resize over the price numbers (and while axis
       dragging), same as the TradingView widget. Set with !important so the
       .chart-canvas crosshair rule can never win; elsewhere remove the
       inline value so the stylesheet cursor (crosshair / grabbing) applies. */
    function updateCursor(x) {
      if (tvStyle && (axisDrag || x > geom.right)) {
        canvas.style.setProperty('cursor', 'ns-resize', 'important');
      } else {
        canvas.style.removeProperty('cursor');
      }
    }

    canvas.addEventListener('pointerdown', function (ev) {
      var p = pos(ev);
      pointers[ev.pointerId] = p;
      try { canvas.setPointerCapture(ev.pointerId); } catch (e) {}
      var ids = Object.keys(pointers);
      if (ids.length === 1 && tvStyle && p.x > geom.right) {
        axisDrag = { y: p.y, scale: yScale };
        drag = null;
        updateCursor(p.x);
      } else if (ids.length === 1) {
        drag = { x: p.x, i0: view.i0, i1: view.i1 };
        canvas.classList.add('is-dragging');
      } else if (ids.length === 2) {
        var a = pointers[ids[0]], b = pointers[ids[1]];
        var dist = Math.abs(a.x - b.x) || 1;
        var midX = (a.x + b.x) / 2;
        var frac = Math.max(0, Math.min(1, (midX - geom.plotLeft) / geom.plotW));
        pinch = { dist: dist, count: view.i1 - view.i0, frac: frac, anchor: view.i0 + frac * (view.i1 - view.i0) };
        drag = null;
      }
    });

    canvas.addEventListener('pointermove', function (ev) {
      var p = pos(ev);
      if (pointers[ev.pointerId]) pointers[ev.pointerId] = p;
      var ids = Object.keys(pointers);
      if (axisDrag && ids.length === 1) {
        updateCursor(p.x);
        var dy = p.y - axisDrag.y;
        yScale = Math.max(0.15, Math.min(6, axisDrag.scale * Math.exp(-dy * 0.005)));
        hover = null;
        draw();
        return;
      }
      if (ids.length === 2 && pinch) {
        var a = pointers[ids[0]], b = pointers[ids[1]];
        var dist = Math.abs(a.x - b.x) || 1;
        var newCount = Math.max(4, Math.min(bars.length, Math.round(pinch.count * (pinch.dist / dist))));
        clampView(Math.round(pinch.anchor - pinch.frac * newCount), newCount);
        draw();
        return;
      }
      if (drag) {
        canvas.style.removeProperty('cursor');
        var dx = p.x - drag.x;
        var shift = Math.round(-dx / slotW());
        var count = drag.i1 - drag.i0;
        clampView(drag.i0 + shift, count);
        hover = { x: p.x, y: p.y };
        draw();
        return;
      }
      hover = { x: p.x, y: p.y };
      updateCursor(p.x);
      draw();
    });

    /* Hover without buttons: also listen to mousemove/pointerover so the
       axis cursor flips the moment the pointer enters the number strip,
       even if a pointermove is coalesced or missed. */
    function hoverCursor(ev) {
      if (Object.keys(pointers).length) return;
      updateCursor(pos(ev).x);
    }
    canvas.addEventListener('mousemove', hoverCursor);
    canvas.addEventListener('pointerover', hoverCursor);

    function endPointer(ev) {
      delete pointers[ev.pointerId];
      if (Object.keys(pointers).length === 0) axisDrag = null;
      updateCursor(pos(ev).x);
      if (Object.keys(pointers).length === 0) {
        drag = null;
        pinch = null;
        axisDrag = null;
        canvas.classList.remove('is-dragging');
      } else if (Object.keys(pointers).length === 1) {
        pinch = null;
        drag = null;
      }
    }
    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', endPointer);

    canvas.addEventListener('pointerleave', function () {
      if (!axisDrag) canvas.style.removeProperty('cursor');
      if (!drag) { hover = null; draw(); }
    });

    canvas.addEventListener('wheel', function (ev) {
      ev.preventDefault();
      var p = pos(ev);
      var factor = Math.exp(ev.deltaY * 0.0012);
      zoomAt(p.x, factor);
    }, { passive: false });

    canvas.addEventListener('dblclick', function (ev) {
      ev.preventDefault();
      resetView();
    });


    /* ---------- external (crypto / global) canvas charts ---------- */
    function extIntervalMap(iv){return {'1':'1m','5':'5m','15':'15m','30':'30m','60':'1h','D':'1d'}[iv]||'1m';}
    function loadExternal(seq){
      var ex=st.ext; if(!ex)return Promise.resolve();
      var iv=st.interval;
      var isSpot=(ex.symbol==='^NDX'||ex.symbol==='^GSPC');
      function finish(bars,srcTxt){
        if(seq!==st.seq)return;
        if(!bars||!bars.length){if(st.sourceEl)st.sourceEl.textContent='차트 데이터를 불러오지 못했어요. 잠시 후 다시 눌러줘요.';return;}
        st.extBars=bars;
        chart.setSeries(bars, iv==='D'?'DAY':'1D', {visibleLast:70});
        if(st.sourceEl)st.sourceEl.textContent=srcTxt;
      }
      function agg15(bars){
        if(iv!=='15'||!bars.length)return bars;
        var agg=[];for(var k=0;k<bars.length;k++){var t15=Math.floor(bars[k][0]/900)*900;var lastA=agg[agg.length-1];if(lastA&&lastA[0]===t15){lastA[2]=Math.max(lastA[2],bars[k][2]);lastA[3]=Math.min(lastA[3],bars[k][3]);lastA[4]=bars[k][4];lastA[5]+=bars[k][5];}else agg.push([t15,bars[k][1],bars[k][2],bars[k][3],bars[k][4],bars[k][5]]);}return agg;
      }
      /* Fallback for spot indices when CNBC is blocked in the browser:
         OKX QQQ/SPY swap candles (CORS open, live) scaled to the cash index
         level from the TradingView scanner quote, so chart numbers match the card. */
      function spotFallback(){
        var inst=ex.symbol==='^NDX'?'QQQ-USDT-SWAP':'SPY-USDT-SWAP';
        var scanSym=ex.symbol==='^NDX'?'NASDAQ:NDX':'SP:SPX';
        var bar={'1':'1m','5':'5m','15':'5m','30':'30m','60':'1H','D':'1D'}[iv]||'1m';
        var p1=fetch('https://www.okx.com/api/v5/market/candles?instId='+inst+'&bar='+bar+'&limit=300',{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).catch(function(){return null;});
        var p2=fetch('https://scanner.tradingview.com/symbol?symbol='+encodeURIComponent(scanSym)+'&fields=close',{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).catch(function(){return null;});
        return Promise.all([p1,p2]).then(function(res){
          var j=res[0],q=res[1];
          if(!j||!Array.isArray(j.data)||!j.data.length)return null;
          var rows=j.data.slice().reverse();
          var lastClose=+rows[rows.length-1][4];
          var spot=q&&typeof q.close==='number'?q.close:null;
          var scale=(spot&&lastClose>0)?spot/lastClose:(ex.symbol==='^NDX'?40.97:10.03);
          var bars=rows.map(function(k){return [Math.floor(+k[0]/1000),+k[1]*scale,+k[2]*scale,+k[3]*scale,+k[4]*scale,+k[5]||0];});
          return agg15(bars);
        }).catch(function(){return null;});
      }
      var url;
      if(ex.type==='crypto'){
        url='https://data-api.binance.vision/api/v3/klines?symbol='+encodeURIComponent(ex.symbol)+'&interval='+extIntervalMap(iv)+'&limit=500';
      }else{
        var cmap={'^NDX':'.NDX','^GSPC':'.SPX','^DJI':'.DJI','GC=F':'@GC.1','CL=F':'@CL.1','USDKRW=X':'KRW=','NQ=F':'@ND.1'}; /* NQ=F = CME E-mini Nasdaq-100 front month on CNBC (@ND.1) */
        var csym=cmap[ex.symbol]||ex.symbol.replace(/-/g,'.');
        var civ={'1':'1M','5':'5M','15':'5M','30':'30M','60':'60M','D':'1D'}[iv]||'1M';
        var days={'1':3,'5':10,'15':10,'30':40,'60':90,'D':730}[iv]||3;
        var fmt=function(d){var p=function(n){return (n<10?'0':'')+n;};return ''+d.getUTCFullYear()+p(d.getUTCMonth()+1)+p(d.getUTCDate())+p(d.getUTCHours())+p(d.getUTCMinutes())+p(d.getUTCSeconds());};
        var nowD=new Date();
        url='https://ts-api.cnbc.com/harmony/app/bars/'+encodeURIComponent(csym)+'/'+civ+'/'+fmt(new Date(nowD.getTime()-days*86400000))+'/'+fmt(nowD)+'/adjusted/EST5EDT.json';
      }
      var fetchTry=function(n){return fetch(url,{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).catch(function(){return null;}).then(function(j){if(!j&&n<2)return new Promise(function(res){setTimeout(res,1200*n);}).then(function(){return fetchTry(n+1);});return j;});};
      return fetchTry(1).then(function(j){
        if(j&&typeof j.contents==='string'){try{j=JSON.parse(j.contents);}catch(e){j=null;}}
        if(seq!==st.seq)return;
        var bars=[];
        if(ex.type==='crypto'&&Array.isArray(j)){
          bars=j.map(function(k){return [Math.floor(k[0]/1000),+k[1],+k[2],+k[3],+k[4],+k[5]||0];});
        }else if(j&&j.barData&&Array.isArray(j.barData.priceBars)){
          var pb=j.barData.priceBars;
          for(var i=0;i<pb.length;i++){var b=pb[i];if(b.close==null)continue;bars.push([Math.floor(b.tradeTimeinMills/1000),+b.open,+b.high,+b.low,+b.close,+b.volume||0]);}
          bars=agg15(bars);
        }
        if(bars.length){
          finish(bars, ex.symbol==='PAXGUSDT'?'데이터 Binance 금 토큰(PAXG) 실시간 · 마지막 봉 실시간 갱신':ex.type==='crypto'?'데이터 Binance 실시간 WebSocket(1초) · 마지막 봉 실시간 갱신':ex.symbol==='NQ=F'?'데이터 CNBC E-mini 나스닥 선물(근월물) · 10분 지연 · 카드 숫자로 마지막 봉 갱신':isSpot?'데이터 CNBC 현물 지수 · 카드 숫자와 같은 현물 기준 · 마지막 봉 갱신':'데이터 CNBC · 실시간 시세로 마지막 봉 갱신');
          return;
        }
        if(isSpot){
          return spotFallback().then(function(fb){
            finish(fb,'데이터 '+(ex.symbol==='^NDX'?'QQQ':'SPY')+' 연동 실시간 · 현물 지수 기준으로 환산 · 카드 숫자와 맞춤');
          });
        }
        finish(null,'');
      }).catch(function(){
        if(isSpot&&seq===st.seq){spotFallback().then(function(fb){finish(fb,'데이터 '+(ex.symbol==='^NDX'?'QQQ':'SPY')+' 연동 실시간 · 현물 지수 기준으로 환산 · 카드 숫자와 맞춤');});return;}
        if(seq===st.seq&&st.sourceEl)st.sourceEl.textContent='차트 데이터를 불러오지 못했어요. 잠시 후 다시 눌러줘요.';
      });
    }

    /* ---------- public API ---------- */

    function setSeries(arr, rk, opt) {
      var prevCount = view.i1 - view.i0;
      var prevI0 = view.i0;
      var wasAtEnd = view.i1 === bars.length && bars.length > 0;
      bars = parseBars(arr || []);
      rangeKey = rk || '1D';
      hover = null;
      readTheme();
      measure();
      var n = bars.length;
      if (opt && opt.keepView && wasAtEnd && prevCount > 0) {
        if (prevI0 === 0) {
          view.i0 = 0; view.i1 = n;
        } else {
          var cnt = Math.min(prevCount, n);
          view.i0 = n - cnt; view.i1 = n;
        }
      } else if (tvStyle) {
        if (!(opt && opt.keepView)) yScale = 1;
        var vis = rangeKey === 'DAY' ? 60 : 70;
        if (n > vis) { view.i0 = n - vis; view.i1 = n; }
        else { view.i0 = 0; view.i1 = n; }
      } else if (opt && opt.visibleLast && opt.visibleLast < n) {
        view.i0 = n - opt.visibleLast; view.i1 = n;
      } else {
        view.i0 = 0; view.i1 = n;
      }
      draw();
    }

    /* upsert one bar: same time -> replace, newer -> append (keeps view anchored if it was at the end) */
    function upsertLast(b) {
      if (!b) return;
      var nb = { t: b[0], o: b[1], h: b[2], l: b[3], c: b[4], v: b[5] || 0 };
      if (!bars.length) {
        bars.push(nb); resetView(); return;
      }
      var last = bars[bars.length - 1];
      if (nb.t === last.t) {
        bars[bars.length - 1] = nb;
      } else if (nb.t > last.t) {
        var atEnd = view.i1 === bars.length;
        var wasFull = atEnd && view.i0 === 0;
        var count = view.i1 - view.i0;
        bars.push(nb);
        if (atEnd) {
          view.i1 = bars.length;
          view.i0 = wasFull ? 0 : Math.max(0, view.i1 - count);
        }
      } else {
        return;
      }
      draw();
    }

    function clear() {
      bars = [];
      hover = null;
      draw();
    }

    function refresh() {
      readTheme();
      draw();
    }

    if (window.ResizeObserver) {
      ro = new ResizeObserver(function () {
        if (canvas.offsetParent !== null) draw();
      });
      ro.observe(canvas.parentElement);
    } else {
      window.addEventListener('resize', function () { if (canvas.offsetParent !== null) draw(); });
    }

    readTheme();
    return {
      setSeries: setSeries,
      upsertLast: upsertLast,
      clear: clear,
      refresh: refresh,
      setTvStyle: function (on) { tvStyle = !!on; canvas.style.touchAction = tvStyle ? 'none' : ''; if (!tvStyle) { yScale = 1; axisDrag = null; } },
      resize: function () { measure(); draw(); },
      count: function () { return bars.length; },
      last: function () { return bars.length ? bars[bars.length - 1] : null; }
    };
  }

  /* ============================ controller ============================ */

  function aggregate(minBars, iv) {
    if (iv <= 1) return minBars.slice();
    var out = [];
    for (var i = 0; i < minBars.length; i++) {
      var b = minBars[i];
      var p = kstParts(b.t);
      var m = p.h * 60 + p.m;
      var bucket = Math.floor(m / iv) * iv;
      var bt = ymdEpoch('' + p.Y + pad2(p.M) + pad2(p.D)) + bucket * 60;
      var last = out[out.length - 1];
      if (last && last.t === bt) {
        if (b.h > last.h) last.h = b.h;
        if (b.l < last.l) last.l = b.l;
        last.c = b.c;
        last.v += b.v || 0;
      } else {
        out.push({ t: bt, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0 });
      }
    }
    return out;
  }

  /* ---- Cloudflare Worker 실시간 차트 중계 helper ---- */

  function relayBase() {
    var b = '';
    try { b = (window.KRX_RELAY_URL || window.RELAY_URL || ''); } catch (e) { b = ''; }
    if (!b) {
      try {
        var q = (new URLSearchParams(location.search).get('relay') || '').trim();
        if (q && /^https:\/\//i.test(q)) b = q;
      } catch (e2) {}
    }
    if (!b) b = DEFAULT_RELAY;
    return String(b).replace(/\/+$/, '');
  }

  function workerCode(key) {
    if (!key) return null;
    var k = String(key);
    if (/^(kospi|kosdaq)$/i.test(k)) return k.toUpperCase();
    if (/^[0-9]{6}$/.test(k)) return k;
    return null;
  }
  function isIndexKey(key) { return /^(kospi|kosdaq)$/i.test(String(key || '')); }

  function fetchRelayChart(code, range, force) {
    /* 여러 탭 제한: 시장 페이지가 리더 탭을 정해 두면 리더 탭만 Worker 중계를 부른다(비리더 탭은 정적 JSON으로 폴백) */
    if (window.__hinaMarketTabLeader && typeof window.__hinaMarketTabLeader === 'function' && !window.__hinaMarketTabLeader()) return Promise.resolve(null);
    /* Worker 호출 한도(하루 10,000회) — 실제 fetch가 나갈 때만 카운터를 올린다 */
    if (!quotaTake(!!force)) return Promise.resolve(null);
    var url = relayBase() + '/kr-chart?code=' + encodeURIComponent(code) + '&range=' + range;
    var ac = null, to = null;
    try {
      ac = new AbortController();
      to = setTimeout(function () { try { ac.abort(); } catch (e) {} }, 7000);
      return fetch(url, { cache: 'no-store', signal: ac.signal })
        .then(function (r) { if (to) clearTimeout(to); return r.ok ? r.json() : null; })
        .then(function (j) { return (j && j.ok === true && Array.isArray(j.bars) && j.bars.length) ? j : null; })
        .catch(function () { if (to) clearTimeout(to); return null; });
    } catch (e) { if (to) clearTimeout(to); return Promise.resolve(null); }
  }

  function minFromWorker(j) {
    var rows = [], date = j.date || '';
    for (var i = 0; i < j.bars.length; i++) {
      var b = j.bars[i], p = kstParts(b.t);
      var ymd = '' + p.Y + pad2(p.M) + pad2(p.D);
      if (!date) date = ymd;
      if (ymd !== date) continue;
      rows.push([p.h * 100 + p.m, b.o, b.h, b.l, b.c, b.v || 0]);
    }
    rows.sort(function (a, b) { return a[0] - b[0]; });
    return { date: date, rows: rows, at: Date.now() };
  }
  function dayFromWorker(j) {
    var rows = [];
    for (var i = 0; i < j.bars.length; i++) {
      var b = j.bars[i], p = kstParts(b.t);
      rows.push([p.Y * 10000 + p.M * 100 + p.D, b.o, b.h, b.l, b.c, b.v || 0]);
    }
    rows.sort(function (a, b) { return a[0] - b[0]; });
    return { rows: rows, at: Date.now() };
  }
  function sigMin(o) {
    if (!o || !o.rows || !o.rows.length) return '';
    var l = o.rows[o.rows.length - 1];
    return o.date + ':' + o.rows.length + ':' + l[0] + ':' + l[4];
  }
  function sigDay(o) {
    if (!o || !o.rows || !o.rows.length) return '';
    var l = o.rows[o.rows.length - 1];
    return o.rows.length + ':' + l[0] + ':' + l[4];
  }
  function fmtHm(hhmm) {
    return pad2(Math.floor(hhmm / 100)) + ':' + pad2(hhmm % 100);
  }

  function mount(hostEl, opts) {
    opts = opts || {};
    var legend = document.createElement('div');
    legend.className = 'cv-legend';
    var canvas = document.createElement('canvas');
    canvas.className = 'chart-canvas';
    hostEl.appendChild(legend);
    hostEl.appendChild(canvas);
    var chart = createChart(canvas, legend);

    var st = {
      key: null,
      interval: String(opts.interval || '1'),
      raw: null,
      digits: 2,
      date: null,          // session date of the intraday bars (yyyymmdd)
      liveIntraday: false,
      seq: 0,
      sourceEl: opts.sourceEl || null,
      proxyAt: 0,
      kind: 'item',
      relayData: false,
      builtKey: null,
      builtIv: null,
      ext: null,
      timer: null
    };

    function fmtAsOf(raw) {
      if (!raw || !raw.asof) return '';
      var t = new Date(raw.asof);
      if (isNaN(t.getTime())) return '';
      var d = new Date(t.getTime() + KST * 1000);
      return pad2(d.getUTCMonth() + 1) + '/' + pad2(d.getUTCDate()) + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
    }

    function updateSource() {
      if (!st.sourceEl || !st.raw) return;
      var raw = st.raw;
      if (st.relayData) {
        if (st.interval === 'D') {
          st.sourceEl.textContent = '데이터 네이버금융 (Cloudflare 실시간 중계) · 일봉 ' + raw.day.length + '개(약 ' + Math.round(raw.day.length / 20) + '개월) · 오늘 봉은 5초 시세로 실시간 갱신';
          return;
        }
        var s = '데이터 네이버금융 (Cloudflare 실시간 중계) · 09:00~현재 전체 분봉';
        if (raw.min.length) {
          var f = raw.min[0][0], l = raw.min[raw.min.length - 1][0];
          var iv = Number(st.interval) || 1;
          s += ' (' + fmtHm(f) + '~' + fmtHm(l) + ' 1분봉 ' + raw.min.length + '개' + (iv > 1 ? ' → ' + iv + '분봉 집계' : '') + ')';
          s += ' · 5초 시세로 마지막 봉 실시간 갱신';
        } else {
          s += ' · 개장하면 09:00부터 채워져요';
        }
        st.sourceEl.textContent = s;
        return;
      }
      var s2 = '데이터 네이버금융 · ' + fmtAsOf(raw) + ' 기준';
      if (st.interval === 'D') {
        s2 += ' · 일봉 ' + raw.day.length + '개(약 ' + Math.round(raw.day.length / 20) + '개월) · 오늘 봉은 실시간으로 움직여요';
      } else if (st.liveIntraday && raw.minDate === st.date) {
        s2 += ' · 오늘 분봉 · 이후는 실시간 시세로 이어서 갱신';
      } else if (st.liveIntraday) {
        s2 += ' · 오늘 분봉은 지금부터 실시간 시세로 채워요';
      } else {
        var dd = st.date || raw.minDate || '';
        s2 += ' · ' + (dd ? (+dd.slice(4, 6)) + '/' + (+dd.slice(6, 8)) + ' ' : '') + '분봉 (최근 거래일)';
      }
      st.sourceEl.textContent = s2;
    }

    function build(keepView) {
      var raw = st.raw;
      if (!raw) return;
      var now = kstNow();
      st.digits = raw.kind === 'index' ? 2 : 0;
      if (st.interval === 'D') {
        if (!raw.day || !raw.day.length) {
          if (st.sourceEl) st.sourceEl.textContent = '일봉 데이터를 기다리는 중…';
          return;
        }
        var dayBars = raw.day.map(function (r) {
          return { t: ymdEpoch('' + r[0]), o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] || 0 };
        });
        chart.setSeries(toArr(dayBars), 'DAY', { visibleLast: 110, keepView: !!keepView });
        st.liveIntraday = false;
      } else {
        var use, live, date;
        if (raw.minDate === now.ymd) {
          use = raw.min; live = true; date = raw.minDate;
        } else if (isMarketOpen(now)) {
          use = []; live = true; date = now.ymd;
        } else {
          use = raw.min; live = false; date = raw.minDate;
        }
        st.liveIntraday = live;
        st.date = date;
        /* 검색 종목 포함 국내 차트: 장후 얇은 봉(15:30 이후)이 붙으면 최근 70봉이
           납작한 선으로 보인다. 나스닥 선물처럼 정규장(09:00~15:30) 봉만 그린다. */
        use = use.filter(function (r) { return r[0] >= 900 && r[0] <= 1530; });
        var minBars = use.map(function (r) {
          return { t: hmEpoch(date, r[0]), o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] || 0 };
        });
        var iv = Number(st.interval) || 1;
        var bars = aggregate(minBars, iv);
        /* 전체 하루(09:00~현재)를 한 화면에 — 끊김 없는 X축 */
        chart.setSeries(toArr(bars), '1D', { keepView: !!keepView });
      }
      st.builtKey = st.key;
      st.builtIv = st.interval;
      updateSource();
    }

    /* ---------- Worker 실시간 데이터 ---------- */

    function combineRaw(key, kind) {
      var mn = _relayMin[key], dy = _relayDay[key];
      if (!mn && !dy) return null;
      var latest = Math.max(mn ? mn.at : 0, dy ? dy.at : 0);
      return {
        key: key,
        code: workerCode(key),
        kind: kind,
        asof: new Date(latest).toISOString(),
        relay: true,
        day: dy ? dy.rows : [],
        minDate: mn ? mn.date : '',
        min: mn ? mn.rows : []
      };
    }

    function hasNeeded(raw) {
      if (!raw) return false;
      if (st.interval === 'D') return !!(raw.day && raw.day.length);
      return !!(raw.minDate || (raw.min && raw.min.length));
    }

    function loadRelay(key, code, kind, seq, force) {
      return Promise.all([fetchRelayChart(code, 'minute', force), fetchRelayChart(code, 'day', force)]).then(function (res) {
        var jm = res[0], jd = res[1];
        if (jm) {
          var nm = minFromWorker(jm);
          if (sigMin(_relayMin[key]) !== sigMin(nm)) _relayMin[key] = nm;
          else _relayMin[key].at = nm.at;
        }
        if (jd) {
          var nd = dayFromWorker(jd);
          if (sigDay(_relayDay[key]) !== sigDay(nd)) _relayDay[key] = nd;
          else _relayDay[key].at = nd.at;
        }
        if (seq !== st.seq) return;
        if (!jm && !jd) {
          /* Worker를 못 쓰면(한도 소진·오류) 이미 받아 둔 중계 데이터가 있으면 그대로 두고, 없을 때만 기존 정적 JSON으로 조용히 폴백 */
          if (hasNeeded(combineRaw(key, kind))) return;
          return loadStatic(key, seq, false);
        }
        var raw = combineRaw(key, kind);
        if (st.interval === 'D' && !(raw.day && raw.day.length)) return loadStatic(key, seq, false);
        if (st.interval !== 'D' && !(raw.min && raw.min.length)) return loadStatic(key, seq, false);
        st.raw = raw;
        st.relayData = true;
        var keep = (st.builtKey === key && st.builtIv === st.interval);
        build(keep);
      });
    }

    /* 20초마다 Worker에서 그 시간까지의 분봉(또는 일봉)을 다시 받아 빠진 1분봉을 채운다 */
    function refreshRelay() {
      if (document.hidden || !st.key) return;
      var code = workerCode(st.key);
      if (!code) return;
      if (!krxMarketOpenNow()) return; /* 장외에는 자동 호출 0회 (타이머만 돎) */
      /* 여러 탭 제한: 시장 페이지가 리더 탭을 정해 두면 리더 탭만 자동 갱신(20초)을 돌린다 */
      if (window.__hinaMarketTabLeader && typeof window.__hinaMarketTabLeader === 'function' && !window.__hinaMarketTabLeader()) return;
      if (quotaExhausted()) { quotaNotify(); return; } /* 하루 상한 소진 */
      var key = st.key, seq = st.seq, kind = st.kind;
      var wantDay = st.interval === 'D';
      var pMin = wantDay ? Promise.resolve(null) : fetchRelayChart(code, 'minute');
      var pDay = wantDay ? fetchRelayChart(code, 'day') : Promise.resolve(null);
      Promise.all([pMin, pDay]).then(function (res) {
        if (seq !== st.seq) return;
        var changed = false;
        if (res[0]) {
          var nm = minFromWorker(res[0]);
          if (sigMin(_relayMin[key]) !== sigMin(nm)) { _relayMin[key] = nm; changed = true; }
          else _relayMin[key].at = nm.at;
        }
        if (res[1]) {
          var nd = dayFromWorker(res[1]);
          if (sigDay(_relayDay[key]) !== sigDay(nd)) { _relayDay[key] = nd; changed = true; }
          else _relayDay[key].at = nd.at;
        }
        if (!changed) return;
        var raw = combineRaw(key, kind);
        if (!raw) return;
        st.raw = raw;
        st.relayData = true;
        build(true);
      });
    }

    /* ---------- 정적 JSON 폴백 (기존 방식) ---------- */

    function loadStatic(key, seq, keepView) {
      return loadManifest().then(function (mf) {
        if (seq !== st.seq) return;
        if (!mf || !mf.keys || !mf.keys[key]) {
          st.raw = null;
          chart.clear();
          if (st.sourceEl) st.sourceEl.textContent = '이 종목은 차트 데이터가 없어요(시세만 표시).';
          return;
        }
        if (_cache[key]) {
          st.raw = _cache[key];
          st.relayData = false;
          build(!!keepView);
          maybeProxy(key);
          return;
        }
        if (st.sourceEl) st.sourceEl.textContent = '차트 불러오는 중…';
        fetch(BASE + key + '.json', { cache: 'no-cache' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (d) {
            if (seq !== st.seq) return;
            if (!d) { if (st.sourceEl) st.sourceEl.textContent = '차트 데이터를 불러오지 못했어요.'; return; }
            _cache[key] = d;
            st.raw = d;
            st.relayData = false;
            build(!!keepView);
            maybeProxy(key);
          })
          .catch(function () {
            if (seq === st.seq && st.sourceEl) st.sourceEl.textContent = '차트 데이터를 불러오지 못했어요.';
          });
      });
    }

    /* Best-effort fresh intraday pull through a public CORS relay (Naver blocks browser CORS).
       Silent on failure; at most once a minute. (Static fallback path only) */
    function maybeProxy(key) {
      var nowMs = Date.now();
      if (nowMs - st.proxyAt < 60000) return;
      st.proxyAt = nowMs;
      var raw = st.raw;
      if (!raw || raw.kind === undefined) return;
      var kindPath = raw.kind === 'index' ? 'index' : 'item';
      var target = 'https://api.stock.naver.com/chart/domestic/' + kindPath + '/' + encodeURIComponent(raw.code) + '/minute?pageSize=500';
      var url = PROXY + encodeURIComponent(target);
      var ac = null, to = null;
      try {
        ac = new AbortController();
        to = setTimeout(function () { try { ac.abort(); } catch (e) {} }, 6000);
        fetch(url, { signal: ac.signal })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (rows) {
            clearTimeout(to);
            if (st.key !== key || !Array.isArray(rows) || !rows.length) return;
            var first = rows[0].localDateTime;
            if (!first) return;
            var date = String(first).slice(0, 8);
            var out = [];
            for (var i = 0; i < rows.length; i++) {
              var m = rows[i], dt = m.localDateTime;
              if (!dt || String(dt).slice(0, 8) !== date) continue;
              var dgt = raw.kind === 'index' ? 2 : 0;
              function rnd(v) { return dgt ? Math.round(Number(v) * 100) / 100 : Math.round(Number(v)); }
              out.push([+dt.slice(8, 10) * 100 + +dt.slice(10, 12), rnd(m.openPrice), rnd(m.highPrice), rnd(m.lowPrice), rnd(m.currentPrice), Math.round(m.accumulatedTradingVolume || 0)]);
            }
            if (!out.length) return;
            out.sort(function (a, b) { return a[0] - b[0]; });
            if (raw.minDate === date && out.length <= raw.min.length) return;
            raw.minDate = date;
            raw.min = out;
            build(true);
          })
          .catch(function () { clearTimeout(to); });
      } catch (e) { if (to) clearTimeout(to); }
    }


    /* ---------- external (crypto / global) canvas charts ---------- */
    function extIntervalMap(iv){return {'1':'1m','5':'5m','15':'15m','30':'30m','60':'1h','D':'1d'}[iv]||'1m';}
    function loadExternal(seq){
      var ex=st.ext; if(!ex)return Promise.resolve();
      var iv=st.interval;
      var isSpot=(ex.symbol==='^NDX'||ex.symbol==='^GSPC');
      function finish(bars,srcTxt){
        if(seq!==st.seq)return;
        /* 나스닥 현물: 장 마감 뒤 CNBC가 종가로 채운 평평한 봉이 수십 개 붙어
           화면(최근 70봉)이 전부 납작해진다. 선물 차트처럼 실제 봉이 보이게
           꼬리의 평평한 봉은 마지막 1개만 남긴다. 카드 숫자(종가)는 그대로다. */
        if(ex.type!=='crypto'&&bars&&bars.length>1){
          var end=bars.length;
          while(end>1){var bb=bars[end-1];if(bb[1]===bb[2]&&bb[2]===bb[3]&&bb[3]===bb[4])end--;else break;}
          if(end<bars.length)bars=bars.slice(0,end+1);
        }
        if(!bars||!bars.length){if(st.sourceEl)st.sourceEl.textContent='차트 데이터를 불러오지 못했어요. 잠시 후 다시 눌러줘요.';return;}
        st.extBars=bars;
        chart.setSeries(bars, iv==='D'?'DAY':'1D', {visibleLast:70});
        if(st.sourceEl)st.sourceEl.textContent=srcTxt;
      }
      function agg15(bars){
        if(iv!=='15'||!bars.length)return bars;
        var agg=[];for(var k=0;k<bars.length;k++){var t15=Math.floor(bars[k][0]/900)*900;var lastA=agg[agg.length-1];if(lastA&&lastA[0]===t15){lastA[2]=Math.max(lastA[2],bars[k][2]);lastA[3]=Math.min(lastA[3],bars[k][3]);lastA[4]=bars[k][4];lastA[5]+=bars[k][5];}else agg.push([t15,bars[k][1],bars[k][2],bars[k][3],bars[k][4],bars[k][5]]);}return agg;
      }
      /* Fallback for spot indices when CNBC is blocked in the browser:
         OKX QQQ/SPY swap candles (CORS open, live) scaled to the cash index
         level from the TradingView scanner quote, so chart numbers match the card. */
      function spotFallback(){
        var inst=ex.symbol==='^NDX'?'QQQ-USDT-SWAP':'SPY-USDT-SWAP';
        var scanSym=ex.symbol==='^NDX'?'NASDAQ:NDX':'SP:SPX';
        var bar={'1':'1m','5':'5m','15':'5m','30':'30m','60':'1H','D':'1D'}[iv]||'1m';
        var p1=fetch('https://www.okx.com/api/v5/market/candles?instId='+inst+'&bar='+bar+'&limit=300',{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).catch(function(){return null;});
        var p2=fetch('https://scanner.tradingview.com/symbol?symbol='+encodeURIComponent(scanSym)+'&fields=close',{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).catch(function(){return null;});
        return Promise.all([p1,p2]).then(function(res){
          var j=res[0],q=res[1];
          if(!j||!Array.isArray(j.data)||!j.data.length)return null;
          var rows=j.data.slice().reverse();
          var lastClose=+rows[rows.length-1][4];
          var spot=q&&typeof q.close==='number'?q.close:null;
          var scale=(spot&&lastClose>0)?spot/lastClose:(ex.symbol==='^NDX'?40.97:10.03);
          var bars=rows.map(function(k){return [Math.floor(+k[0]/1000),+k[1]*scale,+k[2]*scale,+k[3]*scale,+k[4]*scale,+k[5]||0];});
          return agg15(bars);
        }).catch(function(){return null;});
      }
      var url;
      if(ex.type==='crypto'){
        url='https://data-api.binance.vision/api/v3/klines?symbol='+encodeURIComponent(ex.symbol)+'&interval='+extIntervalMap(iv)+'&limit=500';
      }else{
        var cmap={'^NDX':'.NDX','^GSPC':'.SPX','^DJI':'.DJI','GC=F':'@GC.1','CL=F':'@CL.1','USDKRW=X':'KRW=','NQ=F':'@ND.1'}; /* NQ=F = CME E-mini Nasdaq-100 front month on CNBC (@ND.1) */
        var csym=cmap[ex.symbol]||ex.symbol.replace(/-/g,'.');
        var civ={'1':'1M','5':'5M','15':'5M','30':'30M','60':'60M','D':'1D'}[iv]||'1M';
        var days={'1':3,'5':10,'15':10,'30':40,'60':90,'D':730}[iv]||3;
        var fmt=function(d){var p=function(n){return (n<10?'0':'')+n;};return ''+d.getUTCFullYear()+p(d.getUTCMonth()+1)+p(d.getUTCDate())+p(d.getUTCHours())+p(d.getUTCMinutes())+p(d.getUTCSeconds());};
        var nowD=new Date();
        url='https://ts-api.cnbc.com/harmony/app/bars/'+encodeURIComponent(csym)+'/'+civ+'/'+fmt(new Date(nowD.getTime()-days*86400000))+'/'+fmt(nowD)+'/adjusted/EST5EDT.json';
      }
      var fetchTry=function(n){return fetch(url,{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).catch(function(){return null;}).then(function(j){if(!j&&n<2)return new Promise(function(res){setTimeout(res,1200*n);}).then(function(){return fetchTry(n+1);});return j;});};
      return fetchTry(1).then(function(j){
        if(j&&typeof j.contents==='string'){try{j=JSON.parse(j.contents);}catch(e){j=null;}}
        if(seq!==st.seq)return;
        var bars=[];
        if(ex.type==='crypto'&&Array.isArray(j)){
          bars=j.map(function(k){return [Math.floor(k[0]/1000),+k[1],+k[2],+k[3],+k[4],+k[5]||0];});
        }else if(j&&j.barData&&Array.isArray(j.barData.priceBars)){
          var pb=j.barData.priceBars;
          for(var i=0;i<pb.length;i++){var b=pb[i];if(b.close==null)continue;bars.push([Math.floor(b.tradeTimeinMills/1000),+b.open,+b.high,+b.low,+b.close,+b.volume||0]);}
          bars=agg15(bars);
        }
        if(bars.length){
          finish(bars, ex.symbol==='PAXGUSDT'?'데이터 Binance 금 토큰(PAXG) 실시간 · 마지막 봉 실시간 갱신':ex.type==='crypto'?'데이터 Binance 실시간 WebSocket(1초) · 마지막 봉 실시간 갱신':ex.symbol==='NQ=F'?'데이터 CNBC E-mini 나스닥 선물(근월물) · 10분 지연 · 카드 숫자로 마지막 봉 갱신':isSpot?'데이터 CNBC 현물 지수 · 카드 숫자와 같은 현물 기준 · 마지막 봉 갱신':'데이터 CNBC · 실시간 시세로 마지막 봉 갱신');
          return;
        }
        if(isSpot){
          return spotFallback().then(function(fb){
            finish(fb,'데이터 '+(ex.symbol==='^NDX'?'QQQ':'SPY')+' 연동 실시간 · 현물 지수 기준으로 환산 · 카드 숫자와 맞춤');
          });
        }
        finish(null,'');
      }).catch(function(){
        if(isSpot&&seq===st.seq){spotFallback().then(function(fb){finish(fb,'데이터 '+(ex.symbol==='^NDX'?'QQQ':'SPY')+' 연동 실시간 · 현물 지수 기준으로 환산 · 카드 숫자와 맞춤');});return;}
        if(seq===st.seq&&st.sourceEl)st.sourceEl.textContent='차트 데이터를 불러오지 못했어요. 잠시 후 다시 눌러줘요.';
      });
    }

    /* ---------- public API ---------- */

    function setView(key, interval, opts) {
      var force = !!(opts && opts.force);
      var newIv = interval ? String(interval) : st.interval;
      var changedSymbol = st.key !== key;
      var changedInterval = st.interval !== newIv;
      st.interval = newIv;
      st.key = key;
      if (chart.setTvStyle) chart.setTvStyle(true); /* all canvas charts: Nasdaq-futures look */
      var seq = ++st.seq;
      if (key && key.indexOf('ext:') === 0) {
        var parts = key.split(':');
        st.ext = { type: parts[1], symbol: parts.slice(2).join(':') };
        st.raw = null; st.liveIntraday = true;
        chart.clear();
        if (st.sourceEl) st.sourceEl.textContent = '실시간 차트 불러오는 중…';
        return loadExternal(seq);
      }
      st.ext = null;
      var code = workerCode(key);
      if (code) {
        st.kind = isIndexKey(key) ? 'index' : 'item';
        var rawNow = combineRaw(key, st.kind);
        if (hasNeeded(rawNow)) {
          st.raw = rawNow;
          st.relayData = true;
          build(!changedSymbol && !changedInterval);
        } else {
          st.raw = null;
          chart.clear();
          if (st.sourceEl) st.sourceEl.textContent = '실시간 차트 불러오는 중…';
        }
        return loadRelay(key, code, st.kind, seq, force);
      }
      st.raw = null;
      chart.clear();
      return loadStatic(key, seq, false);
    }

    function onQuote(q) {
      if (!q || typeof q.price !== 'number') return;
      if (st.ext) {
        var ivSec = st.interval === 'D' ? 86400 : (Number(st.interval) || 1) * 60;
        var bt = Math.floor(Date.now() / 1000 / ivSec) * ivSec;
        var lastE = chart.last();
        if (!lastE) return;
        if (lastE.t === bt) chart.upsertLast([bt, lastE.o, Math.max(lastE.h, q.price), Math.min(lastE.l, q.price), q.price, lastE.v]);
        /* 나스닥 현물 장외: 종가 그대로 평평한 봉을 매분 쌓지 않는다 */
        else if (bt > lastE.t && !(st.ext.type!=='crypto' && q.price===lastE.c && lastE.o===lastE.h && lastE.h===lastE.l && lastE.l===lastE.c)) chart.upsertLast([bt, q.price, q.price, q.price, q.price, 0]);
        return;
      }
      if (!st.raw) return;
      var raw = st.raw;
      var now = kstNow();
      var price = q.price;
      if (st.interval === 'D') {
        var lastRaw = raw.day[raw.day.length - 1];
        var todayE = ymdEpoch(now.ymd);
        var o, h, l, c, v;
        if (lastRaw && lastRaw[0] === +now.ymd) {
          o = q.open || lastRaw[1];
          h = Math.max(q.high || price, lastRaw[2], price);
          l = Math.min(q.low || price, lastRaw[3], price);
          c = price;
          v = lastRaw[5] || 0;
          chart.upsertLast([todayE, o, h, l, c, v]);
        } else if (isMarketOpen(now)) {
          o = q.open || price;
          h = Math.max(q.high || price, price);
          l = Math.min(q.low || price, price);
          c = price;
          chart.upsertLast([todayE, o, h, l, c, 0]);
        } else {
          return;
        }
        return;
      }
      if (!st.liveIntraday || st.date !== now.ymd) return;
      if (!isMarketOpen(now)) {
        return;
      }
      var iv = Number(st.interval) || 1;
      var bucket = Math.floor(now.minutes / iv) * iv;
      var bt = ymdEpoch(now.ymd) + bucket * 60;
      var last = chart.last();
      if (!last) {
        chart.upsertLast([bt, q.open || price, Math.max(q.high || price, price), Math.min(q.low || price, price), price, 0]);
      } else if (last.t === bt) {
        var nh = Math.max(last.h, price);
        var nl = Math.min(last.l, price);
        chart.upsertLast([bt, last.o, nh, nl, price, last.v]);
      } else if (bt > last.t) {
        chart.upsertLast([bt, price, price, price, price, 0]);
      }
    }

    st.timer = setInterval(refreshRelay, 20000);

    function destroy() {
      st.seq++;
      if (st.timer) { clearInterval(st.timer); st.timer = null; }
      if (hostEl) hostEl.innerHTML = '';
    }

    return {
      setView: setView,
      onQuote: onQuote,
      currentKey: function () { return st.key; },
      currentInterval: function () { return st.interval; },
      refresh: function () { chart.refresh(); },
      refreshNow: refreshRelay,
      quota: { used: quotaUsed, left: quotaLeft, exhausted: quotaExhausted, limit: WORKER_QUOTA_LIMIT },
      destroy: destroy
    };
  }

  window.KRXChart = {
    mount: mount,
    loadManifest: loadManifest,
    keys: function () { return (_manifest && _manifest.keys) || {}; }
  };
})();

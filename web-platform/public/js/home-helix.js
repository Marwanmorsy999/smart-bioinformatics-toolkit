/* Homepage hero visual: a glowing DNA double helix drawn on a canvas.
   Decorative only (the canvas is aria-hidden). No network, no dependencies.
   - draws one still frame when the user prefers reduced motion
   - animates only while the canvas is on screen and the tab is visible
   - strands are depth-sorted segments, so they pass in front of and behind the base pairs
*/
(function () {
  "use strict";

  const canvas = document.getElementById("hp-helix");
  if (!canvas || !canvas.getContext) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const motionQuery = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const TAU = Math.PI * 2;

  let width = 0;
  let height = 0;
  let phase = 0.6;
  let lastTime = 0;
  let frame = 0;
  let onScreen = true;

  // Deterministic pseudo-random values so the layout is stable between loads.
  let seed = 20261221;
  function random() {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  }

  const particles = Array.from({ length: 64 }, function () {
    return { x: random(), y: random(), r: 0.7 + random() * 1.9, a: 0.25 + random() * 0.55, speed: 0.004 + random() * 0.012, twinkle: random() * TAU };
  });
  const bokeh = Array.from({ length: 10 }, function () {
    return { x: 0.05 + random() * 0.9, y: 0.05 + random() * 0.9, r: 10 + random() * 30, a: 0.07 + random() * 0.12, drift: random() * TAU };
  });

  function mix(a, b, t) { return a + (b - a) * t; }
  function rgb(c) { return "rgb(" + Math.round(c[0]) + "," + Math.round(c[1]) + "," + Math.round(c[2]) + ")"; }
  function rgba(c, alpha) { return "rgba(" + Math.round(c[0]) + "," + Math.round(c[1]) + "," + Math.round(c[2]) + "," + alpha + ")"; }
  function mixColor(a, b, t) { return [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]; }

  // Back of the helix is deep teal, front is bright mint.
  const STRAND_BACK = [18, 118, 112];
  const STRAND_FRONT = [44, 214, 178];
  const RUNG_BACK = [52, 178, 152];
  const RUNG_FRONT = [118, 214, 192];
  const GROUND = [226, 245, 237];

  function hexagon(x, y, size, rotation, alpha) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rotation);
    ctx.strokeStyle = "rgba(40,170,140," + alpha + ")";
    ctx.fillStyle = "rgba(40,170,140," + alpha * 1.4 + ")";
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    for (let k = 0; k <= 6; k += 1) {
      const angle = (k / 6) * TAU;
      const px = Math.cos(angle) * size;
      const py = Math.sin(angle) * size;
      if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(size, 0);
    ctx.lineTo(size * 1.9, 0);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(size * 1.9, 0, 2.6, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  function draw(time) {
    ctx.clearRect(0, 0, width, height);
    if (!width || !height) return;
    const seconds = time / 1000;

    // Soft background bokeh.
    for (const b of bokeh) {
      const x = (b.x + Math.sin(seconds * 0.08 + b.drift) * 0.01) * width;
      const y = (b.y + Math.cos(seconds * 0.07 + b.drift) * 0.012) * height;
      const g = ctx.createRadialGradient(x, y, 0, x, y, b.r);
      g.addColorStop(0, "rgba(120,225,195," + b.a + ")");
      g.addColorStop(1, "rgba(120,225,195,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, b.r, 0, TAU);
      ctx.fill();
    }

    const minSide = Math.min(width, height);
    hexagon(width * 0.16, height * 0.2, minSide * 0.035, 0.3 + seconds * 0.02, 0.22);
    hexagon(width * 0.84, height * 0.8, minSide * 0.03, 1.2 - seconds * 0.02, 0.2);

    // Helix geometry: a tilted axis through the middle of the canvas.
    const cx = width * 0.52;
    const cy = height * 0.5;
    const tilt = -1.02; // radians from the x axis: lower-left to upper-right
    const ax = Math.cos(tilt);
    const ay = Math.sin(tilt);
    const px = -ay;
    const py = ax;
    const length = Math.hypot(width, height) * 0.86;
    const radius = minSide * 0.15;
    const wavelength = radius * 4.4;
    const half = length / 2;
    const items = [];

    function pointAt(s, offset) {
      const theta = (s / wavelength) * TAU + phase + offset;
      const lateral = Math.sin(theta) * radius;
      return {
        x: cx + ax * s + px * lateral,
        y: cy + ay * s + py * lateral,
        z: Math.cos(theta)
      };
    }
    function fade(s) {
      const edge = Math.abs(s) / half;
      return edge < 0.62 ? 1 : Math.max(0, 1 - (edge - 0.62) / 0.38);
    }

    // Each strand is a chain of short segments, depth-sorted with the rungs,
    // so the tube passes correctly in front of and behind the base pairs.
    const strandStep = Math.max(3, radius * 0.06);
    for (let strand = 0; strand < 2; strand += 1) {
      let previous = null;
      for (let s = -half; s <= half + strandStep; s += strandStep) {
        const p = pointAt(s, strand * Math.PI);
        const f = fade(s);
        if (previous && (f > 0.01 || previous.f > 0.01)) {
          items.push({ kind: "strand", a: previous, b: p, z: (previous.z + p.z) / 2, f: Math.min(f, previous.f) });
        }
        p.f = f;
        previous = p;
      }
    }

    const rungStep = wavelength / 12;
    for (let s = -half + rungStep / 2; s <= half; s += rungStep) {
      const f = fade(s);
      if (f <= 0.01) continue;
      const a = pointAt(s, 0);
      const b = pointAt(s, Math.PI);
      items.push({ kind: "rung", a: a, b: b, z: (a.z + b.z) / 2 - 0.02, f: f });
    }

    items.sort(function (m, n) { return m.z - n.z; });

    // Pass 1: one continuous soft glow under each strand (no overlap seams).
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let strand = 0; strand < 2; strand += 1) {
      ctx.beginPath();
      for (let s = -half * 0.82; s <= half * 0.82; s += strandStep * 2) {
        const p = pointAt(s, strand * Math.PI);
        if (s === -half * 0.82) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
      }
      ctx.globalAlpha = 0.5;
      ctx.strokeStyle = rgba(STRAND_FRONT, 0.5);
      ctx.lineWidth = radius * 0.24;
      ctx.shadowColor = "rgba(40,214,172,0.75)";
      ctx.shadowBlur = radius * 0.55;
      ctx.stroke();
    }
    ctx.shadowBlur = 0;
    ctx.shadowColor = "transparent";
    const highlights = [];

    for (const item of items) {
      const depth = (item.z + 1) / 2; // 0 back .. 1 front
      if (item.kind === "strand") {
        // Opaque body: depth is shown by mixing toward the mint ground, so
        // overlapping round caps never stack into visible seams.
        const tube = radius * (0.13 + depth * 0.13);
        const color = mixColor(mixColor(STRAND_BACK, GROUND, 0.42), STRAND_FRONT, depth);
        ctx.globalAlpha = item.f;
        ctx.strokeStyle = rgb(color);
        ctx.lineWidth = tube;
        ctx.lineCap = "round";
        ctx.beginPath(); ctx.moveTo(item.a.x, item.a.y); ctx.lineTo(item.b.x, item.b.y); ctx.stroke();
        if (depth > 0.55) highlights.push({ item: item, tube: tube, depth: depth });
      } else {
        // A base pair: two halves in paired colours meeting in the middle.
        const mx = (item.a.x + item.b.x) / 2;
        const my = (item.a.y + item.b.y) / 2;
        ctx.lineCap = "round";
        ctx.lineWidth = Math.max(2, radius * 0.085);
        ctx.globalAlpha = item.f * 0.9;
        ctx.strokeStyle = rgb(RUNG_BACK);
        ctx.beginPath(); ctx.moveTo(item.a.x, item.a.y); ctx.lineTo(mx, my); ctx.stroke();
        ctx.strokeStyle = rgb(RUNG_FRONT);
        ctx.beginPath(); ctx.moveTo(mx, my); ctx.lineTo(item.b.x, item.b.y); ctx.stroke();

      }
    }
    // Pass 3: specular highlight on the front-facing parts of the strands.
    ctx.lineCap = "butt";
    ctx.strokeStyle = "rgb(228,255,246)";
    for (const h of highlights) {
      const o = -h.tube * 0.2;
      ctx.globalAlpha = h.item.f * (h.depth - 0.55) * 1.5;
      ctx.lineWidth = h.tube * 0.26;
      ctx.beginPath();
      ctx.moveTo(h.item.a.x + o, h.item.a.y + o);
      ctx.lineTo(h.item.b.x + o, h.item.b.y + o);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Floating particles drifting upwards.
    for (const p of particles) {
      const y = ((p.y - seconds * p.speed) % 1 + 1) % 1;
      const twinkle = 0.55 + 0.45 * Math.sin(seconds * 1.6 + p.twinkle);
      ctx.fillStyle = "rgba(90,215,180," + (p.a * twinkle).toFixed(3) + ")";
      ctx.beginPath();
      ctx.arc(p.x * width, y * height, p.r, 0, TAU);
      ctx.fill();
    }
  }

  function prefersStill() {
    return Boolean(motionQuery && motionQuery.matches);
  }

  function tick(time) {
    frame = 0;
    if (!onScreen || document.hidden || prefersStill()) return;
    if (lastTime) phase += Math.min(64, time - lastTime) * 0.00042;
    lastTime = time;
    draw(time);
    frame = window.requestAnimationFrame(tick);
  }

  function start() {
    if (frame || prefersStill() || !onScreen || document.hidden) return;
    lastTime = 0;
    frame = window.requestAnimationFrame(tick);
  }

  function stop() {
    if (frame) window.cancelAnimationFrame(frame);
    frame = 0;
  }

  function resize() {
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    width = rect.width;
    height = rect.height;
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    draw(performance.now());
  }

  if (window.ResizeObserver) new ResizeObserver(resize).observe(canvas);
  else window.addEventListener("resize", resize);

  if (window.IntersectionObserver) {
    new IntersectionObserver(function (entries) {
      onScreen = entries.some(function (entry) { return entry.isIntersecting; });
      if (onScreen) start(); else stop();
    }).observe(canvas);
  }

  document.addEventListener("visibilitychange", function () {
    if (document.hidden) stop(); else start();
  });

  if (motionQuery) {
    const onMotionChange = function () {
      if (prefersStill()) { stop(); draw(performance.now()); } else { start(); }
    };
    if (motionQuery.addEventListener) motionQuery.addEventListener("change", onMotionChange);
    else if (motionQuery.addListener) motionQuery.addListener(onMotionChange);
  }

  resize();
  start();
})();

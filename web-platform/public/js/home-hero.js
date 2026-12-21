/* Homepage hero: a turning B-DNA double helix in the viewer panel.
   Decorative illustration only. It reads no data and sends nothing.
   Canvas 2D, no dependencies. The animation stops while the panel is
   off-screen or the tab is hidden, can be paused with the panel's button,
   and starts paused when the visitor prefers reduced motion. */
(function () {
  "use strict";

  const canvas = document.getElementById("hp-dna");
  if (!canvas || typeof canvas.getContext !== "function") return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const toggle = document.getElementById("hp-dna-toggle");
  const reduceQuery = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

  // Strand 1, read 5' to 3'. Strand 2 is drawn as its complement.
  const SEQUENCE = "GTGCCAGCAGCCGCGGTAATACGGAGGGTGCAAGCGTTAATCGGAATTACTGGGCGTAAAG";
  const PARTNER = { A: "T", T: "A", G: "C", C: "G" };
  const BASE_RGB = { A: [61, 139, 253], T: [143, 194, 255], G: [27, 181, 162], C: [142, 227, 214] };
  const STRAND_RGB = [[214, 226, 247], [150, 172, 210]];
  const BG = [8, 24, 52];
  const WHITE = [255, 255, 255];
  const BLACK = [0, 0, 0];

  const TWIST = (Math.PI * 2) / 10.5; // B-DNA: 10.5 base pairs per turn
  const RISE = 0.34;                  // rise per base pair over helix radius (3.4 Å / 10 Å)
  const GROOVE = 2.4;                 // angle between the two backbones at one base pair, minor groove side
  const SPIN = 0.34;                  // radians per second
  const STEPS = 4;                    // backbone pieces between neighbouring base pairs
  const SCAN_SECONDS = 7;             // one pass of the reading highlight
  const SCAN_REST = 2.5;              // pause between passes

  let width = 0;
  let height = 0;
  let ratio = 1;
  let angle = 0.9;
  let clock = SCAN_SECONDS + 1;
  let last = 0;
  let frame = 0;
  let inView = true;
  let userPaused = false;

  function mix(from, to, t) {
    return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t];
  }

  function rgba(rgb, alpha) {
    return "rgba(" + Math.round(rgb[0]) + "," + Math.round(rgb[1]) + "," + Math.round(rgb[2]) + "," + (alpha === undefined ? 1 : alpha) + ")";
  }

  // Depth fog: far parts sink toward the background colour.
  function fog(rgb, depth) {
    return mix(BG, rgb, 0.26 + 0.74 * ((depth + 1) / 2));
  }

  function geometry() {
    const track = height < 300 ? 44 : 56;
    const area = height - track;
    const radius = Math.max(24, Math.min(area * 0.3, width * 0.16));
    const rise = radius * RISE;
    const count = Math.ceil(width / rise) + 4;
    return {
      track: track,
      area: area,
      radius: radius,
      rise: rise,
      count: count,
      cy: area / 2 + 4,
      x0: width / 2 - ((count - 1) / 2) * rise
    };
  }

  // The helix axis runs left to right; y points up the screen, z toward the viewer.
  function point(g, x, phi) {
    const z = Math.cos(phi);
    const scale = 1 + 0.1 * z;
    return { x: x, y: g.cy - g.radius * Math.sin(phi) * scale, z: z, scale: scale };
  }

  function segment(x1, y1, x2, y2) {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  function polyline(points, shift) {
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y + shift);
    for (let k = 1; k < points.length; k += 1) ctx.lineTo(points[k].x, points[k].y + shift);
    ctx.stroke();
  }

  // One backbone step between two neighbouring nucleotides, drawn as a single
  // path. Its ends sit under the nucleotide spheres, so no joint shows.
  function tube(item) {
    ctx.lineCap = "butt";
    ctx.lineJoin = "round";
    ctx.strokeStyle = rgba(fog(mix(item.rgb, BLACK, 0.55), item.z));
    ctx.lineWidth = item.w + 2;
    polyline(item.points, 0);
    ctx.strokeStyle = rgba(fog(item.rgb, item.z));
    ctx.lineWidth = item.w;
    polyline(item.points, 0);
    ctx.strokeStyle = rgba(fog(mix(item.rgb, WHITE, 0.55), item.z), 0.5);
    ctx.lineWidth = item.w * 0.3;
    polyline(item.points, -item.w * 0.2);
  }

  function rod(item) {
    const rgb = item.glow > 0.01 ? mix(item.rgb, WHITE, 0.45 * item.glow) : item.rgb;
    ctx.lineCap = "round";
    ctx.strokeStyle = rgba(fog(mix(rgb, BLACK, 0.55), item.z));
    ctx.lineWidth = item.w + 1.5;
    segment(item.x1, item.y1, item.x2, item.y2);
    ctx.strokeStyle = rgba(fog(rgb, item.z));
    ctx.lineWidth = item.w;
    segment(item.x1, item.y1, item.x2, item.y2);
    ctx.strokeStyle = rgba(fog(mix(rgb, WHITE, 0.5), item.z), 0.45);
    ctx.lineWidth = Math.max(1, item.w * 0.3);
    segment(item.x1, item.y1 - item.w * 0.18, item.x2, item.y2 - item.w * 0.18);
  }

  function sphere(item) {
    const r = item.r;
    const light = ctx.createRadialGradient(item.x - r * 0.35, item.y - r * 0.4, r * 0.1, item.x, item.y, r);
    light.addColorStop(0, rgba(fog(mix(item.rgb, WHITE, 0.6), item.z)));
    light.addColorStop(0.6, rgba(fog(item.rgb, item.z)));
    light.addColorStop(1, rgba(fog(mix(item.rgb, BLACK, 0.35), item.z)));
    ctx.fillStyle = light;
    ctx.beginPath();
    ctx.arc(item.x, item.y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  function draw(seconds) {
    if (!width || !height) return;
    const g = geometry();
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    ctx.fillStyle = rgba(BG);
    ctx.fillRect(0, 0, width, height);
    const light = ctx.createRadialGradient(width / 2, g.cy, 0, width / 2, g.cy, Math.max(width, height) * 0.6);
    light.addColorStop(0, "rgba(46,110,230,0.2)");
    light.addColorStop(1, "rgba(46,110,230,0)");
    ctx.fillStyle = light;
    ctx.fillRect(0, 0, width, g.area);

    // Reading highlight: a soft band that sweeps along the helix, then rests.
    const progress = (seconds % (SCAN_SECONDS + SCAN_REST)) / SCAN_SECONDS;
    const scanX = progress <= 1 ? -0.1 * width + progress * 1.2 * width : null;
    const scanAt = function (x) {
      if (scanX === null) return 0;
      const d = (x - scanX) / (g.rise * 1.4);
      return Math.exp(-d * d);
    };
    if (scanX !== null) {
      const reach = g.rise * 2.2;
      const band = ctx.createLinearGradient(scanX - reach, 0, scanX + reach, 0);
      band.addColorStop(0, "rgba(120,170,255,0)");
      band.addColorStop(0.5, "rgba(120,170,255,0.08)");
      band.addColorStop(1, "rgba(120,170,255,0)");
      ctx.fillStyle = band;
      ctx.fillRect(scanX - reach, 0, reach * 2, g.area);
    }

    const items = [];
    const tubeWidth = g.radius * 0.15;
    const rodWidth = Math.max(2, g.radius * 0.085);
    const ballRadius = g.radius * 0.12;
    for (let i = 0; i < g.count; i += 1) {
      const x = g.x0 + i * g.rise;
      const phi = i * TWIST + angle;
      const base = SEQUENCE[i % SEQUENCE.length];
      const glow = scanAt(x);
      const a = point(g, x, phi);
      const b = point(g, x, phi + GROOVE);

      // Base pair: two halves meeting near the middle, with a small gap for the hydrogen bonds.
      const ma = { x: a.x + (b.x - a.x) * 0.47, y: a.y + (b.y - a.y) * 0.47, z: a.z + (b.z - a.z) * 0.47 };
      const mb = { x: a.x + (b.x - a.x) * 0.53, y: a.y + (b.y - a.y) * 0.53, z: a.z + (b.z - a.z) * 0.53 };
      items.push({ kind: rod, x1: a.x, y1: a.y, x2: ma.x, y2: ma.y, z: (a.z + ma.z) / 2, w: rodWidth * (a.scale + 1) / 2, rgb: BASE_RGB[base], glow: glow });
      items.push({ kind: rod, x1: b.x, y1: b.y, x2: mb.x, y2: mb.y, z: (b.z + mb.z) / 2, w: rodWidth * (b.scale + 1) / 2, rgb: BASE_RGB[PARTNER[base]], glow: glow });

      // Backbone: one sphere per nucleotide, joined by tube steps. A sphere
      // sorts just in front of both steps that meet it, so it covers their ends.
      for (let strand = 0; strand < 2; strand += 1) {
        const offset = strand === 0 ? 0 : GROOVE;
        const at = strand === 0 ? a : b;
        const near = Math.max(Math.cos(phi + offset - TWIST / 2), Math.cos(phi + offset + TWIST / 2));
        items.push({ kind: sphere, x: at.x, y: at.y, z: Math.max(at.z, near) + 0.01, r: ballRadius * at.scale, rgb: STRAND_RGB[strand] });
        if (i < g.count - 1) {
          const points = [];
          for (let step = 0; step <= STEPS; step += 1) {
            const t = step / STEPS;
            points.push(point(g, x + t * g.rise, phi + offset + t * TWIST));
          }
          items.push({
            kind: tube, points: points,
            z: Math.cos(phi + offset + TWIST / 2), w: tubeWidth * points[STEPS / 2].scale, rgb: STRAND_RGB[strand]
          });
        }
      }
    }
    items.sort(function (p, q) { return p.z - q.z; });
    for (let k = 0; k < items.length; k += 1) items[k].kind(items[k]);

    // Sequence track: strand 1 above, its complement below, aligned to each base pair.
    const top = g.area;
    ctx.fillStyle = "rgba(255,255,255,0.035)";
    ctx.fillRect(0, top, width, height - top);
    ctx.fillStyle = "rgba(255,255,255,0.08)";
    ctx.fillRect(0, top, width, 1);
    const size = g.rise >= 24 ? 12 : 10;
    const rowA = top + (height - top) * 0.36;
    const rowB = top + (height - top) * 0.7;
    ctx.font = "600 " + size + "px ui-monospace, 'Cascadia Mono', 'SF Mono', Consolas, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let i = 0; i < g.count; i += 1) {
      const x = g.x0 + i * g.rise;
      if (x < -12 || x > width + 12) continue;
      const base = SEQUENCE[i % SEQUENCE.length];
      const pair = PARTNER[base];
      const glow = scanAt(x);
      ctx.fillStyle = rgba(mix(BASE_RGB[base], WHITE, 0.35 * glow), 0.55 + 0.45 * glow);
      ctx.fillText(base, x, rowA);
      ctx.fillStyle = rgba(mix(BASE_RGB[pair], WHITE, 0.35 * glow), 0.55 + 0.45 * glow);
      ctx.fillText(pair, x, rowB);
    }

    // Both ends fade into the panel so the helix reads as part of a longer molecule.
    const fade = Math.min(96, width * 0.14);
    const left = ctx.createLinearGradient(0, 0, fade, 0);
    left.addColorStop(0, rgba(BG));
    left.addColorStop(0.32, rgba(BG));
    left.addColorStop(1, rgba(BG, 0));
    ctx.fillStyle = left;
    ctx.fillRect(0, 0, fade, height);
    const right = ctx.createLinearGradient(width - fade, 0, width, 0);
    right.addColorStop(0, rgba(BG, 0));
    right.addColorStop(0.68, rgba(BG));
    right.addColorStop(1, rgba(BG));
    ctx.fillStyle = right;
    ctx.fillRect(width - fade, 0, fade, height);

    ctx.font = "600 11px system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "rgba(196,212,240,0.75)";
    ctx.textAlign = "left";
    ctx.fillText("5\u2032", 14, rowA);
    ctx.fillText("3\u2032", 14, rowB);
    ctx.textAlign = "right";
    ctx.fillText("3\u2032", width - 14, rowA);
    ctx.fillText("5\u2032", width - 14, rowB);
  }

  function running() {
    return inView && !userPaused && !document.hidden;
  }

  function tick(now) {
    frame = 0;
    if (!running()) { last = 0; return; }
    const step = last ? Math.min(0.05, (now - last) / 1000) : 0;
    last = now;
    clock += step;
    angle += step * SPIN;
    draw(clock);
    frame = window.requestAnimationFrame(tick);
  }

  function start() {
    if (!frame && running()) {
      last = 0;
      frame = window.requestAnimationFrame(tick);
    }
  }

  function stop() {
    if (frame) {
      window.cancelAnimationFrame(frame);
      frame = 0;
    }
  }

  function resize() {
    const box = canvas.getBoundingClientRect();
    width = Math.max(1, box.width);
    height = Math.max(1, box.height);
    ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    draw(clock);
  }

  function setPaused(paused) {
    userPaused = paused;
    if (toggle) {
      toggle.dataset.state = paused ? "paused" : "playing";
      toggle.setAttribute("aria-label", paused ? "Play animation" : "Pause animation");
      const label = toggle.querySelector("span");
      if (label) label.textContent = paused ? "Play" : "Pause";
    }
    if (paused) stop(); else start();
  }

  if (typeof window.ResizeObserver === "function") {
    new window.ResizeObserver(resize).observe(canvas);
  } else {
    window.addEventListener("resize", resize);
  }
  if (typeof window.IntersectionObserver === "function") {
    new window.IntersectionObserver(function (entries) {
      inView = entries[entries.length - 1].isIntersecting;
      if (inView) start(); else stop();
    }).observe(canvas);
  }
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) stop(); else start();
  });

  if (toggle) {
    toggle.hidden = false;
    toggle.addEventListener("click", function () { setPaused(!userPaused); });
  }
  if (reduceQuery && typeof reduceQuery.addEventListener === "function") {
    reduceQuery.addEventListener("change", function (event) { if (event.matches) setPaused(true); });
  }

  resize();
  setPaused(Boolean(reduceQuery && reduceQuery.matches));
})();

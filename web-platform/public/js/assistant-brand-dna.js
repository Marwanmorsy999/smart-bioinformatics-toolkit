/* The Assistant sidebar logo: a 3D B-DNA double helix that turns slowly
   around its own vertical axis. Decorative only; it reads no data.
   Canvas 2D with perspective, depth sorting, shaded spheres and
   cylinders, and a light from the upper left. No dependencies.
   It pauses while the tab is hidden or the logo is off-screen, and
   shows a still frame when the visitor prefers reduced motion. If the
   script or canvas is unavailable, the flat SVG mark stays in place. */
(function () {
  "use strict";

  const canvas = document.getElementById("ra-brand-dna");
  if (!canvas || typeof canvas.getContext !== "function") return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const brand = canvas.closest(".ra-side-brand");
  const reduceQuery = typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

  const PAIRS = 15;                    // base pairs drawn top to bottom
  const TWIST = (Math.PI * 2) / 10.5;  // B-DNA: 10.5 base pairs per turn
  const GROOVE = 2.5;                  // angle between the backbones: minor and major grooves
  const SPIN = 0.5;                    // radians per second: one turn in about 12.5 s
  const STEPS = 5;                     // backbone pieces between neighbouring base pairs
  const BG = [255, 255, 255];          // the sidebar surface, for depth fog
  const WHITE = [255, 255, 255];
  const INK = [8, 26, 66];
  const STRAND = [[28, 104, 226], [52, 132, 240]];
  const BASES = [[96, 165, 250], [147, 197, 253], [37, 99, 235], [103, 190, 247]];
  const SEQUENCE = "GTGCCAGCAGCCGCG";
  const BASE_INDEX = { A: 0, T: 1, G: 2, C: 3 };
  const PARTNER = { A: "T", T: "A", G: "C", C: "G" };

  let width = 0;
  let height = 0;
  let ratio = 1;
  let angle = 0.6;
  let last = 0;
  let frame = 0;
  let inView = true;

  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  const rgba = (c, a = 1) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a})`;
  // Far parts fade toward the surface colour, near parts keep full colour.
  const fog = (c, z) => mix(BG, c, 0.42 + 0.58 * ((z + 1) / 2));

  function layout() {
    const radius = Math.min(width * 0.27, height * 0.2);
    const top = height * 0.07;
    const rise = (height - top * 2) / (PAIRS - 1);
    return { radius, top, rise, cx: width / 2, depth: radius * 5 };
  }

  // The helix axis is vertical. z points toward the viewer.
  function project(g, y, phi) {
    const x = Math.sin(phi);
    const z = Math.cos(phi);
    const scale = g.depth / (g.depth - z * g.radius);
    return { x: g.cx + x * g.radius * scale, y: g.top + y * g.rise, z, scale };
  }

  function stroke(points, width, color, dx = 0, dy = 0) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(points[0].x + dx, points[0].y + dy);
    for (let k = 1; k < points.length; k += 1) ctx.lineTo(points[k].x + dx, points[k].y + dy);
    ctx.stroke();
  }

  // A cylinder: a dark rim, the body, then a soft highlight toward the light.
  function cylinder(item) {
    const w = item.w;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    stroke(item.points, w + 1.2, rgba(fog(mix(item.rgb, INK, 0.45), item.z)));
    stroke(item.points, w, rgba(fog(item.rgb, item.z)));
    stroke(item.points, w * 0.32, rgba(fog(mix(item.rgb, WHITE, 0.7), item.z), 0.75), -w * 0.18, -w * 0.18);
  }

  // A sphere lit from the upper left, with a small specular reflection.
  function sphere(item) {
    const r = item.r;
    const body = ctx.createRadialGradient(item.x - r * 0.38, item.y - r * 0.42, r * 0.08, item.x, item.y, r);
    body.addColorStop(0, rgba(fog(mix(item.rgb, WHITE, 0.75), item.z)));
    body.addColorStop(0.45, rgba(fog(item.rgb, item.z)));
    body.addColorStop(1, rgba(fog(mix(item.rgb, INK, 0.5), item.z)));
    ctx.fillStyle = body;
    ctx.beginPath();
    ctx.arc(item.x, item.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = `rgba(255,255,255,${(0.5 + 0.4 * ((item.z + 1) / 2)).toFixed(2)})`;
    ctx.beginPath();
    ctx.arc(item.x - r * 0.36, item.y - r * 0.4, r * 0.22, 0, Math.PI * 2);
    ctx.fill();
  }

  function draw() {
    if (!width || !height) return;
    const g = layout();
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const items = [];
    const tube = Math.max(2.2, g.radius * 0.24);
    for (let strand = 0; strand < 2; strand += 1) {
      const offset = strand === 0 ? 0 : GROOVE;
      for (let i = 0; i < PAIRS - 1; i += 1) {
        const points = [];
        let zSum = 0;
        for (let s = 0; s <= STEPS; s += 1) {
          const t = i + s / STEPS;
          const p = project(g, t, t * TWIST + angle + offset);
          points.push(p);
          zSum += p.z;
        }
        const z = zSum / points.length;
        items.push({ kind: "cylinder", z: z - 0.01, points, w: tube * (0.85 + 0.15 * (z + 1) / 2) * points[2].scale, rgb: STRAND[strand] });
      }
    }
    for (let i = 0; i < PAIRS; i += 1) {
      const phi = i * TWIST + angle;
      const a = project(g, i, phi);
      const b = project(g, i, phi + GROOVE);
      const letter = SEQUENCE[i % SEQUENCE.length];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const rodW = Math.max(1.6, g.radius * 0.17);
      // Each base reaches from its backbone to the middle, so the two
      // halves of a pair can be shaded separately by depth.
      items.push({ kind: "cylinder", z: a.z * 0.6 - 0.05, points: [a, mid], w: rodW * a.scale, rgb: BASES[BASE_INDEX[letter]] });
      items.push({ kind: "cylinder", z: b.z * 0.6 - 0.05, points: [b, mid], w: rodW * b.scale, rgb: BASES[BASE_INDEX[PARTNER[letter]]] });
      const r = Math.max(2.4, g.radius * 0.3);
      items.push({ kind: "sphere", z: a.z + 0.02, x: a.x, y: a.y, r: r * a.scale, rgb: STRAND[0] });
      items.push({ kind: "sphere", z: b.z + 0.02, x: b.x, y: b.y, r: r * b.scale, rgb: STRAND[1] });
    }
    items.sort((p, q) => p.z - q.z);
    for (const item of items) (item.kind === "sphere" ? sphere : cylinder)(item);
  }

  function animating() {
    return !(reduceQuery && reduceQuery.matches) && inView && !document.hidden;
  }

  function tick(now) {
    frame = 0;
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
    last = now;
    angle = (angle + dt * SPIN) % (Math.PI * 2);
    draw();
    if (animating()) frame = requestAnimationFrame(tick);
  }

  function update() {
    if (animating()) {
      if (!frame) { last = 0; frame = requestAnimationFrame(tick); }
    } else {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      draw();
    }
  }

  function resize() {
    const rect = canvas.getBoundingClientRect();
    width = rect.width;
    height = rect.height;
    ratio = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    draw();
  }

  if (brand) brand.classList.add("has-dna3d");
  resize();
  if (typeof ResizeObserver === "function") new ResizeObserver(resize).observe(canvas);
  if (typeof IntersectionObserver === "function") {
    new IntersectionObserver((entries) => {
      inView = entries[entries.length - 1].isIntersecting;
      update();
    }).observe(canvas);
  }
  document.addEventListener("visibilitychange", update);
  if (reduceQuery) {
    if (typeof reduceQuery.addEventListener === "function") reduceQuery.addEventListener("change", update);
    else if (typeof reduceQuery.addListener === "function") reduceQuery.addListener(update);
  }
  update();
}());

// Minimalist dark architectural backdrop for setup. Subtle monochrome ridge
// contours shift calmly with step height while keeping surfaces dark and legible.
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const css = (c, a = 1) => `rgba(${c.map(Math.round)},${a})`;

// Deep charcoal palette that stays calm and dark across every setup step.
const palette = [
  ["#0d0d10", "#111115", "#16161c", "#0c0c0f"],
  ["#0e0e12", "#131319", "#191922", "#0d0d11"],
  ["#101015", "#14151c", "#1b1c26", "#0f0f13"],
].map((row) => row.map(hex));

const rows = [
  [330, 110, 0.009, 3],
  [386, 102, 0.0105, 41],
  [448, 92, 0.0095, 87],
  [514, 80, 0.0085, 133],
].map(([y, tall, rate, seed]) => ({
  y,
  tall,
  heights: Array.from({ length: 241 }, (_, i) => ridge(i * 3 * rate, seed)),
}));

class Sky {
  constructor(canvas) {
    this.canvas = canvas;
    this.height = this.target = 0;
    this.still = matchMedia("(prefers-reduced-motion: reduce)");
    this.last = 0;
    document.addEventListener("visibilitychange", () => this.run());
  }
  climb(to) {
    this.from = this.height;
    this.target = to;
    this.began = performance.now();
    this.run();
  }
  run() {
    if (this.frame || document.hidden) return;
    const step = (time) => {
      this.frame = null;
      if (document.hidden) return;
      if (time - this.last > 30) {
        this.last = time;
        const t = this.still.matches
          ? 1
          : Math.min(1, (time - (this.began ?? 0)) / 700);
        const ease = 1 - (1 - t) ** 3;
        this.height =
          (this.from ?? 0) + (this.target - (this.from ?? 0)) * ease;
        this.draw();
        if (this.still.matches || t >= 1) return;
      }
      this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }
  draw() {
    const { canvas, height: up } = this;
    const ratio = Math.min(2, devicePixelRatio) || 1;
    const width = Math.round(720 * ratio);
    if (canvas.width !== width) {
      canvas.width = width;
      canvas.height = Math.round(596 * ratio);
    }
    const c = canvas.getContext("2d");
    const half = up < 0.5 ? 0 : 1;
    const t = (up - half * 0.5) / 0.5;
    const [top, middle, horizon, ink] = palette[half].map((color, i) =>
      mix(color, palette[half + 1][i], t),
    );
    c.setTransform(ratio, 0, 0, ratio, 0, 0);

    // Flat calm near-black charcoal base.
    let g = c.createLinearGradient(0, 0, 0, 596);
    g.addColorStop(0, css(top));
    g.addColorStop(0.55, css(middle));
    g.addColorStop(1, css(ink));
    c.fillStyle = g;
    c.fillRect(0, 0, 720, 600);

    // Whisper-soft restrained accent ambient light in upper corner.
    g = c.createRadialGradient(560, 120 - up * 30, 0, 560, 120 - up * 30, 420);
    g.addColorStop(0, "rgba(59, 91, 219, 0.08)");
    g.addColorStop(1, "rgba(59, 91, 219, 0)");
    c.fillStyle = g;
    c.fillRect(0, 0, 720, 600);

    // Subtle monochrome contour layers.
    for (const [depth, row] of rows.entries()) {
      const y = row.y + up * 18 * (depth + 1);
      const color = mix(horizon, ink, [0.3, 0.52, 0.74, 0.92][depth]);
      c.beginPath();
      c.moveTo(0, 600);
      for (let i = 0; i <= 240; i++)
        c.lineTo(i * 3, y - (row.heights[i] - 0.44) * row.tall * 1.1);
      c.lineTo(720, 600);
      c.closePath();
      c.fillStyle = css(color, 0.85);
      c.fill();
      c.strokeStyle = `rgba(255, 255, 255, ${(0.055 - depth * 0.01).toFixed(3)})`;
      c.lineWidth = 1;
      c.stroke();
    }
  }
}

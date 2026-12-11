import "@fontsource-variable/space-grotesk";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./sunum.css";

const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector(s) as T;
const $$ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => [...r.querySelectorAll(s)] as T[];
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

// ------------------------------------------------------------ gezinme
const deck = $("#deck");
const sections = $$<HTMLElement>("#deck > section");
const dots = $("#dots");
const counter = $("#counter");
let cur = 0;
sections.forEach((s, i) => {
  const b = document.createElement("button");
  b.setAttribute("aria-label", `Bölüm ${i + 1}`);
  b.onclick = () => go(i);
  dots.appendChild(b);
  s.dataset.i = String(i);
});
function go(i: number) {
  i = Math.max(0, Math.min(sections.length - 1, i));
  sections[i].scrollIntoView({ behavior: reduce ? "auto" : "smooth" });
}
function setCur(i: number) {
  cur = i;
  counter.textContent = `${String(i + 1).padStart(2, "0")} / ${String(sections.length).padStart(2, "0")}`;
  $$("button", dots).forEach((b, j) => b.classList.toggle("on", j === i));
  history.replaceState(null, "", "#" + sections[i].id);
}
const io = new IntersectionObserver(
  (es) => es.forEach((e) => {
    if (!e.isIntersecting) return;
    const s = e.target as HTMLElement;
    s.classList.add("in");
    setCur(+s.dataset.i!);
    if (s.id === "soru") countUp(s);
  }),
  { threshold: 0.55 },
);
sections.forEach((s) => io.observe(s));
addEventListener("keydown", (e) => {
  if ((e.target as HTMLElement).tagName === "INPUT") return;
  if (["ArrowRight", "ArrowDown", "PageDown", " "].includes(e.key)) { e.preventDefault(); go(cur + 1); }
  if (["ArrowLeft", "ArrowUp", "PageUp"].includes(e.key)) { e.preventDefault(); go(cur - 1); }
  if (e.key === "Home") go(0);
  if (e.key === "End") go(sections.length - 1);
});
$$<HTMLAnchorElement>('a[href^="#"]').forEach((a) => a.addEventListener("click", (e) => {
  const t = document.querySelector(a.getAttribute("href")!);
  if (t) { e.preventDefault(); go(sections.indexOf(t as HTMLElement)); }
}));
if (location.hash) {
  const t = document.querySelector(location.hash) as HTMLElement | null;
  if (t) requestAnimationFrame(() => t.scrollIntoView());
}
void deck;

// ------------------------------------------------------------ demo düğmeleri
$$("[data-demo]").forEach((b) => b.addEventListener("click", async () => {
  try { await fetch("/api/demo", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); } catch { /* sunucu yoksa da geç */ }
  location.href = "/";
}));

// ------------------------------------------------------------ sayı sayacı
function countUp(root: HTMLElement) {
  $$<HTMLElement>("[data-count]", root).forEach((el) => {
    if (el.dataset.done) return;
    el.dataset.done = "1";
    const to = parseFloat(el.dataset.count!);
    if (reduce || to === 0) { el.textContent = to.toFixed(1).replace(/\.0$/, to === 0 ? "" : ".0"); return; }
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 1100);
      el.textContent = (to * (1 - Math.pow(1 - k, 3))).toFixed(1);
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

// ------------------------------------------------------------ canlı ayrıştırıcı
const sent = $<HTMLInputElement>("#sent");
const out = $("#sentOut");
const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
let timer = 0;
async function analyze() {
  const text = sent.value.trim();
  if (!text) return;
  try {
    const r = await (await fetch(`/api/analyze?text=${encodeURIComponent(text)}`)).json();
    if (!r.ok) { out.innerHTML = `<p class="bad">✗ Gramer hatası: ${esc(r.error)}</p>`; return; }
    const rows = r.dialects.map((d: any) => `<tr><td>${d.dialect.toLocaleUpperCase("tr")}</td><td><code>${esc(d.text)}</code></td><td>${d.frame_bytes} B</td></tr>`).join("");
    out.innerHTML = `
      <p class="tr">${esc(r.tr)}</p>
      <p class="${r.safety ? "bad" : "ok"}">${r.safety ? "✗ Emniyet: " + esc(r.safety) : "✓ Gramer · ✓ Emniyet"}</p>
      <table><thead><tr><th>Lehçe</th><th>Telsize giden</th><th>Çerçeve</th></tr></thead>
      <tbody>${rows}<tr class="json"><td>JSON</td><td>—</td><td>${r.json_bytes} B</td></tr></tbody></table>`;
  } catch {
    out.innerHTML = `<p class="dim">Canlı ayrıştırıcı için YKİ sunucusu çalışmalı (scripts/dev.sh).</p>`;
  }
}
sent.addEventListener("input", () => { clearTimeout(timer); timer = window.setTimeout(analyze, 220); });
$$<HTMLButtonElement>("[data-ex]").forEach((b) => b.addEventListener("click", () => { sent.value = b.dataset.ex!; analyze(); }));
analyze();

// ------------------------------------------------------------ lehçe kaydırıcısı (çekirdekteki kanal formülleri)
const jam = $<HTMLInputElement>("#jam");
function jamUpdate() {
  const j = +jam.value / 100;
  const snr = 20 - 30 * j;
  const rate = Math.max(100, 2400 * Math.pow(1 - j, 1.5));
  $("#jamV").textContent = `%${jam.value}`;
  $("#snrV").textContent = `${snr.toFixed(0)} dB`;
  $("#rateV").textContent = `${Math.round(rate)} bps`;
  const d = snr >= 10 ? "tam" : snr >= 0 ? "taktik" : "acil";
  $$<HTMLElement>(".dia").forEach((el) => el.classList.toggle("on", el.dataset.d === d));
  jam.style.setProperty("--p", `${(+jam.value / 95) * 100}%`);
}
jam.addEventListener("input", jamUpdate);
jamUpdate();

// ------------------------------------------------------------ yardım çağrısı sohbeti (fikir bölümü)
const chat = $("[data-chat]");
if (chat && !reduce) {
  const lines = $$("code", chat);
  let k = 0;
  setInterval(() => {
    if (!$("#fikir").classList.contains("in")) return;
    lines.forEach((l, i) => l.classList.toggle("lit", i === k));
    k = (k + 1) % (lines.length + 1);
  }, 900);
}

// ------------------------------------------------------------ yıldız alanı (arka plan)
const sky = $<HTMLCanvasElement>("#sky");
const sx = sky.getContext("2d")!;
let stars: { x: number; y: number; r: number; a: number; s: number }[] = [];
function sizeSky() {
  const dpr = Math.min(2, devicePixelRatio);
  sky.width = innerWidth * dpr; sky.height = innerHeight * dpr;
  sx.setTransform(dpr, 0, 0, dpr, 0, 0);
  stars = Array.from({ length: Math.round((innerWidth * innerHeight) / 5200) }, () => ({
    x: Math.random() * innerWidth, y: Math.random() * innerHeight, r: Math.random() * 1.1 + 0.2, a: Math.random() * 0.6 + 0.15, s: Math.random() * 0.02 + 0.004,
  }));
}
function drawSky(t: number) {
  sx.clearRect(0, 0, innerWidth, innerHeight);
  for (const s of stars) {
    sx.globalAlpha = s.a * (0.65 + 0.35 * Math.sin(t * s.s * 0.06 + s.x));
    sx.fillStyle = "#cfe3ea";
    sx.beginPath(); sx.arc(s.x, s.y, s.r, 0, 6.283); sx.fill();
  }
  if (!reduce) requestAnimationFrame(drawSky);
}
sizeSky(); requestAnimationFrame(drawSky);

// ------------------------------------------------------------ sürü ağı amblemi (hero)
const em = $<HTMLCanvasElement>("#emblem");
const ex = em.getContext("2d")!;
type P = { x: number; y: number; vx: number; vy: number; hub: boolean };
let nodes: P[] = [];
let W = 0, H = 0;
const mouse = { x: -1e4, y: -1e4 };
function sizeEm() {
  const dpr = Math.min(2, devicePixelRatio);
  const r = em.getBoundingClientRect();
  W = r.width; H = r.height;
  em.width = W * dpr; em.height = H * dpr;
  ex.setTransform(dpr, 0, 0, dpr, 0, 0);
  const n = Math.round(Math.min(110, (W * H) / 9000));
  nodes = Array.from({ length: n }, (_, i) => ({
    x: Math.random() * W, y: Math.random() * H, vx: (Math.random() - 0.5) * 0.35, vy: (Math.random() - 0.5) * 0.35, hub: i < 5,
  }));
}
em.addEventListener("pointermove", (e) => { const r = em.getBoundingClientRect(); mouse.x = e.clientX - r.left; mouse.y = e.clientY - r.top; });
em.addEventListener("pointerleave", () => { mouse.x = mouse.y = -1e4; });
const grad = (x0: number, x1: number) => {
  const g = ex.createLinearGradient(x0, 0, x1, 0);
  g.addColorStop(0, "#9ac431"); g.addColorStop(0.5, "#4fc0c8"); g.addColorStop(1, "#1884c8");
  return g;
};
let pulse = 0;
function drawEm() {
  ex.clearRect(0, 0, W, H);
  const R = 120;
  for (const p of nodes) {
    if (!reduce) { p.x += p.vx; p.y += p.vy; }
    if (p.x < 0 || p.x > W) p.vx *= -1;
    if (p.y < 0 || p.y > H) p.vy *= -1;
    const dx = p.x - mouse.x, dy = p.y - mouse.y, d = Math.hypot(dx, dy);
    if (d < 140) { p.x += (dx / d) * 0.8; p.y += (dy / d) * 0.8; }
  }
  const g = grad(0, W);
  ex.strokeStyle = g;
  for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
    const a = nodes[i], b = nodes[j];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    if (d < R) { ex.globalAlpha = (1 - d / R) * (a.hub || b.hub ? 0.55 : 0.28); ex.lineWidth = a.hub || b.hub ? 1.1 : 0.7; ex.beginPath(); ex.moveTo(a.x, a.y); ex.lineTo(b.x, b.y); ex.stroke(); }
  }
  pulse = (pulse + 0.012) % 1;
  for (const p of nodes) {
    ex.globalAlpha = p.hub ? 1 : 0.75;
    ex.fillStyle = p.hub ? g : "#cfe3ea";
    ex.beginPath(); ex.arc(p.x, p.y, p.hub ? 3.2 : 1.4, 0, 6.283); ex.fill();
    if (p.hub) {
      ex.globalAlpha = (1 - pulse) * 0.6; ex.lineWidth = 1; ex.strokeStyle = "#4fc0c8";
      ex.beginPath(); ex.arc(p.x, p.y, 4 + pulse * 34, 0, 6.283); ex.stroke(); ex.strokeStyle = g;
    }
  }
  ex.globalAlpha = 1;
  if (!reduce) requestAnimationFrame(drawEm);
}
addEventListener("resize", () => { sizeSky(); sizeEm(); });
sizeEm(); requestAnimationFrame(drawEm);

import "./sunum.css";

const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector(s) as T;
const $$ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => [...r.querySelectorAll(s)] as T[];
const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const inView = (el: HTMLElement) => {
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.top < innerHeight;
};

// ------------------------------------------------------------------ 1. Açılış: Siyah mürekkep + beyaz/siyah kontrast
const ink = $<HTMLCanvasElement>("#ink");
const ix = ink.getContext("2d")!;
type Blot = { x: number; y: number; vx: number; vy: number; r: number; a: number };
let blots: Blot[] = [];
const SCALE = 0.28;
function sizeInk() {
  ink.width = Math.ceil(innerWidth * SCALE);
  ink.height = Math.ceil(innerHeight * SCALE);
  ix.fillStyle = "#fcfcfe";
  ix.fillRect(0, 0, ink.width, ink.height);
}
function drop(x: number, y: number, n: number, force = 1, strong = false) {
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2, s = Math.random() * 1.15 * force;
    blots.push({
      x: x * SCALE, y: y * SCALE,
      vx: Math.cos(a) * s, vy: Math.sin(a) * s,
      r: (strong ? 14 : 9) + Math.random() * (strong ? 18 : 13),
      a: (strong ? 0.16 : 0.08) + Math.random() * (strong ? 0.14 : 0.08),
    });
  }
  if (blots.length > 900) blots = blots.slice(-900);
}
let lastP: { x: number; y: number } | null = null;
$("#hero").addEventListener("pointermove", (e) => {
  if (lastP) {
    const d = Math.hypot(e.clientX - lastP.x, e.clientY - lastP.y);
    drop(e.clientX, e.clientY, Math.min(8, 2 + d / 10), 0.7, true);
  }
  lastP = { x: e.clientX, y: e.clientY };
});
$("#hero").addEventListener("pointerleave", () => (lastP = null));
$("#hero").addEventListener("click", (e) => drop(e.clientX, e.clientY, 55, 1.9, true));

const wisps = Array.from({ length: 3 }, (_, i) => ({ t: i * 2.1, k: 0.55 + i * 0.22 }));
function drawInk(time: number) {
  if (inView($("#hero"))) {
    const W = ink.width, H = ink.height;
    ix.globalAlpha = 0.022;
    ix.fillStyle = "#fcfcfe";
    ix.fillRect(0, 0, W, H);
    ix.globalAlpha = 1;
    for (const w of wisps) {
      const t = (time / 1000) * 0.2 * w.k + w.t;
      const x = (0.5 + 0.4 * Math.sin(t * 1.2) * Math.cos(t * 0.7)) * innerWidth;
      const y = (0.48 + 0.32 * Math.sin(t * 0.9 + 1)) * innerHeight;
      if (Math.random() < 0.45) drop(x, y, 1, 0.35, false);
    }
    for (const b of blots) {
      b.x += b.vx; b.y += b.vy; b.vx *= 0.985; b.vy *= 0.985; b.vy -= 0.004; b.r += 0.14; b.a *= 0.992;
      ix.fillStyle = `rgba(18, 17, 24, ${Math.min(0.95, b.a)})`;
      ix.beginPath(); ix.arc(b.x, b.y, b.r, 0, 6.283); ix.fill();
    }
    blots = blots.filter((b) => b.a > 0.006);
  }
  if (!reduce) requestAnimationFrame(drawInk);
}
sizeInk();
drop(innerWidth * 0.26, innerHeight * 0.38, 65, 1.2, true);
drop(innerWidth * 0.72, innerHeight * 0.56, 55, 1.1, true);
requestAnimationFrame(drawInk);

// ------------------------------------------------------------------ 2. Kapanış: Yağan kar
const snow = $<HTMLCanvasElement>("#snow");
const sx = snow.getContext("2d")!;
type Flake = { x: number; y: number; r: number; vy: number; vx: number; ph: number; a: number };
let flakes: Flake[] = [];
function sizeSnow() {
  const sec = $("#thanks");
  snow.width = sec.clientWidth || innerWidth;
  snow.height = sec.clientHeight || innerHeight;
  if (!flakes.length) {
    flakes = Array.from({ length: 150 }, () => {
      const layer = Math.random();
      return {
        x: Math.random() * snow.width, y: Math.random() * snow.height,
        r: 1.1 + layer * 3.1, vy: 0.45 + layer * 1.45,
        vx: (Math.random() - 0.5) * 0.45, ph: Math.random() * Math.PI * 2,
        a: 0.28 + layer * 0.62,
      };
    });
  }
}
function drawSnow(time: number) {
  if (inView($("#thanks"))) {
    const W = snow.width, H = snow.height;
    sx.clearRect(0, 0, W, H);
    for (const f of flakes) {
      f.y += f.vy;
      f.x += f.vx + Math.sin(time / 1400 + f.ph) * 0.35;
      if (f.y > H + 8) { f.y = -8; f.x = Math.random() * W; }
      if (f.x < -8) f.x = W + 8;
      if (f.x > W + 8) f.x = -8;
      sx.fillStyle = `rgba(246, 242, 255, ${f.a})`;
      sx.beginPath(); sx.arc(f.x, f.y, f.r, 0, Math.PI * 2); sx.fill();
    }
  }
  if (!reduce) requestAnimationFrame(drawSnow);
}
sizeSnow();
requestAnimationFrame(drawSnow);

// ------------------------------------------------------------------ 3. Scrollytelling sahne motoru
const stages = $$<HTMLElement>(".stage");

function stepScrollY(stage: HTMLElement, step: number, n: number): number {
  const scrollable = Math.max(1, stage.offsetHeight - innerHeight);
  const frac = n <= 1 ? 0 : (step + 0.35) / n;
  return stage.offsetTop + Math.min(scrollable, Math.round(scrollable * frac));
}

function jumpToStep(stage: HTMLElement, step: number) {
  const n = Number(stage.dataset.steps || 1);
  scrollTo({ top: stepScrollY(stage, clamp(step, 0, n - 1), n), behavior: reduce ? "auto" : "smooth" });
}

// Her sahne için alt adım noktalarını ve tıklama etkileşimlerini kur
stages.forEach((stage) => {
  const n = Number(stage.dataset.steps || 1);
  const dotsWrap = $(".step-dots", stage);
  if (dotsWrap) {
    dotsWrap.innerHTML = Array.from({ length: n }, (_, i) => `<button type="button" data-dot="${i}" aria-label="Adım ${i + 1}"></button>`).join("");
    $$<HTMLButtonElement>("button", dotsWrap).forEach((b, i) => b.addEventListener("click", () => jumpToStep(stage, i)));
  }
  $$<HTMLElement>(".rail-item[data-step]", stage).forEach((el) =>
    el.addEventListener("click", () => jumpToStep(stage, Number(el.dataset.step))),
  );
  $$<SVGElement>(".lg-node[data-lg]", stage).forEach((el) =>
    el.addEventListener("click", () => jumpToStep(stage, Number(el.dataset.lg))),
  );
  $$<SVGElement>(".callout[data-uav]", stage).forEach((el) =>
    el.addEventListener("click", () => jumpToStep(stage, Number(el.dataset.uav))),
  );
  $$<HTMLElement>(".loop-bar span[data-loop]", stage).forEach((el) =>
    el.addEventListener("click", () => jumpToStep(stage, Number(el.dataset.loop))),
  );
});

function applyStageStep(stage: HTMLElement, step: number) {
  if (stage.dataset.activeStep === String(step)) return;
  stage.dataset.activeStep = String(step);

  // 1. Tekil katmanlar (SVG sahneleri + veri panelleri)
  $$<Element>("[data-show]", stage).forEach((el) =>
    el.classList.toggle("on", Number((el as HTMLElement).dataset.show) === step),
  );
  // 2. Sağ ray + altyazı + LangGraph readout
  $$<HTMLElement>("[data-step]", stage).forEach((el) =>
    el.classList.toggle("on", Number(el.dataset.step) === step),
  );
  // 3. Kümülatif konuşma akışı düğümleri ve kabloları (02, 03)
  $$<Element>("[data-lit]", stage).forEach((el) =>
    el.classList.toggle("on", Number((el as HTMLElement).dataset.lit) <= step),
  );
  $$<Element>("[data-wire]", stage).forEach((el) =>
    el.classList.toggle("on", Number((el as HTMLElement).dataset.wire) <= step),
  );
  // 4. LangGraph düğüm grafiği (05)
  $$<Element>(".lg-node[data-lg]", stage).forEach((el) => {
    const id = Number((el as HTMLElement).dataset.lg);
    const isReject = step === 5;
    el.classList.toggle("on", id === step);
    el.classList.toggle("done", isReject ? id === 0 : id < step);
  });
  $$<Element>(".lg-edge[data-edge]", stage).forEach((el) => {
    const id = Number((el as HTMLElement).dataset.edge);
    const isReject = step === 5;
    el.classList.toggle("on", isReject ? id === 5 : id <= step && id < 5);
  });
  // 5. İHA donanım anatomisi + sürü dalgası (06)
  $$<Element>(".uav-part[data-uav]", stage).forEach((el) => {
    const id = Number((el as HTMLElement).dataset.uav);
    el.classList.toggle("on", step === 5 ? true : id === step);
  });
  $$<Element>(".callout[data-uav]", stage).forEach((el) => {
    const id = Number((el as HTMLElement).dataset.uav);
    el.classList.toggle("on", step === 5 ? false : id === step);
  });
  $$<Element>(".swarm-wave[data-uav]", stage).forEach((el) => {
    el.classList.toggle("on", step === 5);
  });
  $$<HTMLElement>(".loop-bar span[data-loop]", stage).forEach((el) => {
    el.classList.toggle("on", Number(el.dataset.loop) === step);
  });
  // 6. Alt noktalar
  $$<HTMLButtonElement>(".step-dots button", stage).forEach((b, i) => {
    b.classList.toggle("on", i === step);
    b.classList.toggle("done", i < step);
  });
}

// ------------------------------------------------------------------ 4. Bölüm navigasyonu + kaydırma + klavye sunucu kontrolü
const chapSecs = $$<HTMLElement>("[data-chap]");
const chapNames = [...new Set(chapSecs.map((s) => s.dataset.chap!))];
const chapNav = $("#chap");
chapNav.innerHTML = chapNames.map((c, i) => `<a href="#" data-i="${i}"><b>${c.slice(0, 2)}</b><span>${c.slice(3)}</span></a>`).join("");
const chapLinks = $$<HTMLAnchorElement>("a", chapNav);

function goChapter(i: number) {
  const s = chapSecs.find((x) => x.dataset.chap === chapNames[i] && x.id !== "hero") || chapSecs.find((x) => x.dataset.chap === chapNames[i]);
  if (s) scrollTo({ top: s.offsetTop, behavior: reduce ? "auto" : "smooth" });
}
chapLinks.forEach((a, i) => a.addEventListener("click", (e) => { e.preventDefault(); goChapter(i); }));

// Sunucu ok tuşları için tüm durak noktaları (Hero → her sahnenin her adımı → Kapanış)
function allStops(): number[] {
  const stops = [0];
  for (const st of stages) {
    const n = Number(st.dataset.steps || 1);
    for (let i = 0; i < n; i++) stops.push(stepScrollY(st, i, n));
  }
  stops.push($("#thanks").offsetTop);
  return stops;
}

const l1 = $(".hero .l1"), l2 = $(".hero .l2"), heroFoot = $(".hero-foot");
function onScroll() {
  const hp = clamp(scrollY / innerHeight);
  l1.style.transform = `translateX(${-hp * 16}vw)`;
  l2.style.transform = `translateX(${hp * 16}vw)`;
  l1.style.opacity = l2.style.opacity = String(1 - hp * 0.9);
  heroFoot.style.opacity = String(1 - hp * 2);

  for (const st of stages) {
    const r = st.getBoundingClientRect();
    const n = Number(st.dataset.steps || 1);
    const scrollable = Math.max(1, r.height - innerHeight);
    const p = clamp(-r.top / scrollable, 0, 0.9999);
    const step = Math.floor(p * n);
    applyStageStep(st, step);
  }

  let cur = 0;
  for (const s of chapSecs) {
    if (s.getBoundingClientRect().top <= innerHeight * 0.4) cur = chapNames.indexOf(s.dataset.chap!);
  }
  chapLinks.forEach((a, i) => a.classList.toggle("on", i === cur));
  document.body.classList.toggle("on-dark", $("#thanks").getBoundingClientRect().top < innerHeight * 0.35);
  $("#prog").style.width = `${clamp(scrollY / Math.max(1, document.documentElement.scrollHeight - innerHeight)) * 100}%`;
}

addEventListener("scroll", () => requestAnimationFrame(onScroll), { passive: true });
addEventListener("resize", () => { sizeInk(); sizeSnow(); onScroll(); });
onScroll();

const io = new IntersectionObserver((es) => es.forEach((e) => e.isIntersecting && e.target.classList.add("in")), { threshold: 0.2 });
$$(".reveal").forEach((r) => io.observe(r));

addEventListener("keydown", (e) => {
  if (/^[1-9]$/.test(e.key)) return goChapter(Number(e.key) - 1);
  if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "PageDown") {
    e.preventDefault();
    const stops = allStops();
    const next = stops.find((y) => y > scrollY + 30);
    if (next !== undefined) scrollTo({ top: next, behavior: reduce ? "auto" : "smooth" });
  } else if (e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "PageUp") {
    e.preventDefault();
    const stops = allStops();
    const prev = [...stops].reverse().find((y) => y < scrollY - 30);
    if (prev !== undefined) scrollTo({ top: prev, behavior: reduce ? "auto" : "smooth" });
  }
});

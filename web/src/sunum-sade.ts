import "@fontsource/uncut-sans/400.css";
import "@fontsource/uncut-sans/500.css";
import "@fontsource/ibm-plex-mono/400.css";
import "./sunum-sade.css";

const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector(s) as T;
const $$ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => [...r.querySelectorAll(s)] as T[];
const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const seg = (p: number, a: number, b: number) => clamp((p - a) / (b - a)); // p'nin [a,b] içindeki ilerlemesi
const ease = (t: number) => 1 - Math.pow(1 - t, 3);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const SVGNS = "http://www.w3.org/2000/svg";
const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);

/** Bir .track içindeki kaydırma ilerlemesi (0 → sahne yapıştı, 1 → sahne bırakıldı). */
function progress(track: HTMLElement) {
  const r = track.getBoundingClientRect();
  return clamp(-r.top / (r.height - innerHeight));
}

// ================================================================= açılış: mürekkep
const ink = $<HTMLCanvasElement>("#ink");
const ix = ink.getContext("2d")!;
type Blot = { x: number; y: number; vx: number; vy: number; r: number; a: number };
let blots: Blot[] = [];
const SCALE = 0.25; // düşük çözünürlük + CSS bulanıklığı = yumuşak duman
function sizeInk() {
  ink.width = Math.ceil(innerWidth * SCALE);
  ink.height = Math.ceil(innerHeight * SCALE);
  ix.fillStyle = "#e9e9e6";
  ix.fillRect(0, 0, ink.width, ink.height);
}
function drop(x: number, y: number, n: number, force = 1) {
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2, s = Math.random() * 0.9 * force;
    blots.push({ x: x * SCALE, y: y * SCALE, vx: Math.cos(a) * s, vy: Math.sin(a) * s, r: 6 + Math.random() * 10, a: 0.035 + Math.random() * 0.05 });
  }
  if (blots.length > 900) blots = blots.slice(-900);
}
let lastP: { x: number; y: number } | null = null;
$("#hero").addEventListener("pointermove", (e) => {
  if (lastP) {
    const d = Math.hypot(e.clientX - lastP.x, e.clientY - lastP.y);
    drop(e.clientX, e.clientY, Math.min(6, 1 + d / 14), 0.5);
  }
  lastP = { x: e.clientX, y: e.clientY };
});
$("#hero").addEventListener("pointerleave", () => (lastP = null));
$("#hero").addEventListener("click", (e) => drop(e.clientX, e.clientY, 60, 1.8));
// birkaç kendiliğinden dolaşan iz, sahne boş kalmasın
const wisps = Array.from({ length: 3 }, (_, i) => ({ t: i * 2.1, k: 0.6 + i * 0.25 }));
function drawInk(time: number) {
  const W = ink.width, H = ink.height;
  ix.globalAlpha = 0.035;
  ix.fillStyle = "#e9e9e6";
  ix.fillRect(0, 0, W, H);
  ix.globalAlpha = 1;
  for (const w of wisps) {
    const t = time / 1000 * 0.18 * w.k + w.t;
    const x = (0.5 + 0.42 * Math.sin(t * 1.3) * Math.cos(t * 0.7)) * innerWidth;
    const y = (0.5 + 0.38 * Math.sin(t * 0.9 + 1)) * innerHeight;
    if (Math.random() < 0.5) drop(x, y, 1, 0.25);
  }
  for (const b of blots) {
    b.x += b.vx; b.y += b.vy; b.vx *= 0.985; b.vy *= 0.985; b.vy -= 0.006; b.r += 0.12; b.a *= 0.99;
    ix.fillStyle = `rgba(28,28,40,${b.a})`;
    ix.beginPath(); ix.arc(b.x, b.y, b.r, 0, 6.283); ix.fill();
  }
  blots = blots.filter((b) => b.a > 0.004);
  if (!reduce) requestAnimationFrame(drawInk);
}
sizeInk();
drop(innerWidth * 0.3, innerHeight * 0.45, 80, 1.2);
drop(innerWidth * 0.72, innerHeight * 0.7, 60, 1);
requestAnimationFrame(drawInk);

// ================================================================= manifesto: kelime kelime
const words = $("[data-words]");
words.innerHTML = words.textContent!.trim().split(/\s+/).map((w) => `<span>${w}</span>`).join(" ");
const wordEls = $$("span", words);

// ================================================================= hikâye sahnesi
const svg = $<SVGSVGElement>("#scene");
const G = { x0: 50, y0: 40, c: 50, n: 10 };
const cellXY = (c: number, r: number) => [G.x0 + G.c * c + 25, G.y0 + G.c * r + 25] as const;
const C3 = cellXY(2, 2), H8 = cellXY(7, 7), GCS = [300, 612] as const;
function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, parent: Element = svg) {
  const e = document.createElementNS(SVGNS, tag);
  for (const k in attrs) e.setAttribute(k, String(attrs[k]));
  parent.appendChild(e);
  return e;
}
// ızgara
const cellsG = el("g", {});
const cells: SVGRectElement[] = [];
for (let r = 0; r < G.n; r++) for (let c = 0; c < G.n; c++) {
  cells.push(el("rect", { x: G.x0 + c * G.c, y: G.y0 + r * G.c, width: G.c, height: G.c, class: "cell" }, cellsG) as SVGRectElement);
}
for (let i = 0; i < G.n; i++) {
  el("text", { x: G.x0 + i * G.c + 25, y: G.y0 - 12, class: "lab" }).textContent = "ABCDEFGHIJ"[i];
  el("text", { x: G.x0 - 16, y: G.y0 + i * G.c + 29, class: "lab" }).textContent = String(i + 1);
}
el("rect", { x: G.x0, y: G.y0, width: G.c * G.n, height: G.c * G.n, class: "frame" });
const linkG = el("g", {});
const linkA = el("line", { class: "link" }, linkG), linkB = el("line", { class: "link" }, linkG), linkY = el("line", { class: "link y" }, linkG);
// YKİ
el("rect", { x: GCS[0] - 9, y: GCS[1] - 9, width: 18, height: 18, class: "gcs" });
el("text", { x: GCS[0] + 18, y: GCS[1] + 4, class: "lab l" }).textContent = "YKİ";
// tespitler
function det(xy: readonly [number, number], name: string) {
  const g = el("g", { class: "det", transform: `translate(${xy[0]},${xy[1]})` });
  el("circle", { r: 20, class: "pulse" }, g);
  el("circle", { r: 7, class: "core" }, g);
  const t = el("text", { y: 26, class: "lab d" }, g);
  t.textContent = name;
  return { g, t };
}
const dC3 = det(C3, "C3 · %62"), dH8 = det(H8, "H8 · %65");
// İHA'lar
const drones = Array.from({ length: 5 }, (_, k) => {
  const g = el("g", { class: "drone" });
  el("circle", { r: 12 }, g);
  el("text", { y: 4 }, g).textContent = String(k + 1);
  return g;
});
const clock = el("text", { x: G.x0, y: GCS[1] + 4, class: "lab clock" });

function scan(k: number, ph: number): [number, number] {
  const i = Math.floor(ph), f = ph - i;
  const row = 2 * k + (i % 2);
  const x = i % 2 === 0 ? 75 + 450 * f : 525 - 450 * f;
  return [x, G.y0 + 25 + row * G.c];
}
const PH0 = [0.05, 0.42, 0.8, 1.15, 1.6];
const STEPS = [0, 0.16, 0.32, 0.48, 0.64, 0.82, 1];
const capEls = $$(".cap");
const stepsBox = $("#steps");
capEls.forEach(() => stepsBox.appendChild(document.createElement("i")));
const bubbleBox = $("#bubbles");
const ask = $("#ask");
type B = { a: number; b: number; who: number | "gcs"; tr: string; code: string };
const BUBBLES: B[] = [
  { a: 0.03, b: 0.13, who: 4, tr: "J9 tarandı, temiz.", code: "U5>* CLEAR @J9" },
  { a: 0.17, b: 0.32, who: 1, tr: "C3’te olası kazazede (%62). Yardım lazım, kim müsait?", code: "U2>* HELP @C3 conf=62" },
  { a: 0.34, b: 0.48, who: 0, tr: "Ben gelebilirim, 210 m uzaktayım.", code: "U1>U2 BID @C3 dist=210" },
  { a: 0.36, b: 0.48, who: 2, tr: "Ben de gelebilirim, 250 m.", code: "U3>U2 BID @C3 dist=250" },
  { a: 0.49, b: 0.56, who: 1, tr: "İHA-1, C3’e git, birlikte doğrulayalım.", code: "U2>U1 GO @C3" },
  { a: 0.57, b: 0.64, who: 0, tr: "C3 doğrulandı, kazazede var.", code: "U1>* CONFIRM @C3" },
  { a: 0.62, b: 0.8, who: 3, tr: "H8’de olası kazazede; sürüde boş İHA yok. YKİ’ye iletiyorum.", code: "U4>Y ESCALATE @H8 conf=65" },
  { a: 0.84, b: 0.93, who: "gcs", tr: "İHA-3, H8’e git, doğrula.", code: "Y>U3 GO @H8" },
  { a: 0.94, b: 1.01, who: 2, tr: "H8 doğrulandı, kazazede var.", code: "U3>* CONFIRM @H8" },
];
const bubbleEls = BUBBLES.map((b) => {
  const d = document.createElement("div");
  d.className = "bub" + (b.who === "gcs" ? " gcs" : "");
  d.innerHTML = `<span>${esc(b.tr)}</span><code>${esc(b.code)}</code>`;
  bubbleBox.appendChild(d);
  return d;
});
const at = (p: number, xy: readonly [number, number]) => xy;

function renderStory(p: number) {
  const s = Math.min(capEls.length - 1, STEPS.findIndex((v, i) => p >= v && p < STEPS[i + 1]) === -1 ? capEls.length - 1 : STEPS.findIndex((v, i) => p >= v && p < STEPS[i + 1]));
  capEls.forEach((c, i) => c.classList.toggle("on", i === s));
  $$("i", stepsBox).forEach((d, i) => d.classList.toggle("on", i <= s));
  // "senaryo durdu" adımında zaman akmaz
  const frozen = p >= 0.64 && p < 0.82;
  const ts = p < 0.64 ? p : p < 0.82 ? 0.64 : p - 0.18;
  svg.classList.toggle("frozen", frozen);
  const tsec = 40 + ts * 520;
  clock.textContent = frozen ? "DURDU · karar bekleniyor" : `T+${String(Math.floor(tsec / 60)).padStart(2, "0")}:${String(Math.floor(tsec % 60)).padStart(2, "0")}`;

  // İHA konumları
  const pos: [number, number][] = [];
  for (let k = 0; k < 5; k++) {
    let ph = PH0[k] + ts * 3.2;
    if (k === 1) ph = PH0[k] + Math.min(ts, 0.12) * 3.2;
    if (k === 0 || k === 2) ph = PH0[k] + Math.min(ts, 0.32) * 3.2;
    let xy = scan(k, ph);
    if (k === 1) { const t = ease(seg(p, 0.12, 0.17)); xy = [lerp(xy[0], C3[0] + 34, t), lerp(xy[1], C3[1] - 20, t)]; }
    if (k === 0) { const t = ease(seg(p, 0.48, 0.56)); xy = [lerp(xy[0], C3[0] - 30, t), lerp(xy[1], C3[1] - 18, t)]; }
    if (k === 2) { const t = ease(seg(p, 0.85, 0.93)); xy = [lerp(xy[0], H8[0] - 28, t), lerp(xy[1], H8[1] - 22, t)]; }
    pos.push(xy);
    drones[k].setAttribute("transform", `translate(${xy[0]},${xy[1]})`);
  }
  // taranan hücreler: her İHA'nın şimdiye kadarki yolu
  const covered = new Set<number>();
  for (let k = 0; k < 5; k++) {
    let end = PH0[k] + ts * 3.2;
    if (k === 1) end = PH0[k] + Math.min(ts, 0.12) * 3.2;
    if (k === 0 || k === 2) end = PH0[k] + Math.min(ts, 0.32) * 3.2;
    for (let ph = PH0[k]; ph <= end; ph += 0.03) {
      const [x, y] = scan(k, ph);
      const c = Math.floor((x - G.x0) / G.c), r = Math.floor((y - G.y0) / G.c);
      if (c >= 0 && c < 10 && r >= 0 && r < 10) covered.add(r * 10 + c);
    }
  }
  cells.forEach((c, i) => c.classList.toggle("seen", covered.has(i)));
  // tespitler
  dC3.g.setAttribute("class", "det" + (p < 0.16 ? " hide" : p >= 0.58 ? " found" : " unsure"));
  dC3.t.textContent = p >= 0.58 ? "Kazazede · C3" : "C3 · %62";
  dH8.g.setAttribute("class", "det" + (p < 0.6 ? " hide" : p >= 0.95 ? " found" : " ask"));
  dH8.t.textContent = p >= 0.95 ? "Kazazede · H8" : "H8 · %65";
  // bağlantılar
  const line = (l: Element, a: readonly number[], b: readonly number[], on: boolean) => {
    l.setAttribute("x1", String(a[0])); l.setAttribute("y1", String(a[1])); l.setAttribute("x2", String(b[0])); l.setAttribute("y2", String(b[1]));
    l.classList.toggle("on", on);
  };
  line(linkA, pos[0], pos[1], p >= 0.34 && p < 0.56);
  line(linkB, pos[2], pos[1], p >= 0.36 && p < 0.48);
  line(linkY, GCS, pos[2], p >= 0.84 && p < 0.95);
  // baloncuklar
  const box = svg.getBoundingClientRect();
  const sx = box.width / 600, sy = box.height / 640;
  BUBBLES.forEach((b, i) => {
    const on = p >= b.a && p < b.b;
    const xy = b.who === "gcs" ? GCS : pos[b.who];
    const e = bubbleEls[i];
    e.classList.toggle("on", on);
    e.style.transform = `translate(${xy[0] * sx}px, ${xy[1] * sy - 18}px) translate(-50%, -100%)`;
  });
  void at;
  // soru kartı
  ask.classList.toggle("on", p >= 0.66 && p < 0.9);
  ask.classList.toggle("chosen", p >= 0.8);
}

// ================================================================= dil: JSON → cümle → bit
const FALLBACK = {
  json: '{"msg_id":1,"proto":"swarm/1","sentence":{"body":{"Act":{"arg":62,"loc":{"col":2,"row":2},"verb":"Help"}},"dst":"All","meta":null,"src":{"Drone":1}},"timestamp":0.0}',
  text: "U2>* HELP @C3 conf=62",
  bits: 31, frame: 7,
  fields: [["lehçe", 2], ["gönderen", 1], ["no", 4], ["alıcı", 2], ["gövde", 1], ["fiil", 4], ["hücre", 8], ["güven?", 1], ["güven", 7], ["meta?", 1]] as [string, number][],
};
let LANG = FALLBACK;
const jsonEl = $("#json"), tsgEl = $("#tsg"), bitsEl = $("#bits");
function buildLang() {
  jsonEl.textContent = LANG.json;
  tsgEl.innerHTML = LANG.text.split(" ").map((t) => `<span>${esc(t)}</span>`).join(" ");
  bitsEl.innerHTML = LANG.fields.map(([f, n]) => `<div style="flex:${n}"><b>${n}</b><span>${esc(f)}</span></div>`).join("")
    + `<div class="ecc" style="flex:${LANG.frame * 8 - LANG.bits}"><b>${LANG.frame * 8 - LANG.bits}</b><span>CRC + RS</span></div>`;
}
buildLang();
fetch(`/api/analyze?text=${encodeURIComponent(FALLBACK.text)}`).then((r) => r.json()).then((r) => {
  if (!r.ok || !r.json) return;
  const tam = r.dialects.find((d: any) => d.dialect === "tam");
  LANG = {
    json: r.json, text: r.text, bits: tam.payload_bits, frame: tam.frame_bytes,
    fields: tam.fields.map((f: any) => [f.f.replace("gönderen.no", "no").replace("conf", "güven"), f.n]),
  };
  buildLang();
}).catch(() => { /* sunucu yoksa yerleşik değerler */ });
function renderLang(p: number) {
  const t1 = ease(seg(p, 0.22, 0.42)), t2 = ease(seg(p, 0.58, 0.78));
  const nJ = LANG.json.length, nT = LANG.text.length;
  const bytes = p < 0.5 ? lerp(nJ, nT, t1) : lerp(nT, LANG.frame, t2);
  $("#bytes").textContent = String(Math.round(bytes));
  jsonEl.style.opacity = String(1 - t1);
  jsonEl.style.filter = `blur(${t1 * 8}px)`;
  jsonEl.style.transform = `scale(${1 - t1 * 0.25})`;
  tsgEl.style.opacity = String(t1 * (1 - t2));
  tsgEl.style.transform = `translateY(${(1 - t1) * 30}px)`;
  bitsEl.style.opacity = String(t2);
  $$("div", bitsEl).forEach((d, i) => { (d as HTMLElement).style.transform = `scaleY(${clamp(t2 * 1.6 - i * 0.05)})`; });
  $("#langLabel").textContent = p < 0.32 ? "JSON olarak" : p < 0.68 ? "Biçimsel gramerle (TSG)" : "Bitlere paketlenmiş, hata düzeltme dahil";
  $("#langNote").textContent = p < 0.32
    ? "Bir İHA’nın “C3’te olası kazazede, yardım lazım” mesajı. Telsizde her bayt zaman demek."
    : p < 0.68 ? "Gramer alanların adını bilir; adları göndermeye gerek kalmaz."
    : `${LANG.bits} bit yük + CRC-8 + Reed-Solomon = ${LANG.frame} bayt çerçeve. %85 karıştırmada yayın süresi 9.4 sn yerine 0.4 sn.`;
}

// ================================================================= kanal
const chanTrack = $("#chan");
const noise = $<HTMLCanvasElement>("#noise");
$(".stage", chanTrack).prepend(noise);
const nx = noise.getContext("2d")!;
const SENT = {
  tam: "U5>* IF bat>30 & dist<700 THEN BID @K7 [pri=1 ttl=60]",
  taktik: "U5>* IF bat>30 THEN BID @K7",
  acil: "U5>* HANDOFF @K7",
};
const DL = { tam: "TAM GRAMER · 11 bayt", taktik: "TAKTİK LEHÇE · 9 bayt", acil: "ACİL MİKRO-SÖZDİZİMİ · 10 bayt" };
const AB: [number, number, number][] = [[0, 81, 83], [0.5, 34, 84], [0.85, 0, 74]];
function abAt(j: number, i: 1 | 2) {
  if (j >= 0.85) return AB[2][i];
  const k = j < 0.5 ? 0 : 1;
  return lerp(AB[k][i], AB[k + 1][i], (j - AB[k][0]) / (AB[k + 1][0] - AB[k][0]));
}
let jamNow = 0;
function renderChan(p: number) {
  const j = clamp(seg(p, 0.08, 0.85)) * 0.9;
  jamNow = j;
  const snr = 20 - 30 * j;
  const d = snr >= 10 ? "tam" : snr >= 0 ? "taktik" : "acil";
  $("#jamV").textContent = `%${Math.round(j * 100)}`;
  const de = $("#dialect");
  if (de.dataset.d !== d) {
    de.dataset.d = d; de.textContent = DL[d];
    const s = $("#sentence"); s.textContent = SENT[d]; s.classList.remove("swap"); void s.offsetWidth; s.classList.add("swap");
  }
  const vj = abAt(j, 1), vt = abAt(j, 2);
  $("#mJ").style.width = `${vj}%`; $("#mT").style.width = `${vt}%`;
  $("#vJ").textContent = `%${Math.round(vj)}`; $("#vT").textContent = `%${Math.round(vt)}`;
}
function drawNoise() {
  const r = noise.getBoundingClientRect();
  if (r.bottom > 0 && r.top < innerHeight) {
    if (noise.width !== Math.round(r.width / 3)) { noise.width = Math.round(r.width / 3); noise.height = Math.round(r.height / 3); }
    nx.clearRect(0, 0, noise.width, noise.height);
    const n = Math.round(jamNow * jamNow * 5200);
    nx.fillStyle = "rgba(17,17,17,.55)";
    for (let i = 0; i < n; i++) nx.fillRect(Math.random() * noise.width, Math.random() * noise.height, 1, 1);
  }
  if (!reduce) requestAnimationFrame(drawNoise);
}
requestAnimationFrame(drawNoise);

// ================================================================= soru sayısı
const dotsA = $("#dotsA"), dotsB = $("#dotsB");
for (let i = 0; i < 5; i++) dotsA.appendChild(document.createElement("i"));
dotsB.appendChild(document.createElement("i"));
function renderAsk(p: number) {
  const t = ease(seg(p, 0.15, 0.7));
  $$("i", dotsA).forEach((d, i) => d.classList.toggle("on", t * 5.06 > i + 0.3));
  $$("i", dotsB).forEach((d) => d.classList.toggle("on", t > 0.35));
  $("#nA").textContent = (5.01 * t).toFixed(1);
  $("#nB").textContent = (0.94 * t).toFixed(1);
}

// ================================================================= mimari
const layers = $$(".layer");
function renderArch(p: number) {
  layers.forEach((l, i) => {
    const t = ease(seg(p, 0.1 + i * 0.22, 0.4 + i * 0.22));
    l.style.transform = `translateX(${(1 - t) * 70}vw)`;
    l.style.opacity = String(0.15 + t * 0.85);
  });
}

// ================================================================= kaydırma döngüsü
const tracks: [HTMLElement, (p: number) => void][] = [
  [$("#manifest"), (p) => { const n = Math.round(seg(p, 0.05, 0.85) * wordEls.length); wordEls.forEach((w, i) => w.classList.toggle("on", i < n)); }],
  [$("#story"), renderStory],
  [$("#lang"), renderLang],
  [chanTrack, renderChan],
  [$("#ask2"), renderAsk],
  [$("#arch"), renderArch],
];
const l1 = $(".hero .l1"), l2 = $(".hero .l2"), heroFoot = $(".hero-foot");
let ticking = false;
function onScroll() {
  ticking = false;
  const hp = clamp(scrollY / innerHeight);
  l1.style.transform = `translateX(${-hp * 18}vw)`;
  l2.style.transform = `translateX(${hp * 18}vw)`;
  l1.style.opacity = l2.style.opacity = String(1 - hp * 0.9);
  heroFoot.style.opacity = String(1 - hp * 2);
  for (const [t, f] of tracks) {
    const r = t.getBoundingClientRect();
    if (r.bottom > -innerHeight && r.top < innerHeight * 2) f(progress(t));
  }
  $("#prog").style.width = `${clamp(scrollY / (document.documentElement.scrollHeight - innerHeight)) * 100}%`;
}
addEventListener("scroll", () => { if (!ticking) { ticking = true; requestAnimationFrame(onScroll); } }, { passive: true });
addEventListener("resize", () => { sizeInk(); onScroll(); });
onScroll();

// görünme
const io = new IntersectionObserver((es) => es.forEach((e) => e.isIntersecting && e.target.classList.add("in")), { threshold: 0.3 });
$$(".reveal").forEach((r) => io.observe(r));

// klavye: sahneler arasında
addEventListener("keydown", (e) => {
  if (!["ArrowDown", "ArrowUp", "PageDown", "PageUp", " "].includes(e.key)) return;
  e.preventDefault();
  const dir = ["ArrowUp", "PageUp"].includes(e.key) ? -1 : 1;
  scrollBy({ top: dir * innerHeight * 0.6, behavior: reduce ? "auto" : "smooth" });
});

$("#demoBtn").addEventListener("click", async () => {
  try { await fetch("/api/demo", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ speed: 2, scene_hold: 8 }) }); } catch { /* yok say */ }
  location.href = "/sade";
});

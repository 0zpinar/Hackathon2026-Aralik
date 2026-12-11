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

// ================================================================= bölüm göstergesi (şablon: 6 bölüm)
const chapSecs = $$<HTMLElement>("[data-chap]");
const chapNames = [...new Set(chapSecs.map((s) => s.dataset.chap!))];
const chapNav = $("#chap");
chapNav.innerHTML = chapNames.map((c, i) => `<a href="#" data-i="${i}"><b>${c.slice(0, 2)}</b><span>${esc(c.slice(3))}</span></a>`).join("");
const chapLinks = $$<HTMLAnchorElement>("a", chapNav);
function goChapter(i: number) {
  const s = chapSecs.find((x) => x.dataset.chap === chapNames[i]);
  if (s) scrollTo({ top: s.offsetTop, behavior: reduce ? "auto" : "smooth" });
}
chapLinks.forEach((a, i) => a.addEventListener("click", (e) => { e.preventDefault(); goChapter(i); }));
function renderChap() {
  let cur = 0;
  for (const s of chapSecs) if (s.getBoundingClientRect().top <= innerHeight * 0.5) cur = chapNames.indexOf(s.dataset.chap!);
  chapLinks.forEach((a, i) => a.classList.toggle("on", i === cur));
}

function svgEl<K extends keyof SVGElementTagNameMap>(parent: Element, tag: K, attrs: Record<string, string | number> = {}) {
  const e = document.createElementNS(SVGNS, tag);
  for (const k in attrs) e.setAttribute(k, String(attrs[k]));
  parent.appendChild(e);
  return e;
}
function stepper(boxSel: string, capSel: string, n: number) {
  const box = $(boxSel);
  for (let i = 0; i < n; i++) box.appendChild(document.createElement("i"));
  const caps = $$(capSel), ticks = $$("i", box);
  return (k: number) => {
    caps.forEach((c, i) => c.classList.toggle("on", i === k));
    ticks.forEach((t, i) => t.classList.toggle("on", i <= k));
  };
}
const stepOf = (p: number, st: number[]) => Math.max(0, st.findIndex((s, i) => p >= s && p < (st[i + 1] ?? 2)));

// ================================================================= arı dansı
const bee = $<SVGSVGElement>("#beeSvg");
const HIVE = [180, 430] as const, ANG = (40 * Math.PI) / 180;
const FLOWER = [HIVE[0] + Math.sin(ANG) * 330, HIVE[1] - Math.cos(ANG) * 330] as const;
svgEl(bee, "circle", { cx: 180, cy: 52, r: 20, class: "sun" });
svgEl(bee, "text", { x: 212, y: 57, class: "blab l" }).textContent = "GÜNEŞ";
const rays = svgEl(bee, "g", { class: "rays" });
svgEl(rays, "line", { x1: HIVE[0], y1: HIVE[1] - 70, x2: 180, y2: 82, class: "ray" });
svgEl(rays, "line", { x1: HIVE[0], y1: HIVE[1], x2: FLOWER[0], y2: FLOWER[1], class: "ray" });
svgEl(rays, "path", { d: `M ${HIVE[0]} ${HIVE[1] - 120} A 120 120 0 0 1 ${HIVE[0] + Math.sin(ANG) * 120} ${HIVE[1] - Math.cos(ANG) * 120}`, class: "arc" });
svgEl(rays, "text", { x: HIVE[0] + 36, y: HIVE[1] - 128, class: "blab" }).textContent = "40°";
// petek
const comb = svgEl(bee, "g", { class: "comb" });
for (let r = 0; r < 4; r++) for (let c = 0; c < 6; c++) {
  const x = HIVE[0] - 95 + c * 34 + (r % 2) * 17, y = HIVE[1] - 30 + r * 29, h = 18;
  const pts = Array.from({ length: 6 }, (_, i) => { const a = Math.PI / 6 + (i * Math.PI) / 3; return `${x + Math.cos(a) * h},${y + Math.sin(a) * h}`; }).join(" ");
  svgEl(comb, "polygon", { points: pts });
}
const hiveLab = svgEl(bee, "text", { x: HIVE[0], y: HIVE[1] + 100, class: "blab" });
// dans yolu: sallanma koşusu 40° yönünde, iki yarım döngüyle başa döner
const W1 = [HIVE[0] - Math.sin(ANG) * 34, HIVE[1] + 20 + Math.cos(ANG) * 34] as const;
const W2 = [HIVE[0] + Math.sin(ANG) * 34, HIVE[1] + 20 - Math.cos(ANG) * 34] as const;
svgEl(bee, "path", { d: `M ${W1} L ${W2} A 34 34 0 0 1 ${W1} L ${W2} A 34 34 0 0 0 ${W1}`, class: "dance" });
const dancer = svgEl(bee, "circle", { r: 6, class: "dancer" });
// çiçek ↔ tespit
const flower = svgEl(bee, "g", { class: "flower" });
for (let i = 0; i < 6; i++) svgEl(flower, "circle", { cx: FLOWER[0] + Math.cos((i * Math.PI) / 3) * 13, cy: FLOWER[1] + Math.sin((i * Math.PI) / 3) * 13, r: 9 });
svgEl(flower, "circle", { cx: FLOWER[0], cy: FLOWER[1], r: 8, class: "mid" });
const target = svgEl(bee, "g", { class: "target" });
svgEl(target, "circle", { cx: FLOWER[0], cy: FLOWER[1], r: 30, class: "pulse" });
svgEl(target, "circle", { cx: FLOWER[0], cy: FLOWER[1], r: 11, class: "core" });
const flowerLab = svgEl(bee, "text", { x: FLOWER[0], y: FLOWER[1] + 50, class: "blab" });
const danceLab = svgEl(bee, "text", { x: HIVE[0] + 120, y: HIVE[1] + 30, class: "blab l code" });
const recruits = Array.from({ length: 7 }, (_, i) => ({ el: svgEl(bee, "circle", { r: 4.5, class: "recruit" }), d: i * 0.09 }));
const beeStep = stepper("#beeSteps", "#bee .cap", 4);
function renderBee(p: number) {
  const k = stepOf(p, [0, 0.2, 0.46, 0.72]);
  beeStep(k);
  bee.dataset.k = String(k);
  const drone = k >= 3;
  hiveLab.textContent = drone ? "SÜRÜ · İHA-2" : "KOVAN";
  flowerLab.textContent = drone ? "C3 · OLASI KAZAZEDE" : "ÇİÇEK";
  danceLab.textContent = drone ? "U2>* HELP @C3 conf=62" : k >= 1 ? "açı = yön · süre = mesafe" : "";
  const go = seg(p, 0.46, 0.7);
  recruits.forEach((r) => {
    const t = ease(clamp((go - r.d) / 0.45));
    const vis = k >= 2 && t > 0;
    r.el.style.opacity = vis ? "1" : "0";
    const wob = Math.sin(t * Math.PI) * 18 * (r.d * 10 % 2 ? 1 : -1);
    r.el.setAttribute("cx", String(lerp(HIVE[0], FLOWER[0], t) + wob));
    r.el.setAttribute("cy", String(lerp(HIVE[1], FLOWER[1], t)));
  });
}
function animBee(time: number) {
  // dansçı: koşu (sallanarak) + yarım döngü; düz koşuda yana titrer
  const L = 68, R = 34, per = 2 * L + 2 * Math.PI * R;
  let s = ((time / 1000) * 70) % per, x: number, y: number;
  const ux = Math.sin(ANG), uy = -Math.cos(ANG), nx2 = Math.cos(ANG), ny2 = Math.sin(ANG);
  const run = (d: number) => [W1[0] + ux * d + nx2 * Math.sin(d * 0.9) * 5, W1[1] + uy * d + ny2 * Math.sin(d * 0.9) * 5];
  const cx0 = HIVE[0], cy0 = HIVE[1] + 20;
  if (s < L) [x, y] = run(s);
  else if ((s -= L) < Math.PI * R) { const a = Math.atan2(W2[1] - cy0, W2[0] - cx0) + s / R; [x, y] = [cx0 + Math.cos(a) * R, cy0 + Math.sin(a) * R]; }
  else if ((s -= Math.PI * R) < L) [x, y] = run(s);
  else { s -= L; const a = Math.atan2(W2[1] - cy0, W2[0] - cx0) - s / R; [x, y] = [cx0 + Math.cos(a) * R, cy0 + Math.sin(a) * R]; }
  dancer.setAttribute("cx", String(x));
  dancer.setAttribute("cy", String(y));
}

// ================================================================= daha önce: yıldız → merkez düşer → uzun cümleli ağ
const topo = $<SVGSVGElement>("#topo");
const TG = [300, 500] as const;
const TD: [number, number][] = [[110, 190], [210, 110], [390, 110], [490, 190], [300, 260]];
const MESH: [number, number][] = [[0, 1], [1, 2], [2, 3], [1, 4], [2, 4], [0, 4], [3, 4]];
const starG = svgEl(topo, "g", { class: "star" });
const starLines = TD.map(([x, y]) => svgEl(starG, "line", { x1: x, y1: y, x2: TG[0], y2: TG[1] }));
const meshG = svgEl(topo, "g", { class: "mesh" });
MESH.forEach(([a, b]) => svgEl(meshG, "line", { x1: TD[a][0], y1: TD[a][1], x2: TD[b][0], y2: TD[b][1] }));
const pkts = TD.map(() => svgEl(topo, "circle", { r: 4, class: "pkt" }));
const gcsG = svgEl(topo, "g", { class: "tgcs" });
svgEl(gcsG, "rect", { x: TG[0] - 46, y: TG[1] - 18, width: 92, height: 36, rx: 18 });
svgEl(gcsG, "text", { x: TG[0], y: TG[1] + 5 }).textContent = "YKİ";
svgEl(gcsG, "path", { d: `M ${TG[0] - 14} ${TG[1] - 46} l 28 28 m 0 -28 l -28 28`, class: "x" });
TD.forEach(([x, y], i) => {
  const g = svgEl(topo, "g", { class: "tdr" });
  svgEl(g, "circle", { cx: x, cy: y, r: 15 });
  svgEl(g, "text", { x, y: y + 5 }).textContent = String(i + 1);
});
const telem = svgEl(topo, "text", { x: 300, y: 330, class: "blab" });
const longMsg = document.createElement("div");
longMsg.className = "longmsg";
longMsg.innerHTML = `<small>İHA-2 → sürü · JSON · 165 bayt</small><code>{"msg_id":1,"sender":"uav_2","recipient":"all","performative":"request_help","location":{"cell":"C3"},"confidence":62 …}</code>`;
$("#before .scene-box").appendChild(longMsg);
const beforeStep = stepper("#beforeSteps", "#before .cap", 3);
function renderBefore(p: number) {
  const k = stepOf(p, [0, 0.33, 0.62]);
  beforeStep(k);
  topo.dataset.k = String(k);
  telem.textContent = k === 0 ? "konum · batarya · durum →" : k === 1 ? "merkez yok → sürü susar" : "";
  longMsg.classList.toggle("on", k === 2);
}
function animBefore(time: number) {
  const k = topo.dataset.k;
  pkts.forEach((c, i) => {
    const t = ((time / 1000) * 0.5 + i * 0.21) % 1;
    if (k === "0") {
      c.setAttribute("cx", String(lerp(TD[i][0], TG[0], t)));
      c.setAttribute("cy", String(lerp(TD[i][1], TG[1], t)));
      c.style.opacity = "1";
    } else if (k === "2") {
      const [a, b] = MESH[i];
      c.setAttribute("cx", String(lerp(TD[a][0], TD[b][0], t * 0.35)));
      c.setAttribute("cy", String(lerp(TD[a][1], TD[b][1], t * 0.35)));
      c.style.opacity = "1";
    } else c.style.opacity = "0";
  });
  starLines.forEach((l) => l.classList.toggle("dead", k !== "0"));
}

// ================================================================= anatomi
const anatParts = $$("#anat span"), anatLabs = $$("#anatLab p");
const verbsBox = $("#verbs");
verbsBox.innerHTML = ["HELP", "BID", "GO", "CONFIRM", "REJECT", "CLEAR", "LOWBAT", "HANDOFF", "ESCALATE", "RELAY", "RTL", "SCAN"].map((v) => `<span>${v}</span>`).join("");
const verbEls = $$("span", verbsBox);
function renderAnatomy(p: number) {
  const k = Math.min(3, Math.floor(seg(p, 0.08, 0.66) * 4));
  const shown = p >= 0.08;
  anatParts.forEach((s, i) => { s.classList.toggle("on", shown && i <= k); s.classList.toggle("cur", shown && i === k && p < 0.7); });
  anatLabs.forEach((s, i) => s.classList.toggle("on", shown && i <= k));
  const v = seg(p, 0.7, 0.92);
  verbEls.forEach((e, i) => e.classList.toggle("on", v * 12 > i));
  verbEls[0].classList.toggle("hl", v > 0);
}

// ================================================================= gramer ve otomat
const chomsky = $("#chomsky"), dfa = $("#dfa"), tape = $("#tape"), verdict = $("#verdict"), autoNote = $("#autoNote");
const heads = $$("#autoHead h2");
const dfaSvg = $<SVGSVGElement>("#dfaSvg");
const arrow = svgEl(svgEl(dfaSvg, "defs"), "marker", { id: "arr", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto" });
svgEl(arrow, "path", { d: "M0,0 L10,5 L0,10 z" });
const QX = (i: number) => 50 + i * 126, QY = 70;
const EDGE = ["gönderen", ">", "alıcı", "fiil", "@hücre", "argüman"];
const ACCEPT = new Set([5, 6]);
const qEls: SVGGElement[] = [];
svgEl(dfaSvg, "line", { x1: 0, y1: QY, x2: QX(0) - 26, y2: QY, class: "e", "marker-end": "url(#arr)" });
for (let i = 0; i < 7; i++) {
  if (i < 6) {
    svgEl(dfaSvg, "line", { x1: QX(i) + 26, y1: QY, x2: QX(i + 1) - 28, y2: QY, class: "e", "marker-end": "url(#arr)" });
    svgEl(dfaSvg, "text", { x: (QX(i) + QX(i + 1)) / 2, y: QY - 14, class: "el" }).textContent = EDGE[i];
  }
  const g = svgEl(dfaSvg, "g", { class: "q" + (ACCEPT.has(i) ? " acc" : "") });
  svgEl(g, "circle", { cx: QX(i), cy: QY, r: 24 });
  if (ACCEPT.has(i)) svgEl(g, "circle", { cx: QX(i), cy: QY, r: 19, class: "in" });
  svgEl(g, "text", { x: QX(i), y: QY + 5 }).textContent = "q" + i;
  qEls.push(g);
}
const deadG = svgEl(dfaSvg, "g", { class: "dead" });
svgEl(deadG, "path", { d: `M ${QX(0)} ${QY + 24} Q ${QX(0)} ${QY + 78} ${QX(1) - 30} ${QY + 78}`, class: "e", "marker-end": "url(#arr)", fill: "none" });
svgEl(deadG, "text", { x: QX(0) + 34, y: QY + 70, class: "el" }).textContent = "GO";
svgEl(deadG, "rect", { x: QX(1) - 28, y: QY + 60, width: 72, height: 36, rx: 18 });
svgEl(deadG, "text", { x: QX(1) + 8, y: QY + 83 }).textContent = "RET";
svgEl(dfaSvg, "text", { x: 430, y: 160, class: "el small" }).textContent = "sadeleştirilmiş: yalnız eylem cümleleri; q5 ve q6 kabul (argüman isteğe bağlı)";
const ACC_TOK = ["U2", ">", "*", " HELP", " @C3", " conf=62"];
const REJ_TOK = ["GO", " B5"];
const NOTES = [
  "Chomsky hiyerarşisi: her dil sınıfını tanıyan bir makine vardır. Sınıf küçüldükçe makine basitleşir.",
  "TSG kurallarında özyineleme yok: IF iç içe geçmez, eylem başka bir cümle içermez. Böyle bir dil düzenlidir ve sonlu durum otomatı onu harf harf okuyarak tanır (Kleene).",
  "Her cümle için karar kesindir: ya dilde vardır ya yoktur. Kabul edilen cümle bit paketlenip telsize çıkar.",
  "Gramer geçse bile ikinci kapı emniyet denetimidir: Y>U7 GO @B5 dilbilgisi olarak doğru, ama sürüde U7 yok; gönderici de alıcı da reddeder.",
];
function renderAutomaton(p: number) {
  const ph = p < 0.2 ? 0 : p < 0.36 ? 1 : p < 0.68 ? 2 : 3;
  heads.forEach((h, i) => h.classList.toggle("on", i === ph));
  autoNote.textContent = NOTES[ph];
  // hiyerarşi: dıştan içe görünür, sonra "düzenli" vurgulanır
  $$(".ch", chomsky).forEach((c, i) => c.classList.toggle("on", seg(p, 0.02, 0.16) * 4 > i));
  chomsky.classList.toggle("hl", ph >= 1);
  chomsky.classList.toggle("away", ph >= 2);
  dfa.classList.toggle("on", ph >= 2);
  const rej = ph === 3;
  const toks = rej ? REJ_TOK : ACC_TOK;
  const n = rej ? Math.floor(seg(p, 0.7, 0.86) * (toks.length + 0.99)) : Math.floor(seg(p, 0.38, 0.62) * (toks.length + 0.99));
  tape.innerHTML = toks.map((t, i) => `<span class="${i < n ? "read" : ""}${i === n - 1 ? " cur" : ""}">${esc(t)}</span>`).join("");
  const state = rej ? 0 : Math.min(n, 6);
  const dead = rej && n >= 1;
  qEls.forEach((q, i) => q.classList.toggle("cur", !dead && i === state && ph >= 2));
  deadG.classList.toggle("on", dead);
  const done = rej ? n >= 1 : n >= toks.length;
  verdict.className = "verdict" + (done ? (rej ? " bad" : " ok") : "");
  verdict.textContent = !done ? "okunuyor…" : rej ? "RET · cümle gönderenle başlamalı; telsize çıkmaz" : "KABUL · 31 bit → 7 baytlık çerçeve";
}

// ================================================================= sürekli animasyon (yalnız görünen sahneler)
function inView(el: HTMLElement) { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; }
function loop(time: number) {
  if (inView($("#bee"))) animBee(time);
  if (inView($("#before"))) animBefore(time);
  if (!reduce) requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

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

// ================================================================= kaydırma döngüsü
const tracks: [HTMLElement, (p: number) => void][] = [
  [$("#manifest"), (p) => { const n = Math.round(seg(p, 0.05, 0.85) * wordEls.length); wordEls.forEach((w, i) => w.classList.toggle("on", i < n)); }],
  [$("#story"), renderStory],
  [$("#lang"), renderLang],
  [chanTrack, renderChan],
  [$("#ask2"), renderAsk],
  [$("#bee"), renderBee],
  [$("#before"), renderBefore],
  [$("#anatomy"), renderAnatomy],
  [$("#automaton"), renderAutomaton],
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
  renderChap();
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
  if (/^[1-6]$/.test(e.key)) return goChapter(Number(e.key) - 1);
  if (!["ArrowDown", "ArrowUp", "PageDown", "PageUp", " "].includes(e.key)) return;
  e.preventDefault();
  const dir = ["ArrowUp", "PageUp"].includes(e.key) ? -1 : 1;
  scrollBy({ top: dir * innerHeight * 0.6, behavior: reduce ? "auto" : "smooth" });
});

$("#demoBtn").addEventListener("click", async () => {
  try { await fetch("/api/demo", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ speed: 2, scene_hold: 8 }) }); } catch { /* yok say */ }
  location.href = "/sade";
});

import { useEffect, useRef, useState } from "react";
import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource, Map as MlMap, Marker } from "maplibre-gl";
import type * as GeoJSON from "geojson";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";

maplibregl.setWorkerUrl(workerUrl);

// ---------------------------------------------------------------- tipler
export type Bubble = { code: string; tr: string; age: number };
export type Drone = { id: number; x: number; y: number; battery: number; state: string; task: number | null; bubble: Bubble | null };
export type Det = { id: number; x: number; y: number; cell: string; status: string; conf: number; n: number; owner: number; helper: number | null; escalated: boolean };
export type Metrics = {
  policy: string; t: number; victims_total: number; confirmed_true: number; confirmed_false: number; pending: number;
  questions: number; msgs: number; bytes_air: number; bytes_json: number; bytes_tr: number; coverage: number; done: boolean;
  delivery_rate: number; mean_latency: number; ttl_dropped: number; lost: number; queue: number; sent: number; delivered: number;
  dialects: { tam: number; taktik: number; acil: number }; lossy: number; t_done: number | null;
};
export type WorldState = {
  t: number; done: boolean; drones: Drone[]; dets: Det[]; links: [number, number][]; covered: number[];
  cells: number; cell_m: number; gcs: { x: number; y: number; link: boolean }; metrics: Metrics;
  channel: { jam: number; bad: boolean; snr: number; rate: number; dialect: Dialect; busy_for: number };
};
export type Question = { id: string; status: string; question?: string; options?: { id: string; label: string }[]; escalations: { cell: string; conf: number }[] };
export type Dialect = "tam" | "taktik" | "acil";
export type Field = { f: string; n: number; v: string };
export type TreeNode = { n: string; k: string; c?: TreeNode[] };
export type MsgEv = {
  type: "msg"; id: number; t: number; t0: number; text: string; tr: string; verb: string; from: number; dst: string;
  recv: number[]; status: "ok" | "lost" | "ttl" | "no_link" | "rx_reject"; tunnel_hex?: string; tunnel_bytes?: number; reason?: string; lat: number; dialect?: Dialect | null; frame_bytes?: number;
  json_bytes?: number; payload_bits?: number; payload_bytes?: number; fields?: Field[]; hex?: string; ast?: TreeNode;
  full?: string; lossy?: boolean; airtime?: number; wire_msg?: string; proto?: string;
};
export type Note = { t: number; text: string; kind: string };
export type Report = { t: number; text: string; source: string };
export type SitlDroneInfo = { id: number; port: number; mode: string; armed: boolean; alt: number; connected: boolean; ready: boolean; crashed: boolean };
export type SitlStatus = { enabled: boolean; mode: string; attach?: boolean; speedup?: number; ready?: boolean; drones?: SitlDroneInfo[] };
export type Snapshot = {
  type: "state"; state: WorldState; events: any[]; questions: Question[]; twin: Metrics; grammar?: string;
  twin_state?: WorldState; twin_proto?: string; twin_events?: MsgEv[]; twin_log?: MsgEv[];
  last_msg?: MsgEv | null; twin_last_msg?: MsgEv | null; sitl?: SitlStatus; protocols?: any;
  running: boolean; speed: number; seed?: number; policy: string;
  demo?: boolean; scene?: { title: string; text: string; i: number; n: number } | null;
  llm: { model: string; latency_s: number | null; error: string | null; busy: string[] };
  origin: { lat: number; lon: number }; log?: MsgEv[]; reports?: Report[]; notes?: Note[];
  truth?: { x: number; y: number; victim: boolean }[]; twin_truth?: { x: number; y: number; victim: boolean }[];
};

type Tab = "sohbet" | "rontgen" | "kanal" | "araci" | "gramer" | "deney";
const TABS: [Tab, string][] = [["sohbet", "Sohbet"], ["rontgen", "Röntgen"], ["kanal", "Kanal · A/B"], ["araci", "Aracı"], ["gramer", "Gramer"], ["deney", "Deney"]];

// ---------------------------------------------------------------- sabitler
const DRONE_COLORS = ["#9ac431", "#4fc0c8", "#1884c8", "#e8c547", "#c084fc", "#f472b6", "#fb923c"];
const C = { lime: "#9ac431", teal: "#4fc0c8", blue: "#1884c8", amber: "#e8c547", orange: "#f08a24", red: "#ff5d73", dim: "#5b6b78", bg: "#04080c", ink: "#eaf2f6" };
const KIND_TR: Record<string, string> = {
  REQUEST_VERIFY: "Yardım çağrısı", BID: "Teklif", ACCEPT: "Kabul", CONFIRMED: "Doğrulandı", REJECTED: "Yanlış alarm",
  CLEARED: "Hücre temiz", BATTERY_LOW: "Batarya", HANDOFF: "Görev devri", ESCALATE: "YKİ'ye tırmandırma",
};
const DIALECT_INFO: Record<Dialect, { label: string; color: string; note: string }> = {
  tam: { label: "TAM GRAMER", color: "#9ac431", note: "koşullar, meta, ince değerler · RS t=1" },
  taktik: { label: "TAKTİK LEHÇE", color: "#e8c547", note: "meta ve 2. koşul budandı, 4 bit değerler · RS t=2" },
  acil: { label: "ACİL MİKRO-SÖZDİZİMİ", color: "#ff5d73", note: "yalnız fiil + yer · RS t=3" },
};
const STATUS_ICON: Record<string, string> = { ok: "✓", lost: "✗", ttl: "⛔", no_link: "⛔", rx_reject: "⛔" };
const POLICY_TR: Record<string, string> = { ours: "Konuşan İHA (bizim)", each_asks: "Her İHA ayrı soruyor", never_ask: "Hiç sormayan" };
export const STATE_TR: Record<string, string> = { scanning: "tarıyor", verifying: "doğruluyor", returning: "üsse dönüyor", landed: "indi", crashed: "düştü" };
const M_PER_DEG_LAT = 111320;

export function project(origin: { lat: number; lon: number }, x: number, y: number): [number, number] {
  const mPerDegLon = M_PER_DEG_LAT * Math.cos((origin.lat * Math.PI) / 180);
  return [origin.lon + x / mPerDegLon, origin.lat + y / M_PER_DEG_LAT];
}

export const fmtT = (t: number) => `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

export async function post(path: string, body: unknown = {}) {
  await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

// ---------------------------------------------------------------- uygulama
export default function App() {
  const mapDiv = useRef<HTMLDivElement>(null);
  const map = useRef<MlMap | null>(null);
  const markers = useRef<Map<number, { m: Marker; el: HTMLDivElement }>>(new Map());
  const mapReady = useRef(false);
  const fitted = useRef(false);

  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [log, setLog] = useState<MsgEv[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [reports, setReports] = useState<Report[]>([]);
  const [connected, setConnected] = useState(false);
  const [is3d, setIs3d] = useState(false);
  const [cmd, setCmd] = useState("");
  const [policy, setPolicy] = useState("ours");
  const [seed, setSeed] = useState(7);
  const [exp, setExp] = useState<any>(null);
  const [expLoading, setExpLoading] = useState(false);
  const [showCodes, setShowCodes] = useState(true);
  const [sel, setSel] = useState<MsgEv | null>(null);
  const [grammar, setGrammar] = useState("");
  const [tab, setTab] = useState<Tab>("sohbet");
  const pick = (m: MsgEv) => { setSel(m); setTab("rontgen"); };

  // ---------- WebSocket
  useEffect(() => {
    let ws: WebSocket;
    let stop = false;
    const connect = () => {
      const proto = location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${location.host}/ws`);
      ws.onopen = () => setConnected(true);
      ws.onclose = () => {
        setConnected(false);
        if (!stop) setTimeout(connect, 1000);
      };
      ws.onmessage = (ev) => {
        const s: Snapshot = JSON.parse(ev.data);
        setSnap(s);
        if (s.log) {
          setLog(s.log);
          setNotes(s.notes ?? []);
          setReports(s.reports ?? []);
          setPolicy(s.policy);
          if (s.grammar) setGrammar(s.grammar);
        }
        const msgs = s.events.filter((e) => e.type === "msg") as MsgEv[];
        if (msgs.length) setLog((l) => [...l, ...msgs].slice(-300));
        const ns = s.events.filter((e) => e.type === "note") as Note[];
        if (ns.length) setNotes((l) => [...l, ...ns].slice(-80));
        const rs = s.events.filter((e) => e.type === "report") as Report[];
        if (rs.length) setReports((l) => [...l, ...rs]);
      };
    };
    connect();
    return () => {
      stop = true;
      ws?.close();
    };
  }, []);

  // ---------- harita kurulumu
  useEffect(() => {
    if (!mapDiv.current || map.current) return;
    const m = new maplibregl.Map({
      container: mapDiv.current,
      style: `${location.origin}/map/style.json?name=dark`,
      center: [36.159, 36.204],
      zoom: 14.6,
      attributionControl: { compact: true },
    });
    m.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "bottom-right");
    m.on("load", () => {
      const empty = { type: "FeatureCollection", features: [] } as GeoJSON.FeatureCollection;
      // Koyu stilde 3B bina katmanı yoksa ekle (2D/3D geçişi için)
      if (!m.getStyle().layers.some((l) => l.type === "fill-extrusion")) {
        m.addLayer({
          id: "bld3d", type: "fill-extrusion", source: "openmaptiles", "source-layer": "building", minzoom: 13,
          paint: {
            "fill-extrusion-color": "#14273a",
            "fill-extrusion-height": ["coalesce", ["get", "render_height"], 8],
            "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
            "fill-extrusion-opacity": 0.85,
          },
        });
      }
      for (const id of ["area", "covered", "links", "dets", "drones", "gcs", "truth"]) m.addSource(id, { type: "geojson", data: empty });
      m.addLayer({ id: "area-line", type: "line", source: "area", paint: { "line-color": C.teal, "line-width": 1.5, "line-opacity": 0.7, "line-dasharray": [2, 2] } });
      m.addLayer({ id: "covered-fill", type: "fill", source: "covered", paint: { "fill-color": C.teal, "fill-opacity": 0.1 } });
      m.addLayer({
        id: "links-line", type: "line", source: "links",
        paint: { "line-color": ["case", ["get", "gcs"], C.blue, C.lime], "line-width": 1.5, "line-opacity": 0.7, "line-dasharray": [1, 1.5] },
      });
      m.addLayer({
        id: "dets-halo", type: "circle", source: "dets",
        paint: { "circle-radius": 16, "circle-color": ["get", "color"], "circle-opacity": 0.18, "circle-stroke-width": 0 },
      });
      m.addLayer({
        id: "dets-dot", type: "circle", source: "dets",
        paint: { "circle-radius": 7, "circle-color": ["get", "color"], "circle-stroke-color": C.bg, "circle-stroke-width": 2 },
      });
      m.addLayer({
        id: "dets-label", type: "symbol", source: "dets",
        layout: { "text-field": ["get", "label"], "text-size": 11, "text-offset": [0, 1.6], "text-font": ["Noto Sans Bold"] },
        paint: { "text-color": C.ink, "text-halo-color": C.bg, "text-halo-width": 1.5 },
      });
      m.addLayer({
        id: "truth-dot", type: "circle", source: "truth",
        paint: { "circle-radius": 5, "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": ["case", ["get", "victim"], C.red, C.dim], "circle-stroke-width": 2 },
      });
      m.addLayer({
        id: "gcs-dot", type: "circle", source: "gcs",
        paint: { "circle-radius": 10, "circle-color": ["case", ["get", "link"], C.teal, C.dim], "circle-stroke-color": C.bg, "circle-stroke-width": 3 },
      });
      m.addLayer({
        id: "gcs-label", type: "symbol", source: "gcs",
        layout: { "text-field": "YKİ", "text-size": 12, "text-offset": [0, 1.8], "text-font": ["Noto Sans Bold"] },
        paint: { "text-color": C.teal, "text-halo-color": C.bg, "text-halo-width": 2 },
      });
      mapReady.current = true;
    });
    map.current = m;
  }, []);

  // ---------- 2D / 3D
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    m.easeTo({ pitch: is3d ? 60 : 0, bearing: is3d ? -25 : 0, duration: 1200 });
  }, [is3d]);

  // ---------- haritayı her durumda güncelle
  useEffect(() => {
    const m = map.current;
    if (!snap || !m || !mapReady.current) return;
    const { state: st, origin } = snap;
    const P = (x: number, y: number) => project(origin, x, y);
    const fc = (features: GeoJSON.Feature[]) => ({ type: "FeatureCollection", features }) as GeoJSON.FeatureCollection;
    const size = st.cells * st.cell_m;
    const rect = (x0: number, y0: number, x1: number, y1: number) => [[P(x0, y0), P(x1, y0), P(x1, y1), P(x0, y1), P(x0, y0)]];

    if (!fitted.current) {
      fitted.current = true;
      m.fitBounds([P(-80, -80), P(size + 40, size + 40)], { padding: 30, duration: 0 });
    }
    (m.getSource("area") as GeoJSONSource).setData(fc([{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: rect(0, 0, size, size) } }]));
    (m.getSource("covered") as GeoJSONSource).setData(
      fc(st.covered.map((c) => {
        const r = Math.floor(c / st.cells), col = c % st.cells;
        return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: rect(col * st.cell_m, r * st.cell_m, (col + 1) * st.cell_m, (r + 1) * st.cell_m) } };
      })),
    );
    const pos = (i: number) => (i < 0 ? P(st.gcs.x, st.gcs.y) : P(st.drones[i].x, st.drones[i].y));
    (m.getSource("links") as GeoJSONSource).setData(
      fc(st.links.map(([a, b]) => ({ type: "Feature", properties: { gcs: a < 0 || b < 0 }, geometry: { type: "LineString", coordinates: [pos(a), pos(b)] } }))),
    );
    (m.getSource("dets") as GeoJSONSource).setData(
      fc(st.dets.map((d) => ({
        type: "Feature",
        properties: {
          color: d.status === "confirmed" ? C.red : d.status === "rejected" ? C.dim : d.escalated ? C.orange : C.amber,
          label: d.status === "confirmed" ? `Kazazede ${d.cell}` : d.status === "rejected" ? `Yanlış alarm ${d.cell}` : `? ${d.cell} %${d.conf}`,
        },
        geometry: { type: "Point", coordinates: P(d.x, d.y) },
      }))),
    );
    (m.getSource("gcs") as GeoJSONSource).setData(fc([{ type: "Feature", properties: { link: st.gcs.link }, geometry: { type: "Point", coordinates: P(st.gcs.x, st.gcs.y) } }]));
    (m.getSource("truth") as GeoJSONSource).setData(
      fc((snap.truth ?? []).map((t) => ({ type: "Feature", properties: { victim: t.victim }, geometry: { type: "Point", coordinates: P(t.x, t.y) } }))),
    );

    // İHA'lar + konuşma baloncukları (HTML işaretçi)
    for (const d of st.drones) {
      let mk = markers.current.get(d.id);
      if (!mk) {
        const el = document.createElement("div");
        el.className = "drone";
        el.innerHTML = `<div class="bubble"></div><div class="drone-icon" style="--c:${DRONE_COLORS[d.id % DRONE_COLORS.length]}"><svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 3l2.2 6.3L21 12l-6.8 2.7L12 21l-2.2-6.3L3 12l6.8-2.7z" fill="currentColor"/></svg></div><div class="drone-tag"></div>`;
        const m2 = new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat(P(d.x, d.y)).addTo(m);
        mk = { m: m2, el };
        markers.current.set(d.id, mk);
      }
      mk.m.setLngLat(P(d.x, d.y));
      const bubble = mk.el.querySelector(".bubble") as HTMLDivElement;
      if (d.bubble) {
        bubble.innerHTML = (showCodes ? `<code>${d.bubble.code}</code>` : "") + `<span>${d.bubble.tr.replace(/^İHA-\d+: /, "")}</span>`;
        bubble.style.opacity = String(Math.max(0, 1 - Math.max(0, d.bubble.age - 3.5) / 1.5));
        bubble.style.display = "block";
      } else bubble.style.display = "none";
      const tag = mk.el.querySelector(".drone-tag") as HTMLDivElement;
      tag.textContent = `İHA-${d.id + 1} · %${Math.round(d.battery)}`;
      tag.className = "drone-tag" + (d.battery < 20 ? " low" : "");
      mk.el.style.opacity = d.state === "landed" || d.state === "crashed" ? "0.45" : "1";
      mk.el.style.zIndex = d.bubble ? "5" : "1";
    }
  }, [snap, showCodes]);

  // ---------- eylemler
  const reset = async (p = policy, s = seed) => {
    fitted.current = false;
    for (const { m } of markers.current.values()) m.remove();
    markers.current.clear();
    setLog([]); setNotes([]); setReports([]);
    await post("/api/reset", { policy: p, seed: s });
  };
  const sendCmd = async () => {
    if (!cmd.trim()) return;
    await post("/api/command", { text: cmd });
    setCmd("");
  };
  const runExp = async () => {
    setExpLoading(true);
    try {
      setExp(await (await fetch("/api/experiment?seeds=30")).json());
    } finally {
      setExpLoading(false);
    }
  };

  const st = snap?.state;
  const mt = st?.metrics;
  const qs = snap?.questions ?? [];

  return (
    <div className="app">
      <header>
        <a className="brand" href="/sunum" title="Sunum sitesi">
          <Logo />
          <div>
            <b>Konuşan<span className="grad">-İHA</span></b>
            <small>AFET SÜRÜSÜ · YKİ</small>
          </div>
        </a>
        <div className="controls">
          <div className="group">
            <span className="glabel">SİMÜLASYON</span>
            <select value={policy} onChange={(e) => { setPolicy(e.target.value); reset(e.target.value); }}>
              {Object.entries(POLICY_TR).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <input type="number" value={seed} min={0} onChange={(e) => setSeed(+e.target.value)} className="seed" title="Senaryo no" />
            <button className="ghost" onClick={() => reset()}>Yeniden</button>
            <button className="ghost" onClick={() => post("/api/pause", { pause: !!snap?.running })}>{snap?.running ? "Duraklat" : "Devam"}</button>
            <label className="range">×{snap?.speed ?? 4}
              <input type="range" min={1} max={16} value={snap?.speed ?? 4} onChange={(e) => post("/api/speed", { speed: +e.target.value })} />
            </label>
          </div>
          <div className="group">
            <span className="glabel">OLAYLAR</span>
            <button className={"ghost" + (st?.gcs.link === false ? " alert" : "")} onClick={() => post("/api/link", { up: !st?.gcs.link })}>
              {st?.gcs.link === false ? "Bağlantıyı geri getir" : "YKİ bağlantısını kes"}
            </button>
            <label className="range jam">KARIŞTIRMA %{Math.round((st?.channel.jam ?? 0) * 100)}
              <input type="range" min={0} max={95} step={5} value={Math.round((st?.channel.jam ?? 0) * 100)}
                onChange={(e) => post("/api/jam", { level: +e.target.value / 100 })} />
            </label>
            <button className={"ghost" + (is3d ? " on" : "")} onClick={() => setIs3d(!is3d)}>{is3d ? "3D" : "2D"}</button>
          </div>
          <button className={"primary" + (snap?.demo ? " on" : "")} onClick={() => post("/api/demo", {})}>Demo senaryosu</button>
        </div>
        <div className="status">
          <a href="/" style={{ color: C.teal, textDecoration: "none", marginRight: 8 }}>← İKİLİ DEMO</a>
          {snap?.sitl?.enabled && <><span style={{ color: C.lime }}>● ARDUPILOT SITL</span><span className="sep" /></>}
          <span className={connected ? "dot ok" : "dot"} />{connected ? "BAĞLI" : "BAĞLANTI YOK"}
          <span className="sep" />
          LLM {snap?.llm.model}
          {snap?.llm.busy.length ? <em className="thinking"> düşünüyor…</em> : snap?.llm.latency_s != null ? <em> {snap.llm.latency_s}s</em> : null}
        </div>
      </header>

      <main>
        <div className="map-wrap">
          <div ref={mapDiv} className="map" />
          {mt && (
            <div className="hud">
              <div className="clock"><span>T+{fmtT(mt.t)}</span>{st?.done && <b>GÖREV TAMAM</b>}
                {st && <span className="dl-chip" style={{ color: DIALECT_INFO[st.channel.dialect].color }}>● {DIALECT_INFO[st.channel.dialect].label}</span>}
              </div>
              <div className="kpis">
                <Kpi label="Doğrulanan" value={`${mt.confirmed_true + mt.confirmed_false}`} grad />
                <Kpi label="Bekleyen" value={mt.pending} />
                <Kpi label="YKİ'ye soru" value={mt.questions} />
                <Kpi label="Taranan" value={`%${Math.round(mt.coverage * 100)}`} />
                <Kpi label="Telsizde" value={`${mt.bytes_air} B`} sub={mt.bytes_json ? `JSON: ${mt.bytes_json} B` : ""} />
                <Kpi label="Teslim" value={`%${Math.round(mt.delivery_rate * 100)}`} sub={`${mt.mean_latency.toFixed(1)} sn gecikme`} />
              </div>
              {st?.done && snap?.truth && (
                <div className="truth-note">
                  Gerçek: {mt.victims_total} kazazede · bulunan {mt.confirmed_true} · kaçan {mt.victims_total - mt.confirmed_true}
                  {mt.confirmed_false ? ` · yanlış onay ${mt.confirmed_false}` : ""} <span>(boş kırmızı halka = gerçek kazazede)</span>
                </div>
              )}
            </div>
          )}
          {snap?.demo && snap.scene && (
            <div className="scene" key={snap.scene.i}>
              <div className="scene-step">{String(snap.scene.i).padStart(2, "0")} / {String(snap.scene.n).padStart(2, "0")}</div>
              <div><b>{snap.scene.title}</b><span>{snap.scene.text}</span></div>
            </div>
          )}
          {st?.gcs.link === false && <div className="banner">YKİ BAĞLANTISI YOK · sürü kendi başına çalışıyor, sorular kuyrukta</div>}
          <div className="legend-box">
            <span><i style={{ background: C.amber }} />belirsiz</span>
            <span><i style={{ background: C.orange }} />YKİ'ye tırmandı</span>
            <span><i style={{ background: C.red }} />kazazede</span>
            <span><i style={{ background: C.dim }} />yanlış alarm</span>
            <span><i className="line" />telsiz bağı</span>
            <label><input type="checkbox" checked={showCodes} onChange={(e) => setShowCodes(e.target.checked)} /> baloncukta kod</label>
          </div>
        </div>

        <aside>
          {qs.length > 0 && (
            <section className="questions">
              <h3><span className="eyebrow">SÜRÜ YKİ'YE SORUYOR</span></h3>
              {qs.map((q) => (
                <div key={q.id} className={"qcard " + q.status}>
                  {q.status === "thinking" ? (
                    <p className="thinking">Aracı LLM {q.escalations.length} tespiti değerlendiriyor…</p>
                  ) : (
                    <>
                      <p>{q.question}</p>
                      <div className="opts">
                        {q.options?.map((o, i) => (
                          <button key={o.id} className={i === 0 ? "primary" : "ghost"} onClick={() => post("/api/answer", { qid: q.id, option: o.id })}>{o.label}</button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              ))}
            </section>
          )}

          <nav className="tabs">
            {TABS.map(([k, v]) => (
              <button key={k} className={tab === k ? "tab on" : "tab"} onClick={() => setTab(k)}>{v}</button>
            ))}
          </nav>

          <div className="tab-body">
            {tab === "sohbet" && (
              <>
                <section className="drones-list">
                  <h3><span className="eyebrow">SÜRÜ</span></h3>
                  {st?.drones.map((d) => (
                    <div key={d.id} className="drow">
                      <i style={{ background: DRONE_COLORS[d.id % DRONE_COLORS.length] }} />
                      <b>İHA-{d.id + 1}</b>
                      <span className={"st " + d.state}>
                        {STATE_TR[d.state]}{d.task != null ? ` (${st.dets[d.task]?.cell})` : ""}
                        {snap?.sitl?.drones?.[d.id] ? ` · ${snap.sitl.drones[d.id].mode}` : ""}
                      </span>
                      <span className="batt"><span style={{ width: `${d.battery}%`, background: d.battery < 20 ? C.red : d.battery < 40 ? C.amber : "linear-gradient(90deg,#9ac431,#4fc0c8)" }} /></span>
                    </div>
                  ))}
                </section>
                <section className="chat">
                  <h3><span className="eyebrow">SÜRÜ SOHBETİ</span><small>{log.length} mesaj · bir mesaja tıkla → röntgen</small></h3>
                  <ChatLog log={log} sel={sel} onSel={pick} />
                </section>
              </>
            )}

            {tab === "rontgen" && (
              <section className="xray">
                <h3><span className="eyebrow">DİL RÖNTGENİ</span>{sel ? <small>mesaj #{sel.id}</small> : <small>sohbetten bir mesaj seç</small>}</h3>
                {sel ? <Xray m={sel} /> : <p className="hint">Sohbet sekmesinde bir mesaja tıklayınca cümlenin ağacı, bit alanları ve çerçevesi burada görünür.</p>}
              </section>
            )}

            {tab === "kanal" && st && (
              <>
                <section className="chan">
                  <h3><span className="eyebrow">KANAL VE LEHÇE</span></h3>
                  <div className="dialect-badge" style={{ borderColor: DIALECT_INFO[st.channel.dialect].color }}>
                    <b style={{ color: DIALECT_INFO[st.channel.dialect].color }}>{DIALECT_INFO[st.channel.dialect].label}</b>
                    <span>{DIALECT_INFO[st.channel.dialect].note}</span>
                  </div>
                  <div className="stats">
                    <div><small>SNR</small><b>{st.channel.snr.toFixed(0)} dB</b></div>
                    <div><small>HIZ</small><b>{Math.round(st.channel.rate)} bps</b></div>
                    <div><small>KANAL</small><b className={st.channel.bad ? "bad" : ""}>{st.channel.bad ? "patlamalı kayıp" : "normal"}</b></div>
                    <div><small>SIRA</small><b>{st.channel.busy_for.toFixed(1)} sn</b></div>
                  </div>
                  <p className="hint">Kullanılan lehçe: TAM {mt?.dialects.tam} · TAKTİK {mt?.dialects.taktik} · ACİL {mt?.dialects.acil}</p>
                </section>
                {mt && snap?.twin && (
                  <section className="ab">
                    <h3><span className="eyebrow">A/B · AYNI SENARYO, AYNI KARIŞTIRMA</span></h3>
                    <table>
                      <thead><tr><th></th><th>TSG sürüsü</th><th>JSON ikiz</th></tr></thead>
                      <tbody>
                        <AbRow label="Mesaj teslim" a={`%${Math.round(mt.delivery_rate * 100)}`} b={`%${Math.round(snap.twin.delivery_rate * 100)}`} worse={snap.twin.delivery_rate < mt.delivery_rate - 0.1} />
                        <AbRow label="Ort. gecikme" a={`${mt.mean_latency.toFixed(1)} sn`} b={`${snap.twin.mean_latency.toFixed(1)} sn`} worse={snap.twin.mean_latency > mt.mean_latency * 2 + 0.5} />
                        <AbRow label="Zaman aşımı" a={mt.ttl_dropped} b={snap.twin.ttl_dropped} worse={snap.twin.ttl_dropped > mt.ttl_dropped} />
                        <AbRow label="Telsiz baytı" a={mt.bytes_air} b={snap.twin.bytes_air} worse={snap.twin.bytes_air > mt.bytes_air} />
                        <AbRow label="Doğrulanan" a={mt.confirmed_true + mt.confirmed_false} b={snap.twin.confirmed_true + snap.twin.confirmed_false} worse={false} />
                        <AbRow label="Taranan" a={`%${Math.round(mt.coverage * 100)}`} b={`%${Math.round(snap.twin.coverage * 100)}`} worse={snap.twin.coverage < mt.coverage - 0.05} />
                      </tbody>
                    </table>
                    <p className="hint">İkiz sürü aynı cümleleri JSON olarak yollar; sorularını simüle operatör cevaplar.</p>
                  </section>
                )}
              </>
            )}

            {tab === "araci" && (
              <section className="mediator">
                <h3><span className="eyebrow">ARACI VE RAPORLAR</span><button className="mini ghost" onClick={() => post("/api/report")}>rapor iste</button></h3>
                <div className="cmd">
                  <input placeholder="Doğal dille emir: ör. 'İHA-2 B5'e gidip baksın'" value={cmd} onChange={(e) => setCmd(e.target.value)} onKeyDown={(e) => e.key === "Enter" && sendCmd()} />
                  <button className="primary" onClick={sendCmd}>Gönder</button>
                </div>
                <div className="notes">
                  {[...reports.map((r) => ({ ...r, kind: "report" })), ...notes]
                    .sort((a, b) => b.t - a.t)
                    .slice(0, 40)
                    .map((n, i) => (
                      <div key={i} className={"note " + n.kind}>
                        <span className="t">{fmtT(n.t)}</span>
                        {n.kind === "report" && <b>Durum raporu · </b>}
                        {n.text}
                      </div>
                    ))}
                </div>
              </section>
            )}

            {tab === "gramer" && (
              <section className="grammar">
                <GrammarBox grammar={grammar} />
              </section>
            )}

            {tab === "deney" && (
              <section className="exp">
                <h3><span className="eyebrow">DENEY · 3 SÜRÜ</span><button className="mini ghost" onClick={runExp} disabled={expLoading}>{expLoading ? "koşuyor…" : "30 senaryo koştur"}</button></h3>
                {exp ? <ExpTable exp={exp} /> : <p className="hint">Aynı senaryoları hiç sormayan, her İHA'nın ayrı sorduğu ve bizim sürüyle koşturup karşılaştırır.</p>}
              </section>
            )}
          </div>
        </aside>
      </main>
    </div>
  );
}

function Logo() {
  return (
    <svg className="logo" viewBox="0 0 40 40" width="34" height="34" aria-label="Konuşan İHA">
      <defs>
        <linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#9ac431" /><stop offset=".5" stopColor="#4fc0c8" /><stop offset="1" stopColor="#1884c8" /></linearGradient>
      </defs>
      <circle cx="20" cy="20" r="4" fill="url(#lg)" />
      <path d="M12 12a11 11 0 0 0 0 16M28 12a11 11 0 0 1 0 16" stroke="url(#lg)" strokeWidth="2.6" fill="none" strokeLinecap="round" />
      <path d="M7 7a18 18 0 0 0 0 26M33 7a18 18 0 0 1 0 26" stroke="url(#lg)" strokeWidth="2.6" fill="none" strokeLinecap="round" opacity=".55" />
    </svg>
  );
}

function Kpi({ label, value, sub, grad }: { label: string; value: string | number; sub?: string; grad?: boolean }) {
  return (
    <div className={"kpi" + (grad ? " grad" : "")}>
      <b>{value}</b>
      <span>{label}</span>
      {sub && <small>{sub}</small>}
    </div>
  );
}

function ChatLog({ log, sel, onSel }: { log: MsgEv[]; sel: MsgEv | null; onSel: (m: MsgEv) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [onlyImportant, setOnlyImportant] = useState(true);
  const shown = onlyImportant ? log.filter((m) => m.verb !== "CLEAR") : log;
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [shown.length]);
  return (
    <>
      <label className="filter"><input type="checkbox" checked={onlyImportant} onChange={(e) => setOnlyImportant(e.target.checked)} /> "CLEAR" (hücre temiz) mesajlarını gizle</label>
      <div className="log" ref={ref}>
        {shown.slice(-120).map((m) => (
          <div key={m.id + m.status} className={"msg v-" + m.verb.toLowerCase() + " st-" + m.status + (sel?.id === m.id ? " sel" : "")} onClick={() => onSel(m)}>
            <span className="t">{fmtT(m.t0)}</span>
            <i style={{ background: m.from < 0 ? C.teal : DRONE_COLORS[m.from % DRONE_COLORS.length] }} />
            <code>{m.text}</code>
            <span className="meta">
              <span className={"st " + m.status} title={m.status}>{STATUS_ICON[m.status]}</span>
              {m.dialect && <span className={"dl " + m.dialect}>{m.dialect.toLocaleUpperCase("tr")}</span>}
              {m.frame_bytes ? <span>{m.frame_bytes} B</span> : null}
            </span>
            <span className="tr">{m.tr}</span>
          </div>
        ))}
      </div>
    </>
  );
}

function Tree({ n, depth = 0 }: { n: TreeNode; depth?: number }) {
  return (
    <div className={"tn k-" + n.k} style={{ marginLeft: depth ? 14 : 0 }}>
      <span>{n.n}</span>
      {n.c?.map((c, i) => <Tree key={i} n={c} depth={depth + 1} />)}
    </div>
  );
}

const FIELD_COLORS = ["#9ac431", "#4fc0c8", "#1884c8", "#e8c547", "#c084fc", "#f472b6", "#fb923c", "#5eead4"];

function Xray({ m }: { m: MsgEv }) {
  const total = (m.fields ?? []).reduce((a, f) => a + f.n, 0);
  const saving = m.json_bytes && m.frame_bytes ? 100 - (100 * m.frame_bytes) / m.json_bytes : 0;
  return (
    <div className="xray-body">
      {m.dialect && (
        <div className="dialect-badge" style={{ borderColor: DIALECT_INFO[m.dialect].color, color: DIALECT_INFO[m.dialect].color }}>
          <b>{DIALECT_INFO[m.dialect].label} ({m.frame_bytes} bayt)</b>
          {m.lossy && <span>budandı — tam cümle: <code>{m.full}</code></span>}
        </div>
      )}
      <div className="sentence"><code>{m.text}</code><span>{m.tr}</span></div>
      {m.ast && <div className="tree"><Tree n={m.ast} /></div>}
      {m.fields && (
        <>
          <div className="bits">
            {m.fields.map((f, i) => f.n > 0 && (
              <div key={i} style={{ flex: f.n, background: FIELD_COLORS[i % FIELD_COLORS.length] }} title={`${f.f}: ${f.v} (${f.n} bit)`}>
                {f.n >= 3 ? f.n : ""}
              </div>
            ))}
          </div>
          <table className="fields">
            <tbody>
              {m.fields.map((f, i) => (
                <tr key={i}><td><i style={{ background: f.f === "PAD" ? "#475569" : FIELD_COLORS[i % FIELD_COLORS.length] }} />{f.f}</td><td>{f.v}</td><td>{f.n} bit</td></tr>
              ))}
            </tbody>
          </table>
          <p className="hint">Yük {total} bit (dolgu dahil) = {m.payload_bytes} bayt + CRC-8 + Reed-Solomon → havada {m.frame_bytes} bayt</p>
          <p className="hex"><code>{m.hex}</code></p>
          {m.tunnel_hex && (
            <>
              <p className="hint">İHA içi köprü (UART, havada taşınmaz): MAVLink v2 TUNNEL #385 → {m.tunnel_bytes} bayt</p>
              <p className="hex"><code>{m.tunnel_hex}</code></p>
            </>
          )}
        </>
      )}
      <div className="proof">
        JSON: <b>{m.json_bytes} B</b> → TSG: <b>{m.frame_bytes} B</b>{saving > 0 && <> (<b>%{saving.toFixed(1)}</b> tasarruf)</>}
        {" · "}Emniyet: {m.status === "rx_reject" ? <b className="bad">Alıcıda reddedildi ({m.reason})</b> : <b className="ok">Gönderici + alıcı GEÇTİ</b>}
        {" · "}{m.status === "ok" ? `teslim ${m.lat.toFixed(2)} sn, alıcı: ${m.recv.map((r) => (r < 0 ? "YKİ" : `U${r + 1}`)).join(", ")}` : m.status === "lost" ? "kanalda kayboldu" : m.status === "rx_reject" ? "uygulanmadı" : "kanal sırasında zaman aşımı"}
      </div>
    </div>
  );
}

function GrammarBox({ grammar }: { grammar: string }) {
  const [text, setText] = useState("Y>* IF snr<0 THEN RELAY alt=60");
  const [res, setRes] = useState<any>(null);
  const [open, setOpen] = useState(false);
  const check = async (t = text) => setRes(await (await fetch(`/api/analyze?text=${encodeURIComponent(t)}`)).json());
  const send = async () => {
    const r = await (await fetch("/api/say", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) })).json();
    setRes(r.ok ? { ...res, sent: r.text } : { ok: false, error: r.error });
  };
  return (
    <>
      <h3>TSG grameri <button className="mini" onClick={() => setOpen(!open)}>{open ? "gizle" : "EBNF/PEG göster"}</button></h3>
      {open && <pre className="ebnf">{grammar}</pre>}
      <div className="cmd">
        <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && check()} placeholder="YKİ cümlesi: Y>U2 GO @B5" />
        <button className="ghost" onClick={() => check()}>Ayrıştır</button>
        <button className="primary" onClick={send}>Gönder</button>
      </div>
      {res && !res.ok && <p className="err">✗ {res.error}</p>}
      {res?.ok && (
        <div className="analyze">
          <p>{res.tr}</p>
          {res.safety ? <p className="err">Emniyet: {res.safety}</p> : <p className="okline">Gramer ✓ · Emniyet ✓{res.sent ? ` · gönderildi: ${res.sent}` : ""}</p>}
          <table>
            <thead><tr><th>Lehçe</th><th>Cümle</th><th>Bit</th><th>Çerçeve</th></tr></thead>
            <tbody>
              {res.dialects.map((d: any) => (
                <tr key={d.dialect}><td>{d.dialect.toLocaleUpperCase("tr")}</td><td><code>{d.text}</code></td><td>{d.payload_bits}</td><td>{d.frame_bytes} B</td></tr>
              ))}
              <tr><td>JSON</td><td>—</td><td>{res.json_bytes * 8}</td><td>{res.json_bytes} B</td></tr>
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function AbRow({ label, a, b, worse }: { label: string; a: string | number; b: string | number; worse: boolean }) {
  return (
    <tr>
      <td>{label}</td>
      <td className="a">{a}</td>
      <td className={worse ? "b worse" : "b"}>{b}</td>
    </tr>
  );
}

function ExpTable({ exp }: { exp: any }) {
  const rows: [string, string][] = Object.entries(exp.policies);
  const f = (p: string, k: string) => `${exp.rows[p][k].mean}`;
  return (
    <>
      <table>
        <thead>
          <tr><th>Sürü</th><th>Bulunan /6</th><th>Yanlış onay</th><th>YKİ'ye soru</th><th>Süre (dk)</th></tr>
        </thead>
        <tbody>
          {rows.map(([p, name]) => (
            <tr key={p} className={p === "ours" ? "ours" : ""}>
              <td>{name}</td>
              <td>{f(p, "confirmed_true")}</td>
              <td>{f(p, "confirmed_false")}</td>
              <td>{f(p, "questions")}</td>
              <td>{(exp.rows[p].t_done.mean / 60).toFixed(1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint">
        {exp.seeds} senaryo ortalaması; YKİ operatörü simüle (soru başına 15 sn). Rust çekirdek:{" "}
        {Object.entries(exp.bench_ms_per_step).map(([n, ms]) => `${n} İHA → ${ms} ms/adım`).join(", ")}
      </p>
    </>
  );
}

// Sade YKİ: kâğıt zemin, tek vurgu rengi, yavaş demo. Karar gerektiğinde senaryo durur.
import { useEffect, useRef, useState } from "react";
import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource, Map as MlMap, Marker } from "maplibre-gl";
import type * as GeoJSON from "geojson";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { fmtT, post, project, STATE_TR, type MsgEv, type Snapshot } from "./App";

maplibregl.setWorkerUrl(workerUrl);

const K = { paper: "#e9e9e6", ink: "#111111", ink2: "#5c5c56", faint: "#a3a39c", line: "#d4d4cf", accent: "#e5582b", white: "#ffffff" };
type SnapX = Snapshot & { hold?: { decision: boolean; held: boolean; scene_wait: number; scene_hold: number } };
type Esc = { cell: string; conf: number; x?: number; y?: number };

/** Liberty stilini kâğıt/mürekkep tonlarına çevirir: renk yok, yalnız gri. */
function paperize(m: MlMap) {
  for (const l of m.getStyle().layers) {
    const sl = (l as any)["source-layer"] as string | undefined;
    const set = (k: string, v: unknown) => { try { m.setPaintProperty(l.id, k as any, v); } catch { /* yok say */ } };
    const hide = () => m.setLayoutProperty(l.id, "visibility", "none");
    if (l.type === "background") set("background-color", K.paper);
    else if (l.type === "fill") {
      if (sl === "water") set("fill-color", "#d9dad6");
      else if (sl === "building") { set("fill-color", "#dededa"); set("fill-outline-color", "#cfcfca"); }
      else if (sl === "park" || sl === "landcover" || sl === "landuse") set("fill-color", "#e3e3df");
      else hide();
    } else if (l.type === "fill-extrusion") { set("fill-extrusion-color", "#dcdcd7"); set("fill-extrusion-opacity", 0.9); }
    else if (l.type === "line") {
      if (sl === "transportation") set("line-color", l.id.includes("casing") ? "#d8d8d3" : K.white);
      else if (sl === "waterway") set("line-color", "#d0d2ce");
      else hide();
    } else if (l.type === "symbol") {
      if (sl === "place" || sl === "water_name") {
        set("text-color", K.ink2); set("text-halo-color", K.paper); set("icon-opacity", 0);
      } else if (sl === "transportation_name") {
        set("text-color", K.faint); set("text-halo-color", K.paper); set("text-opacity", 0.7);
      } else hide();
    }
  }
}

export default function Sade() {
  const mapDiv = useRef<HTMLDivElement>(null);
  const map = useRef<MlMap | null>(null);
  const markers = useRef<Map<number, { m: Marker; el: HTMLDivElement }>>(new Map());
  const ready = useRef(false);
  const fitted = useRef(false);
  const focused = useRef<string | null>(null);
  const [snap, setSnap] = useState<SnapX | null>(null);
  const [log, setLog] = useState<MsgEv[]>([]);
  const [connected, setConnected] = useState(false);
  const [is3d, setIs3d] = useState(false);
  const [cmd, setCmd] = useState("");
  const [showCode, setShowCode] = useState(false);

  // ---------- WebSocket
  useEffect(() => {
    let ws: WebSocket;
    let stop = false;
    const connect = () => {
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
      ws.onopen = () => setConnected(true);
      ws.onclose = () => { setConnected(false); if (!stop) setTimeout(connect, 1000); };
      ws.onmessage = (ev) => {
        const s: SnapX = JSON.parse(ev.data);
        setSnap(s);
        if (s.log) setLog(s.log);
        const msgs = s.events.filter((e) => e.type === "msg") as MsgEv[];
        if (msgs.length) setLog((l) => [...l, ...msgs].slice(-200));
      };
    };
    connect();
    return () => { stop = true; ws?.close(); };
  }, []);

  // ---------- harita
  useEffect(() => {
    if (!mapDiv.current || map.current) return;
    const m = new maplibregl.Map({
      container: mapDiv.current, style: `${location.origin}/map/style.json?name=liberty`,
      center: [36.159, 36.204], zoom: 14.6, attributionControl: { compact: true },
    });
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    m.on("load", () => {
      paperize(m);
      const empty = { type: "FeatureCollection", features: [] } as GeoJSON.FeatureCollection;
      for (const id of ["area", "covered", "links", "dets", "gcs"]) m.addSource(id, { type: "geojson", data: empty });
      m.addLayer({ id: "covered-fill", type: "fill", source: "covered", paint: { "fill-color": K.ink, "fill-opacity": 0.045 } });
      m.addLayer({ id: "area-line", type: "line", source: "area", paint: { "line-color": K.ink, "line-width": 1, "line-opacity": 0.35 } });
      m.addLayer({ id: "links-line", type: "line", source: "links", paint: { "line-color": K.ink, "line-width": 0.8, "line-opacity": 0.28 } });
      m.addLayer({
        id: "dets-ring", type: "circle", source: "dets",
        paint: { "circle-radius": ["case", ["get", "focus"], 22, 0], "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": K.accent, "circle-stroke-width": 1.5, "circle-stroke-opacity": 0.8 },
      });
      m.addLayer({
        id: "dets-dot", type: "circle", source: "dets",
        paint: { "circle-radius": 6, "circle-color": ["get", "fill"], "circle-stroke-color": ["get", "stroke"], "circle-stroke-width": 1.5 },
      });
      m.addLayer({
        id: "dets-label", type: "symbol", source: "dets",
        layout: { "text-field": ["get", "label"], "text-size": 11, "text-offset": [0, 1.5], "text-font": ["Noto Sans Regular"] },
        paint: { "text-color": K.ink, "text-halo-color": K.paper, "text-halo-width": 1.6 },
      });
      m.addLayer({ id: "gcs-dot", type: "circle", source: "gcs", paint: { "circle-radius": 7, "circle-color": ["case", ["get", "link"], K.ink, K.faint], "circle-stroke-color": K.paper, "circle-stroke-width": 3 } });
      m.addLayer({
        id: "gcs-label", type: "symbol", source: "gcs",
        layout: { "text-field": "YKİ", "text-size": 11, "text-offset": [0, 1.6], "text-font": ["Noto Sans Bold"] },
        paint: { "text-color": K.ink, "text-halo-color": K.paper, "text-halo-width": 2 },
      });
      ready.current = true;
    });
    map.current = m;
  }, []);

  useEffect(() => { map.current?.easeTo({ pitch: is3d ? 55 : 0, bearing: is3d ? -20 : 0, duration: 1400 }); }, [is3d]);

  const st = snap?.state;
  const mt = st?.metrics;
  const open = (snap?.questions ?? []).filter((q) => q.status === "open");
  const thinking = (snap?.questions ?? []).filter((q) => q.status === "thinking");
  const focusCells = new Set(open.flatMap((q) => (q.escalations as Esc[]).map((e) => e.cell)));

  // ---------- harita güncelle
  useEffect(() => {
    const m = map.current;
    if (!snap || !m || !ready.current) return;
    const { state: s, origin } = snap;
    const P = (x: number, y: number) => project(origin, x, y);
    const fc = (f: GeoJSON.Feature[]) => ({ type: "FeatureCollection", features: f }) as GeoJSON.FeatureCollection;
    const size = s.cells * s.cell_m;
    const rect = (x0: number, y0: number, x1: number, y1: number) => [[P(x0, y0), P(x1, y0), P(x1, y1), P(x0, y1), P(x0, y0)]];
    if (!fitted.current) { fitted.current = true; m.fitBounds([P(-80, -80), P(size + 40, size + 40)], { padding: 40, duration: 0 }); }
    (m.getSource("area") as GeoJSONSource).setData(fc([{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: rect(0, 0, size, size) } }]));
    (m.getSource("covered") as GeoJSONSource).setData(fc(s.covered.map((c) => {
      const r = Math.floor(c / s.cells), col = c % s.cells;
      return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: rect(col * s.cell_m, r * s.cell_m, (col + 1) * s.cell_m, (r + 1) * s.cell_m) } };
    })));
    const pos = (i: number) => (i < 0 ? P(s.gcs.x, s.gcs.y) : P(s.drones[i].x, s.drones[i].y));
    (m.getSource("links") as GeoJSONSource).setData(fc(s.links.map(([a, b]) => ({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [pos(a), pos(b)] } }))));
    (m.getSource("dets") as GeoJSONSource).setData(fc(s.dets.map((d) => {
      const conf = d.status === "confirmed", rej = d.status === "rejected", foc = focusCells.has(d.cell);
      return {
        type: "Feature",
        properties: {
          fill: conf ? K.ink : rej ? K.paper : foc || d.escalated ? K.accent : K.white,
          stroke: rej ? K.faint : conf ? K.ink : foc || d.escalated ? K.accent : K.ink2,
          focus: foc,
          label: conf ? `Kazazede · ${d.cell}` : rej ? `${d.cell} · yanlış alarm` : `${d.cell} · %${d.conf}`,
        },
        geometry: { type: "Point", coordinates: P(d.x, d.y) },
      };
    })));
    (m.getSource("gcs") as GeoJSONSource).setData(fc([{ type: "Feature", properties: { link: s.gcs.link }, geometry: { type: "Point", coordinates: P(s.gcs.x, s.gcs.y) } }]));

    for (const d of s.drones) {
      let mk = markers.current.get(d.id);
      if (!mk) {
        const el = document.createElement("div");
        el.className = "s-drone";
        el.innerHTML = `<div class="s-bubble"></div><div class="s-dot">${d.id + 1}</div>`;
        mk = { m: new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat(P(d.x, d.y)).addTo(m), el };
        markers.current.set(d.id, mk);
      }
      mk.m.setLngLat(P(d.x, d.y));
      const b = mk.el.querySelector(".s-bubble") as HTMLDivElement;
      if (d.bubble) {
        b.innerHTML = `<span>${d.bubble.tr.replace(/^İHA-\d+: /, "")}</span>` + (showCode ? `<code>${d.bubble.code}</code>` : "");
        b.style.opacity = String(Math.max(0, 1 - Math.max(0, d.bubble.age - 4) / 1.5));
        b.style.display = "block";
      } else b.style.display = "none";
      const dot = mk.el.querySelector(".s-dot") as HTMLDivElement;
      dot.classList.toggle("low", d.battery < 20);
      mk.el.style.opacity = d.state === "landed" || d.state === "crashed" ? "0.35" : "1";
      mk.el.style.zIndex = d.bubble ? "5" : "1";
    }

    // Karar anında haritayı ilgili hücreye götür; karar verilince geri dön.
    const q = open[0];
    const key = q ? q.id : null;
    if (key !== focused.current) {
      focused.current = key;
      const e = q && (q.escalations as Esc[]).find((x) => x.x != null);
      if (e && e.x != null && e.y != null) m.easeTo({ center: P(e.x, e.y), zoom: 16.2, duration: 1600 });
      else if (!q) m.fitBounds([P(-80, -80), P(size + 40, size + 40)], { padding: 40, duration: 1600 });
    }
  }, [snap, showCode]);

  // ---------- eylemler
  const clearMarkers = () => {
    fitted.current = false;
    for (const { m } of markers.current.values()) m.remove();
    markers.current.clear();
    setLog([]);
  };
  const startDemo = async () => { clearMarkers(); await post("/api/demo", { speed: 2, scene_hold: 8 }); };
  const restart = async () => { clearMarkers(); await post("/api/reset", { policy: "ours", seed: 7 }); await post("/api/speed", { speed: 2 }); };
  const sendCmd = async () => { if (!cmd.trim()) return; await post("/api/command", { text: cmd }); setCmd(""); };

  const held = !!snap?.hold?.held;
  const sceneWait = snap?.hold?.scene_wait ?? 0;
  const jam = Math.round((st?.channel.jam ?? 0) * 100);
  const feed = log.filter((m) => m.verb !== "CLEAR").slice(-40).reverse();

  return (
    <div className="s-app">
      <header className="s-top">
        <a className="s-brand" href="/sunum-sade"><span>KONUŞAN</span><span>İHA</span></a>
        <div className="s-clock">
          <b>T+{fmtT(mt?.t ?? 0)}</b>
          <span>{st?.done ? "Görev tamam" : held ? "Karar bekleniyor" : snap?.running ? "Görevde" : "Duraklatıldı"}</span>
        </div>
        <nav className="s-actions">
          <button className="s-pill dark" onClick={startDemo}>Demo</button>
          <button className="s-pill" onClick={() => post("/api/pause", { pause: !!snap?.running })}>{snap?.running ? "Duraklat" : "Devam"}</button>
          <button className="s-pill" onClick={restart}>Baştan</button>
          <div className="s-seg" title="Hız">
            {[1, 2, 4].map((v) => <button key={v} className={snap?.speed === v ? "on" : ""} onClick={() => post("/api/speed", { speed: v })}>{v}×</button>)}
          </div>
        </nav>
        <span className={"s-conn" + (connected ? " ok" : "")}>
          {snap?.sitl?.enabled ? "ArduPilot SITL · " : ""}{connected ? "Bağlı" : "Bağlantı yok"}
        </span>
      </header>

      <main className="s-main">
        <section className="s-map-wrap">
          <div ref={mapDiv} className="s-map" />
          {held && open.length > 0 && <div className="s-held"><i />Senaryo durdu · kararınızı bekliyor</div>}
          {snap?.demo && snap.scene && (
            <div className="s-scene" key={snap.scene.i}>
              <small>Sahne {snap.scene.i} / {snap.scene.n}</small>
              <b>{snap.scene.title.replace(/^Sahne \d+ · /, "")}</b>
              <p>{snap.scene.text}</p>
              {sceneWait > 0 && (
                <div className="s-scene-go">
                  <div className="s-bar"><i style={{ animationDuration: `${snap.hold?.scene_hold ?? 8}s` }} /></div>
                  <button className="s-link" onClick={() => post("/api/hold", { resume_scene: true })}>Devam →</button>
                </div>
              )}
            </div>
          )}
          <div className="s-mapctl">
            <div className="s-seg">
              <button className={!is3d ? "on" : ""} onClick={() => setIs3d(false)}>2D</button>
              <button className={is3d ? "on" : ""} onClick={() => setIs3d(true)}>3D</button>
            </div>
            <label className="s-check"><input type="checkbox" checked={showCode} onChange={(e) => setShowCode(e.target.checked)} />Telsiz cümlesini göster</label>
          </div>
        </section>

        <aside className="s-side">
          {open.length > 0 ? open.map((q) => (
            <div key={q.id} className="s-decision">
              <small>Sürü soruyor</small>
              <p>{q.question}</p>
              <div className="s-opts">
                {q.options?.map((o, i) => (
                  <button key={o.id} className={i === 0 ? "s-pill dark" : "s-pill"} onClick={() => post("/api/answer", { qid: q.id, option: o.id })}>{o.label}</button>
                ))}
              </div>
              {held && <span className="s-note">Siz karar verene kadar simülasyon bekliyor.</span>}
            </div>
          )) : thinking.length > 0 ? (
            <div className="s-decision soft"><small>Aracı düşünüyor</small><p>{thinking[0].escalations.length} çözülemeyen tespit tek soruda toplanıyor…</p></div>
          ) : null}

          <div className="s-stats">
            <div><b>{mt ? mt.confirmed_true + mt.confirmed_false : 0}</b><span>Doğrulanan</span></div>
            <div><b>%{Math.round((mt?.coverage ?? 0) * 100)}</b><span>Taranan</span></div>
            <div><b>{mt?.questions ?? 0}</b><span>Soru</span></div>
          </div>

          <div className="s-block">
            <h4>Sürü</h4>
            {st?.drones.map((d) => (
              <div key={d.id} className="s-row">
                <span className="s-num">{d.id + 1}</span>
                <span>
                  {STATE_TR[d.state]}{d.task != null ? ` · ${st.dets[d.task]?.cell}` : ""}
                  {snap?.sitl?.drones?.[d.id] ? ` (${snap.sitl.drones[d.id].mode})` : ""}
                </span>
                <span className="s-batt"><i style={{ width: `${d.battery}%`, background: d.battery < 20 ? K.accent : K.ink }} /></span>
              </div>
            ))}
          </div>

          <div className="s-block grow">
            <h4>Konuşma</h4>
            <div className="s-feed">
              {feed.map((m) => (
                <div key={m.id + m.status} className={"s-msg" + (m.status !== "ok" ? " lost" : "")}>
                  <span className="t">{fmtT(m.t0)}</span>
                  <p>{m.tr}</p>
                  {showCode && <code>{m.text}</code>}
                </div>
              ))}
              {!feed.length && <p className="s-empty">Henüz konuşma yok. “Demo” ile başlayın.</p>}
            </div>
          </div>

          <div className="s-block">
            <h4>Kanal</h4>
            <div className="s-seg wide">
              {[0, 50, 85].map((v) => <button key={v} className={jam === v ? "on" : ""} onClick={() => post("/api/jam", { level: v / 100 })}>{v === 0 ? "Temiz" : `Karıştırma %${v}`}</button>)}
            </div>
            <button className={"s-pill full" + (st?.gcs.link === false ? " warn" : "")} onClick={() => post("/api/link", { up: !st?.gcs.link })}>
              {st?.gcs.link === false ? "YKİ bağlantısını geri getir" : "YKİ bağlantısını kes"}
            </button>
            <div className="s-cmd">
              <input value={cmd} onChange={(e) => setCmd(e.target.value)} onKeyDown={(e) => e.key === "Enter" && sendCmd()} placeholder="Sürüye emir: “İHA-2 B5’e baksın”" />
              <button onClick={sendCmd}>→</button>
            </div>
          </div>
          <a className="s-foot" href="/">Karşılaştırmalı İkili Demo →</a>
          <a className="s-foot" href="/yki">Ayrıntılı YKİ (röntgen, A/B, gramer) →</a>
        </aside>
      </main>
    </div>
  );
}

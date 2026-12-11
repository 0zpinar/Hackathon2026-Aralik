import { useEffect, useRef, useState } from "react";
import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource, Map as MlMap, Marker } from "maplibre-gl";
import type * as GeoJSON from "geojson";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import {
  fmtT,
  post,
  project,
  type Dialect,
  type MsgEv,
  type SitlDroneInfo,
  type Snapshot,
  type WorldState,
} from "./App";

maplibregl.setWorkerUrl(workerUrl);

const K = {
  paper: "#e9e9e6",
  paper2: "#f2f2ef",
  ink: "#111111",
  ink2: "#5c5c56",
  faint: "#a3a39c",
  line: "#d4d4cf",
  accent: "#e5582b",
  white: "#ffffff",
};

const DIALECT_TR: Record<Dialect, { label: string; ecc: string }> = {
  tam: { label: "TAM GRAMER", ecc: "RS 2B" },
  taktik: { label: "TAKTİK LEHÇE", ecc: "RS 4B" },
  acil: { label: "ACİL MİKRO-SÖZDİZİMİ", ecc: "RS 6B" },
};

const PROTO_LABELS: Record<string, string> = {
  json: "JSON",
  mavlink: "MAVLink v2",
  protobuf: "Protobuf (CBOR)",
  flatbuffers: "FlatBuffers",
  ros2: "ROS 2 (CDR/DDS)",
  msp: "MSP",
};

const STATUS_TR: Record<string, { text: string; ok: boolean }> = {
  ok: { text: "✓ İletildi", ok: true },
  lost: { text: "✗ Kayıp", ok: false },
  ttl: { text: "✗ Kuyruk TTL", ok: false },
  no_link: { text: "✗ Bağlantı Yok", ok: false },
  rx_reject: { text: "✗ Emniyet Reddi", ok: false },
};

type NoiseStat = {
  delivery_pct: number;
  loss_pct: number;
  bytes_air: number;
  mean_latency: number;
  ttl_dropped: number;
  confirmed_true: number;
  t_done: number;
};

type ProtoEntry = {
  id: string;
  name: string;
  subtitle: string;
  fec: string;
  adapt: string;
  safety: string;
  pros_cons: string[];
  sample_bytes: number;
  cond_bytes: number;
  size_ratio_vs_ours: number;
  sample_wire: string;
  sample_hex: string;
  stats_by_noise: Record<string, NoiseStat>;
};

type ProtocolsPayload = {
  seeds: number;
  sample_sentence: string;
  ours: {
    id: string;
    name: string;
    subtitle: string;
    tam_bytes: number;
    taktik_bytes: number;
    acil_bytes: number;
    fec: string;
    adapt: string;
    safety: string;
    stats_by_noise: Record<string, NoiseStat>;
  };
  protocols: ProtoEntry[];
};

function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  return `${(b / 1024).toFixed(1)} KB`;
}

/** Haritayı kâğıt/mürekkep tonlarına çevirir: renk yok, yalnız kâğıt ve gri. */
function paperize(m: MlMap) {
  for (const l of m.getStyle().layers) {
    const sl = (l as any)["source-layer"] as string | undefined;
    const set = (k: string, v: unknown) => {
      try {
        m.setPaintProperty(l.id, k as any, v);
      } catch {
        /* yok say */
      }
    };
    const hide = () => {
      try {
        m.setLayoutProperty(l.id, "visibility", "none");
      } catch {
        /* yok say */
      }
    };
    if (l.type === "background") set("background-color", K.paper);
    else if (l.type === "fill") {
      if (sl === "water") set("fill-color", "#d9dad6");
      else if (sl === "building") {
        set("fill-color", "#dededa");
        set("fill-outline-color", "#cfcfca");
      } else if (sl === "park" || sl === "landcover" || sl === "landuse") set("fill-color", "#e3e3df");
      else hide();
    } else if (l.type === "fill-extrusion") {
      set("fill-extrusion-color", "#dcdcd7");
      set("fill-extrusion-opacity", 0.9);
    } else if (l.type === "line") {
      if (sl === "transportation") set("line-color", l.id.includes("casing") ? "#d8d8d3" : K.white);
      else if (sl === "waterway") set("line-color", "#d0d2ce");
      else hide();
    } else if (l.type === "symbol") {
      if (sl === "place" || sl === "water_name") {
        set("text-color", K.ink2);
        set("text-halo-color", K.paper);
        set("icon-opacity", 0);
      } else if (sl === "transportation_name") {
        set("text-color", K.faint);
        set("text-halo-color", K.paper);
        set("text-opacity", 0.65);
      } else hide();
    }
  }
}

// ---------------------------------------------------------------- Minimalist Harita
function SwarmMap({
  world,
  origin,
  truth,
  kind,
  resetKey,
  sitlDrones,
  lastDroneStatus,
}: {
  world: WorldState | undefined;
  origin: { lat: number; lon: number } | undefined;
  truth?: { x: number; y: number; victim: boolean }[];
  kind: "std" | "ours";
  resetKey: string;
  sitlDrones?: SitlDroneInfo[];
  lastDroneStatus: Map<number, string>;
}) {
  const divRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MlMap | null>(null);
  const readyRef = useRef(false);
  const fittedRef = useRef(false);
  const markersRef = useRef<Map<number, { m: Marker; el: HTMLDivElement }>>(new Map());

  useEffect(() => {
    if (!divRef.current || mapRef.current) return;
    const m = new maplibregl.Map({
      container: divRef.current,
      style: `${location.origin}/map/style.json?name=liberty`,
      center: [36.159, 36.204],
      zoom: 14.35,
      attributionControl: { compact: true },
    });
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    m.on("load", () => {
      paperize(m);
      const empty = { type: "FeatureCollection", features: [] } as GeoJSON.FeatureCollection;
      for (const id of ["area", "covered", "links", "dets", "gcs", "truth"]) {
        m.addSource(id, { type: "geojson", data: empty });
      }
      m.addLayer({
        id: "covered-fill",
        type: "fill",
        source: "covered",
        paint: { "fill-color": K.ink, "fill-opacity": 0.048 },
      });
      m.addLayer({
        id: "area-line",
        type: "line",
        source: "area",
        paint: { "line-color": K.ink, "line-width": 1, "line-opacity": 0.4 },
      });
      m.addLayer({
        id: "links-line",
        type: "line",
        source: "links",
        paint: {
          "line-color": kind === "ours" ? K.accent : K.ink,
          "line-width": 0.9,
          "line-opacity": 0.32,
          "line-dasharray": [2, 2],
        },
      });
      m.addLayer({
        id: "dets-dot",
        type: "circle",
        source: "dets",
        paint: {
          "circle-radius": 5.5,
          "circle-color": ["get", "fill"],
          "circle-stroke-color": ["get", "stroke"],
          "circle-stroke-width": 1.5,
        },
      });
      m.addLayer({
        id: "dets-label",
        type: "symbol",
        source: "dets",
        layout: {
          "text-field": ["get", "label"],
          "text-size": 10.5,
          "text-offset": [0, 1.45],
          "text-font": ["Noto Sans Regular"],
        },
        paint: { "text-color": K.ink, "text-halo-color": K.paper, "text-halo-width": 1.6 },
      });
      m.addLayer({
        id: "truth-dot",
        type: "circle",
        source: "truth",
        paint: {
          "circle-radius": 5,
          "circle-color": "rgba(0,0,0,0)",
          "circle-stroke-color": ["case", ["get", "victim"], K.accent, K.faint],
          "circle-stroke-width": 1.6,
        },
      });
      m.addLayer({
        id: "gcs-dot",
        type: "circle",
        source: "gcs",
        paint: {
          "circle-radius": 6.5,
          "circle-color": ["case", ["get", "link"], K.ink, K.faint],
          "circle-stroke-color": K.paper,
          "circle-stroke-width": 2.5,
        },
      });
      m.addLayer({
        id: "gcs-label",
        type: "symbol",
        source: "gcs",
        layout: {
          "text-field": "YKİ",
          "text-size": 10.5,
          "text-offset": [0, 1.55],
          "text-font": ["Noto Sans Bold"],
        },
        paint: { "text-color": K.ink, "text-halo-color": K.paper, "text-halo-width": 1.8 },
      });
      readyRef.current = true;
    });
    mapRef.current = m;
    const ro = new ResizeObserver(() => m.resize());
    ro.observe(divRef.current);
    return () => {
      ro.disconnect();
      m.remove();
      mapRef.current = null;
    };
  }, [kind]);

  useEffect(() => {
    fittedRef.current = false;
    for (const { m } of markersRef.current.values()) m.remove();
    markersRef.current.clear();
  }, [resetKey]);

  useEffect(() => {
    const m = mapRef.current;
    if (!m || !readyRef.current || !world || !origin) return;
    const P = (x: number, y: number) => project(origin, x, y);
    const fc = (features: GeoJSON.Feature[]) =>
      ({ type: "FeatureCollection", features }) as GeoJSON.FeatureCollection;
    const size = world.cells * world.cell_m;
    const rect = (x0: number, y0: number, x1: number, y1: number) => [
      [P(x0, y0), P(x1, y0), P(x1, y1), P(x0, y1), P(x0, y0)],
    ];

    if (!fittedRef.current) {
      fittedRef.current = true;
      m.fitBounds([P(-70, -70), P(size + 35, size + 35)], {
        padding: { top: 68, bottom: 24, left: 26, right: 26 },
        duration: 0,
      });
    }

    (m.getSource("area") as GeoJSONSource).setData(
      fc([{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: rect(0, 0, size, size) } }]),
    );
    (m.getSource("covered") as GeoJSONSource).setData(
      fc(
        world.covered.map((c) => {
          const r = Math.floor(c / world.cells);
          const col = c % world.cells;
          return {
            type: "Feature",
            properties: {},
            geometry: {
              type: "Polygon",
              coordinates: rect(col * world.cell_m, r * world.cell_m, (col + 1) * world.cell_m, (r + 1) * world.cell_m),
            },
          };
        }),
      ),
    );
    const pos = (i: number) => (i < 0 ? P(world.gcs.x, world.gcs.y) : P(world.drones[i].x, world.drones[i].y));
    (m.getSource("links") as GeoJSONSource).setData(
      fc(
        world.links.map(([a, b]) => ({
          type: "Feature",
          properties: {},
          geometry: { type: "LineString", coordinates: [pos(a), pos(b)] },
        })),
      ),
    );
    (m.getSource("dets") as GeoJSONSource).setData(
      fc(
        world.dets.map((d) => {
          const conf = d.status === "confirmed";
          const rej = d.status === "rejected";
          return {
            type: "Feature",
            properties: {
              fill: conf ? K.accent : rej ? K.paper : d.escalated ? K.accent : K.white,
              stroke: rej ? K.faint : conf || d.escalated ? K.accent : K.ink,
              label: conf ? `Kazazede · ${d.cell}` : rej ? `${d.cell} · yanlış` : `${d.cell} · %${d.conf}`,
            },
            geometry: { type: "Point", coordinates: P(d.x, d.y) },
          };
        }),
      ),
    );
    (m.getSource("gcs") as GeoJSONSource).setData(
      fc([{ type: "Feature", properties: { link: world.gcs.link }, geometry: { type: "Point", coordinates: P(world.gcs.x, world.gcs.y) } }]),
    );
    (m.getSource("truth") as GeoJSONSource).setData(
      fc(
        (truth ?? []).map((t) => ({
          type: "Feature",
          properties: { victim: t.victim },
          geometry: { type: "Point", coordinates: P(t.x, t.y) },
        })),
      ),
    );

    for (const d of world.drones) {
      let mk = markersRef.current.get(d.id);
      if (!mk) {
        const el = document.createElement("div");
        el.className = "dm-drone";
        el.innerHTML = `<div class="dm-bubble"></div><div class="dm-dot${kind === "ours" ? " ours" : ""}">${d.id + 1}</div>`;
        const marker = new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat(P(d.x, d.y)).addTo(m);
        mk = { m: marker, el };
        markersRef.current.set(d.id, mk);
      }
      mk.m.setLngLat(P(d.x, d.y));
      const bubble = mk.el.querySelector(".dm-bubble") as HTMLDivElement;
      if (d.bubble) {
        const st = lastDroneStatus.get(d.id);
        const isLost = (st && st !== "ok") || d.bubble.code.startsWith("⛔");
        bubble.className = "dm-bubble" + (isLost ? " lost" : "");
        bubble.innerHTML = `<span>${d.bubble.tr.replace(/^İHA-\d+: /, "")}</span><code>${d.bubble.code}</code>`;
        bubble.style.opacity = String(Math.max(0, 1 - Math.max(0, d.bubble.age - 3.5) / 1.5));
        bubble.style.display = "block";
      } else {
        bubble.style.display = "none";
      }
      const dot = mk.el.querySelector(".dm-dot") as HTMLDivElement;
      dot.className = "dm-dot" + (kind === "ours" ? " ours" : "") + (d.battery < 20 ? " low" : "");
      const sitlMode = sitlDrones?.[d.id]?.mode;
      dot.title = `${kind === "ours" ? "SİHA" : "İHA"}-${d.id + 1} · %${Math.round(d.battery)}${sitlMode ? ` · ${sitlMode}` : ""}`;
      mk.el.style.opacity = d.state === "landed" || d.state === "crashed" ? "0.35" : "1";
      mk.el.style.zIndex = d.bubble ? "5" : "1";
    }
  }, [world, origin, truth, kind, sitlDrones, lastDroneStatus]);

  return <div ref={divRef} className="d-map-canvas" />;
}

// ---------------------------------------------------------------- Minimalist Telemetri Kutusu
function TelemetryBox({
  subtitle,
  world,
  msg,
  isOurs,
  compareBytes,
}: {
  subtitle: string;
  world: WorldState | undefined;
  msg: MsgEv | null;
  isOurs: boolean;
  compareBytes?: number;
}) {
  const mt = world?.metrics;
  const totalMsgs = mt?.msgs ?? 0;
  const delivered = mt?.delivered ?? 0;
  const lossPct = totalMsgs > 0 ? Math.min(100, Math.max(0, ((totalMsgs - delivered) / totalMsgs) * 100)) : 0;
  const highLoss = lossPct >= 30;

  const frameBytes = msg?.frame_bytes ?? (isOurs ? 7 : 0);
  const frameBits = frameBytes * 8;
  const rateBps = Math.round(world?.channel.rate ?? 2400);
  const airtimeMs =
    msg?.airtime != null
      ? (msg.airtime * 1000).toFixed(0)
      : frameBytes
        ? ((frameBits / Math.max(100, rateBps)) * 1000).toFixed(0)
        : "0";
  const stInfo = STATUS_TR[msg?.status ?? "ok"] ?? STATUS_TR.ok;
  const wireDisplay = msg ? msg.wire_msg || msg.text : "Telsiz paketi bekleniyor…";

  const ratio =
    isOurs && compareBytes && frameBytes > 0 && compareBytes > frameBytes
      ? (compareBytes / frameBytes).toFixed(1)
      : null;

  return (
    <div className="d-telem">
      <div className="d-telem-head">
        <h3>Telemetriler</h3>
        <span>{subtitle}</span>
      </div>

      <div className="d-tlist">
        <div className="d-trow">
          <span className="d-tarrow">↳</span>
          <span className="d-tkey">Haberleşme protokolü mesajı</span>
          <div className="d-tval">
            <div className="d-tmsg-top">
              <code className={"d-tcode" + (msg && !stInfo.ok ? " lost" : "")} title={wireDisplay}>
                {wireDisplay}
              </code>
              {msg && <span className={"d-tstate" + (stInfo.ok ? "" : " lost")}>{stInfo.text}</span>}
            </div>
            <div className="d-tsub">
              {msg
                ? isOurs
                  ? `${msg.dialect ? `${DIALECT_TR[msg.dialect].label} (${DIALECT_TR[msg.dialect].ecc}) · ` : ""}${msg.hex ?? ""} · ${msg.tr}`
                  : `${msg.hex ?? ""} · ${msg.tr}`
                : "Tarama devam ediyor…"}
            </div>
          </div>
        </div>

        <div className="d-trow">
          <span className="d-tarrow">↳</span>
          <span className="d-tkey">Mesajın boyutu, iletim hızı</span>
          <div className="d-tval">
            <div className="d-tmetrics">
              <b>{frameBytes ? `${frameBytes} B` : "—"}</b>
              <span>
                ({isOurs && msg?.payload_bits ? `${msg.payload_bits} bit yük` : `${frameBits} bit`})
              </span>
              <b>{rateBps} bps</b>
              <span>
                · {airtimeMs} ms · Toplam {fmtBytes(mt?.bytes_air ?? 0)}
              </span>
              {ratio && <em>{ratio}× daha küçük</em>}
            </div>
          </div>
        </div>

        <div className="d-trow">
          <span className="d-tarrow">↳</span>
          <span className="d-tkey">Paket kaybı</span>
          <div className="d-tval">
            <div className="d-tloss">
              <span className={"d-tloss-num" + (highLoss ? " high" : "")}>%{lossPct.toFixed(1)}</span>
              <div className="d-tloss-right">
                <div className="d-tloss-bar">
                  <i className={highLoss ? "high" : ""} style={{ width: `${Math.min(100, lossPct)}%` }} />
                </div>
                <span className="d-tsub">
                  Teslim {delivered}/{totalMsgs} · Kayıp {mt?.lost ?? 0} · TTL {mt?.ttl_dropped ?? 0} · Gecikme{" "}
                  {(mt?.mean_latency ?? 0).toFixed(2)}s
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Ana Uygulama
export default function Demo() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [view, setView] = useState<"sim" | "protocols">("sim");
  const [protoData, setProtoData] = useState<ProtocolsPayload | null>(null);
  const [oursMsg, setOursMsg] = useState<MsgEv | null>(null);
  const [stdMsg, setStdMsg] = useState<MsgEv | null>(null);
  const [resetCounter, setResetCounter] = useState(0);

  const [noisePct, setNoisePct] = useState<number>(30);
  const draggingNoise = useRef(false);
  const jamTimer = useRef<number | null>(null);

  const oursDroneStatus = useRef<Map<number, string>>(new Map());
  const stdDroneStatus = useRef<Map<number, string>>(new Map());

  useEffect(() => {
    fetch("/api/protocols")
      .then((r) => r.json())
      .then((d) => setProtoData(d))
      .catch(() => {});
  }, []);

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
        if (s.protocols) setProtoData(s.protocols);
        if (!draggingNoise.current && s.state?.channel) {
          setNoisePct(Math.round(s.state.channel.jam * 100));
        }
        if (s.last_msg) setOursMsg(s.last_msg);
        if (s.twin_last_msg) setStdMsg(s.twin_last_msg);

        for (const e of (s.events ?? []) as MsgEv[]) {
          if (e.type === "msg") {
            if (e.from >= 0) oursDroneStatus.current.set(e.from, e.status);
            if (e.verb !== "CLEAR") setOursMsg(e);
          }
        }
        for (const e of (s.twin_events ?? []) as MsgEv[]) {
          if (e.type === "msg") {
            if (e.from >= 0) stdDroneStatus.current.set(e.from, e.status);
            if (e.verb !== "CLEAR") setStdMsg(e);
          }
        }
      };
    };
    connect();
    return () => {
      stop = true;
      ws?.close();
    };
  }, []);

  const sendNoise = (val: number, immediate = false) => {
    setNoisePct(val);
    if (jamTimer.current !== null) {
      window.clearTimeout(jamTimer.current);
      jamTimer.current = null;
    }
    const fire = () => post("/api/jam", { level: val / 100, manual: true });
    if (immediate) fire();
    else jamTimer.current = window.setTimeout(fire, 55);
  };

  const selectProtocol = async (protoId: string) => {
    oursDroneStatus.current.clear();
    stdDroneStatus.current.clear();
    setOursMsg(null);
    setStdMsg(null);
    setResetCounter((c) => c + 1);
    await post("/api/protocol", { protocol: protoId, restart: true });
    setView("sim");
  };

  const restartSim = async () => {
    oursDroneStatus.current.clear();
    stdDroneStatus.current.clear();
    setOursMsg(null);
    setStdMsg(null);
    setResetCounter((c) => c + 1);
    await post("/api/reset", { policy: "ours", seed: snap?.seed ?? 17, protocol: snap?.twin_proto ?? "json" });
  };

  const startScriptedDemo = async () => {
    oursDroneStatus.current.clear();
    stdDroneStatus.current.clear();
    setOursMsg(null);
    setStdMsg(null);
    setResetCounter((c) => c + 1);
    await post("/api/demo", { protocol: snap?.twin_proto ?? "json", speed: snap?.sitl?.enabled ? 1 : 3 });
    setView("sim");
  };

  const stOurs = snap?.state;
  const stStd = snap?.twin_state;
  const activeProto = snap?.twin_proto ?? "json";
  const activeProtoName = PROTO_LABELS[activeProto] ?? activeProto.toLocaleUpperCase("tr");
  const dialect: Dialect = stOurs?.channel.dialect ?? "tam";
  const dMeta = DIALECT_TR[dialect];
  const openQuestions = (snap?.questions ?? []).filter((q) => q.status === "open" || q.status === "thinking");
  const sitlEnabled = !!snap?.sitl?.enabled;

  return (
    <div className="d-shell">
      {/* Minimalist Üst Çubuk */}
      <header className="d-topbar">
        <a className="d-brand" href="/sunum-sade">
          <span>KONUŞAN</span>
          <em>İHA</em>
        </a>

        <div className="d-tabs">
          <button className={view === "sim" ? "on" : ""} onClick={() => setView("sim")}>
            Simülasyon
          </button>
          <button className={view === "protocols" ? "on" : ""} onClick={() => setView("protocols")}>
            Protokol Seçiniz ({activeProtoName})
          </button>
        </div>

        <div className="d-clock">
          <i className={"d-dot" + (connected ? " ok" : "")} />
          <span>T+{fmtT(stOurs?.metrics.t ?? 0)}</span>
        </div>

        <span className={"d-sitl-tag" + (sitlEnabled ? " live" : "")}>
          {sitlEnabled ? (snap?.sitl?.ready ? "ArduPilot SITL · Uçuşta" : "ArduPilot SITL · Hazırlanıyor") : "SITL Uyumlu"}
        </span>

        <div className="d-controls">
          <button className="dark" onClick={startScriptedDemo}>
            Senaryo
          </button>
          <button onClick={() => post("/api/pause", { pause: !!snap?.running })}>
            {snap?.running ? "Duraklat" : "Devam"}
          </button>
          <button onClick={restartSim}>Sıfırla</button>

          <div className="d-seg" title="Simülasyon hızı">
            {[1, 2, 4].map((v) => (
              <button
                key={v}
                disabled={sitlEnabled && v !== snap?.speed}
                className={snap?.speed === v ? "on" : ""}
                onClick={() => post("/api/speed", { speed: v })}
              >
                {v}×
              </button>
            ))}
          </div>

          <button
            className={stOurs?.gcs.link === false ? "warn" : "ghost"}
            onClick={() => post("/api/link", { up: !stOurs?.gcs.link })}
          >
            {stOurs?.gcs.link === false ? "YKİ Bağla" : "YKİ Kes"}
          </button>

          <nav className="d-navlinks">
            <a href="/sade">Sade</a>
            <a href="/yki">Röntgen</a>
            <a href="/sunum-sade">Sunum</a>
          </nav>
        </div>
      </header>

      {/* Çizimdeki Ana Çerçeve */}
      <main className="d-frame">
        {/* ==================== SAYFA 1: İKİLİ SİMÜLASYON + TELEMETRİLER + GÜRÜLTÜ BARI ==================== */}
        <div className="d-page1">
          <div className="d-split">
            {/* SOL: Standart İHA'ların Simülasyonu */}
            <section className="d-panel">
              <div className="d-map-box">
                <SwarmMap
                  world={stStd}
                  origin={snap?.origin}
                  truth={snap?.twin_truth}
                  kind="std"
                  resetKey={`std-${activeProto}-${resetCounter}`}
                  lastDroneStatus={stdDroneStatus.current}
                />
                <div className="d-map-top">
                  <div className="d-panel-heading">
                    <h2>Standart İHA&apos;ların Simülasyonu</h2>
                    <button className="d-sub-action" onClick={() => setView("protocols")}>
                      Protokol: {activeProtoName} ▾
                    </button>
                  </div>
                  <div className="d-kpis">
                    <div className="d-kpi">
                      <b>
                        {stStd ? stStd.metrics.confirmed_true : 0}/{stStd?.metrics.victims_total ?? 6}
                      </b>
                      <span>Kazazede</span>
                    </div>
                    <div className="d-kpi">
                      <b>%{Math.round((stStd?.metrics.coverage ?? 0) * 100)}</b>
                      <span>Taranan</span>
                    </div>
                  </div>
                </div>
                {stStd?.gcs.link === false && <div className="d-banner">YKİ Bağlantısı Kesik</div>}
              </div>

              <TelemetryBox
                subtitle={`${activeProtoName} · FEC Yok`}
                world={stStd}
                msg={stdMsg}
                isOurs={false}
              />
            </section>

            {/* SAĞ: Bizim SİHA'ların Simülasyonu */}
            <section className="d-panel">
              <div className="d-map-box">
                <SwarmMap
                  world={stOurs}
                  origin={snap?.origin}
                  truth={snap?.truth}
                  kind="ours"
                  resetKey={`ours-${activeProto}-${resetCounter}`}
                  sitlDrones={snap?.sitl?.drones}
                  lastDroneStatus={oursDroneStatus.current}
                />
                <div className="d-map-top">
                  <div className="d-panel-heading">
                    <h2>
                      Bizim <em>SİHA</em>&apos;ların Simülasyonu
                    </h2>
                    <span className={"d-sub-tag" + (dialect === "acil" ? " acil" : "")}>
                      TSG · {dMeta.label} ({dMeta.ecc})
                    </span>
                  </div>
                  <div className="d-kpis">
                    <div className="d-kpi">
                      <b>
                        {stOurs ? stOurs.metrics.confirmed_true : 0}/{stOurs?.metrics.victims_total ?? 6}
                      </b>
                      <span>Kazazede</span>
                    </div>
                    <div className="d-kpi">
                      <b>%{Math.round((stOurs?.metrics.coverage ?? 0) * 100)}</b>
                      <span>Taranan</span>
                    </div>
                    <div className="d-kpi">
                      <b>{stOurs?.metrics.questions ?? 0}</b>
                      <span>Soru</span>
                    </div>
                  </div>
                </div>

                {stOurs?.gcs.link === false && (
                  <div className="d-banner">YKİ Bağlantısı Yok · Otonom Devam Ediyor</div>
                )}

                {openQuestions.length > 0 && (
                  <div className="d-qcard">
                    {openQuestions[0].status === "thinking" ? (
                      <>
                        <small>Aracı Değerlendiriyor</small>
                        <p>{openQuestions[0].escalations.length} belirsiz tespit tek soruda toplanıyor…</p>
                      </>
                    ) : (
                      <>
                        <small>Sürü Soruyor</small>
                        <p>{openQuestions[0].question}</p>
                        <div className="d-qopts">
                          {openQuestions[0].options?.map((o, idx) => (
                            <button
                              key={o.id}
                              className={idx === 0 ? "first" : ""}
                              onClick={() => post("/api/answer", { qid: openQuestions[0].id, option: o.id })}
                            >
                              {o.label}
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>

              <TelemetryBox
                subtitle="TSG · Biçimsel Gramer + Reed-Solomon"
                world={stOurs}
                msg={oursMsg}
                isOurs={true}
                compareBytes={stdMsg?.frame_bytes}
              />
            </section>
          </div>

          {/* EN ALTTAKİ GÜRÜLTÜ BARI (Çizim Sayfa 1 Alt Bar) */}
          <footer className="d-bottom-bar">
            <div className="d-noise-label">
              <b>Gürültü Barı</b>
              <span>
                SNR {(stOurs?.channel.snr ?? 20).toFixed(0)} dB · {Math.round(stOurs?.channel.rate ?? 2400)} bps
              </span>
            </div>

            <div className="d-slider-frame">
              <div className="d-slider-track-wrap">
                <input
                  type="range"
                  className="d-slider"
                  min={0}
                  max={95}
                  step={1}
                  value={noisePct}
                  aria-label="Gürültü Seviyesi"
                  onPointerDown={() => {
                    draggingNoise.current = true;
                  }}
                  onPointerUp={(e) => {
                    draggingNoise.current = false;
                    sendNoise(Number((e.target as HTMLInputElement).value), true);
                  }}
                  onChange={(e) => sendNoise(Number(e.target.value), false)}
                />
              </div>
              <div className={"d-slider-pct" + (noisePct >= 50 ? " high" : "")}>%{noisePct}</div>
            </div>

            <div className="d-presets">
              {[0, 30, 50, 85].map((lvl) => (
                <button
                  key={lvl}
                  className={Math.abs(noisePct - lvl) <= 2 ? "on" : ""}
                  onClick={() => {
                    draggingNoise.current = false;
                    sendNoise(lvl, true);
                  }}
                >
                  %{lvl}
                </button>
              ))}
            </div>
          </footer>
        </div>

        {/* ==================== SAYFA 2: PROTOKOL SEÇİNİZ ! (Çizim Sayfa 2) ==================== */}
        {view === "protocols" && (
          <div className="d-page2">
            <div className="d-p2-top">
              <h1>Protokol Seçiniz !</h1>
              {protoData && (
                <span className="d-p2-ref">
                  Referans <b>Bizim SİHA (TSG): {protoData.ours.tam_bytes}–{protoData.ours.acil_bytes} B</b> · Adaptif
                  Lehçe + Reed-Solomon · %85 gürültüde kayıp yalnız <em>%{protoData.ours.stats_by_noise["85"]?.loss_pct}</em>
                </span>
              )}
              <button onClick={() => setView("sim")}>← Simülasyona Dön</button>
            </div>

            <div className="d-p2-cols">
              {(protoData?.protocols ?? []).map((p) => {
                const isSel = p.id === activeProto;
                const oursNoise = protoData?.ours.stats_by_noise ?? {};
                return (
                  <article
                    key={p.id}
                    className={"d-pcol" + (isSel ? " selected" : "")}
                    onClick={() => selectProtocol(p.id)}
                  >
                    <div className="d-pcol-head">
                      <h2>{p.name}</h2>
                      <small>{p.subtitle}</small>
                    </div>

                    <div className="d-pcol-rule" />

                    <p className="d-pcol-kicker">Bizimkiyle karşılaştırma özeti</p>

                    <div className="d-pcol-stat">
                      <div className="d-pcol-stat-row">
                        <span>
                          Boyut: <b>{p.sample_bytes} B</b>
                        </span>
                        <span>
                          Bizim: <b>{protoData?.ours.tam_bytes ?? 7} B</b>
                        </span>
                      </div>
                      <div className="d-pcol-ratio">
                        TSG&apos;den {p.size_ratio_vs_ours}× büyük (koşullu: {p.cond_bytes} B)
                      </div>
                    </div>

                    <div className="d-pcol-bars">
                      <small>Gürültüde Paket Kaybı (Protokol / Bizim)</small>
                      {(["30", "50", "85"] as const).map((nk) => {
                        const pLoss = p.stats_by_noise[nk]?.loss_pct ?? 0;
                        const oLoss = oursNoise[nk]?.loss_pct ?? 0;
                        return (
                          <div key={nk} className="d-bline">
                            <span>%{nk}</span>
                            <div className="d-btrack">
                              <i className={pLoss >= 45 ? "std-high" : ""} style={{ width: `${Math.min(100, pLoss)}%` }} />
                              <i className="ours-bar" style={{ width: `${Math.min(100, oLoss)}%` }} />
                            </div>
                            <span style={{ color: pLoss >= 45 ? K.accent : K.ink }}>%{Math.round(pLoss)}</span>
                          </div>
                        );
                      })}
                    </div>

                    <div className="d-pcol-meta">
                      <div>
                        <b>FEC:</b> {p.fec}
                      </div>
                      <div>
                        <b>Adaptasyon:</b> {p.adapt}
                      </div>
                    </div>

                    <ul className="d-pcol-notes">
                      {p.pros_cons.map((line, idx) => (
                        <li key={idx}>{line}</li>
                      ))}
                    </ul>

                    <div className="d-pcol-wire">
                      <small>Örnek Çerçeve ({p.sample_bytes} B)</small>
                      <code title={p.sample_wire}>{p.sample_wire}</code>
                    </div>

                    <button
                      className={"d-pcol-btn" + (isSel ? " accent" : "")}
                      onClick={(e) => {
                        e.stopPropagation();
                        selectProtocol(p.id);
                      }}
                    >
                      {isSel ? "Seçili · Simülasyona Git" : "Seç ve Karşılaştır →"}
                    </button>
                  </article>
                );
              })}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

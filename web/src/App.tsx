import { useEffect, useMemo, useState } from "react";
import { World3D, type CamPreset } from "./World3D";
import type { Snapshot } from "./types";

const QUICK_COMMANDS = [
  { label: "Senaryo: Dron Düşerse (Üçgen → Arıza → Telafi)", text: "Önce üçgen oluşturun, sonra İHA-2 düşsün" },
  { label: "Aktif İHA düşsün", text: "İHA-2 düştü, diğerleri görevi devralsın" },
  { label: "Zincir: Üçgen → Keşif → Kare", text: "Önce üçgen oluşturun, sonra keşif yapın, sonra kare oluşturun" },
  { label: "Arama kurtarma modu", text: "Arama kurtarma moduna geçin" },
  { label: "Çevre devriyesi", text: "Çevre devriyesine geçin" },
  { label: "Emniyet testi: 500 m", text: "İHA-1 500 metreye çıksın" },
];

const IDLE_STEPS = [
  {
    tag: "01 · DOĞAL DİL",
    title: "Türkçe emrinizi yazın",
    detail: "LangGraph & Nemotron ajanı niyeti çözer; örneğin “Üçgen oluşturun”.",
    code: null as string | null,
    status: "ok" as const,
  },
  {
    tag: "02 · AKILLI PLANLAMA",
    title: "En uygun İHA’lar seçilir",
    detail: "SITL’den gelen gerçek konum ve bataryayla formasyon geometrisi hesaplanır.",
    code: null as string | null,
    status: "ok" as const,
  },
  {
    tag: "03 · TSG v2 GRAMER",
    title: "8 baytlık niyet cümleleri",
    detail: "Plan biçimsel gramere derlenir; 148 bayt JSON yerine yalnızca 8 bayt.",
    code: "Y>U1 GOTO @x-45,y-26 alt=35 [pri=1]",
    status: "ok" as const,
  },
  {
    tag: "04 · EMNİYET & SITL",
    title: "Onaylı komutlar uçar",
    detail: "İrtifa (15–120 m) ve çarpışma kontrolünden geçenler ArduPilot SITL’e aktarılır.",
    code: null as string | null,
    status: "ok" as const,
  },
];

async function post(path: string, body: unknown = {}) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

export default function App() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [cam, setCam] = useState<CamPreset>("iso");
  const [stepIdx, setStepIdx] = useState(0);
  const [planKey, setPlanKey] = useState(0);
  const [flowSpeed, setFlowSpeed] = useState<0.5 | 1>(0.5);

  // WebSocket
  useEffect(() => {
    let ws: WebSocket;
    let stop = false;
    const connect = () => {
      const proto = location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${location.host}/ws`);
      ws.onclose = () => {
        if (!stop) setTimeout(connect, 1000);
      };
      ws.onmessage = (ev) => setSnap(JSON.parse(ev.data));
    };
    connect();
    return () => {
      stop = true;
      ws?.close();
    };
  }, []);

  const fl = snap?.fleet ?? null;
  const plan = snap?.last_plan ?? null;
  const isSitl = fl?.mode === "sitl";
  const aliveCount = fl ? fl.drones.filter((d) => d.state !== "crashed").length : 5;
  const activePlanId = plan?.plan_id ?? planKey;

  // Geçişli işleyiş adımları: emir yokken genel akışı döner, emir gelince gerçek LangGraph adımlarını sırayla oynatır
  const flowItems = useMemo(() => {
    if (!plan) return IDLE_STEPS;
    return plan.trace.map((tr, i) => {
      let code: string | null = null;
      if (tr.node === "compile_tsg" && plan.sentences[0]) {
        const extra = plan.sentences.length > 1 ? `  +${plan.sentences.length - 1} komut` : "";
        code = `${plan.sentences[0].text}${extra}`;
      } else if (tr.node === "verify_safety") {
        code = plan.approved ? "EMNİYET: GEÇTİ · SITL/MAVLink" : "EMNİYET: REDDEDİLDİ · KOMUT DURDURULDU";
      } else if (tr.node === "reject_unsupported") {
        code = "DESTEKLENMEYEN KOMUT · İŞLEM YAPILMADI";
      }
      return {
        tag: `0${i + 1} · ${tr.title.replace(/^\d+\.\s*/, "").toLocaleUpperCase("tr")}`,
        title: tr.node === "parse_intent" ? `“${plan.user_text}”` : tr.title.replace(/^\d+\.\s*/, ""),
        detail: tr.detail,
        code,
        status: tr.status,
      };
    });
  }, [plan]);

  // Yeni plan (veya çok aşamalı zincirdeki yeni aşama) geldiğinde adım 0'dan başlat
  useEffect(() => {
    setStepIdx(0);
  }, [activePlanId, !!plan]);

  // Seçili hıza göre (0.5x = yavaş sunum, 1x = normal) adım adım geçir; hız değişince mevcut adımdan devam eder
  useEffect(() => {
    if (!plan) {
      const delay = Math.round(4800 / flowSpeed);
      const id = setTimeout(() => setStepIdx((i) => (i + 1) % IDLE_STEPS.length), delay);
      return () => clearTimeout(id);
    }
    if (stepIdx >= flowItems.length - 1) return;
    const delay = Math.round(1900 / flowSpeed);
    const id = setTimeout(() => setStepIdx((i) => Math.min(i + 1, flowItems.length - 1)), delay);
    return () => clearTimeout(id);
  }, [activePlanId, !!plan, stepIdx, flowSpeed, flowItems.length]);

  const send = async (textOverride?: string) => {
    const q = (textOverride ?? input).trim();
    if (!q || sending) return;
    setSending(true);
    if (!textOverride) setInput("");
    try {
      const r = await post("/api/chat", { text: q });
      if (r.ok) setPlanKey((k) => k + 1);
    } finally {
      setSending(false);
    }
  };

  const triggerCrash = async () => {
    if (sending || snap?.busy || aliveCount <= 0) return;
    setSending(true);
    try {
      const r = await post("/api/crash", {});
      if (r.ok) setPlanKey((k) => k + 1);
    } finally {
      setSending(false);
    }
  };

  const activeStep = flowItems[Math.min(stepIdx, flowItems.length - 1)];
  const activeMission = fl?.active_mission ?? null;
  const activeSeq = fl?.active_sequence ?? null;
  const seqLiveBadge = activeSeq
    ? `ZİNCİR ${activeSeq.current}/${activeSeq.total} · ` +
      activeSeq.stages
        .map((s) => (s.done ? `${s.label} ✓` : s.active ? `${s.label} ●` : s.label))
        .join(" → ")
    : null;
  const missionLiveBadge = activeMission
    ? activeMission.type === "SAR"
      ? `ARAMA-KURTARMA · ${activeMission.found_count}/${activeMission.total_targets} kazazede tespit (${activeMission.confirmed_count} doğrulandı) · %${activeMission.coverage_pct ?? 0} tarandı`
      : activeMission.type === "PATROL"
        ? `ÇEVRE DEVRİYESİ · 5 İHA sürekli yörüngede · ${activeMission.elapsed_s}s`
        : `KEŞİF YAYILIMI · 5 sektör aktif taramada · ${activeMission.elapsed_s}s`
    : null;

  return (
    <div className="loumi-app">
      {/* 1. TAM EKRAN 3D SİMÜLASYON HARİTASI */}
      <World3D fleet={fl} camPreset={cam} />

      {/* Minimal yüzen üst rozet (Loumi cam hap) */}
      <header className="float-top">
        <div className="pill-glass film-edge brand-pill">
          <span className="dot-lilac" />
          <b>Konuşan <em>İHA</em></b>
          <span className="sep" />
          <small>SUPERINTELLIGENCE</small>
        </div>

        <div className="pill-glass film-edge ctrl-pill">
          <button
            className={"micro" + (isSitl ? " on" : "")}
            onClick={() => post("/api/mode", { mode: isSitl ? "internal" : "sitl" })}
            title="ArduPilot SITL / Dahili 3B Fizik geçişi"
          >
            {isSitl ? `SITL · ${fl?.sitl_connected_count ?? 0}/5` : "3B Fizik"}
          </button>
          <span className="sep" />
          {(["iso", "top", "low"] as CamPreset[]).map((c) => (
            <button key={c} className={"micro" + (cam === c ? " on" : "")} onClick={() => setCam(c)}>
              {c === "iso" ? "İzo" : c === "top" ? "Üst" : "Alçak"}
            </button>
          ))}
          <span className="sep" />
          <button
            className="micro danger"
            onClick={triggerCrash}
            disabled={sending || !!snap?.busy || aliveCount <= 0}
            title="Aktif görevdeki bir İHA'yı düşür ve diğer İHA'ların otonom telafisini izle"
          >
            ⚡ İHA Düşür
          </button>
          <button className="micro" onClick={() => { setPlanKey(0); post("/api/reset"); }}>Sıfırla</button>
          <a className="micro" href="/sitl" target="_blank" rel="noreferrer" title="ArduPilot SITL canlı telemetri ve GPS radarını ayrı sekmede aç">Telemetri</a>
          <a className="cta-mini" href="/sunum">Sunum →</a>
        </div>
      </header>

      {/* ALT MERKEZ: 2. GEÇİŞLİ İŞLEYİŞ ŞERİDİ + 3. YAZI YAZMA (SOHBET) KUTUSU */}
      <div className="bottom-stack">
        {/* 2. Chat üstünde ufak, geçişli işleyiş yazıları */}
        <div
          className={
            "flow-strip glass-pane film-edge" +
            (activeStep.status === "rejected" ? " rejected" : "") +
            (flowSpeed === 0.5 ? " slow" : "")
          }
        >
          <div className="flow-meta">
            <span className="flow-tag">{sending || snap?.busy ? "PLANLANIYOR…" : activeStep.tag}</span>
            <div className="flow-right">
              <div className="flow-speed" role="group" aria-label="Metin geçiş hızı">
                {([0.5, 1] as const).map((sp) => (
                  <button
                    key={sp}
                    type="button"
                    className={"fspeed" + (flowSpeed === sp ? " on" : "")}
                    onClick={() => setFlowSpeed(sp)}
                    title={sp === 0.5 ? "Yavaş geçiş (0.5× — sunum modu)" : "Normal geçiş (1×)"}
                  >
                    {sp}×
                  </button>
                ))}
              </div>
              <div className="flow-dots" aria-label="Adımlar">
                {flowItems.map((it, i) => (
                  <button
                    key={i}
                    className={
                      "fdot" +
                      (i === stepIdx ? " cur" : i < stepIdx ? " done" : "") +
                      (it.status === "rejected" ? " bad" : "")
                    }
                    onClick={() => setStepIdx(i)}
                    title={it.tag}
                  />
                ))}
              </div>
            </div>
          </div>

          <div className="flow-body" key={`${activePlanId}-${stepIdx}-${sending ? 1 : 0}`}>
            <p className="flow-line">
              <b>{activeStep.title}</b> — <span>{activeStep.detail}</span>
            </p>
            <div className="flow-badges">
              {activeStep.code && <code className="flow-code">{activeStep.code}</code>}
              {seqLiveBadge && stepIdx >= flowItems.length - 1 && (
                <span className="mission-live"><i></i>{seqLiveBadge}</span>
              )}
              {missionLiveBadge && !seqLiveBadge && stepIdx >= flowItems.length - 1 && (
                <span className="mission-live"><i></i>{missionLiveBadge}</span>
              )}
            </div>
          </div>
        </div>

        {/* 3. Yazı yazma kısmı (sohbet kutusu) */}
        <form
          className="chat-pill glass-pane film-edge"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Sürüye ne yapacağını söyleyin… (ör. Üçgen oluşturun)"
            disabled={sending || !!snap?.busy}
          />
          <button type="submit" className="send-btn" disabled={sending || !!snap?.busy || !input.trim()}>
            {sending || snap?.busy ? "…" : "Gönder →"}
          </button>
        </form>

        {/* Tek tık demo komutları (ince hayalet haplar) */}
        <div className="prompt-chips">
          {QUICK_COMMANDS.map((q) => (
            <button key={q.text} onClick={() => send(q.text)} disabled={sending || !!snap?.busy}>
              {q.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

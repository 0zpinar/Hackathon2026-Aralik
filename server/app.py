"""Konuşan İHA — YKİ ve İkili Karşılaştırma Demo Sunucusu.

Simülasyonu (Rust `swarm_core`) çalıştırır, WebSocket ile arayüze yayınlar,
`SIM=sitl` modunda 5 ArduCopter SITL örneğine (`server/sitl.py`) bağlanır,
standart protokol ikiz sürüsünü (`JSON`, `MAVLink v2`, `Protobuf (CBOR)`,
`FlatBuffers`, `ROS 2 (CDR/DDS)`, `MSP`) aynı kanal modelinde paralel koşturur.

Not: `swarm_core.World` iş parçacığına bağlıdır (unsendable). Dünyaya yalnızca
olay döngüsü iş parçacığından dokunulur; LLM ve SITL G/Ç işleri ayrı iş
parçacıklarında çalışır ve sonuçları döngüde uygulanır.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

sys.path.insert(0, str(Path(__file__).parent))
import swarm_core  # noqa: E402

import demo  # noqa: E402
import experiment  # noqa: E402
import experiment_ab  # noqa: E402
import llm  # noqa: E402
import mapcache  # noqa: E402
import mediator  # noqa: E402
import protocols  # noqa: E402
import sitl as sitl_mod  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
log = logging.getLogger("yki")

ORIGIN = {"lat": 36.1985, "lon": 36.1525}  # Antakya merkezi, sahanın güney-batı köşesi
TICK = 0.1  # gerçek saniye
BATCH_WINDOW = 6.0  # sim saniyesi: tırmandırmaları tek soruda toplama penceresi
REPORT_EVERY = 120.0  # sim saniyesi
VALID_PROTOCOLS = {"json", "mavlink", "protobuf", "flatbuffers", "ros2", "msp"}
SIM_MODE = os.environ.get("SIM", "internal").strip().lower()


class Sim:
    def __init__(self) -> None:
        self.clients: set[WebSocket] = set()
        self.sitl_fleet: sitl_mod.SitlFleet | None = (
            sitl_mod.SitlFleet(ORIGIN, n_drones=5) if SIM_MODE == "sitl" else None
        )
        self.twin_proto: str = "json"
        self.jam: float = 0.30  # Varsayılan %30 gürültü barı başlangıcı
        default_speed = self.sitl_fleet.speedup if self.sitl_fleet else 2
        self.reset("ours", demo.DEMO_SEED, jam=0.30, speed=default_speed)

    @property
    def is_sitl(self) -> bool:
        return self.sitl_fleet is not None

    def reset(
        self,
        policy: str,
        seed: int,
        jam: float | None = None,
        demo_mode: bool = False,
        speed: int = 2,
        scene_hold: float = 0.0,
        twin_proto: str | None = None,
    ) -> None:
        self.demo = demo_mode
        # Karar bekletme: YKİ'ye açık bir soru varken simülasyon durur (varsayılan açık).
        self.hold_decision = getattr(self, "hold_decision", True)
        self.held = False
        # Yavaş demo: her sahne başında simülasyon bu kadar (gerçek) saniye bekler; "Devam" ile geçilir.
        self.scene_hold = scene_hold if demo_mode else 0.0
        self.scene_wait_until = 0.0
        self.scene: dict | None = None
        self.demo_t = -1.0
        if twin_proto and twin_proto in VALID_PROTOCOLS:
            self.twin_proto = twin_proto
        if demo_mode:
            jam = 0.0
        self.policy = policy
        self.seed = seed
        self.jam = getattr(self, "jam", 0.30) if jam is None else jam
        self.world = swarm_core.World(
            seed=seed,
            policy=policy,
            wire="grammar",
            jam=self.jam,
            external_motion=self.is_sitl,
        )
        # İkiz (Standart İHA) sürüsü: aynı senaryo, aynı gürültü, aynı YKİ bağlantısı — seçilen standart protokolle.
        # SITL açıkken dahi ikiz sürü iç simülasyonda kalır (docs/sitl-entegrasyonu.md §1, §4).
        self.twin = swarm_core.World(
            seed=seed,
            policy=policy,
            wire=self.twin_proto,
            jam=self.jam,
            auto_operator=True,
            emit_events=True,
            external_motion=False,
        )
        if self.sitl_fleet is not None:
            self.sitl_fleet.reset_targets()
            self.speed = self.sitl_fleet.speedup
        else:
            self.speed = speed
        self.running = True
        self.log: list[dict] = []
        self.twin_log: list[dict] = []
        self.last_msg: dict | None = None
        self.twin_last_msg: dict | None = None
        self.new_events: list[dict] = []
        self.new_twin_events: list[dict] = []
        self.esc_batch: list[dict] = []
        self.batch_started: float | None = None
        self.questions: dict[str, dict] = {}
        self.reports: list[dict] = []
        self.notes: list[dict] = []
        self.next_report = REPORT_EVERY
        self.pending_results: list[tuple[str, dict]] = []
        self.busy: set[str] = set()
        self.gen = uuid.uuid4().hex  # eski arka plan işlerinin sonuçlarını yok saymak için

    # ---------------------------------------------------------------- yardımcılar
    def state(self) -> dict:
        return json.loads(self.world.state())

    def twin_state(self) -> dict:
        return json.loads(self.twin.state())

    def swarm_summary(self, st: dict) -> dict:
        free = {
            d["id"]: (d["x"], d["y"])
            for d in st["drones"]
            if d["state"] == "scanning" and d["task"] is None and d["battery"] > 30
        }
        low = [d["id"] + 1 for d in st["drones"] if d["battery"] < 25]
        return {"free_pos": free, "low": low}

    def note(self, text: str, kind: str = "info") -> None:
        n = {"t": json.loads(self.world.metrics())["t"], "text": text, "kind": kind, "at": time.time()}
        self.notes.append(n)
        self.new_events.append({"type": "note", **n})

    def apply_actions(self, actions: list[dict]) -> None:
        for a in actions:
            try:
                self.world.apply(json.dumps(a))
            except ValueError as e:
                log.warning("komut uygulanamadı %s: %s", a, e)

    # ---------------------------------------------------------------- arka plan LLM işleri
    def spawn(self, name: str, fn, *args) -> None:
        gen = self.gen
        self.busy.add(name)

        async def run():
            try:
                res = await asyncio.to_thread(fn, *args)
            except Exception as e:  # LLM/LangGraph hatası sistemi durdurmamalı
                log.exception("arka plan işi %s", name)
                res = {"error": str(e)}
            if gen == self.gen:
                self.pending_results.append((name, res))
            self.busy.discard(name)

        asyncio.get_running_loop().create_task(run())

    def handle_results(self) -> None:
        while self.pending_results:
            name, res = self.pending_results.pop(0)
            if name.startswith("esc:"):
                qid = name[4:]
                if "question" in res:
                    self.questions[qid].update(status="open", question=res["question"], options=res["options"])
                    self.world.apply(json.dumps({"type": "asked"}))
                    self.new_events.append({"type": "question", "id": qid})
                else:
                    self.questions[qid].update(status="auto", note=res.get("note", ""))
                    self.apply_actions(res.get("actions", []))
                    if res.get("note"):
                        self.note(res["note"], "mediator")
            elif name.startswith("ans:"):
                qid = name[4:]
                self.questions[qid]["status"] = "answered"
                self.apply_actions(res.get("actions", []))
                self.note(res.get("note", "YKİ cevabı uygulandı."), "mediator")
            elif name == "report":
                text, src = res
                r = {"t": json.loads(self.world.metrics())["t"], "text": text, "source": src}
                self.reports.append(r)
                self.new_events.append({"type": "report", **r})
            elif name.startswith("cmd:"):
                sentences, src, rejected, text = res
                for r in rejected:
                    self.note(f"Ayrıştırıcı/emniyet reddetti: {r}", "warn")
                if not sentences:
                    self.note(f"Emir TSG cümlesine çevrilemedi: “{text}”", "warn")
                for c in sentences:
                    try:
                        out = json.loads(self.world.apply(json.dumps({"type": "say", "text": c})))
                        self.note(f"YKİ emri ({src}): “{text}” → {out['text']}", "command")
                        self.new_events.append(
                            {"type": "said", "text": out["text"], "tr": out["tr"], "ast": out["ast"], "from_text": text}
                        )
                    except ValueError as e:
                        self.note(f"{c} gönderilemedi: {e}", "warn")

    # ---------------------------------------------------------------- döngü
    def on_events(self, events: list[dict], t: float) -> None:
        for e in events:
            if e["type"] == "msg":
                self.log.append(e)
                if e.get("verb") != "CLEAR" or self.last_msg is None:
                    self.last_msg = e
            if e["type"] == "escalation":
                if self.policy == "each_asks":
                    qid = uuid.uuid4().hex[:8]
                    self.questions[qid] = {
                        "id": qid,
                        "status": "open",
                        "t": t,
                        "escalations": [e],
                        "question": f"İHA-{e['owner'] + 1}: {e['cell']} hücresinde %{e['conf']} güvenli tespit. Doğrulamaya İHA gönderilsin mi?",
                        "options": [{"id": "all", "label": "Evet, doğrulayın"}, {"id": "skip", "label": "Hayır, atlayın"}],
                        "direct": True,
                    }
                    self.world.apply(json.dumps({"type": "asked"}))
                else:
                    self.esc_batch.append(e)
                    self.batch_started = self.batch_started or t
            self.new_events.append(e)
        self.log = self.log[-400:]

    def on_twin_events(self, events: list[dict]) -> None:
        for e in events:
            if e["type"] == "msg":
                self.twin_log.append(e)
                if e.get("verb") != "CLEAR" or self.twin_last_msg is None:
                    self.twin_last_msg = e
                self.new_twin_events.append(e)
        self.twin_log = self.twin_log[-250:]

    def tick(self) -> None:
        self.handle_results()
        # SITL telemetrisini duraklama / karar bekleme sırasında da güncel tut
        if self.sitl_fleet is not None:
            telem = self.sitl_fleet.telemetry()
            if telem:
                self.world.set_telemetry(json.dumps(telem))
            if not self.sitl_fleet.ready():
                return

        if not self.running:
            return
        if self.demo:
            t_now = json.loads(self.world.metrics())["t"]
            for t0, acts, title, text in demo.due(self.demo_t, t_now):
                for a in acts:
                    for w in (self.world, self.twin):
                        w.apply(json.dumps(a))
                    if a["type"] == "jam":
                        self.jam = a["level"]
                    if a["type"] == "link" and t0 > 0:
                        self.note(
                            "YKİ bağlantısı geri geldi."
                            if a["up"]
                            else "YKİ bağlantısı koptu! Sürü kendi başına devam ediyor.",
                            "link",
                        )
                self.scene = {
                    "title": title,
                    "text": text,
                    "t": t0,
                    "i": [s[0] for s in demo.TIMELINE].index(t0) + 1,
                    "n": len(demo.TIMELINE),
                }
                self.new_events.append({"type": "scene", **self.scene})
                self.note(f"{title}: {text}", "scene")
                if self.scene_hold > 0:
                    self.scene_wait_until = time.time() + self.scene_hold
            self.demo_t = t_now
        if time.time() < self.scene_wait_until:
            return
        waiting = any(q["status"] in ("open", "thinking") for q in self.questions.values())
        self.held = self.hold_decision and waiting
        if self.held:
            # SITL'de İHA'lar son gönderilen hedefte havada asılı bekler (GUIDED loiter).
            return

        step_n = self.sitl_fleet.speedup if self.sitl_fleet is not None else self.speed
        self.world.step(0.1, step_n)
        if self.sitl_fleet is not None:
            self.sitl_fleet.send_targets(json.loads(self.world.targets()))
        self.twin.step(0.1, step_n)

        st_t = json.loads(self.world.metrics())["t"]
        self.on_events(json.loads(self.world.take_events()), st_t)
        self.on_twin_events(json.loads(self.twin.take_events()))

        # Tırmandırmaları pencere dolunca tek soruda topla → aracı LLM.
        if self.esc_batch and st_t - (self.batch_started or st_t) >= BATCH_WINDOW:
            qid = uuid.uuid4().hex[:8]
            batch, self.esc_batch, self.batch_started = self.esc_batch, [], None
            esc = [
                {"det": e["det"], "cell": e["cell"], "conf": e["conf"], "owner": e["owner"], "x": e["x"], "y": e["y"]}
                for e in batch
            ]
            self.questions[qid] = {"id": qid, "status": "thinking", "t": st_t, "escalations": esc}
            self.note(f"Aracı LLM {len(esc)} çözülemeyen tespiti değerlendiriyor…", "mediator")
            self.spawn(f"esc:{qid}", mediator.start_escalation, qid, esc, self.swarm_summary(self.state()))

        if st_t >= self.next_report and "report" not in self.busy:
            self.next_report += REPORT_EVERY
            recent = [e["tr"] for e in self.log[-15:]]
            self.spawn("report", mediator.sitrep, json.loads(self.world.metrics()), recent)

    def snapshot(self, full: bool = False) -> dict:
        st = self.state()
        tst = self.twin_state()
        out = {
            "type": "state",
            "state": st,
            "events": self.new_events,
            "questions": [q for q in self.questions.values() if q["status"] in ("open", "thinking")],
            "twin": tst["metrics"],
            "twin_state": tst,
            "twin_proto": self.twin_proto,
            "twin_events": self.new_twin_events,
            "last_msg": self.last_msg,
            "twin_last_msg": self.twin_last_msg,
            "sitl": self.sitl_fleet.status() if self.sitl_fleet is not None else {"enabled": False, "mode": "internal"},
            "demo": self.demo,
            "scene": self.scene,
            "running": self.running,
            "speed": self.speed,
            "seed": self.seed,
            "hold": {
                "decision": self.hold_decision,
                "held": self.held,
                "scene_wait": round(max(0.0, self.scene_wait_until - time.time()), 1),
                "scene_hold": self.scene_hold,
            },
            "policy": self.policy,
            "llm": {"model": llm.MODEL, "latency_s": llm.last_latency_s, "error": llm.last_error, "busy": sorted(self.busy)},
            "origin": ORIGIN,
        }
        if full:
            out.update(
                log=self.log[-120:],
                twin_log=self.twin_log[-80:],
                reports=self.reports,
                notes=self.notes[-50:],
                grammar=swarm_core.grammar(),
                protocols=protocols.get_protocols_summary(),
            )
        if st["done"]:
            out["truth"] = json.loads(self.world.truth())
        if tst["done"]:
            out["twin_truth"] = json.loads(self.twin.truth())
        return out


SIM = Sim()


async def _broadcast_full() -> None:
    if not SIM.clients:
        return
    payload = json.dumps(SIM.snapshot(full=True), ensure_ascii=False)
    for ws in list(SIM.clients):
        try:
            await ws.send_text(payload)
        except Exception:
            SIM.clients.discard(ws)


async def loop():
    while True:
        t0 = time.time()
        try:
            SIM.tick()
            if SIM.clients:
                msg = json.dumps(SIM.snapshot(), ensure_ascii=False)
                SIM.new_events = []
                SIM.new_twin_events = []
                dead = []
                for ws in list(SIM.clients):
                    try:
                        await ws.send_text(msg)
                    except Exception:
                        dead.append(ws)
                for ws in dead:
                    SIM.clients.discard(ws)
            else:
                SIM.new_events = []
                SIM.new_twin_events = []
        except Exception:
            log.exception("tick")
        await asyncio.sleep(max(0.0, TICK - (time.time() - t0)))


@asynccontextmanager
async def lifespan(app: FastAPI):
    if SIM.sitl_fleet is not None:
        SIM.sitl_fleet.start()
    task = asyncio.create_task(loop())
    yield
    task.cancel()
    if SIM.sitl_fleet is not None:
        SIM.sitl_fleet.stop()


app = FastAPI(title="Konuşan İHA — YKİ & Demo", lifespan=lifespan)
app.include_router(mapcache.router)


class Answer(BaseModel):
    qid: str
    option: str


class Text(BaseModel):
    text: str


class Reset(BaseModel):
    policy: str = "ours"
    seed: int = 17
    protocol: str | None = None


class ProtocolSelect(BaseModel):
    protocol: str
    restart: bool = True


@app.get("/api/health")
async def health():
    return {
        "ok": True,
        "llm": llm.available(),
        "model": llm.MODEL,
        "sim": "sitl" if SIM.is_sitl else "internal",
        "sitl": SIM.sitl_fleet.status() if SIM.sitl_fleet else None,
    }


@app.get("/api/protocols")
async def list_protocols():
    return protocols.get_protocols_summary()


@app.post("/api/protocol")
async def select_protocol(body: ProtocolSelect):
    proto = body.protocol.strip().lower()
    if proto not in VALID_PROTOCOLS:
        raise HTTPException(400, f"Geçersiz protokol: {proto}")
    SIM.twin_proto = proto
    if body.restart:
        SIM.reset(SIM.policy, SIM.seed, jam=SIM.jam, demo_mode=False, speed=SIM.speed, twin_proto=proto)
    await _broadcast_full()
    return {"ok": True, "protocol": SIM.twin_proto}


@app.post("/api/answer")
async def answer(a: Answer):
    q = SIM.questions.get(a.qid)
    if not q or q["status"] != "open":
        return {"ok": False}
    q["status"] = "answering"
    if q.get("direct"):  # each_asks politikası: soru aracısız
        ids = [e["det"] for e in q["escalations"]]
        SIM.apply_actions([{"type": "verify" if a.option == "all" else "dismiss", "dets": ids}])
        q["status"] = "answered"
        return {"ok": True}
    SIM.spawn(f"ans:{a.qid}", mediator.answer_escalation, a.qid, a.option)
    return {"ok": True}


@app.post("/api/command")
async def command(t: Text):
    def validate(c: str) -> None:
        a = json.loads(swarm_core.analyze(c))  # gramer hatası → ValueError
        if a["safety"]:
            raise ValueError(f"emniyet: {a['safety']}")
        if not c.strip().startswith("Y>"):
            raise ValueError("YKİ cümlesi 'Y>' ile başlamalı")

    def run(text):
        sentences, src, rejected = mediator.command_to_sentences(text, validate)
        return sentences, src, rejected, text

    SIM.spawn(f"cmd:{uuid.uuid4().hex[:6]}", run, t.text)
    return {"ok": True}


@app.post("/api/link")
async def link(body: dict):
    up = bool(body.get("up", True))
    SIM.world.apply(json.dumps({"type": "link", "up": up}))
    SIM.twin.apply(json.dumps({"type": "link", "up": up}))
    SIM.note("YKİ bağlantısı geri geldi." if up else "YKİ bağlantısı koptu! Sürü kendi başına devam ediyor.", "link")
    return {"ok": True}


@app.post("/api/demo")
async def start_demo(body: dict | None = None):
    """Sabit demo senaryosu: aynı tohum, zaman çizelgesine bağlı karıştırma ve bağlantı kopması."""
    body = body or {}
    proto = body.get("protocol")
    req_speed = max(1, min(20, int(body.get("speed", 1 if SIM.is_sitl else 3))))
    SIM.reset(
        "ours",
        int(body.get("seed", demo.DEMO_SEED)),
        demo_mode=True,
        speed=req_speed,
        scene_hold=float(body.get("scene_hold", 0)),
        twin_proto=proto if proto in VALID_PROTOCOLS else None,
    )
    await _broadcast_full()
    return {"ok": True, "seed": SIM.seed, "protocol": SIM.twin_proto}


@app.post("/api/jam")
async def jam(body: dict):
    SIM.jam = max(0.0, min(0.95, float(body.get("level", 0.0))))
    # Kullanıcı gürültü barını elle kaydırdığında zaman çizelgesi üzerine yazmasın diye demo otomatik sahne kilidi gevşetilebilir
    if body.get("manual"):
        SIM.demo = False
        SIM.scene = None
        SIM.scene_wait_until = 0.0
    for w in (SIM.world, SIM.twin):
        w.apply(json.dumps({"type": "jam", "level": SIM.jam}))
    SIM.note(f"Gürültü / Karıştırma %{SIM.jam * 100:.0f}", "link")
    return {"ok": True, "jam": SIM.jam}


@app.post("/api/say")
async def say(t: Text):
    """YKİ'den doğrudan TSG cümlesi (ayrıştırıcı + emniyet denetimi)."""
    try:
        out = json.loads(SIM.world.apply(json.dumps({"type": "say", "text": t.text})))
    except ValueError as e:
        return {"ok": False, "error": str(e)}
    SIM.note(f"YKİ cümlesi → {out['text']}", "command")
    return {"ok": True, **out}


@app.get("/api/analyze")
async def analyze(text: str):
    try:
        return {"ok": True, **json.loads(swarm_core.analyze(text))}
    except ValueError as e:
        return {"ok": False, "error": str(e)}


@app.post("/api/speed")
async def speed(body: dict):
    if SIM.sitl_fleet is not None:
        SIM.speed = SIM.sitl_fleet.speedup
        return {"ok": True, "speed": SIM.speed, "locked": True}
    SIM.speed = max(1, min(20, int(body.get("speed", 2))))
    return {"ok": True, "speed": SIM.speed}


@app.post("/api/hold")
async def hold(body: dict):
    """decision: açık soru varken dur; resume_scene: sahne beklemesini atla."""
    if "decision" in body:
        SIM.hold_decision = bool(body["decision"])
    if body.get("resume_scene"):
        SIM.scene_wait_until = 0.0
    return {"ok": True, "decision": SIM.hold_decision}


@app.post("/api/pause")
async def pause(body: dict):
    SIM.running = not bool(body.get("pause", True))
    return {"ok": True}


@app.post("/api/reset")
async def reset(r: Reset):
    SIM.reset(r.policy, r.seed, jam=SIM.jam, speed=SIM.speed, twin_proto=r.protocol)
    await _broadcast_full()
    return {"ok": True}


@app.post("/api/report")
async def report_now():
    recent = [e["tr"] for e in SIM.log[-15:]]
    SIM.spawn("report", mediator.sitrep, json.loads(SIM.world.metrics()), recent)
    return {"ok": True}


_exp_cache: dict | None = None


@app.get("/api/experiment")
async def run_experiment(seeds: int = 30):
    global _exp_cache
    if _exp_cache is None or _exp_cache["seeds"] != seeds:
        _exp_cache = await asyncio.to_thread(experiment.run, seeds)
    return _exp_cache


@app.websocket("/ws")
async def ws(ws: WebSocket):
    await ws.accept()
    SIM.clients.add(ws)
    await ws.send_text(json.dumps(SIM.snapshot(full=True), ensure_ascii=False))
    try:
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        SIM.clients.discard(ws)


DIST = Path(__file__).parent.parent / "web" / "dist"
if DIST.exists():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")

    @app.get("/")
    async def index():
        return FileResponse(DIST / "index.html")

    @app.get("/demo")
    async def demo_page():
        return FileResponse(DIST / "index.html")

    @app.get("/yki")
    async def yki_page():
        target = DIST / "yki.html"
        return FileResponse(target if target.exists() else DIST / "index.html")

    @app.get("/sunum")
    async def sunum():
        return FileResponse(DIST / "sunum.html")

    @app.get("/sade")
    async def sade():
        return FileResponse(DIST / "sade.html")

    @app.get("/sunum-sade")
    async def sunum_sade():
        return FileResponse(DIST / "sunum-sade.html")

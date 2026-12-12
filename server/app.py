"""Konuşan İHA 2.0 — FastAPI + WebSocket + LangGraph + ArduPilot SITL sunucusu."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

ROOT = Path(__file__).parent.parent
load_dotenv(ROOT / ".env")
sys.path.insert(0, str(Path(__file__).parent))

import fleet  # noqa: E402
import planner  # noqa: E402
import tsg  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
log = logging.getLogger("app")

TICK = 0.1


class Runtime:
    def __init__(self) -> None:
        req = os.getenv("SIM", "auto").lower().strip()
        if req == "auto":
            initial_mode = "sitl" if fleet.sitl_binary_available() else "internal"
        elif req in ("sitl", "internal"):
            initial_mode = req
        else:
            initial_mode = "internal"
        self.fleet = fleet.FleetManager(mode=initial_mode)
        self.clients: set[WebSocket] = set()
        self.history: list[dict[str, Any]] = []
        self.last_plan: dict[str, Any] | None = None
        self.busy: bool = False
        self._plan_seq: int = 0

    def next_plan_id(self) -> int:
        self._plan_seq += 1
        return self._plan_seq

    def snapshot(self) -> dict[str, Any]:
        return {
            "type": "state",
            "fleet": self.fleet.snapshot(),
            "last_plan": self.last_plan,
            "history": self.history[-25:],
            "llm": planner.llm_status(),
            "busy": self.busy,
            "grammar": tsg.GRAMMAR_EBNF,
        }


RT = Runtime()


async def broadcast() -> None:
    if not RT.clients:
        return
    payload = json.dumps(RT.snapshot(), ensure_ascii=False)
    dead: list[WebSocket] = []
    for ws in list(RT.clients):
        try:
            await ws.send_text(payload)
        except Exception:
            dead.append(ws)
    for ws in dead:
        RT.clients.discard(ws)


async def sim_loop() -> None:
    while True:
        t0 = time.time()
        try:
            prev_seq_idx = RT.fleet.seq_idx
            RT.fleet.step(TICK)
            if RT.fleet.sequence and RT.fleet.seq_idx != prev_seq_idx:
                stage_plan = dict(RT.fleet.sequence[RT.fleet.seq_idx]["plan"])
                stage_plan["plan_id"] = RT.next_plan_id()
                RT.last_plan = stage_plan
            await broadcast()
        except Exception:
            log.exception("sim_loop")
        await asyncio.sleep(max(0.0, TICK - (time.time() - t0)))


@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.create_task(sim_loop())
    yield
    task.cancel()
    RT.fleet.stop_sitl_processes()


app = FastAPI(title="Konuşan İHA 2.0 — SUPERINTELLIGENCE", lifespan=lifespan)


class ChatIn(BaseModel):
    text: str


class ModeIn(BaseModel):
    mode: str  # "sitl" | "internal"


class CrashIn(BaseModel):
    drone: int | None = None


@app.get("/api/health")
async def health():
    return {"ok": True, "mode": RT.fleet.mode, "llm": planner.llm_status()}


@app.post("/api/chat")
async def chat(inp: ChatIn):
    text = inp.text.strip()
    if not text:
        return {"ok": False, "error": "Boş emir"}
    RT.busy = True
    await broadcast()
    try:
        st = RT.fleet.snapshot()
        plan = await asyncio.to_thread(
            planner.run_plan, text, st["drones"], st["active_formation"], st.get("active_mission")
        )
        plan["plan_id"] = RT.next_plan_id()
        RT.last_plan = plan
        if plan["approved"]:
            RT.fleet.apply_plan(plan)
        RT.history.append({
            "t": round(RT.fleet.t, 1),
            "user_text": text,
            "approved": plan["approved"],
            "summary": plan["summary"],
            "llm_source": plan["llm_source"],
            "total_ms": plan["total_ms"],
            "sentences": [s["text"] for s in plan["sentences"]],
        })
        RT.history = RT.history[-40:]
        return {"ok": True, "plan": plan}
    finally:
        RT.busy = False
        await broadcast()


@app.post("/api/crash")
async def crash(inp: CrashIn | None = None):
    RT.busy = True
    await broadcast()
    try:
        st = RT.fleet.snapshot()
        drones = st["drones"]
        alive = [d["id"] for d in drones if d["state"] != "crashed"]
        if not alive:
            return {"ok": False, "error": "Düşürülecek aktif İHA kalmadı"}
        req_id = inp.drone if (inp and inp.drone in alive) else None
        if req_id is None:
            af = st.get("active_formation")
            if af and af.get("members"):
                act = [m for m in af["members"] if m in alive]
                req_id = act[1] if len(act) >= 2 else (act[0] if act else alive[0])
            else:
                req_id = 2 if 2 in alive else alive[0]
        cmd = f"İHA-{req_id} düştü, diğerleri görevi devralsın"
        plan = await asyncio.to_thread(
            planner.run_plan, cmd, drones, st["active_formation"], st.get("active_mission")
        )
        plan["plan_id"] = RT.next_plan_id()
        RT.last_plan = plan
        if plan["approved"]:
            RT.fleet.apply_plan(plan)
        RT.history.append({
            "t": round(RT.fleet.t, 1),
            "user_text": cmd,
            "approved": plan["approved"],
            "summary": plan["summary"],
            "llm_source": plan["llm_source"],
            "total_ms": plan["total_ms"],
            "sentences": [s["text"] for s in plan["sentences"]],
        })
        RT.history = RT.history[-40:]
        return {"ok": True, "plan": plan, "crashed_id": plan.get("crashed_id") or req_id}
    finally:
        RT.busy = False
        await broadcast()


@app.post("/api/mode")
async def set_mode(inp: ModeIn):
    if inp.mode not in ("sitl", "internal"):
        return {"ok": False, "error": "mode 'sitl' veya 'internal' olmalı"}
    RT.fleet.reset(inp.mode)
    RT.last_plan = None
    RT.history = []
    await broadcast()
    return {"ok": True, "mode": RT.fleet.mode}


@app.post("/api/reset")
async def reset():
    RT.fleet.reset(RT.fleet.mode)
    RT.last_plan = None
    RT.history = []
    await broadcast()
    return {"ok": True}


@app.get("/api/analyze")
async def analyze(text: str):
    try:
        return tsg.analyze(text)
    except ValueError as e:
        return {"ok": False, "error": str(e)}


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    RT.clients.add(ws)
    await ws.send_text(json.dumps(RT.snapshot(), ensure_ascii=False))
    try:
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        RT.clients.discard(ws)


DIST = ROOT / "web" / "dist"
if DIST.exists():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")

    @app.get("/")
    async def index():
        return FileResponse(DIST / "index.html")

    @app.get("/sunum")
    async def sunum():
        return FileResponse(DIST / "sunum.html")


@app.get("/sitl")
async def sitl_monitor():
    return FileResponse(Path(__file__).parent / "sitl_view.html")

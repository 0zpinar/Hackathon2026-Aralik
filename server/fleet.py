"""Filo katmanı: Gerçek ArduPilot SITL (pymavlink TCP 5760..5800) ve Dahili 3D Fizik yedeği.

Her iki motor da aynı 5-İHA durum sözleşmesini sunar:
  id (1..5), x, y, z (metre), vx, vy, vz, yaw, battery, state, mode,
  target (x,y,z), role, bubble ({code, tr, age}), sitl_connected, sitl_armed, sitl_port
"""
from __future__ import annotations

import logging
import math
import os
import signal
import socket
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import tsg

log = logging.getLogger("fleet")

ROOT_DIR = Path(__file__).resolve().parent.parent
SITL_SCRIPT = ROOT_DIR / "scripts" / "sitl.sh"
DEFAULT_SITL_BIN = Path(os.getenv("ARDUPILOT_BIN", str(Path.home() / "ardupilot/build/sitl/bin/arducopter")))


def sitl_binary_available() -> bool:
    return DEFAULT_SITL_BIN.is_file() and os.access(DEFAULT_SITL_BIN, os.X_OK)


def _port_open(port: int, host: str = "127.0.0.1") -> bool:
    try:
        with socket.create_connection((host, port), timeout=0.3):
            return True
    except OSError:
        return False

HOME_LAT = float(os.getenv("SITL_HOME_LAT", "36.1985"))
HOME_LON = float(os.getenv("SITL_HOME_LON", "36.1525"))
M_PER_DEG_LAT = 111320.0
M_PER_DEG_LON = M_PER_DEG_LAT * math.cos(math.radians(HOME_LAT))


def meters_to_gps(x: float, y: float) -> tuple[float, float]:
    return HOME_LAT + y / M_PER_DEG_LAT, HOME_LON + x / M_PER_DEG_LON


def gps_to_meters(lat: float, lon: float) -> tuple[float, float]:
    return (lon - HOME_LON) * M_PER_DEG_LON, (lat - HOME_LAT) * M_PER_DEG_LAT


# Başlangıç devriye / bekleme dizilimi (5 İHA, pistin hemen üzerinde havada hazır)
INITIAL_POSITIONS: list[tuple[float, float, float]] = [
    (-70.0, -95.0, 28.0),
    (-35.0, -95.0, 32.0),
    (0.0, -95.0, 36.0),
    (35.0, -95.0, 40.0),
    (70.0, -95.0, 44.0),
]

HOME_PAD: list[tuple[float, float, float]] = [
    (-24.0, -135.0, 2.0),
    (-12.0, -135.0, 2.0),
    (0.0, -135.0, 2.0),
    (12.0, -135.0, 2.0),
    (24.0, -135.0, 2.0),
]


@dataclass
class DroneState:
    id: int
    x: float
    y: float
    z: float
    vx: float = 0.0
    vy: float = 0.0
    vz: float = 0.0
    yaw: float = 0.0
    battery: float = 98.0
    state: str = "hover"  # hover | moving | returning | landed | crashed
    mode: str = "GUIDED"
    role: str = "Hazır"
    target: tuple[float, float, float] | None = None
    waypoints: list[tuple[float, float, float]] = field(default_factory=list)
    wp_idx: int = 0
    loop_wps: bool = False
    scanning: bool = False
    arrived_sent: bool = True
    bubble: dict[str, Any] | None = None
    bubble_at: float = 0.0
    sitl_connected: bool = False
    sitl_armed: bool = False
    sitl_port: int = 5760
    lat: float = HOME_LAT
    lon: float = HOME_LON
    trail: list[list[float]] = field(default_factory=list)


class FleetManager:
    def __init__(self, mode: str = "internal") -> None:
        self.mode = mode  # "sitl" | "internal"
        self.t: float = 0.0
        self.drones: list[DroneState] = []
        self.active_formation: dict[str, Any] | None = None
        self.active_mission: dict[str, Any] | None = None
        self.targets: list[dict[str, Any]] = []
        self._mission_started_at: float = 0.0
        self.sequence: list[dict[str, Any]] = []
        self.seq_idx: int = 0
        self._stage_started_at: float = 0.0
        self._stage_arrived_at: float | None = None
        self.messages: list[dict[str, Any]] = []
        self.sitl_logs: list[dict[str, Any]] = []
        self._msg_id = 1
        self._sitl: _SitlBridge | None = None
        self._sitl_proc: subprocess.Popen | None = None
        self.reset(mode)

    def _ensure_sitl_processes(self) -> None:
        """SITL portları (5760) açık değilse 5x ArduPilot SITL sürecini otomatik başlatır."""
        if _port_open(5760):
            return
        if self._sitl_proc and self._sitl_proc.poll() is None:
            return
        if not sitl_binary_available() or not SITL_SCRIPT.is_file():
            log.warning("ArduPilot SITL ikili dosyası bulunamadı: %s", DEFAULT_SITL_BIN)
            return
        log.info("5× ArduPilot SITL otomatik başlatılıyor: %s", SITL_SCRIPT)
        self._sitl_proc = subprocess.Popen(
            ["bash", str(SITL_SCRIPT)],
            cwd=str(ROOT_DIR),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )

    def stop_sitl_processes(self) -> None:
        if self._sitl:
            self._sitl.stop()
            self._sitl = None
        if self._sitl_proc and self._sitl_proc.poll() is None:
            log.info("Yönetilen 5× ArduPilot SITL süreçleri kapatılıyor...")
            try:
                os.killpg(os.getpgid(self._sitl_proc.pid), signal.SIGTERM)
                self._sitl_proc.wait(timeout=3.0)
            except Exception:
                try:
                    os.killpg(os.getpgid(self._sitl_proc.pid), signal.SIGKILL)
                except Exception:
                    pass
        self._sitl_proc = None

    def reset(self, mode: str | None = None) -> None:
        prev_mode = self.mode
        if mode:
            self.mode = mode
        reuse_sitl = (prev_mode == "sitl" and self.mode == "sitl" and self._sitl is not None)
        if not reuse_sitl:
            if self._sitl:
                self._sitl.stop()
                self._sitl = None
            if self.mode != "sitl":
                self.stop_sitl_processes()

        self.t = 0.0
        self.active_formation = None
        self.active_mission = None
        self.targets = []
        self._mission_started_at = 0.0
        self.sequence = []
        self.seq_idx = 0
        self._stage_started_at = 0.0
        self._stage_arrived_at = None
        self.messages = []
        self.sitl_logs = []
        self._msg_id = 1
        self.drones = [
            DroneState(
                id=i + 1,
                x=INITIAL_POSITIONS[i][0],
                y=INITIAL_POSITIONS[i][1],
                z=INITIAL_POSITIONS[i][2],
                battery=round(98.0 - i * 2.5, 1),
                sitl_port=5760 + 10 * i,
                lat=meters_to_gps(INITIAL_POSITIONS[i][0], INITIAL_POSITIONS[i][1])[0],
                lon=meters_to_gps(INITIAL_POSITIONS[i][0], INITIAL_POSITIONS[i][1])[1],
            )
            for i in range(5)
        ]
        if self.mode == "sitl":
            if reuse_sitl and self._sitl is not None:
                # Mevcut canlı SITL bağlantılarını koparmadan tüm 5 İHA'yı başlangıç hattına geri uçur
                for i, d in enumerate(self.drones):
                    d.target = INITIAL_POSITIONS[i]
                    d.state = "moving"
                    d.mode = "GUIDED"
                    d.role = "Başlangıca Dönüyor"
                    d.arrived_sent = False
                self._sitl.return_all_to_initial(self.sitl_logs)
                self._sitl.sync_into(self.drones)
            else:
                self._ensure_sitl_processes()
                self._sitl = _SitlBridge(self.drones, self.sitl_logs)
                self._sitl.start()

    def _emit_tsg(self, text: str, role: str = "") -> dict[str, Any]:
        info = tsg.analyze(text, n_drones=len(self.drones))
        msg = {
            "id": self._msg_id,
            "t": round(self.t, 1),
            "text": info["text"],
            "tr": info["tr"],
            "src": info["ast"]["src"],
            "dst": info["ast"]["dst"],
            "verb": info["ast"]["verb"],
            "frame_bytes": info["frame_bytes"],
            "json_bytes": info["json_bytes"],
            "saving_pct": info["saving_pct"],
            "hex": info["hex"],
            "role": role,
        }
        self._msg_id += 1
        self.messages.append(msg)
        self.messages = self.messages[-160:]
        if msg["src"].startswith("U"):
            uid = int(msg["src"][1:])
            d = self.drones[uid - 1]
            d.bubble = {"code": msg["text"], "tr": msg["tr"].split(": ", 1)[-1]}
            d.bubble_at = self.t
        return msg

    def crash_drone(self, uid: int) -> None:
        """Seçili İHA'yı kritik arıza (FAILSAFE / DÜŞTÜ) durumuna geçirir."""
        if not (1 <= uid <= len(self.drones)):
            return
        d = self.drones[uid - 1]
        if d.state == "crashed":
            return
        cx = max(-250, min(250, round(d.x)))
        cy = max(-250, min(250, round(d.y)))
        self._emit_tsg(f"U{uid}>* WEAKSIG @x{cx},y{cy} snr=-40 [pri=3]", role="KRİTİK ARIZA")
        d.state = "crashed"
        d.mode = "FAILSAFE"
        d.role = "DÜŞTÜ · Devre Dışı"
        d.battery = 0.0
        d.scanning = False
        d.waypoints = []
        d.wp_idx = 0
        d.loop_wps = False
        d.arrived_sent = True
        d.target = (d.x, d.y, 0.4)
        d.bubble = {"code": f"U{uid}>* FAILSAFE · DÜŞTÜ", "tr": "Kritik arıza — görev devrediliyor!"}
        d.bubble_at = self.t
        if self._sitl:
            self._sitl.land_emergency(uid)

    def apply_plan(self, plan: dict[str, Any]) -> list[dict[str, Any]]:
        """Onaylı LangGraph + TSG v2 planını (veya çok aşamalı zinciri) filoya uygular."""
        if not plan.get("approved"):
            return []
        seq = plan.get("sequence")
        if seq and isinstance(seq, list) and len(seq) >= 2:
            self.sequence = seq
            self.seq_idx = 0
            self._stage_started_at = self.t
            self._stage_arrived_at = None
            return self._apply_stage(seq[0]["plan"])
        self.sequence = []
        self.seq_idx = 0
        self._stage_started_at = self.t
        self._stage_arrived_at = None
        return self._apply_stage(plan)

    def _apply_stage(self, plan: dict[str, Any]) -> list[dict[str, Any]]:
        emitted: list[dict[str, Any]] = []
        if not plan.get("approved"):
            return emitted

        prev_was_sar = bool(self.active_mission and self.active_mission.get("type") == "SAR" and self.targets)
        prev_started = self._mission_started_at

        if plan.get("crashed_id") is not None:
            self.crash_drone(int(plan["crashed_id"]))

        self.active_formation = plan.get("new_formation")
        self.active_mission = plan.get("new_mission")
        if self.active_mission and self.active_mission.get("type") == "SAR":
            if prev_was_sar:
                self._mission_started_at = prev_started
            else:
                self._mission_started_at = self.t
                cx = float(self.active_mission.get("cx", 0))
                cy = float(self.active_mission.get("cy", 0))
                r = float(self.active_mission.get("radius", 100))
                # 3 adet afet kazazede/termal hedefi (arama koridorları üzerinde)
                self.targets = [
                    {"id": 1, "label": "Kazazede #1", "x": round(cx - r * 0.52), "y": round(cy + r * 0.18), "status": "hidden", "found_by": None, "found_at": None},
                    {"id": 2, "label": "Kazazede #2", "x": round(cx + r * 0.04), "y": round(cy - r * 0.28), "status": "hidden", "found_by": None, "found_at": None},
                    {"id": 3, "label": "Kazazede #3", "x": round(cx + r * 0.54), "y": round(cy + r * 0.34), "status": "hidden", "found_by": None, "found_at": None},
                ]
        else:
            self._mission_started_at = self.t
            self.targets = []

        shape_lbl = (self.active_formation or {}).get("shape") or (self.active_mission or {}).get("type") or "GOREV"

        for s_info, assign in zip(plan["sentences"], plan["assignments"]):
            uid = int(assign["drone"])
            d = self.drones[uid - 1]
            if d.state == "crashed":
                continue
            emitted.append(self._emit_tsg(s_info["text"], role=assign.get("role", "")))
            act = assign["action"]
            d.role = assign.get("role", d.role)
            d.waypoints = []
            d.wp_idx = 0
            d.loop_wps = False
            d.scanning = False

            if act in ("GOTO", "SCAN"):
                wps_raw = assign.get("waypoints") or []
                if wps_raw:
                    d.waypoints = [(float(p[0]), float(p[1]), float(p[2])) for p in wps_raw]
                    d.wp_idx = 0
                    d.loop_wps = bool(assign.get("loop", False))
                    tx, ty, tz = d.waypoints[0]
                else:
                    tx, ty, tz = float(assign["x"]), float(assign["y"]), float(assign["alt"])
                d.target = (tx, ty, tz)
                d.state = "moving"
                d.mode = "GUIDED"
                d.scanning = act == "SCAN"
                d.arrived_sent = False
                if self._sitl:
                    self._sitl.goto(uid, tx, ty, tz)
                emitted.append(self._emit_tsg(f"U{uid}>* ACK @{shape_lbl}"))
            elif act == "RTL":
                pad = HOME_PAD[uid - 1]
                d.target = pad
                d.state = "returning"
                d.mode = "RTL"
                d.arrived_sent = False
                if self._sitl:
                    self._sitl.rtl(uid)
                emitted.append(self._emit_tsg(f"U{uid}>* ACK @RTL"))
            elif act == "HOLD":
                d.target = (d.x, d.y, max(20.0, d.z))
                d.state = "hover"
                d.mode = "GUIDED"
                d.arrived_sent = True
                if self._sitl:
                    self._sitl.goto(uid, d.x, d.y, max(20.0, d.z))
        return emitted

    def _advance_waypoint(self, d: DroneState) -> bool:
        """Çoklu-waypoint görevinde sıradaki noktaya geçirir. Geçtiyse True döner."""
        if not d.waypoints:
            return False
        next_idx = d.wp_idx + 1
        if next_idx >= len(d.waypoints):
            if d.loop_wps:
                next_idx = 0
            else:
                return False
        d.wp_idx = next_idx
        tx, ty, tz = d.waypoints[next_idx]
        d.target = (tx, ty, tz)
        d.state = "moving"
        d.arrived_sent = False
        if self._sitl:
            self._sitl.goto(d.id, tx, ty, tz)
        return True

    def _update_sar_targets(self) -> None:
        if not self.targets:
            return
        for tgt in self.targets:
            if tgt["status"] == "hidden":
                for d in self.drones:
                    if not d.scanning or d.state == "crashed":
                        continue
                    if math.hypot(d.x - tgt["x"], d.y - tgt["y"]) <= 26.0:
                        tgt["status"] = "detected"
                        tgt["found_by"] = d.id
                        tgt["found_at"] = round(self.t, 1)
                        self._emit_tsg(f"U{d.id}>* FOUND @x{int(tgt['x'])},y{int(tgt['y'])}")
                        break
            elif tgt["status"] == "detected" and tgt["found_at"] is not None:
                if self.t - float(tgt["found_at"]) >= 2.2:
                    tgt["status"] = "confirmed"
                    healthy_peers = [d.id for d in self.drones if d.state != "crashed" and d.id != tgt["found_by"]]
                    peer_id = healthy_peers[0] if healthy_peers else (int(tgt["found_by"] or 1))
                    self._emit_tsg(f"U{peer_id}>* ACK @HEDEF{tgt['id']}")

    def _tick_sequence(self) -> None:
        if not self.sequence:
            return
        cur = self.sequence[self.seq_idx]
        elapsed = self.t - self._stage_started_at
        is_last = self.seq_idx >= len(self.sequence) - 1

        if cur.get("kind") == "mission":
            if not is_last and elapsed >= float(cur.get("hold_s", 12.0)):
                self.seq_idx += 1
                self._stage_started_at = self.t
                self._stage_arrived_at = None
                self._apply_stage(self.sequence[self.seq_idx]["plan"])
            return

        # Statik formasyon / GOTO / HOLD / RTL aşaması
        settled = all(d.arrived_sent or d.state != "moving" for d in self.drones)
        if settled or elapsed >= 22.0:
            if self._stage_arrived_at is None:
                self._stage_arrived_at = self.t
            if not is_last and (self.t - self._stage_arrived_at) >= float(cur.get("hold_s", 3.5)):
                self.seq_idx += 1
                self._stage_started_at = self.t
                self._stage_arrived_at = None
                self._apply_stage(self.sequence[self.seq_idx]["plan"])

    def step(self, dt: float) -> None:
        self.t += dt
        if self.mode == "sitl" and self._sitl:
            self._sitl.sync_into(self.drones)
            for d in self.drones:
                if d.state != "crashed" and d.target and not d.arrived_sent:
                    tx, ty, tz = d.target
                    if math.hypot(d.x - tx, d.y - ty) <= 6.0 and abs(d.z - tz) <= 4.0:
                        if not self._advance_waypoint(d):
                            d.arrived_sent = True
                            if d.state == "returning":
                                d.state = "landed"
                            else:
                                d.state = "hover"
                                if d.role == "Başlangıca Dönüyor":
                                    d.role = "Hazır"
                                else:
                                    self._emit_tsg(f"U{d.id}>* ARRIVED @x{round(d.x)},y{round(d.y)}")
                if int(self.t * 10) % 5 == 0:
                    d.trail.append([round(d.x, 1), round(d.y, 1), round(d.z, 1)])
                    d.trail = d.trail[-50:]
            self._update_sar_targets()
            self._tick_sequence()
            return

        # Dahili pürüzsüz 3D quadcopter fiziği (geliştirme ve SITL yedeği)
        max_xy_speed = 18.0
        max_z_speed = 6.5
        for d in self.drones:
            if d.state == "crashed":
                d.vx = d.vy = 0.0
                if d.z > 0.4:
                    d.vz = -16.0
                    d.z = max(0.4, d.z + d.vz * dt)
                else:
                    d.z = 0.4
                    d.vz = 0.0
                if int(self.t * 10) % 4 == 0:
                    d.trail.append([round(d.x, 1), round(d.y, 1), round(d.z, 1)])
                    d.trail = d.trail[-55:]
                continue
            if d.state != "landed":
                d.battery = max(5.0, round(d.battery - 0.012 * dt, 2))
            if d.target:
                tx, ty, tz = d.target
                dx, dy, dz = tx - d.x, ty - d.y, tz - d.z
                dxy = math.hypot(dx, dy)
                if dxy > 0.6:
                    spd = min(max_xy_speed, max(4.5, dxy * 0.95))
                    d.vx = (dx / dxy) * spd
                    d.vy = (dy / dxy) * spd
                    d.yaw = math.atan2(dy, dx)
                else:
                    d.vx = d.vy = 0.0
                if abs(dz) > 0.4:
                    d.vz = math.copysign(min(max_z_speed, abs(dz) * 1.2), dz)
                else:
                    d.vz = 0.0

                d.x += d.vx * dt
                d.y += d.vy * dt
                d.z = max(0.0, d.z + d.vz * dt)
                d.lat, d.lon = meters_to_gps(d.x, d.y)

                if dxy <= 2.2 and abs(dz) <= 1.2:
                    d.x, d.y, d.z = tx, ty, tz
                    if self._advance_waypoint(d):
                        pass
                    else:
                        d.vx = d.vy = d.vz = 0.0
                        if not d.arrived_sent:
                            d.arrived_sent = True
                            if d.state == "returning":
                                d.state = "landed"
                                d.mode = "LAND"
                            else:
                                d.state = "hover"
                                self._emit_tsg(f"U{d.id}>* ARRIVED @x{round(d.x)},y{round(d.y)}")
            if int(self.t * 10) % 4 == 0:
                d.trail.append([round(d.x, 1), round(d.y, 1), round(d.z, 1)])
                d.trail = d.trail[-55:]
        self._update_sar_targets()
        self._tick_sequence()

    def snapshot(self) -> dict[str, Any]:
        mission_snap = None
        if self.active_mission:
            elapsed = max(0.0, self.t - self._mission_started_at)
            found_n = sum(1 for tg in self.targets if tg["status"] != "hidden")
            conf_n = sum(1 for tg in self.targets if tg["status"] == "confirmed")
            mission_snap = {
                **self.active_mission,
                "elapsed_s": round(elapsed, 1),
                "found_count": found_n,
                "confirmed_count": conf_n,
                "total_targets": len(self.targets),
                "coverage_pct": min(100, int(elapsed * 4.2)) if self.active_mission.get("type") == "SAR" else None,
            }
        seq_snap = None
        if self.sequence:
            is_last = self.seq_idx >= len(self.sequence) - 1
            cur = self.sequence[self.seq_idx]
            seq_snap = {
                "current": self.seq_idx + 1,
                "total": len(self.sequence),
                "current_label": cur["label"],
                "done": bool(is_last and self._stage_arrived_at is not None),
                "stages": [
                    {
                        "index": s["index"],
                        "label": s["label"],
                        "done": i < self.seq_idx or (is_last and i == self.seq_idx and self._stage_arrived_at is not None),
                        "active": i == self.seq_idx,
                    }
                    for i, s in enumerate(self.sequence)
                ],
            }
        return {
            "t": round(self.t, 1),
            "mode": self.mode,
            "sitl_connected_count": sum(1 for d in self.drones if d.sitl_connected),
            "active_formation": self.active_formation,
            "active_mission": mission_snap,
            "active_sequence": seq_snap,
            "targets": [tg for tg in self.targets if tg["status"] != "hidden"],
            "drones": [
                {
                    "id": d.id,
                    "x": round(d.x, 2),
                    "y": round(d.y, 2),
                    "z": round(d.z, 2),
                    "vx": round(d.vx, 2),
                    "vy": round(d.vy, 2),
                    "yaw": round(d.yaw, 2),
                    "battery": round(d.battery, 1),
                    "state": d.state,
                    "mode": d.mode,
                    "role": d.role,
                    "scanning": d.scanning,
                    "target": list(d.target) if d.target else None,
                    "bubble": d.bubble if (d.bubble and self.t - d.bubble_at < 6.0) else None,
                    "sitl_connected": d.sitl_connected,
                    "sitl_armed": d.sitl_armed,
                    "sitl_port": d.sitl_port,
                    "lat": round(d.lat, 7),
                    "lon": round(d.lon, 7),
                    "trail": d.trail,
                }
                for d in self.drones
            ],
            "messages": self.messages[-50:],
            "sitl_logs": self.sitl_logs[-40:],
        }


# ------------------------------------------------------------------ Gerçek ArduPilot SITL Köprüsü (pymavlink)
class _SitlBridge:
    """5× arducopter TCP (5760..5800) bağlantısı — her İHA için ayrı arka plan okuyucu."""

    def __init__(self, drones: list[DroneState], sitl_logs: list[dict[str, Any]] | None = None) -> None:
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._conns: dict[int, Any] = {}
        self._logs = sitl_logs if sitl_logs is not None else []
        self._crashed: set[int] = set()
        self._pending_goto: dict[int, tuple[float, float, float]] = {}
        self._airborne: dict[int, bool] = {d.id: False for d in drones}
        self._telemetry: dict[int, dict[str, Any]] = {
            d.id: {
                "x": d.x, "y": d.y, "z": 0.0,
                "lat": d.lat, "lon": d.lon,
                "vx": 0.0, "vy": 0.0, "yaw": 0.0,
                "battery": d.battery, "mode": "INIT",
                "connected": False, "armed": False, "got_pos": False,
            }
            for d in drones
        }
        self._threads: list[threading.Thread] = []

    def _push_log(self, uid: int, kind: str, text: str) -> None:
        with self._lock:
            self._logs.append({"t": time.strftime("%H:%M:%S"), "drone": uid, "kind": kind, "text": text})
            if len(self._logs) > 80:
                del self._logs[:-80]

    def start(self) -> None:
        for uid in sorted(self._telemetry.keys()):
            th = threading.Thread(target=self._worker, args=(uid,), daemon=True, name=f"sitl-u{uid}")
            th.start()
            self._threads.append(th)

    def stop(self) -> None:
        self._stop.set()
        with self._lock:
            for conn in self._conns.values():
                try:
                    conn.close()
                except Exception:
                    pass
            self._conns.clear()

    def _worker(self, uid: int) -> None:
        from pymavlink import mavutil

        port = 5760 + 10 * (uid - 1)
        addr = f"tcp:127.0.0.1:{port}"
        while not self._stop.is_set():
            try:
                log.info("SITL U%d bağlanıyor: %s", uid, addr)
                conn = mavutil.mavlink_connection(addr, autoreconnect=True, source_system=255)
                conn.wait_heartbeat(timeout=8)
                with self._lock:
                    self._conns[uid] = conn
                    self._telemetry[uid]["connected"] = True
                log.info("SITL U%d kalp atışı alındı (sysid=%s)", uid, conn.target_system)
                self._push_log(uid, "LINK", f"TCP {port} kalp atışı alındı (sysid={conn.target_system})")

                # GUIDED + 10 Hz konum akışı + güvenilir arm & kalkış hazırlığı
                conn.mav.request_data_stream_send(
                    conn.target_system, conn.target_component,
                    mavutil.mavlink.MAV_DATA_STREAM_POSITION, 10, 1,
                )
                conn.mav.command_long_send(
                    conn.target_system, conn.target_component,
                    mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL,
                    0, mavutil.mavlink.MAVLINK_MSG_ID_GLOBAL_POSITION_INT,
                    100000, 0, 0, 0, 0, 0,
                )
                last_arm_try = 0.0
                last_takeoff_try = 0.0
                last_stream_req = time.time()
                takeoff_alt = INITIAL_POSITIONS[uid - 1][2]

                while not self._stop.is_set():
                    msg = conn.recv_match(blocking=True, timeout=0.25)
                    now = time.time()
                    if msg:
                        mtype = msg.get_type()
                        if mtype == "HEARTBEAT":
                            armed = bool(msg.base_mode & mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED)
                            mode_str = mavutil.mode_string_v10(msg)
                            pending_after_climb: tuple[float, float, float] | None = None
                            with self._lock:
                                self._telemetry[uid]["armed"] = armed
                                self._telemetry[uid]["mode"] = mode_str
                                cur_z = self._telemetry[uid]["z"]
                                got_pos = self._telemetry[uid]["got_pos"]
                                is_crashed = uid in self._crashed
                                if got_pos and cur_z >= 5.0:
                                    self._airborne[uid] = True
                                    pending_after_climb = self._pending_goto.pop(uid, None)
                                elif got_pos and cur_z < 2.0 and not armed:
                                    self._airborne[uid] = False
                                airborne = self._airborne[uid]
                            if not got_pos and now - last_stream_req > 2.5:
                                last_stream_req = now
                                conn.mav.command_long_send(
                                    conn.target_system, conn.target_component,
                                    mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL,
                                    0, mavutil.mavlink.MAVLINK_MSG_ID_GLOBAL_POSITION_INT,
                                    100000, 0, 0, 0, 0, 0,
                                )
                            if pending_after_climb is not None and not is_crashed:
                                self.goto(uid, *pending_after_climb)
                            if is_crashed:
                                pass
                            elif not armed and now - last_arm_try > 2.5:
                                last_arm_try = now
                                conn.set_mode_apm("GUIDED")
                                conn.arducopter_arm()
                            elif armed and not airborne and now - last_takeoff_try > 3.5:
                                last_takeoff_try = now
                                if mode_str != "GUIDED":
                                    conn.set_mode_apm("GUIDED")
                                conn.mav.command_long_send(
                                    conn.target_system, conn.target_component,
                                    mavutil.mavlink.MAV_CMD_NAV_TAKEOFF,
                                    0, 0, 0, 0, 0, 0, 0, takeoff_alt,
                                )
                        elif mtype == "GLOBAL_POSITION_INT":
                            lat = msg.lat / 1e7
                            lon = msg.lon / 1e7
                            alt = msg.relative_alt / 1000.0
                            x, y = gps_to_meters(lat, lon)
                            with self._lock:
                                self._telemetry[uid].update(
                                    x=x, y=y, z=max(0.0, alt),
                                    lat=lat, lon=lon,
                                    vx=msg.vy / 100.0, vy=msg.vx / 100.0,
                                    yaw=math.radians(msg.hdg / 100.0) if msg.hdg != 65535 else 0.0,
                                    got_pos=True,
                                )
                        elif mtype == "STATUSTEXT":
                            txt = str(getattr(msg, "text", "")).strip()
                            if txt:
                                self._push_log(uid, "AP", txt)
                        elif mtype == "SYS_STATUS" and msg.battery_remaining >= 0:
                            with self._lock:
                                self._telemetry[uid]["battery"] = float(msg.battery_remaining)
            except Exception as e:
                log.warning("SITL U%d bağlantı bekleniyor (%s): %s", uid, addr, e)
                with self._lock:
                    self._telemetry[uid]["connected"] = False
                    self._telemetry[uid]["armed"] = False
                self._stop.wait(2.5)

    def sync_into(self, drones: list[DroneState]) -> None:
        with self._lock:
            for d in drones:
                t = self._telemetry[d.id]
                d.sitl_connected = t["connected"]
                d.sitl_armed = t["armed"]
                if t["connected"]:
                    d.x, d.y, d.z = t["x"], t["y"], t["z"]
                    d.lat, d.lon = t["lat"], t["lon"]
                    if d.state == "crashed":
                        d.vx = d.vy = 0.0
                        d.mode = "FAILSAFE"
                        d.battery = 0.0
                    else:
                        d.vx, d.vy, d.yaw = t["vx"], t["vy"], t["yaw"]
                        d.battery = t["battery"]
                        d.mode = t["mode"]

    def goto(self, uid: int, x: float, y: float, alt: float) -> None:
        from pymavlink import mavutil

        with self._lock:
            conn = self._conns.get(uid)
        if not conn:
            return
        lat, lon = meters_to_gps(x, y)
        try:
            conn.set_mode_apm("GUIDED")
            conn.mav.set_position_target_global_int_send(
                0,
                conn.target_system,
                conn.target_component,
                mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                0b0000111111111000,
                int(lat * 1e7),
                int(lon * 1e7),
                float(alt),
                0, 0, 0, 0, 0, 0, 0, 0,
            )
            self._push_log(uid, "MAV", f"GOTO ({lat:.6f}, {lon:.6f}) alt={alt:.0f}m")
        except Exception as e:
            log.warning("SITL U%d GOTO hatası: %s", uid, e)

    def rtl(self, uid: int) -> None:
        with self._lock:
            conn = self._conns.get(uid)
        if not conn:
            return
        try:
            conn.set_mode_apm("RTL")
            self._push_log(uid, "MAV", "SET_MODE → RTL")
        except Exception as e:
            log.warning("SITL U%d RTL hatası: %s", uid, e)

    def land_emergency(self, uid: int) -> None:
        with self._lock:
            self._crashed.add(uid)
            self._pending_goto.pop(uid, None)
            conn = self._conns.get(uid)
        if not conn:
            return
        try:
            conn.set_mode_apm("LAND")
            self._push_log(uid, "MAV", "FAILSAFE → ACİL İNİŞ (DÜŞTÜ)")
        except Exception as e:
            log.warning("SITL U%d LAND hatası: %s", uid, e)

    def return_all_to_initial(self, sitl_logs: list[dict[str, Any]]) -> None:
        """Sıfırlamada tüm 5 SITL İHA'sını başlangıç konumlarına (INITIAL_POSITIONS) geri gönderir."""
        immediate: list[tuple[int, float, float, float]] = []
        with self._lock:
            self._logs = sitl_logs
            self._crashed.clear()
            for idx, (ix, iy, iz) in enumerate(INITIAL_POSITIONS):
                uid = idx + 1
                t = self._telemetry.get(uid)
                if t and t["connected"] and t["armed"] and t["got_pos"] and t["z"] >= 5.0:
                    self._pending_goto.pop(uid, None)
                    immediate.append((uid, ix, iy, iz))
                else:
                    # Yerde/düşmüşse önce tekrar arm+kalkış yapar, 5 m'yi geçince başlangıç noktasına uçar
                    self._airborne[uid] = False
                    self._pending_goto[uid] = (ix, iy, iz)
        for uid, ix, iy, iz in immediate:
            self.goto(uid, ix, iy, iz)
            self._push_log(uid, "RESET", f"Başlangıç konumuna dönüyor ({ix:.0f}, {iy:.0f}, {iz:.0f}m)")

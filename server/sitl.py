"""ArduPilot SITL köprüsü (docs/sitl-entegrasyonu.md).

Rust çekirdeği kararları (TSG grameri, kanal, kurallar, YKİ soruları) verir;
5 ArduCopter SITL örneği uçuşu yapar. TCP bağlantıları (5760 + 10*n) ayrı iş
parçacıklarında okunur ve sunucu ömrü boyunca açık tutulur.
"""
from __future__ import annotations

import logging
import math
import os
import pathlib
import subprocess
import threading
import time
from dataclasses import dataclass, field
from typing import Any

log = logging.getLogger("yki.sitl")

M_PER_DEG_LAT = 111320.0
# SET_POSITION_TARGET_GLOBAL_INT: yalnız konum (vx, vy, vz, ax, ay, az, yaw, yaw_rate yok sayılır)
POS_TYPE_MASK = 0b110111111000


def meters_to_latlon(origin: dict[str, float], x: float, y: float) -> tuple[float, float]:
    m_per_deg_lon = M_PER_DEG_LAT * math.cos(math.radians(origin["lat"]))
    return origin["lat"] + y / M_PER_DEG_LAT, origin["lon"] + x / m_per_deg_lon


def latlon_to_meters(origin: dict[str, float], lat: float, lon: float) -> tuple[float, float]:
    m_per_deg_lon = M_PER_DEG_LAT * math.cos(math.radians(origin["lat"]))
    return (lon - origin["lon"]) * m_per_deg_lon, (lat - origin["lat"]) * M_PER_DEG_LAT


def cruise_alt_m(drone_id: int) -> float:
    """İHA'lar çarpışmasın diye ayrılmış irtifa: İHA n için 30 + 5n m."""
    return 30.0 + 5.0 * drone_id


@dataclass
class DroneLink:
    drone_id: int
    port: int
    alt_target: float
    x: float
    y: float
    alt: float = 0.0
    battery: float | None = None
    mode: str = "INIT"
    armed: bool = False
    connected: bool = False
    ready: bool = False
    crashed: bool = False
    landing_sent: bool = False
    last_hb: float = 0.0
    last_target: tuple[float, float, float] | None = None
    proc: subprocess.Popen[Any] | None = None
    conn: Any = None
    lock: threading.Lock = field(default_factory=threading.Lock)


class SitlFleet:
    """5 ArduCopter SITL sürecini yönetir veya açık olanlara bağlanır."""

    def __init__(
        self,
        origin: dict[str, float],
        n_drones: int = 5,
        gcs_pos: tuple[float, float] = (-30.0, -30.0),
        speedup: int | None = None,
        attach: bool | None = None,
    ) -> None:
        self.origin = origin
        self.n_drones = n_drones
        self.gcs_pos = gcs_pos
        self.speedup = speedup or max(1, min(4, int(os.environ.get("SITL_SPEEDUP", "1"))))
        self.attach = (os.environ.get("SITL_ATTACH") == "1") if attach is None else attach
        self.use_sitl_battery = os.environ.get("SITL_BATTERY") == "1"
        self.arducopter_bin = pathlib.Path(
            os.environ.get("SITL_BIN", "~/ardupilot/build/sitl/bin/arducopter")
        ).expanduser()
        self.defaults_parm = pathlib.Path(
            os.environ.get("SITL_DEFAULTS", "~/ardupilot/Tools/autotest/default_params/copter.parm")
        ).expanduser()
        self.work_root = pathlib.Path(__file__).resolve().parent.parent / "data" / "sitl"
        self._stop = threading.Event()
        self.drones: list[DroneLink] = [
            DroneLink(
                drone_id=i,
                port=5760 + 10 * i,
                alt_target=cruise_alt_m(i),
                x=gcs_pos[0] + 8.0 * i,
                y=gcs_pos[1],
            )
            for i in range(n_drones)
        ]
        self._threads: list[threading.Thread] = []

    def start(self) -> None:
        if not self.attach:
            self._spawn_processes()
        for d in self.drones:
            t = threading.Thread(target=self._worker, args=(d,), name=f"sitl-{d.drone_id}", daemon=True)
            t.start()
            self._threads.append(t)

    def stop(self) -> None:
        self._stop.set()
        for d in self.drones:
            with d.lock:
                if d.conn is not None:
                    try:
                        d.conn.close()
                    except Exception:
                        pass
                    d.conn = None
            if d.proc is not None and d.proc.poll() is None:
                try:
                    d.proc.terminate()
                    d.proc.wait(timeout=3)
                except Exception:
                    try:
                        d.proc.kill()
                    except Exception:
                        pass

    def reset_targets(self) -> None:
        """Yeni senaryo başladığında hedef önbelleğini sıfırlar."""
        for d in self.drones:
            with d.lock:
                d.last_target = None
                d.landing_sent = False

    def _spawn_processes(self) -> None:
        if not self.arducopter_bin.exists():
            log.warning("ArduCopter ikilisi bulunamadı (%s); SITL_ATTACH=1 gibi açık portlar beklenecek.", self.arducopter_bin)
            self.attach = True
            return
        for d in self.drones:
            wdir = self.work_root / f"iha_{d.drone_id}"
            wdir.mkdir(parents=True, exist_ok=True)
            lat, lon = meters_to_latlon(self.origin, d.x, d.y)
            cmd = [
                str(self.arducopter_bin),
                "-w",
                "--model",
                "+",
                "--speedup",
                str(self.speedup),
                "--home",
                f"{lat:.7f},{lon:.7f},90,0",
                f"-I{d.drone_id}",
            ]
            if self.defaults_parm.exists():
                cmd[6:6] = ["--defaults", str(self.defaults_parm)]
            log_file = open(wdir / "sitl.log", "wb")
            log.info("SITL İHA-%d başlatılıyor (port %d): %s", d.drone_id + 1, d.port, " ".join(cmd))
            d.proc = subprocess.Popen(cmd, cwd=wdir, stdout=log_file, stderr=subprocess.STDOUT)

    def _connect(self, d: DroneLink) -> Any | None:
        from pymavlink import mavutil

        addr = f"tcp:127.0.0.1:{d.port}"
        try:
            conn = mavutil.mavlink_connection(addr, source_system=255, autoreconnect=True, retries=30)
            return conn
        except Exception as e:
            log.warning("SITL İHA-%d bağlantı hatası (%s): %s", d.drone_id + 1, addr, e)
            return None

    def _worker(self, d: DroneLink) -> None:
        from pymavlink import mavutil

        last_arm_try = 0.0
        takeoff_sent = False
        sysid_set = False

        while not self._stop.is_set():
            if d.proc is not None and d.proc.poll() is not None:
                with d.lock:
                    d.crashed = True
                    d.connected = False
                    d.mode = "CRASHED"
                log.error("SITL İHA-%d süreci sonlandı (kod=%s) → crashed", d.drone_id + 1, d.proc.returncode)
                return

            if d.conn is None:
                conn = self._connect(d)
                if conn is None:
                    if d.ready:
                        with d.lock:
                            d.crashed = True
                            d.connected = False
                            d.mode = "CRASHED"
                        log.error("SITL İHA-%d bağlantısı koptu ve yeniden kurulamadı → crashed", d.drone_id + 1)
                        return
                    time.sleep(1.0)
                    continue
                with d.lock:
                    d.conn = conn

            try:
                msg = d.conn.recv_match(
                    type=["HEARTBEAT", "GLOBAL_POSITION_INT", "SYS_STATUS"],
                    blocking=True,
                    timeout=0.5,
                )
            except Exception as e:
                log.warning("SITL İHA-%d okuma kopması: %s", d.drone_id + 1, e)
                with d.lock:
                    try:
                        d.conn.close()
                    except Exception:
                        pass
                    d.conn = None
                    d.connected = False
                if d.ready and self.attach:
                    # Attach modunda dış süreç öldürülmüş olabilir: hızlı kontrol
                    time.sleep(0.5)
                continue

            now = time.time()
            if msg is None:
                if d.ready and d.last_hb > 0 and (now - d.last_hb) > 8.0:
                    with d.lock:
                        d.crashed = True
                        d.connected = False
                        d.mode = "CRASHED"
                    log.error("SITL İHA-%d kalp atışı kesildi (>8 sn) → crashed", d.drone_id + 1)
                    return
                continue

            mtype = msg.get_type()
            if mtype == "HEARTBEAT":
                if msg.type == mavutil.mavlink.MAV_TYPE_GCS:
                    continue
                armed = bool(msg.base_mode & mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED)
                mode_name = mavutil.mode_string_v10(msg) or d.mode
                with d.lock:
                    d.connected = True
                    d.armed = armed
                    d.mode = mode_name
                    d.last_hb = now

                if not sysid_set:
                    sysid_set = True
                    try:
                        d.conn.mav.param_set_send(
                            d.conn.target_system or 1,
                            d.conn.target_component or 1,
                            b"SYSID_THISMAV",
                            float(d.drone_id + 1),
                            mavutil.mavlink.MAV_PARAM_TYPE_INT16,
                        )
                        d.conn.mav.request_data_stream_send(
                            d.conn.target_system or 1,
                            d.conn.target_component or 1,
                            mavutil.mavlink.MAV_DATA_STREAM_POSITION,
                            10,
                            1,
                        )
                    except Exception:
                        pass

                # Açılış dizisi: GUIDED → arm (2 sn arayla tekrarla) → TAKEOFF
                if not d.ready and not d.landing_sent:
                    if mode_name != "GUIDED":
                        try:
                            d.conn.set_mode_apm("GUIDED")
                        except Exception:
                            pass
                    elif not armed and (now - last_arm_try) >= 2.0:
                        last_arm_try = now
                        takeoff_sent = False
                        try:
                            d.conn.mav.command_long_send(
                                d.conn.target_system or 1,
                                d.conn.target_component or 1,
                                mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM,
                                0,
                                1,
                                0,
                                0,
                                0,
                                0,
                                0,
                                0,
                            )
                        except Exception:
                            pass
                    elif armed and not takeoff_sent:
                        takeoff_sent = True
                        try:
                            d.conn.mav.command_long_send(
                                d.conn.target_system or 1,
                                d.conn.target_component or 1,
                                mavutil.mavlink.MAV_CMD_NAV_TAKEOFF,
                                0,
                                0,
                                0,
                                0,
                                0,
                                0,
                                0,
                                d.alt_target,
                            )
                        except Exception:
                            takeoff_sent = False

            elif mtype == "GLOBAL_POSITION_INT":
                lat = msg.lat / 1e7
                lon = msg.lon / 1e7
                rel_alt = msg.relative_alt / 1000.0
                x, y = latlon_to_meters(self.origin, lat, lon)
                with d.lock:
                    d.x = x
                    d.y = y
                    d.alt = rel_alt
                    if d.armed and rel_alt >= max(15.0, d.alt_target * 0.65):
                        d.ready = True

            elif mtype == "SYS_STATUS":
                if getattr(msg, "battery_remaining", -1) >= 0:
                    with d.lock:
                        d.battery = float(msg.battery_remaining)

    def ready(self) -> bool:
        """Hayatta kalan tüm İHA'lar havada mı?"""
        alive = [d for d in self.drones if not d.crashed]
        return bool(alive) and all(d.ready for d in alive)

    def telemetry(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for d in self.drones:
            with d.lock:
                if d.crashed:
                    out.append({"id": d.drone_id, "crashed": True})
                elif d.connected:
                    item: dict[str, Any] = {"id": d.drone_id, "x": d.x, "y": d.y}
                    if self.use_sitl_battery and d.battery is not None:
                        item["battery"] = d.battery
                    out.append(item)
        return out

    def send_targets(self, targets: list[dict[str, Any]]) -> None:
        from pymavlink import mavutil

        for t in targets:
            idx = int(t["id"])
            if idx < 0 or idx >= len(self.drones):
                continue
            d = self.drones[idx]
            state = t.get("state")
            tx, ty = t.get("x"), t.get("y")
            alt = float(t.get("alt") or d.alt_target)

            with d.lock:
                conn = d.conn
                if d.crashed or conn is None or not d.ready:
                    continue
                if state == "landed":
                    if not d.landing_sent:
                        d.landing_sent = True
                        try:
                            conn.set_mode_apm("LAND")
                        except Exception as e:
                            log.warning("SITL İHA-%d LAND hatası: %s", idx + 1, e)
                    continue

                if tx is None or ty is None:
                    continue

                prev = d.last_target
                if prev is not None:
                    dx = float(tx) - prev[0]
                    dy = float(ty) - prev[1]
                    da = alt - prev[2]
                    if (dx * dx + dy * dy) < 0.25 and abs(da) < 0.5:
                        continue  # aynı hedefi her tick'te tekrar gönderme

                lat, lon = meters_to_latlon(self.origin, float(tx), float(ty))
                try:
                    if d.mode != "GUIDED" and not d.landing_sent:
                        conn.set_mode_apm("GUIDED")
                    conn.mav.set_position_target_global_int_send(
                        0,
                        conn.target_system or 1,
                        conn.target_component or 1,
                        mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                        POS_TYPE_MASK,
                        int(round(lat * 1e7)),
                        int(round(lon * 1e7)),
                        alt,
                        0,
                        0,
                        0,
                        0,
                        0,
                        0,
                        0,
                        0,
                    )
                    d.last_target = (float(tx), float(ty), alt)
                except Exception as e:
                    log.warning("SITL İHA-%d hedef gönderme hatası: %s", idx + 1, e)

    def status(self) -> dict[str, Any]:
        drones_info = []
        for d in self.drones:
            with d.lock:
                drones_info.append(
                    {
                        "id": d.drone_id,
                        "port": d.port,
                        "mode": d.mode,
                        "armed": d.armed,
                        "alt": round(d.alt, 1),
                        "connected": d.connected,
                        "ready": d.ready,
                        "crashed": d.crashed,
                    }
                )
        return {
            "enabled": True,
            "mode": "sitl",
            "attach": self.attach,
            "speedup": self.speedup,
            "ready": self.ready(),
            "drones": drones_info,
        }

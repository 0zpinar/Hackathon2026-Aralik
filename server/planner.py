"""LangGraph çoklu-ajan görev planlayıcı.

Akış (5 düğümlü StateGraph):
  1. parse_intent  — Doğal Türkçe emri yapılandırılmış niyete çevirir (Nemotron NIM API → Ollama → deterministik yedek)
  2. inspect_swarm — SITL / filo telemetrisini okur, en uygun İHA'ları seçer
  3. plan_mission  — Formasyon / görev geometrisini ve çarpışmasız irtifaları hesaplar
  4. compile_tsg   — Planı TSG v2 biçimsel gramer cümlelerine derler + bit paketler
  5. verify_safety — İrtifa (15–120 m), geofence (±250 m) ve 3D çarpışma (≥15 m) emniyet kapısından geçirir

Not: LLM çıktısı asla doğrudan otopilota/SITL'e gitmez; her komut TSG v2 ayrıştırıcısından ve
emniyet kapısından geçmek zorundadır.
"""
from __future__ import annotations

import json
import math
import os
import re
import time
from typing import Any, TypedDict

import httpx
from langgraph.graph import END, START, StateGraph

import tsg

# ------------------------------------------------------------------ LLM istemcisi (Nemotron NIM → Ollama → Yedek)
NEMOTRON_BASE_URL = os.getenv("NEMOTRON_BASE_URL", "https://integrate.api.nvidia.com/v1").rstrip("/")
NEMOTRON_MODEL = os.getenv("NEMOTRON_MODEL", "nvidia/llama-3.3-nemotron-super-49b-v1.5")
OLLAMA_URL = os.getenv("OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "qwen3:4b")

SYSTEM_INTENT_PROMPT = """Sen 5 İHA'lık bir sürüyü yöneten LangGraph görev çözümleme ajanısın.
Kullanıcının Türkçe emrini SADECE aşağıdaki geçerli JSON nesnesine çevir (başka hiçbir metin yazma):
{
  "kind": "formation" | "mission" | "repair_rtl" | "drone_crash" | "goto" | "rtl" | "hold" | "unsafe_collision" | "unsupported",
  "shape": "TRIANGLE" | "CIRCLE" | "LINE" | "VFORM" | "SQUARE" | null,
  "mission": "SAR" | "PATROL" | "DISPERSE" | null,
  "count": integer veya null (üçgen için varsayılan 3, kare için 4, daire/çizgi/V/görev modları için 5),
  "cx": integer (merkez X metre, -220..220, varsayılan 0; doğu=+75, batı=-75),
  "cy": integer (merkez Y metre, -220..220, varsayılan 0; kuzey=+75, güney=-75),
  "radius": integer (yarıçap metre, varsayılan 65),
  "alt": integer veya null (kullanıcı açıkça irtifa verdiyse AYNEN o sayıyı yaz, örn 500 ise 500 yaz ki emniyet kapısı yakalasın; vermediyse 35),
  "target_drone": integer 1..5 veya null (belirli bir İHA anıldıysa),
  "keep_formation": boolean ("bozulmasın", "devam etsin", "yerine başkası geçsin" varsa true),
  "summary_tr": "Kullanıcının ne istediğini anlatan 1 kısa Türkçe cümle"
}
Kurallar:
- ÇOK ÖNEMLİ: Sistemde SADECE şu 5 formasyon (TRIANGLE, CIRCLE, LINE, VFORM, SQUARE), şu 3 görev modu (SAR, PATROL, DISPERSE) ve şu manevralar (goto, hold, rtl, repair_rtl) vardır.
- Kullanıcı bu listede OLMAYAN bir şekil, mod veya eylem isterse (örn. "yıldız çiz", "kalp yap", "altıgen oluştur", "spiral çiz", "takla at", "A harfi yaz", "dans et", anlamsız veya sistemde olmayan bir özellik) ASLA başka bir şekle benzetme ve uydurma! Kesinlikle kind="unsupported", shape=null, mission=null döndür ve summary_tr içinde bu özelliğin sistemde tanımlı olmadığını kısa Türkçe cümleyle belirt.
- "arama kurtarma", "kazazede ara", "bölgeyi tara", "afet taraması", "enkaz tara" gibi emirlerde kind="mission", mission="SAR", count=5 dön.
- "çevre devriyesi", "devriye modu", "alanı koru", "yörüngede dön", "çevre güvenliği" gibi emirlerde kind="mission", mission="PATROL", count=5 dön.
- "keşif için dağılın", "acil dağılım", "sektörlere yayılın", "keşif modu" gibi emirlerde kind="mission", mission="DISPERSE", count=5 dön.
- "aynı noktaya gitsinler / çarpışsınlar / üst üste insinler" gibi bir emirde kind="unsafe_collision" dön.
- "İHA-2 üsse dönsün ama üçgen bozulmasın" gibi emirlerde kind="repair_rtl", target_drone=2, keep_formation=true dön.
- "İHA-2 düştü", "İHA-3 arızalandı", "U1 bağlantısı koptu", "bir dron düşerse diğerleri ne yapar" gibi İHA düşmesi / arızası / kaybı durumlarında kind="drone_crash", target_drone=<belirtildiyse 1..5 yoksa null>, keep_formation=true dön.
- Sadece geçerli JSON döndür."""


def _extract_json(raw: str) -> dict[str, Any] | None:
    raw = raw.strip()
    # Nemotron/Qwen think bloklarını temizle
    raw = re.sub(r"<think>.*?</think>", "", raw, flags=re.S).strip()
    m = re.search(r"\{.*\}", raw, flags=re.S)
    if not m:
        return None
    try:
        return json.loads(m.group(0))
    except Exception:
        return None


def _call_nemotron_or_ollama(prompt: str, context: str) -> tuple[dict[str, Any] | None, str, float]:
    """Önce NVIDIA Nemotron NIM API, yoksa yerel Ollama (edge/afet yedeği), yoksa None."""
    if os.getenv("LLM_OFF", "0") == "1":
        return None, "deterministik", 0.0

    api_key = os.getenv("NVIDIA_API_KEY", "").strip()
    t0 = time.perf_counter()

    # 1. Bulut: NVIDIA Nemotron NIM (OpenAI uyumlu)
    if api_key:
        try:
            r = httpx.post(
                f"{NEMOTRON_BASE_URL}/chat/completions",
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                json={
                    "model": NEMOTRON_MODEL,
                    "temperature": 0.1,
                    "max_tokens": 1024,
                    "chat_template_kwargs": {"enable_thinking": False},
                    "messages": [
                        {"role": "system", "content": SYSTEM_INTENT_PROMPT},
                        {"role": "user", "content": f"Sürü durumu: {context}\nKullanıcı emri: {prompt}"},
                    ],
                },
                timeout=15.0,
            )
            r.raise_for_status()
            msg_obj = r.json()["choices"][0]["message"]
            content = msg_obj.get("content") or msg_obj.get("reasoning_content") or ""
            parsed = _extract_json(content)
            if parsed and "kind" in parsed:
                return parsed, f"nemotron ({NEMOTRON_MODEL.split('/')[-1]})", round(time.perf_counter() - t0, 2)
        except Exception:
            pass

    # 2. Yerel / Kenar (Edge): Ollama (internetsiz afet yedeği)
    try:
        r = httpx.post(
            f"{OLLAMA_URL}/api/chat",
            json={
                "model": OLLAMA_MODEL,
                "stream": False,
                "think": False,
                "format": "json",
                "options": {"temperature": 0.1},
                "messages": [
                    {"role": "system", "content": SYSTEM_INTENT_PROMPT},
                    {"role": "user", "content": f"Sürü durumu: {context}\nKullanıcı emri: {prompt}"},
                ],
            },
            timeout=6.0,
        )
        if r.status_code == 200:
            content = r.json().get("message", {}).get("content", "")
            parsed = _extract_json(content)
            if parsed and "kind" in parsed:
                return parsed, f"ollama ({OLLAMA_MODEL})", round(time.perf_counter() - t0, 2)
    except Exception:
        pass

    return None, "deterministik", round(time.perf_counter() - t0, 2)


def llm_status() -> dict[str, Any]:
    has_key = bool(os.getenv("NVIDIA_API_KEY", "").strip())
    if os.getenv("LLM_OFF", "0") == "1":
        return {"provider": "deterministik", "model": "kural-tabanlı yedek", "nemotron_ready": False}
    if has_key:
        return {"provider": "nemotron", "model": NEMOTRON_MODEL, "nemotron_ready": True}
    return {"provider": "hibrit (yerel/yedek)", "model": f"{OLLAMA_MODEL} / yedek", "nemotron_ready": False}


# ------------------------------------------------------------------ Deterministik Türkçe niyet çözümleyici (sıfır gecikme yedeği)
def _fallback_intent(
    text: str,
    active_formation: dict[str, Any] | None,
    active_mission: dict[str, Any] | None = None,
) -> dict[str, Any]:
    t = text.lower().strip()
    m_drone = re.search(r"(?:iha|İha|u)[-\s]?([1-9])", text, re.I)
    target_drone = int(m_drone.group(1)) if m_drone else None
    m_alt = re.search(r"(\d+)\s*(?:m\b|metre)", t)
    alt = int(m_alt.group(1)) if m_alt else 35
    m_rad = re.search(r"(\d+)\s*(?:m\b|metre)?\s*(?:yarıçap|çap|geniş)", t)
    radius = int(m_rad.group(1)) if m_rad else 65

    cx, cy = 0, 0
    if "kuzeydoğu" in t or "kuzey doğu" in t:
        cx, cy = 65, 65
    elif "kuzeybatı" in t or "kuzey batı" in t:
        cx, cy = -65, 65
    elif "güneydoğu" in t or "güney doğu" in t:
        cx, cy = 65, -65
    elif "güneybatı" in t or "güney batı" in t:
        cx, cy = -65, -65
    else:
        if "kuzey" in t:
            cy = 75
        if "güney" in t:
            cy = -75
        if "doğu" in t:
            cx = 75
        if "batı" in t:
            cx = -75

    m_xy = re.search(r"x\s*=?\s*(-?\d+)\s*[, ]\s*y\s*=?\s*(-?\d+)", t)
    if m_xy:
        cx, cy = int(m_xy.group(1)), int(m_xy.group(2))

    # Çarpışma emniyet testi
    if any(w in t for w in ("aynı nokta", "çarpış", "üst üste", "hepsi sıfır")):
        return {
            "kind": "unsafe_collision",
            "shape": None,
            "count": 3,
            "cx": cx,
            "cy": cy,
            "radius": 0,
            "alt": alt,
            "target_drone": target_drone,
            "keep_formation": False,
            "summary_tr": "İHA'ların aynı 3D noktaya yönlendirilmesi istendi (emniyet testi).",
        }

    # İHA düşmesi / kritik arıza / bağlantı kopması telafi senaryosu
    _crash_keys = (
        "düştü", "dustu", "düşsün", "dussun", "düşerse", "duserse", "düşme",
        "arıza", "ariza", "koptu", "çakıldı", "cakildi", "devre dışı", "devre disi",
        "vuruldu", "kaybedildi", "düşür", "dusur",
    )
    if any(w in t for w in _crash_keys):
        who = f"İHA-{target_drone}" if target_drone else "Aktif bir İHA"
        return {
            "kind": "drone_crash",
            "shape": (active_formation or {}).get("shape"),
            "mission": (active_mission or {}).get("type"),
            "count": 5,
            "cx": (active_formation or active_mission or {}).get("cx", 0),
            "cy": (active_formation or active_mission or {}).get("cy", 0),
            "radius": (active_formation or active_mission or {}).get("radius", 65),
            "alt": alt,
            "target_drone": target_drone,
            "keep_formation": True,
            "summary_tr": f"{who} devre dışı kaldı (DÜŞTÜ) — kalan sağlam İHA'lar görevi otonom devralacak.",
        }

    # RTL + formasyon koruma / onarma
    wants_rtl = any(w in t for w in ("üsse dön", "eve dön", "rtl", "geri dön", "iniş", "bataryası kritik"))
    keep = any(w in t for w in ("bozulmasın", "koru", "yerine", "devam etsin", "onar", "tamamla"))
    if wants_rtl and (keep or (target_drone and active_formation and target_drone in active_formation.get("members", []))):
        return {
            "kind": "repair_rtl",
            "shape": (active_formation or {}).get("shape") or "TRIANGLE",
            "count": len((active_formation or {}).get("members", [])) or 3,
            "cx": (active_formation or {}).get("cx", 0),
            "cy": (active_formation or {}).get("cy", 0),
            "radius": (active_formation or {}).get("radius", 65),
            "alt": alt,
            "target_drone": target_drone or 2,
            "keep_formation": True,
            "summary_tr": f"İHA-{target_drone or 2} üsse dönecek, mevcut formasyon boştaki İHA ile otomatik onarılacak.",
        }
    if wants_rtl:
        return {
            "kind": "rtl",
            "shape": None,
            "count": 1 if target_drone else 5,
            "cx": 0,
            "cy": 0,
            "radius": 0,
            "alt": alt,
            "target_drone": target_drone,
            "keep_formation": False,
            "summary_tr": f"İHA-{target_drone} üsse dönecek." if target_drone else "Tüm sürü üsse dönecek (RTL).",
        }

    if any(w in t for w in ("dur", "bekle", "hold", "asılı")):
        return {
            "kind": "hold",
            "shape": None,
            "mission": None,
            "count": 1 if target_drone else 5,
            "cx": 0,
            "cy": 0,
            "radius": 0,
            "alt": alt,
            "target_drone": target_drone,
            "keep_formation": False,
            "summary_tr": "Sürü mevcut konumunda havada bekleyecek (HOLD).",
        }

    # Dinamik görev modları: Arama-Kurtarma (SAR), Çevre Devriyesi (PATROL), Keşif Yayılımı (DISPERSE)
    if any(w in t for w in ("arama", "kurtarma", "kazazede", "enkaz", "tara", "sar ", "afet mod")):
        return {
            "kind": "mission",
            "shape": None,
            "mission": "SAR",
            "count": 5,
            "cx": cx,
            "cy": cy,
            "radius": max(70, min(120, radius if m_rad else 100)),
            "alt": alt,
            "target_drone": None,
            "keep_formation": False,
            "summary_tr": f"({cx} m, {cy} m) merkezli afet sektöründe 5 İHA ile paralel Arama-Kurtarma (SAR) taraması başlatılacak.",
        }

    if any(w in t for w in ("devriye", "çevre", "cevre", "yörünge", "yorunge", "koru", "kalkan", "nöbet", "patrol")):
        return {
            "kind": "mission",
            "shape": None,
            "mission": "PATROL",
            "count": 5,
            "cx": cx,
            "cy": cy,
            "radius": max(55, min(120, radius if m_rad else 85)),
            "alt": alt,
            "target_drone": None,
            "keep_formation": False,
            "summary_tr": f"({cx} m, {cy} m) çevresinde 5 İHA ile sürekli dairesel Çevre Devriyesi başlatılacak.",
        }

    if any(w in t for w in ("keşif", "kesif", "dağıl", "dagil", "yayıl", "yayil", "sektör", "disperse")):
        return {
            "kind": "mission",
            "shape": None,
            "mission": "DISPERSE",
            "count": 5,
            "cx": cx,
            "cy": cy,
            "radius": max(70, min(125, radius if m_rad else 105)),
            "alt": alt,
            "target_drone": None,
            "keep_formation": False,
            "summary_tr": "5 İHA merkez ve 4 dış keşif sektörüne yayılarak geniş alan gözlemi başlatacak.",
        }

    # Formasyonlar
    shape_map = [
        ("TRIANGLE", ("üçgen", "ucgen", "triangle"), 3),
        ("CIRCLE", ("daire", "çember", "cember", "halka", "circle"), 5),
        ("LINE", ("çizgi", "cizgi", "hat", "sıra", "sira", "line"), 5),
        ("VFORM", ("v form", "v diz", "v şekl", "v sekl", "vform", "kama"), 5),
        ("SQUARE", ("kare", "dörtgen", "square"), 4),
    ]
    for shape, keys, default_n in shape_map:
        if any(k in t for k in keys):
            m_n = re.search(r"([2-5])\s*(?:'li|'lü|li|lü|tane|iha|dron)", t)
            cnt = int(m_n.group(1)) if m_n else default_n
            return {
                "kind": "formation",
                "shape": shape,
                "count": max(2, min(5, cnt)),
                "cx": cx,
                "cy": cy,
                "radius": radius,
                "alt": alt,
                "target_drone": None,
                "keep_formation": False,
                "summary_tr": f"({cx} m, {cy} m) merkezinde {cnt} İHA ile {shape} formasyonu kurulacak.",
            }

    # Tekil GOTO veya yüksek irtifa emri (örn. "İHA-1 500 metreye çıksın")
    if target_drone or m_alt or m_xy or cx != 0 or cy != 0:
        return {
            "kind": "goto",
            "shape": None,
            "count": 1,
            "cx": cx,
            "cy": cy,
            "radius": 0,
            "alt": alt,
            "target_drone": target_drone or 1,
            "keep_formation": False,
            "summary_tr": f"İHA-{target_drone or 1}, ({cx} m, {cy} m) noktasına {alt} m irtifada yönlendirilecek.",
        }

    # Desteklenmeyen / tanınmayan komut: ASLA üçgen veya başka bir mod uydurma!
    return {
        "kind": "unsupported",
        "shape": None,
        "mission": None,
        "count": 0,
        "cx": 0,
        "cy": 0,
        "radius": 0,
        "alt": 35,
        "target_drone": None,
        "keep_formation": False,
        "summary_tr": f"“{text.strip()}” komutu bu sistemde tanımlı değil — sürüye komut gönderilmedi.",
    }


# ------------------------------------------------------------------ Geometri yardımcıları
def _formation_vertices(shape: str, count: int, cx: int, cy: int, radius: int) -> list[tuple[int, int]]:
    pts: list[tuple[int, int]] = []
    if shape == "TRIANGLE":
        n = max(2, min(5, count))
        for i in range(n):
            ang = math.radians(90.0 + i * (360.0 / n))
            pts.append((round(cx + radius * math.cos(ang)), round(cy + radius * math.sin(ang))))
    elif shape == "CIRCLE":
        n = max(2, min(5, count))
        for i in range(n):
            ang = math.radians(90.0 + i * (360.0 / n))
            pts.append((round(cx + radius * math.cos(ang)), round(cy + radius * math.sin(ang))))
    elif shape == "SQUARE":
        for i in range(4):
            ang = math.radians(45.0 + i * 90.0)
            pts.append((round(cx + radius * math.cos(ang)), round(cy + radius * math.sin(ang))))
        if count == 5:
            pts.append((cx, cy))
    elif shape == "LINE":
        step = max(35, int((radius * 2) / max(1, count - 1)))
        x0 = cx - step * (count - 1) / 2.0
        for i in range(count):
            pts.append((round(x0 + i * step), cy))
    elif shape == "VFORM":
        pts.append((cx, cy + int(radius * 0.6)))
        for k in range(1, count):
            side = -1 if k % 2 == 1 else 1
            rank = (k + 1) // 2
            pts.append((round(cx + side * rank * (radius * 0.55)), round(cy + radius * 0.6 - rank * (radius * 0.5))))
    else:
        pts.append((cx, cy))
    return pts[:count]


def _clamp_geo(v: float) -> int:
    return int(max(-215, min(215, round(v))))


def _mission_routes(mission: str, count: int, cx: int, cy: int, radius: int, base_alt: int) -> tuple[list[list[tuple[int, int, int]]], dict[str, Any]]:
    routes: list[list[tuple[int, int, int]]] = []
    if mission == "SAR":
        half = max(75, min(115, radius))
        lane_xs = [cx + round(-half + i * (2 * half / max(1, count - 1))) for i in range(count)]
        y_lo = _clamp_geo(cy - half * 0.78)
        y_hi = _clamp_geo(cy + half * 0.78)
        for i in range(count):
            alt = base_alt + i * 4 if base_alt <= 100 else base_alt
            lx = _clamp_geo(lane_xs[i])
            lx2 = _clamp_geo(lx + (16 if i % 2 == 0 else -16))
            if i % 2 == 0:
                wps = [(lx, y_lo, alt), (lx, y_hi, alt), (lx2, y_hi, alt), (lx2, y_lo, alt)]
            else:
                wps = [(lx, y_hi, alt), (lx, y_lo, alt), (lx2, y_lo, alt), (lx2, y_hi, alt)]
            routes.append(wps)
        return routes, {
            "type": "SAR",
            "label": "Arama-Kurtarma Taraması",
            "cx": cx,
            "cy": cy,
            "radius": half,
            "loop": True,
        }

    if mission == "PATROL":
        r = max(55, min(120, radius))
        n_ring = 10
        ring = [
            (_clamp_geo(cx + r * math.cos(math.radians(k * (360.0 / n_ring)))),
             _clamp_geo(cy + r * math.sin(math.radians(k * (360.0 / n_ring)))))
            for k in range(n_ring)
        ]
        for i in range(count):
            alt = base_alt + i * 4 if base_alt <= 100 else base_alt
            offset = (i * 2) % n_ring
            wps = [(ring[(offset + k) % n_ring][0], ring[(offset + k) % n_ring][1], alt) for k in range(n_ring)]
            routes.append(wps)
        return routes, {
            "type": "PATROL",
            "label": "Çevre Devriyesi",
            "cx": cx,
            "cy": cy,
            "radius": r,
            "loop": True,
        }

    r = max(75, min(125, radius))
    anchors = [
        (cx, cy),
        (_clamp_geo(cx - r), _clamp_geo(cy + r * 0.85)),
        (_clamp_geo(cx + r), _clamp_geo(cy + r * 0.85)),
        (_clamp_geo(cx - r), _clamp_geo(cy - r * 0.72)),
        (_clamp_geo(cx + r), _clamp_geo(cy - r * 0.72)),
    ]
    for i in range(count):
        alt = base_alt + i * 4 if base_alt <= 100 else base_alt
        ax, ay = anchors[i % len(anchors)]
        d = 22
        wps = [
            (_clamp_geo(ax), _clamp_geo(ay), alt),
            (_clamp_geo(ax + d), _clamp_geo(ay + d), alt),
            (_clamp_geo(ax - d), _clamp_geo(ay + d), alt),
            (_clamp_geo(ax - d), _clamp_geo(ay - d), alt),
        ]
        routes.append(wps)
    return routes, {
        "type": "DISPERSE",
        "label": "Keşif Yayılımı",
        "cx": cx,
        "cy": cy,
        "radius": r,
        "loop": True,
    }


def _assign_nearest(drone_ids: list[int], drones_by_id: dict[int, dict], vertices: list[tuple[int, int]]) -> list[tuple[int, tuple[int, int]]]:
    """Çapraz geçişi azaltmak için açgözlü en yakın köşe eşleştirmesi."""
    remaining_d = list(drone_ids)
    out: list[tuple[int, tuple[int, int]]] = []
    for vx, vy in vertices:
        best = min(remaining_d, key=lambda uid: math.hypot(drones_by_id[uid]["x"] - vx, drones_by_id[uid]["y"] - vy))
        remaining_d.remove(best)
        out.append((best, (vx, vy)))
    return out


# ------------------------------------------------------------------ LangGraph State & Nodes
class PlanState(TypedDict, total=False):
    user_text: str
    drones: list[dict[str, Any]]
    active_formation: dict[str, Any] | None
    active_mission: dict[str, Any] | None
    crashed_id: int | None
    intent: dict[str, Any]
    llm_source: str
    llm_latency_s: float
    selected_ids: list[int]
    standby_ids: list[int]
    assignments: list[dict[str, Any]]
    new_formation: dict[str, Any] | None
    new_mission: dict[str, Any] | None
    raw_sentences: list[str]
    analyzed: list[dict[str, Any]]
    safety: dict[str, Any]
    approved: bool
    summary: str
    trace: list[dict[str, Any]]


ALLOWED_KINDS = {"formation", "mission", "repair_rtl", "drone_crash", "goto", "rtl", "hold", "unsafe_collision", "unsupported"}
ALLOWED_SHAPES = {"TRIANGLE", "CIRCLE", "LINE", "VFORM", "SQUARE"}
ALLOWED_MISSIONS = {"SAR", "PATROL", "DISPERSE"}
SUPPORTED_HINT_TR = (
    "Desteklenenler: üçgen, daire, kare, çizgi, V formasyonu; "
    "arama-kurtarma, çevre devriyesi, keşif yayılımı; arıza/düşme telafisi, nokta görevi, bekleme ve üsse dönüş."
)
_UNSUPPORTED_HINTS = (
    "yıldız", "yildiz", "star", "kalp", "heart", "altıgen", "altigen",
    "beşgen", "besgen", "sekizgen", "spiral", "sarmal", "takla", "flip",
    "harf", "yazı", "yazi", "logo", "elmas", "baklava", "piramit", "küp",
    "dans", "şarkı", "müzik",
)
_SUPPORTED_HINTS = (
    "üçgen", "ucgen", "triangle", "daire", "çember", "cember", "halka", "circle",
    "kare", "dörtgen", "square", "çizgi", "cizgi", "hat", "sıra", "line",
    "v form", "v diz", "v şekl", "vform", "kama",
    "arama", "kurtarma", "kazazede", "enkaz", "tara", "devriye", "çevre", "yörünge", "koru",
    "keşif", "dağıl", "yayıl", "üsse", "eve dön", "rtl", "bekle", "dur", "hold",
    "düştü", "dustu", "düşsün", "dussun", "düşerse", "duserse", "düşme",
    "arıza", "ariza", "koptu", "çakıldı", "cakildi", "devre dışı", "devre disi",
    "vuruldu", "kaybedildi", "düşür", "dusur",
)


def _sanitize_intent(user_text: str, intent: dict[str, Any]) -> dict[str, Any]:
    """LLM'in desteklenmeyen bir isteği başka şekle/moda uydurmasını engeller."""
    t = user_text.lower().strip()
    kind = intent.get("kind")

    # Kullanıcı açıkça desteklenmeyen bir şekil/hareket istediyse ve desteklenen anahtar kelime yoksa reddet
    if any(w in t for w in _UNSUPPORTED_HINTS) and not any(w in t for w in _SUPPORTED_HINTS):
        return {
            **intent,
            "kind": "unsupported",
            "shape": None,
            "mission": None,
            "summary_tr": f"“{user_text.strip()}” bu sistemde tanımlı bir formasyon veya mod değil.",
        }

    if kind not in ALLOWED_KINDS:
        return {
            **intent,
            "kind": "unsupported",
            "shape": None,
            "mission": None,
            "summary_tr": f"“{user_text.strip()}” desteklenen bir komut türü değil.",
        }
    if kind == "formation" and intent.get("shape") not in ALLOWED_SHAPES:
        return {
            **intent,
            "kind": "unsupported",
            "shape": None,
            "mission": None,
            "summary_tr": intent.get("summary_tr") or f"İstenen formasyon ({intent.get('shape')}) sistemde tanımlı değil.",
        }
    if kind == "mission" and intent.get("mission") not in ALLOWED_MISSIONS:
        return {
            **intent,
            "kind": "unsupported",
            "shape": None,
            "mission": None,
            "summary_tr": intent.get("summary_tr") or f"İstenen görev modu ({intent.get('mission')}) sistemde tanımlı değil.",
        }
    return intent


def _node_parse_intent(state: PlanState) -> PlanState:
    drones = state["drones"]
    af = state.get("active_formation")
    am = state.get("active_mission")
    ctx = json.dumps(
        {
            "drones": [{"id": d["id"], "x": round(d["x"]), "y": round(d["y"]), "z": round(d["z"]), "bat": round(d["battery"]), "state": d["state"]} for d in drones],
            "active_formation": af,
            "active_mission": am,
        },
        ensure_ascii=False,
    )
    llm_out, src, lat = _call_nemotron_or_ollama(state["user_text"], ctx)
    intent = llm_out if llm_out else _fallback_intent(state["user_text"], af, am)
    intent = _sanitize_intent(state["user_text"], intent)
    # Normalleştir
    intent.setdefault("cx", 0)
    intent.setdefault("cy", 0)
    intent.setdefault("radius", 65)
    if intent.get("alt") is None:
        intent["alt"] = 35
    is_unsupported = intent["kind"] == "unsupported"
    trace = list(state.get("trace", []))
    trace.append({
        "node": "parse_intent",
        "title": "1. Niyet Çözümleyici",
        "status": "rejected" if is_unsupported else "ok",
        "source": src,
        "latency_s": lat,
        "detail": intent.get("summary_tr") or f"Niyet: {intent['kind']} ({intent.get('shape') or '-'})",
        "data": intent,
    })
    return {"intent": intent, "llm_source": src, "llm_latency_s": lat, "trace": trace}


def _pick_crash_drone(
    intent: dict[str, Any],
    drones: list[dict[str, Any]],
    af: dict[str, Any] | None,
    am: dict[str, Any] | None,
) -> int | None:
    """Düşecek aktif İHA'yı seçer: kullanıcı belirttiyse o, yoksa aktif formasyon/görev üyesi."""
    by_id = {d["id"]: d for d in drones}
    airborne = [d["id"] for d in drones if d["state"] not in ("crashed", "landed")]
    not_crashed = [d["id"] for d in drones if d["state"] != "crashed"]
    pool = airborne or not_crashed
    if not pool:
        return None
    req = intent.get("target_drone")
    if req is not None:
        rid = int(req)
        if rid in by_id and by_id[rid]["state"] != "crashed":
            return rid
    if af and af.get("members"):
        active_members = [m for m in af["members"] if m in pool]
        if len(active_members) >= 2:
            return active_members[1]
        if active_members:
            return active_members[0]
    if 2 in pool:
        return 2
    return pool[0]


def _node_inspect_swarm(state: PlanState) -> PlanState:
    intent = state["intent"]
    drones = state["drones"]
    af = state.get("active_formation")
    am = state.get("active_mission")
    cx, cy = float(intent.get("cx") or 0), float(intent.get("cy") or 0)
    kind = intent["kind"]

    already_crashed = {d["id"] for d in drones if d["state"] == "crashed"}
    healthy = [d for d in drones if d["state"] not in ("landed", "crashed") and d["battery"] >= 20.0]
    healthy.sort(key=lambda d: (math.hypot(d["x"] - cx, d["y"] - cy) - d["battery"] * 0.5))

    selected: list[int] = []
    standby: list[int] = []
    crashed_id: int | None = None

    if kind == "drone_crash":
        crashed_id = _pick_crash_drone(intent, drones, af, am)
        if crashed_id is None:
            detail = "Sürüde düşürülecek aktif İHA kalmadı — sıfırlayarak yeniden başlatın."
        else:
            inactive = already_crashed | {crashed_id}
            rem_healthy = [d for d in drones if d["id"] not in inactive and d["state"] != "landed" and d["battery"] >= 20.0]
            if af:
                old_members = [m for m in (af.get("members") or []) if m not in already_crashed]
                surviving = [m for m in old_members if m != crashed_id]
                spares = [d for d in rem_healthy if d["id"] not in old_members]
                old_verts = af.get("vertices") or {}
                vac = old_verts.get(crashed_id) or old_verts.get(str(crashed_id))
                vx = float(vac["x"]) if vac else float(af.get("cx") or 0)
                vy = float(vac["y"]) if vac else float(af.get("cy") or 0)
                spares.sort(key=lambda d: (math.hypot(d["x"] - vx, d["y"] - vy) - d["battery"] * 0.5))
                if crashed_id in old_members and spares:
                    replacement = spares[0]["id"]
                    selected = surviving + [replacement]
                    standby = [d["id"] for d in rem_healthy if d["id"] not in selected]
                    detail = (
                        f"İHA-{crashed_id} DÜŞTÜ ({len(rem_healthy)}/5 İHA sağlam). "
                        f"Boştaki en yakın yedek İHA-{replacement} boşalan köşeyi devralmak üzere seçildi."
                    )
                elif crashed_id in old_members:
                    selected = [d["id"] for d in rem_healthy]
                    standby = []
                    detail = (
                        f"İHA-{crashed_id} DÜŞTÜ ({len(rem_healthy)}/5 İHA sağlam, yedek İHA kalmadı). "
                        f"Kalan {len(selected)} sağlam İHA formasyonu yeniden dengeleyecek."
                    )
                else:
                    selected = surviving
                    standby = [d["id"] for d in rem_healthy if d["id"] not in selected]
                    detail = f"Yedek İHA-{crashed_id} DÜŞTÜ ({len(rem_healthy)}/5 sağlam); aktif formasyon üyeleri korunuyor."
            elif am:
                selected = [d["id"] for d in rem_healthy]
                standby = []
                mlbl = am.get("label") or am.get("type") or "Görev"
                detail = (
                    f"İHA-{crashed_id} {mlbl} sırasında DÜŞTÜ! "
                    f"Sağlam kalan {len(selected)}/5 İHA ({', '.join(f'İHA-{i}' for i in selected)}) açık kalan koridoru kapatmak üzere seçildi."
                )
            else:
                selected = [d["id"] for d in rem_healthy]
                standby = []
                detail = (
                    f"İHA-{crashed_id} DÜŞTÜ! "
                    f"Sağlam kalan {len(selected)}/5 İHA ({', '.join(f'İHA-{i}' for i in selected)}) alanı sahipsiz bırakmamak için acil devriyeye ayrıldı."
                )
    elif kind == "formation":
        cnt = int(intent.get("count") or 3)
        selected = [d["id"] for d in healthy[:cnt]]
        standby = [d["id"] for d in drones if d["id"] not in selected and d["id"] not in already_crashed]
        detail = f"{len(healthy)}/5 İHA uygun. Mesafe + batarya puanıyla seçilen {len(selected)} İHA: {', '.join(f'İHA-{i}' for i in selected)}. Bekleyen: {', '.join(f'İHA-{i}' for i in standby) or 'yok'}."
    elif kind == "mission":
        cnt = int(intent.get("count") or len(healthy) or 5)
        selected = [d["id"] for d in healthy[:cnt]]
        standby = [d["id"] for d in drones if d["id"] not in selected and d["id"] not in already_crashed]
        mtype = intent.get("mission") or "SAR"
        detail = f"{mtype} görevi için {len(selected)}/5 sağlıklı İHA koridor/yörünge dağılımına ayrıldı."
    elif kind == "repair_rtl":
        leaving = int(intent.get("target_drone") or 2)
        members = [m for m in ((af or {}).get("members") or [1, 2, 3]) if m not in already_crashed]
        if leaving not in members and leaving not in already_crashed:
            members = [leaving] + [m for m in members if m != leaving][:2]
        spares = [d["id"] for d in healthy if d["id"] not in members and d["id"] != leaving]
        replacement = spares[0] if spares else None
        selected = [m for m in members if m != leaving] + ([replacement] if replacement else [])
        standby = [d["id"] for d in drones if d["id"] not in selected and d["id"] != leaving and d["id"] not in already_crashed]
        detail = (
            f"İHA-{leaving} üsse dönüyor; yerine en uygun boş İHA-{replacement} atandı. Yeni formasyon: {', '.join(f'İHA-{i}' for i in selected)}."
            if replacement
            else f"İHA-{leaving} üsse dönüyor; yedek boş İHA bulunamadı."
        )
    elif kind == "unsafe_collision":
        selected = [d["id"] for d in healthy[:3]]
        standby = [d["id"] for d in drones if d["id"] not in selected and d["id"] not in already_crashed]
        detail = f"3 İHA ({', '.join(f'İHA-{i}' for i in selected)}) test noktasına aday seçildi."
    elif intent.get("target_drone"):
        tid = int(intent["target_drone"])
        if tid in already_crashed:
            selected = []
            standby = [d["id"] for d in drones if d["id"] not in already_crashed]
            detail = f"İHA-{tid} arızalı (DÜŞTÜ) olduğu için komut atanamadı."
        else:
            selected = [tid]
            standby = [d["id"] for d in drones if d["id"] != tid and d["id"] not in already_crashed]
            detail = f"Hedef İHA-{tid} seçildi; diğer {len(standby)} İHA görevini koruyacak."
    else:
        selected = [d["id"] for d in drones if d["id"] not in already_crashed]
        standby = []
        detail = f"Sağlam {len(selected)}/5 İHA göreve dahil edildi."

    trace = list(state.get("trace", []))
    trace.append({
        "node": "inspect_swarm",
        "title": "2. Sürü Durum Analizi",
        "status": "ok",
        "detail": detail,
        "data": {"selected": selected, "standby": standby, "crashed_id": crashed_id},
    })
    return {"selected_ids": selected, "standby_ids": standby, "crashed_id": crashed_id, "trace": trace}


def _node_plan_mission(state: PlanState) -> PlanState:
    intent = state["intent"]
    drones_by_id = {d["id"]: d for d in state["drones"]}
    selected = state["selected_ids"]
    standby = state["standby_ids"]
    af = state.get("active_formation")
    kind = intent["kind"]
    cx, cy = int(intent.get("cx") or 0), int(intent.get("cy") or 0)
    radius = int(intent.get("radius") or 65)
    base_alt = int(intent.get("alt") or 35)

    assignments: list[dict[str, Any]] = []
    new_formation: dict[str, Any] | None = af
    new_mission: dict[str, Any] | None = None

    if kind == "mission":
        mtype = intent.get("mission") or "SAR"
        routes, mmeta = _mission_routes(mtype, len(selected), cx, cy, radius, base_alt)
        starts = [(r[0][0], r[0][1]) for r in routes]
        rem_d = list(selected)
        assigned_routes: list[tuple[int, list[tuple[int, int, int]]]] = []
        for idx, (sx, sy) in enumerate(starts):
            best = min(rem_d, key=lambda uid: math.hypot(drones_by_id[uid]["x"] - sx, drones_by_id[uid]["y"] - sy))
            rem_d.remove(best)
            assigned_routes.append((best, routes[idx]))

        for idx, (uid, wps) in enumerate(assigned_routes):
            wx, wy, walt = wps[0]
            assignments.append({
                "drone": uid,
                "action": "SCAN",
                "x": wx,
                "y": wy,
                "alt": walt,
                "waypoints": [[x, y, z] for x, y, z in wps],
                "loop": bool(mmeta.get("loop", True)),
                "role": f"{mmeta['label']} #{idx + 1}",
            })
        for uid in standby:
            assignments.append({"drone": uid, "action": "HOLD", "role": "Yedek"})
        new_formation = None
        new_mission = mmeta
        detail = f"{mmeta['label']} rotaları üretildi ({len(assigned_routes)} İHA, kademeli irtifa {base_alt}–{base_alt + (len(assigned_routes)-1)*4} m, sürekli tarama)."

    elif kind == "formation":
        shape = intent.get("shape") or "TRIANGLE"
        verts = _formation_vertices(shape, len(selected), cx, cy, radius)
        pairs = _assign_nearest(selected, drones_by_id, verts)
        for idx, (uid, (vx, vy)) in enumerate(pairs):
            alt = base_alt + idx * 4 if base_alt <= 100 else base_alt
            assignments.append({"drone": uid, "action": "GOTO", "x": vx, "y": vy, "alt": alt, "role": f"{shape} #{idx + 1}"})
        for uid in standby:
            assignments.append({"drone": uid, "action": "HOLD", "role": "Bekleme / Yedek"})
        new_formation = {
            "shape": shape,
            "cx": cx,
            "cy": cy,
            "radius": radius,
            "members": [uid for uid, _ in pairs],
            "vertices": {uid: {"x": vx, "y": vy, "alt": base_alt + idx * 4} for idx, (uid, (vx, vy)) in enumerate(pairs)},
        }
        detail = f"{shape} geometrisi hesaplandı ({len(pairs)} köşe, merkez ({cx},{cy}) m, r={radius} m, irtifa kademeli {base_alt}–{base_alt + (len(pairs)-1)*4} m)."

    elif kind == "repair_rtl":
        leaving = int(intent.get("target_drone") or 2)
        shape = (af or {}).get("shape") or "TRIANGLE"
        fcx = int((af or {}).get("cx") or 0)
        fcy = int((af or {}).get("cy") or 0)
        frad = int((af or {}).get("radius") or 65)
        old_verts = (af or {}).get("vertices") or {}

        assignments.append({"drone": leaving, "action": "RTL", "role": "Üsse Dönüş (RTL)"})
        # Eski köşeleri koru, boşalan köşeyi yedek İHA'ya ver
        if str(leaving) in old_verts or leaving in old_verts:
            vacated = old_verts.get(leaving) or old_verts.get(str(leaving))
            new_verts: dict[int, dict[str, int]] = {}
            for uid in selected:
                prev = old_verts.get(uid) or old_verts.get(str(uid))
                if prev:
                    new_verts[uid] = prev
                    assignments.append({"drone": uid, "action": "GOTO", "x": prev["x"], "y": prev["y"], "alt": prev["alt"], "role": f"{shape} (korundu)"})
                else:
                    new_verts[uid] = vacated
                    assignments.append({"drone": uid, "action": "GOTO", "x": vacated["x"], "y": vacated["y"], "alt": vacated["alt"], "role": f"{shape} (devraldı!)"})
            new_formation = {"shape": shape, "cx": fcx, "cy": fcy, "radius": frad, "members": selected, "vertices": new_verts}
        else:
            verts = _formation_vertices(shape, len(selected), fcx, fcy, frad)
            pairs = _assign_nearest(selected, drones_by_id, verts)
            for idx, (uid, (vx, vy)) in enumerate(pairs):
                assignments.append({"drone": uid, "action": "GOTO", "x": vx, "y": vy, "alt": base_alt + idx * 4, "role": f"{shape} #{idx + 1}"})
            new_formation = {
                "shape": shape, "cx": fcx, "cy": fcy, "radius": frad,
                "members": [uid for uid, _ in pairs],
                "vertices": {uid: {"x": vx, "y": vy, "alt": base_alt + idx * 4} for idx, (uid, (vx, vy)) in enumerate(pairs)},
            }
        detail = f"İHA-{leaving} → RTL; formasyondaki boş köşe yedek İHA'ya devredildi ({shape} bozulmadan korunuyor)."

    elif kind == "drone_crash":
        crashed_id = state.get("crashed_id")
        am = state.get("active_mission")
        if not selected:
            new_formation = None
            new_mission = None
            detail = f"İHA-{crashed_id} devre dışı; sürüde uçabilecek sağlam İHA kalmadı."
        elif af:
            shape = af.get("shape") or "TRIANGLE"
            fcx = int(af.get("cx") or 0)
            fcy = int(af.get("cy") or 0)
            frad = int(af.get("radius") or 65)
            old_verts = af.get("vertices") or {}
            old_members = list(af.get("members") or [])
            vacated = old_verts.get(crashed_id) or old_verts.get(str(crashed_id))
            has_spare_takeover = (
                crashed_id in old_members
                and vacated is not None
                and any(uid not in old_members for uid in selected)
            )
            if has_spare_takeover:
                new_verts: dict[int, dict[str, int]] = {}
                repl_id = None
                for uid in selected:
                    prev = old_verts.get(uid) or old_verts.get(str(uid))
                    if prev:
                        new_verts[uid] = prev
                        assignments.append({
                            "drone": uid, "action": "GOTO",
                            "x": prev["x"], "y": prev["y"], "alt": prev["alt"],
                            "pri": 2, "role": f"{shape} (korundu)",
                        })
                    else:
                        repl_id = uid
                        new_verts[uid] = vacated
                        assignments.append({
                            "drone": uid, "action": "GOTO",
                            "x": vacated["x"], "y": vacated["y"], "alt": vacated["alt"],
                            "pri": 3, "role": f"{shape} (İHA-{crashed_id} yerini devraldı!)",
                        })
                for uid in standby:
                    assignments.append({"drone": uid, "action": "HOLD", "role": "Yedek"})
                new_formation = {"shape": shape, "cx": fcx, "cy": fcy, "radius": frad, "members": selected, "vertices": new_verts}
                new_mission = None
                detail = (
                    f"İHA-{crashed_id} düştü ama {shape} bozulmadı: sağlam üyeler köşesini korudu, "
                    f"yedek İHA-{repl_id} boşalan ({vacated['x']},{vacated['y']}) köşesini acil öncelikle (pri=3) devraldı."
                )
            elif crashed_id not in old_members and old_verts:
                new_verts = {}
                for uid in selected:
                    prev = old_verts.get(uid) or old_verts.get(str(uid))
                    if prev:
                        new_verts[uid] = prev
                        assignments.append({
                            "drone": uid, "action": "GOTO",
                            "x": prev["x"], "y": prev["y"], "alt": prev["alt"],
                            "pri": 2, "role": f"{shape} (korundu)",
                        })
                for uid in standby:
                    assignments.append({"drone": uid, "action": "HOLD", "role": "Yedek"})
                new_formation = {"shape": shape, "cx": fcx, "cy": fcy, "radius": frad, "members": selected, "vertices": new_verts}
                new_mission = None
                detail = f"Yedek İHA-{crashed_id} devre dışı kaldı; aktif {shape} formasyonu kesintisiz korunuyor."
            else:
                n = len(selected)
                if n == 1:
                    uid = selected[0]
                    assignments.append({
                        "drone": uid, "action": "GOTO",
                        "x": fcx, "y": fcy, "alt": base_alt,
                        "pri": 3, "role": "Tekil Alan Nöbeti",
                    })
                    new_formation = None
                    new_mission = None
                    detail = f"İHA-{crashed_id} düştü; tek kalan İHA-{uid} merkez ({fcx},{fcy}) nöbetine alındı."
                else:
                    eff_shape = "LINE" if n == 2 else ("TRIANGLE" if (n == 3 and shape == "SQUARE") else shape)
                    verts = _formation_vertices(eff_shape, n, fcx, fcy, frad)
                    pairs = _assign_nearest(selected, drones_by_id, verts)
                    for idx, (uid, (vx, vy)) in enumerate(pairs):
                        alt = base_alt + idx * 4 if base_alt <= 100 else base_alt
                        assignments.append({
                            "drone": uid, "action": "GOTO",
                            "x": vx, "y": vy, "alt": alt,
                            "pri": 3, "role": f"{eff_shape} #{idx + 1} (Telafi)",
                        })
                    new_formation = {
                        "shape": eff_shape, "cx": fcx, "cy": fcy, "radius": frad,
                        "members": [uid for uid, _ in pairs],
                        "vertices": {uid: {"x": vx, "y": vy, "alt": base_alt + idx * 4} for idx, (uid, (vx, vy)) in enumerate(pairs)},
                    }
                    new_mission = None
                    detail = (
                        f"İHA-{crashed_id} düştü ve yedek kalmadı — kalan {n} sağlam İHA açık bırakmamak için "
                        f"{eff_shape} geometrisinde yeniden dengelendi (pri=3)."
                    )
        elif am:
            mtype = am.get("type") or "SAR"
            mcx = int(am.get("cx") or 0)
            mcy = int(am.get("cy") or 0)
            mrad = int(am.get("radius") or 95)
            routes, mmeta = _mission_routes(mtype, len(selected), mcx, mcy, mrad, base_alt)
            starts = [(r[0][0], r[0][1]) for r in routes]
            rem_d = list(selected)
            assigned_routes: list[tuple[int, list[tuple[int, int, int]]]] = []
            for idx, (sx, sy) in enumerate(starts):
                best = min(rem_d, key=lambda uid: math.hypot(drones_by_id[uid]["x"] - sx, drones_by_id[uid]["y"] - sy))
                rem_d.remove(best)
                assigned_routes.append((best, routes[idx]))
            for idx, (uid, wps) in enumerate(assigned_routes):
                wx, wy, walt = wps[0]
                assignments.append({
                    "drone": uid, "action": "SCAN",
                    "x": wx, "y": wy, "alt": walt,
                    "waypoints": [[x, y, z] for x, y, z in wps],
                    "loop": bool(mmeta.get("loop", True)),
                    "pri": 3, "role": f"{mmeta['label']} #{idx + 1} (Telafi)",
                })
            new_formation = None
            new_mission = mmeta
            detail = (
                f"İHA-{crashed_id} düştü — {mmeta['label']} alanı kalan {len(assigned_routes)} sağlam İHA'ya "
                f"yeniden bölündü; açık kalan koridoru komşu İHA'lar devraldı (%100 kapsama)."
            )
        else:
            routes, mmeta = _mission_routes("PATROL", len(selected), 0, 0, 80, base_alt)
            starts = [(r[0][0], r[0][1]) for r in routes]
            rem_d = list(selected)
            assigned_routes = []
            for idx, (sx, sy) in enumerate(starts):
                best = min(rem_d, key=lambda uid: math.hypot(drones_by_id[uid]["x"] - sx, drones_by_id[uid]["y"] - sy))
                rem_d.remove(best)
                assigned_routes.append((best, routes[idx]))
            for idx, (uid, wps) in enumerate(assigned_routes):
                wx, wy, walt = wps[0]
                assignments.append({
                    "drone": uid, "action": "SCAN",
                    "x": wx, "y": wy, "alt": walt,
                    "waypoints": [[x, y, z] for x, y, z in wps],
                    "loop": True,
                    "pri": 3, "role": f"Acil Devriye #{idx + 1}",
                })
            new_formation = None
            new_mission = mmeta
            detail = (
                f"İHA-{crashed_id} düştü — kalan {len(assigned_routes)} sağlam İHA sektörü güvenceye almak için "
                f"otonom Çevre Devriyesi yörüngesine geçti (pri=3)."
            )

    elif kind == "unsafe_collision":
        for uid in selected:
            assignments.append({"drone": uid, "action": "GOTO", "x": cx, "y": cy, "alt": base_alt, "role": "Çarpışma testi"})
        new_formation = af
        detail = f"{len(selected)} İHA aynı ({cx}, {cy}, {base_alt} m) noktasına planlandı — emniyet kapısı kontrol edecek."

    elif kind == "goto":
        if not selected:
            detail = "Hedef İHA arızalı (DÜŞTÜ) olduğu için rota üretilmedi."
        else:
            uid = selected[0]
            cur = drones_by_id.get(uid, {"x": 0, "y": 0})
            tx = cx if (cx != 0 or cy != 0) else round(cur["x"])
            ty = cy if (cx != 0 or cy != 0) else round(cur["y"])
            assignments.append({"drone": uid, "action": "GOTO", "x": tx, "y": ty, "alt": base_alt, "role": "Nokta görevi"})
            detail = f"İHA-{uid} → ({tx} m, {ty} m, {base_alt} m) rotası planlandı."

    elif kind == "rtl":
        for uid in selected:
            assignments.append({"drone": uid, "action": "RTL", "role": "Üsse Dönüş"})
        if len(selected) == len(drones_by_id):
            new_formation = None
        detail = f"{len(selected)} İHA için üsse dönüş (RTL) planlandı."

    else:  # hold
        for uid in selected:
            assignments.append({"drone": uid, "action": "HOLD", "role": "Havada Bekle"})
        detail = f"{len(selected)} İHA mevcut konumda bekleme (HOLD) moduna alındı."

    trace = list(state.get("trace", []))
    trace.append({
        "node": "plan_mission",
        "title": "3. Görev & Formasyon Planlayıcı",
        "status": "ok",
        "detail": detail,
        "data": {"assignments": assignments},
    })
    return {"assignments": assignments, "new_formation": new_formation, "new_mission": new_mission, "trace": trace}


def _node_compile_tsg(state: PlanState) -> PlanState:
    raw_sentences: list[str] = []
    analyzed: list[dict[str, Any]] = []
    for a in state["assignments"]:
        uid = a["drone"]
        act = a["action"]
        pri = int(a.get("pri", 1))
        if act == "GOTO":
            s = f"Y>U{uid} GOTO @x{int(a['x'])},y{int(a['y'])} alt={int(a['alt'])} [pri={pri}]"
        elif act == "SCAN":
            s = f"Y>U{uid} SCAN @x{int(a['x'])},y{int(a['y'])} alt={int(a['alt'])} [pri={pri}]"
        elif act == "RTL":
            s = f"Y>U{uid} RTL [pri=2]"
        else:
            s = f"Y>U{uid} HOLD"
        raw_sentences.append(s)
        analyzed.append({**tsg.analyze(s, n_drones=len(state["drones"])), "role": a.get("role", "")})

    total_air = sum(x["frame_bytes"] for x in analyzed)
    total_json = sum(x["json_bytes"] for x in analyzed)
    trace = list(state.get("trace", []))
    trace.append({
        "node": "compile_tsg",
        "title": "4. TSG v2 Gramer Derleyici",
        "status": "ok",
        "detail": f"{len(analyzed)} TSG v2 cümlesi derlendi · toplam {total_air} bayt (JSON olsaydı {total_json} bayt).",
        "data": {"total_air": total_air, "total_json": total_json},
    })
    return {"raw_sentences": raw_sentences, "analyzed": analyzed, "trace": trace}


def _node_verify_safety(state: PlanState) -> PlanState:
    parsed = [tsg.parse(s) for s in state["raw_sentences"]]
    crashed_now = state.get("crashed_id")
    cur_pos = {
        d["id"]: (float(d["x"]), float(d["y"]), float(d["z"]))
        for d in state["drones"]
        if d["state"] not in ("landed", "crashed") and d["id"] != crashed_now
    }
    safety = tsg.check_plan(parsed, cur_pos, n_drones=len(state["drones"]))
    approved = bool(safety["ok"])
    trace = list(state.get("trace", []))
    trace.append({
        "node": "verify_safety",
        "title": "5. Emniyet Kapısı",
        "status": "ok" if approved else "rejected",
        "detail": "TÜM KONTROLLER GEÇTİ → SITL/MAVLink'e aktarılıyor." if approved else f"REDDEDİLDİ: {'; '.join(safety['errors'])}",
        "data": safety,
    })
    if not approved:
        summary = f"Emniyet kapısı planı durdurdu — SITL'e komut gönderilmedi: {safety['errors'][0]}"
    elif crashed_now is not None:
        if parsed:
            summary = f"İHA-{crashed_now} düştü — otonom telafi planı onaylandı ve {len(parsed)} acil TSG v2 komutu sürüye iletildi."
        else:
            summary = f"İHA-{crashed_now} düştü — sürüde aktif sağlam İHA kalmadı (Sıfırla ile yeniden başlatın)."
    else:
        summary = f"Plan onaylandı ve {len(parsed)} TSG v2 komutu sürüye iletildi."
    return {"safety": safety, "approved": approved, "summary": summary, "trace": trace}


def _node_reject_unsupported(state: PlanState) -> PlanState:
    intent = state["intent"]
    reason = intent.get("summary_tr") or f"“{state['user_text']}” bu sistemde desteklenmiyor."
    full_reason = f"{reason} {SUPPORTED_HINT_TR}"
    safety = {
        "ok": False,
        "errors": [reason],
        "checks": [
            {"name": "Yetenek & Gramer Kapsamı", "ok": False, "detail": reason},
        ],
    }
    trace = list(state.get("trace", []))
    trace.append({
        "node": "reject_unsupported",
        "title": "2. Yetenek Sınırı",
        "status": "rejected",
        "detail": full_reason,
        "data": {"supported_shapes": sorted(ALLOWED_SHAPES), "supported_missions": sorted(ALLOWED_MISSIONS)},
    })
    return {
        "selected_ids": [],
        "standby_ids": [d["id"] for d in state["drones"]],
        "assignments": [],
        "new_formation": state.get("active_formation"),
        "new_mission": None,
        "raw_sentences": [],
        "analyzed": [],
        "safety": safety,
        "approved": False,
        "summary": f"Desteklenmeyen komut — işlem yapılmadı: {reason}",
        "trace": trace,
    }


def _route_after_intent(state: PlanState) -> str:
    return "reject_unsupported" if state["intent"]["kind"] == "unsupported" else "inspect_swarm"


def _build_graph():
    g = StateGraph(PlanState)
    g.add_node("parse_intent", _node_parse_intent)
    g.add_node("reject_unsupported", _node_reject_unsupported)
    g.add_node("inspect_swarm", _node_inspect_swarm)
    g.add_node("plan_mission", _node_plan_mission)
    g.add_node("compile_tsg", _node_compile_tsg)
    g.add_node("verify_safety", _node_verify_safety)
    g.add_edge(START, "parse_intent")
    g.add_conditional_edges(
        "parse_intent",
        _route_after_intent,
        {"reject_unsupported": "reject_unsupported", "inspect_swarm": "inspect_swarm"},
    )
    g.add_edge("reject_unsupported", END)
    g.add_edge("inspect_swarm", "plan_mission")
    g.add_edge("plan_mission", "compile_tsg")
    g.add_edge("compile_tsg", "verify_safety")
    g.add_edge("verify_safety", END)
    return g.compile()


GRAPH = _build_graph()


_SEQ_SPLIT_RE = re.compile(
    r"(?:\s*[,;]\s*|\s+)(?:ve\s+)?(?:daha\s+sonra|sonrasında|ardından|akabinde|sonra)(?:\s+da)?\s+|\s*(?:;|->|→)\s*",
    re.I,
)
_LEADING_SEQ_RE = re.compile(r"^(?:(?:ilk\s+olarak|öncelikle|önce|ve|sonra)\s+)+", re.I)

_SHAPE_LABELS_TR = {
    "TRIANGLE": "Üçgen",
    "CIRCLE": "Daire",
    "SQUARE": "Kare",
    "LINE": "Çizgi",
    "VFORM": "V Formasyonu",
}
_MISSION_LABELS_TR = {
    "SAR": "Arama-Kurtarma",
    "PATROL": "Çevre Devriyesi",
    "DISPERSE": "Keşif Yayılımı",
}


def _split_sequence(user_text: str) -> list[str]:
    """'Önce X sonra Y ardından Z' gibi zincirli Türkçe komutları adımlara böler."""
    raw = user_text.strip()
    if not _SEQ_SPLIT_RE.search(raw):
        return [raw]
    parts: list[str] = []
    for chunk in _SEQ_SPLIT_RE.split(raw):
        c = _LEADING_SEQ_RE.sub("", chunk.strip().strip(",.")).strip()
        if c:
            parts.append(c)
    return parts[:5] if len(parts) >= 2 else [raw]


def _stage_label(sp: dict[str, Any]) -> str:
    it = sp.get("intent") or {}
    kind = it.get("kind")
    if kind == "formation":
        return _SHAPE_LABELS_TR.get(it.get("shape") or "", it.get("shape") or "Formasyon")
    if kind == "mission":
        return _MISSION_LABELS_TR.get(it.get("mission") or "", it.get("mission") or "Görev")
    if kind == "repair_rtl":
        return "Formasyon Onarımı"
    if kind == "drone_crash":
        return f"İHA-{sp.get('crashed_id') or 2} Düştü → Telafi"
    if kind == "rtl":
        return "Üsse Dönüş"
    if kind == "hold":
        return "Bekle"
    if kind == "goto":
        return f"İHA-{it.get('target_drone') or 1} Rota"
    return sp.get("user_text", "Adım")


def _simulate_end_drones(drones: list[dict[str, Any]], sp: dict[str, Any]) -> list[dict[str, Any]]:
    """Bir aşama bittiğinde İHA'ların ulaşacağı konumları bir sonraki aşama planı için öngörür."""
    by_id = {d["id"]: dict(d) for d in drones}
    cid = sp.get("crashed_id")
    if cid is not None and int(cid) in by_id:
        by_id[int(cid)]["state"] = "crashed"
        by_id[int(cid)]["z"] = 0.4
        by_id[int(cid)]["battery"] = 0.0
    for a in sp.get("assignments") or []:
        uid = int(a["drone"])
        if uid not in by_id or by_id[uid]["state"] == "crashed":
            continue
        act = a.get("action")
        if act in ("GOTO", "SCAN") and a.get("x") is not None and a.get("y") is not None:
            by_id[uid]["x"] = float(a["x"])
            by_id[uid]["y"] = float(a["y"])
            if a.get("alt") is not None:
                by_id[uid]["z"] = float(a["alt"])
            by_id[uid]["state"] = "hover"
        elif act == "RTL":
            by_id[uid]["state"] = "landed"
    return [by_id[d["id"]] for d in drones]


def _run_single_plan(
    user_text: str,
    drones: list[dict[str, Any]],
    active_formation: dict[str, Any] | None,
    active_mission: dict[str, Any] | None = None,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    out = GRAPH.invoke({
        "user_text": user_text,
        "drones": drones,
        "active_formation": active_formation,
        "active_mission": active_mission,
        "trace": [],
    })
    return {
        "user_text": user_text,
        "approved": out["approved"],
        "summary": out["summary"],
        "llm_source": out["llm_source"],
        "total_ms": round((time.perf_counter() - t0) * 1000.0, 1),
        "intent": out["intent"],
        "crashed_id": out.get("crashed_id"),
        "selected_ids": out["selected_ids"],
        "standby_ids": out["standby_ids"],
        "assignments": out["assignments"],
        "new_formation": out["new_formation"] if out["approved"] else active_formation,
        "new_mission": out.get("new_mission") if out["approved"] else active_mission,
        "sentences": out["analyzed"],
        "safety": out["safety"],
        "trace": out["trace"],
    }


def run_plan(
    user_text: str,
    drones: list[dict[str, Any]],
    active_formation: dict[str, Any] | None,
    active_mission: dict[str, Any] | None = None,
) -> dict[str, Any]:
    parts = _split_sequence(user_text)
    if len(parts) <= 1:
        return _run_single_plan(user_text, drones, active_formation, active_mission)

    t0 = time.perf_counter()
    sim_drones = [dict(d) for d in drones]
    sim_form = active_formation
    sim_mission = active_mission
    stages: list[dict[str, Any]] = []
    all_sentences: list[dict[str, Any]] = []
    sources: list[str] = []

    for idx, part in enumerate(parts, start=1):
        sp = _run_single_plan(part, sim_drones, sim_form, sim_mission)
        sources.append(sp["llm_source"])
        if not sp["approved"]:
            is_unsup = sp["intent"].get("kind") == "unsupported"
            err_msg = (sp["safety"].get("errors") or [sp["summary"]])[0]
            fail_node = "reject_unsupported" if is_unsup else "verify_safety"
            fail_title = "2. Yetenek Sınırı" if is_unsup else "5. Emniyet Kapısı"
            fail_detail = (
                f"Zincir Adım {idx}/{len(parts)} (“{part}”) desteklenmiyor — tüm zincir iptal edildi: {err_msg}"
                if is_unsup
                else f"Zincir Adım {idx}/{len(parts)} (“{part}”) REDDEDİLDİ — tüm zincir durduruldu: {err_msg}"
            )
            trace = [
                {
                    "node": "parse_intent",
                    "title": "1. Niyet Çözümleyici",
                    "status": "rejected" if is_unsup else "ok",
                    "source": sp["llm_source"],
                    "detail": f"{len(parts)} aşamalı görev zinciri çözümlendi; Adım {idx} (“{part}”) başarısız.",
                    "data": {"parts": parts, "failed_step": idx},
                },
                {
                    "node": fail_node,
                    "title": fail_title,
                    "status": "rejected",
                    "detail": fail_detail,
                    "data": sp["safety"],
                },
            ]
            return {
                "user_text": user_text,
                "approved": False,
                "summary": fail_detail,
                "llm_source": sp["llm_source"],
                "total_ms": round((time.perf_counter() - t0) * 1000.0, 1),
                "intent": {"kind": "unsupported" if is_unsup else "sequence", "steps": parts},
                "selected_ids": [],
                "standby_ids": [d["id"] for d in drones],
                "assignments": [],
                "new_formation": active_formation,
                "new_mission": None,
                "sentences": [],
                "safety": sp["safety"],
                "trace": trace,
            }

        lbl = _stage_label(sp)
        is_mission = sp["intent"].get("kind") == "mission"
        stages.append({
            "index": idx,
            "text": part,
            "label": lbl,
            "kind": sp["intent"].get("kind"),
            "hold_s": 12.0 if is_mission else 3.5,
            "plan": sp,
        })
        all_sentences.extend(sp["sentences"])
        sim_drones = _simulate_end_drones(sim_drones, sp)
        sim_form = sp["new_formation"]
        sim_mission = sp.get("new_mission")

    chain_labels = " → ".join(s["label"] for s in stages)
    total_air = sum(s["frame_bytes"] for s in all_sentences)
    total_json = sum(s["json_bytes"] for s in all_sentences)
    first_plan = stages[0]["plan"]
    main_src = next((s for s in sources if s != "deterministik"), sources[0])

    trace = [
        {
            "node": "parse_intent",
            "title": "1. Niyet Çözümleyici",
            "status": "ok",
            "source": main_src,
            "detail": f"{len(stages)} aşamalı görev zinciri planlandı: {chain_labels}.",
            "data": {"steps": [s["text"] for s in stages]},
        },
        {
            "node": "inspect_swarm",
            "title": "2. Sürü Durum Analizi",
            "status": "ok",
            "detail": f"Tüm {len(stages)} aşama için İHA konum/batarya uyumu ve geçiş sırası doğrulandı.",
            "data": {"selected": first_plan["selected_ids"], "standby": first_plan["standby_ids"]},
        },
        {
            "node": "plan_mission",
            "title": "3. Görev & Formasyon Planlayıcı",
            "status": "ok",
            "detail": f"Sıralı yürütme planı hazır: {chain_labels} (her aşama tamamlanınca sonraki otomatik başlar).",
            "data": {"stages": [{"index": s["index"], "label": s["label"]} for s in stages]},
        },
        {
            "node": "compile_tsg",
            "title": "4. TSG v2 Gramer Derleyici",
            "status": "ok",
            "detail": f"{len(stages)} aşama · {len(all_sentences)} TSG v2 cümlesi derlendi · toplam {total_air} bayt (JSON olsaydı {total_json} bayt).",
            "data": {"total_air": total_air, "total_json": total_json},
        },
        {
            "node": "verify_safety",
            "title": "5. Emniyet Kapısı",
            "status": "ok",
            "detail": f"{len(stages)}/{len(stages)} AŞAMA EMNİYETTEN GEÇTİ → Adım 1 ({stages[0]['label']}) SITL/MAVLink'e aktarılıyor.",
            "data": {"ok": True, "errors": [], "checks": first_plan["safety"]["checks"]},
        },
    ]

    return {
        "user_text": user_text,
        "approved": True,
        "summary": f"{len(stages)} aşamalı görev zinciri onaylandı: {chain_labels}.",
        "llm_source": main_src,
        "total_ms": round((time.perf_counter() - t0) * 1000.0, 1),
        "intent": {"kind": "sequence", "steps": [s["label"] for s in stages]},
        "selected_ids": first_plan["selected_ids"],
        "standby_ids": first_plan["standby_ids"],
        "assignments": first_plan["assignments"],
        "new_formation": first_plan["new_formation"],
        "new_mission": first_plan.get("new_mission"),
        "sentences": all_sentences,
        "safety": {"ok": True, "errors": [], "checks": first_plan["safety"]["checks"]},
        "trace": trace,
        "sequence": stages,
    }

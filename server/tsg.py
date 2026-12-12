"""TSG v2 — Taktik Sürü Grameri (formasyon & görev odaklı biçimsel dil).

Her telsiz / görev cümlesi:
  1. Biçimsel gramere göre ayrıştırılır (parse) → AST
  2. Tekil ve çoklu-İHA emniyet kapısından geçer (check_sentence, check_plan)
  3. Gramer-güdümlü bit paketleyici ile 5–10 bayta sıkıştırılır (encode_frame)
  4. Türkçe insan çevirisi ve JSON karşılaştırması üretilir (analyze)
"""
from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from typing import Any

GRAMMAR_EBNF = """// TSG v2 — Taktik Sürü Grameri (Formasyon & Görev)
sentence ::= header " " act (" " meta)?
header   ::= src ">" dst
src      ::= "Y" | "U" 1..16
dst      ::= "*" | "Y" | "U" 1..16
act      ::= "GOTO"    " @" coord (" alt=" int)?
           | "FORM"    " " shape " @" coord (" r=" int)? (" alt=" int)?
           | "HOLD"
           | "RTL"
           | "ACK"     (" @" label)?
           | "ARRIVED" (" @" coord)?
           | "LOWBAT"  (" bat=" int)?
           | "WEAKSIG" " @" coord (" snr=" int)?
           | "SCAN"    " @" coord (" alt=" int)?
           | "FOUND"   " @" coord
coord    ::= "x" int ",y" int
shape    ::= "TRIANGLE" | "LINE" | "CIRCLE" | "VFORM" | "SQUARE"
meta     ::= "[pri=" 0..3 (" ttl=" int)? "]"
"""

VERBS = ["GOTO", "FORM", "HOLD", "RTL", "ACK", "ARRIVED", "LOWBAT", "WEAKSIG", "SCAN", "FOUND"]
SHAPES = ["TRIANGLE", "LINE", "CIRCLE", "VFORM", "SQUARE"]
GCS_VERBS = {"GOTO", "FORM", "HOLD", "RTL", "SCAN"}

ALT_MIN, ALT_MAX = 15, 120
GEO_LIMIT = 250
MIN_SEP_XY = 15.0
MIN_SEP_Z = 5.0

_LINE_RE = re.compile(
    r"^(?P<src>Y|U\d{1,2})>(?P<dst>\*|Y|U\d{1,2})\s+(?P<body>.+?)(?:\s+\[pri=(?P<pri>\d)(?:\s+ttl=(?P<ttl>-?\d+))?\])?$"
)
_COORD_RE = re.compile(r"^@x(?P<x>-?\d+),y(?P<y>-?\d+)$")


@dataclass
class Sentence:
    src: str
    dst: str
    verb: str
    x: int | None = None
    y: int | None = None
    alt: int | None = None
    shape: str | None = None
    radius: int | None = None
    label: str | None = None
    bat: int | None = None
    snr: int | None = None
    pri: int | None = None
    ttl: int | None = None

    def to_text(self) -> str:
        parts = [f"{self.src}>{self.dst}", self.verb]
        if self.verb == "FORM" and self.shape:
            parts.append(self.shape)
        if self.x is not None and self.y is not None:
            parts.append(f"@x{self.x},y{self.y}")
        elif self.label:
            parts.append(f"@{self.label}")
        if self.radius is not None:
            parts.append(f"r={self.radius}")
        if self.alt is not None:
            parts.append(f"alt={self.alt}")
        if self.bat is not None:
            parts.append(f"bat={self.bat}")
        if self.snr is not None:
            parts.append(f"snr={self.snr}")
        if self.pri is not None:
            meta = f"[pri={self.pri}" + (f" ttl={self.ttl}]" if self.ttl is not None else "]")
            parts.append(meta)
        return " ".join(parts)

    def to_dict(self) -> dict[str, Any]:
        return {k: v for k, v in self.__dict__.items() if v is not None}


def _parse_party_id(p: str) -> int | None:
    if p.startswith("U"):
        n = int(p[1:])
        if n < 1 or n > 16:
            raise ValueError(f"İHA numarası 1–16 olmalı: {p}")
        return n
    return None


def parse(text: str) -> Sentence:
    raw = text.strip()
    m = _LINE_RE.match(raw)
    if not m:
        raise ValueError(f"Gramer hatası: geçersiz cümle biçimi '{raw}'")
    src, dst, body = m.group("src"), m.group("dst"), m.group("body").strip()
    _parse_party_id(src)
    _parse_party_id(dst)
    pri = int(m.group("pri")) if m.group("pri") is not None else None
    ttl = int(m.group("ttl")) if m.group("ttl") is not None else None

    toks = body.split()
    if not toks or toks[0] not in VERBS:
        raise ValueError(f"Gramer hatası: bilinmeyen fiil '{toks[0] if toks else ''}'")
    verb = toks[0]
    rest = toks[1:]
    s = Sentence(src=src, dst=dst, verb=verb, pri=pri, ttl=ttl)

    def parse_coord(tok: str) -> tuple[int, int]:
        cm = _COORD_RE.match(tok)
        if not cm:
            raise ValueError(f"Gramer hatası: '@x<int>,y<int>' bekleniyordu, gelen '{tok}'")
        return int(cm.group("x")), int(cm.group("y"))

    if verb == "GOTO":
        if not rest:
            raise ValueError("Gramer hatası: GOTO koordinat ister (@x..,y..)")
        s.x, s.y = parse_coord(rest[0])
        for tok in rest[1:]:
            if tok.startswith("alt="):
                s.alt = int(tok[4:])
            else:
                raise ValueError(f"Gramer hatası: GOTO için geçersiz argüman '{tok}'")
    elif verb == "FORM":
        if len(rest) < 2:
            raise ValueError("Gramer hatası: FORM şekil ve merkez koordinat ister (ör. FORM TRIANGLE @x0,y0)")
        if rest[0] not in SHAPES:
            raise ValueError(f"Gramer hatası: bilinmeyen formasyon '{rest[0]}' ({', '.join(SHAPES)})")
        s.shape = rest[0]
        s.x, s.y = parse_coord(rest[1])
        for tok in rest[2:]:
            if tok.startswith("r="):
                s.radius = int(tok[2:])
            elif tok.startswith("alt="):
                s.alt = int(tok[4:])
            else:
                raise ValueError(f"Gramer hatası: FORM için geçersiz argüman '{tok}'")
    elif verb in ("HOLD", "RTL"):
        if rest:
            raise ValueError(f"Gramer hatası: {verb} argüman almaz")
    elif verb == "ACK":
        if len(rest) > 1:
            raise ValueError("Gramer hatası: ACK en fazla bir etiket alır")
        if rest:
            if not rest[0].startswith("@") or not re.match(r"^@[A-Z0-9_-]{1,12}$", rest[0]):
                raise ValueError(f"Gramer hatası: geçersiz ACK etiketi '{rest[0]}'")
            s.label = rest[0][1:]
    elif verb == "ARRIVED":
        if len(rest) > 1:
            raise ValueError("Gramer hatası: ARRIVED en fazla bir koordinat alır")
        if rest:
            s.x, s.y = parse_coord(rest[0])
    elif verb == "LOWBAT":
        if len(rest) > 1:
            raise ValueError("Gramer hatası: LOWBAT yalnız bat=<0..100> alır")
        if rest:
            if not rest[0].startswith("bat="):
                raise ValueError(f"Gramer hatası: LOWBAT için 'bat=' bekleniyordu, gelen '{rest[0]}'")
            s.bat = int(rest[0][4:])
    elif verb == "WEAKSIG":
        if not rest:
            raise ValueError("Gramer hatası: WEAKSIG koordinat ister")
        s.x, s.y = parse_coord(rest[0])
        for tok in rest[1:]:
            if tok.startswith("snr="):
                s.snr = int(tok[4:])
            else:
                raise ValueError(f"Gramer hatası: WEAKSIG için geçersiz argüman '{tok}'")
    elif verb == "SCAN":
        if not rest:
            raise ValueError("Gramer hatası: SCAN başlangıç koordinatı ister (@x..,y..)")
        s.x, s.y = parse_coord(rest[0])
        for tok in rest[1:]:
            if tok.startswith("alt="):
                s.alt = int(tok[4:])
            else:
                raise ValueError(f"Gramer hatası: SCAN için geçersiz argüman '{tok}'")
    elif verb == "FOUND":
        if not rest:
            raise ValueError("Gramer hatası: FOUND hedef koordinatı ister (@x..,y..)")
        s.x, s.y = parse_coord(rest[0])
    return s


def check_sentence(s: Sentence, n_drones: int = 5) -> list[str]:
    """Tek bir cümlenin fiziksel/operasyonel emniyet kontrolü. Boş liste = GEÇTİ."""
    errs: list[str] = []
    if s.src == s.dst:
        errs.append("Gönderen ve alıcı aynı olamaz")
    for label, p in (("gönderen", s.src), ("alıcı", s.dst)):
        if p.startswith("U"):
            n = int(p[1:])
            if n < 1 or n > n_drones:
                errs.append(f"{p} yok (sürüde {n_drones} İHA var)")
    if s.src == "Y":
        if s.verb not in GCS_VERBS:
            errs.append(f"YKİ {s.verb} fiilini gönderemez (yalnız GOTO, FORM, HOLD, RTL, SCAN)")
        if s.verb in ("GOTO", "RTL", "SCAN") and not s.dst.startswith("U"):
            errs.append(f"{s.verb} tek bir İHA'ya verilmelidir (ör. Y>U1 {s.verb})")
    if s.alt is not None and not (ALT_MIN <= s.alt <= ALT_MAX):
        errs.append(f"İrtifa sınırı ihlali: {s.alt} m (emniyet aralığı {ALT_MIN}–{ALT_MAX} m)")
    if s.x is not None and s.y is not None:
        if abs(s.x) > GEO_LIMIT or abs(s.y) > GEO_LIMIT:
            errs.append(f"Geofence sınırı ihlali: ({s.x}, {s.y}) m (sınır ±{GEO_LIMIT} m)")
    if s.radius is not None and not (20 <= s.radius <= 150):
        errs.append(f"Formasyon yarıçapı {s.radius} m aralık dışında (20–150 m)")
    if s.bat is not None and not (0 <= s.bat <= 100):
        errs.append(f"Batarya değeri {s.bat} aralık dışında (0–100)")
    if s.snr is not None and not (-40 <= s.snr <= 40):
        errs.append(f"SNR değeri {s.snr} aralık dışında (-40..40 dB)")
    if s.pri is not None and not (0 <= s.pri <= 3):
        errs.append("Öncelik (pri) 0–3 arasında olmalı")
    if s.ttl is not None and not (0 <= s.ttl <= 1200):
        errs.append("TTL 0–1200 sn arasında olmalı")
    return errs


def check_plan(sentences: list[Sentence], current_pos: dict[int, tuple[float, float, float]], n_drones: int = 5) -> dict[str, Any]:
    """Çoklu-İHA planının emniyet kapısı: bireysel kontroller + çarpışma ayrımı."""
    errors: list[str] = []
    checks: list[dict[str, Any]] = []

    # 1. Tekil gramer & irtifa & geofence kontrolü
    alt_ok = True
    geo_ok = True
    id_ok = True
    for s in sentences:
        errs = check_sentence(s, n_drones=n_drones)
        for e in errs:
            errors.append(f"{s.to_text()} → {e}")
            if "İrtifa" in e:
                alt_ok = False
            if "Geofence" in e:
                geo_ok = False
            if "yok" in e or "tek bir İHA" in e:
                id_ok = False

    checks.append({"name": "İHA Kimlik & Yetki", "ok": id_ok, "detail": f"1..{n_drones} geçerli İHA, YKİ yetki kontrolü"})
    checks.append({"name": "İrtifa Sınırı", "ok": alt_ok, "detail": f"{ALT_MIN}–{ALT_MAX} m emniyet zarfı"})
    checks.append({"name": "Geofence Sınırı", "ok": geo_ok, "detail": f"±{GEO_LIMIT} m uçuş sahası"})

    # 2. Çarpışma ayrımı: hedef noktaların çiftler hâlinde 3D mesafe kontrolü
    planned = dict(current_pos)
    for s in sentences:
        if s.verb in ("GOTO", "SCAN") and s.dst.startswith("U") and s.x is not None and s.y is not None:
            uid = int(s.dst[1:])
            cur_z = planned.get(uid, (0.0, 0.0, 35.0))[2]
            planned[uid] = (float(s.x), float(s.y), float(s.alt if s.alt is not None else cur_z))
        elif s.verb == "RTL" and s.dst.startswith("U"):
            planned.pop(int(s.dst[1:]), None)

    sep_ok = True
    min_xy = float("inf")
    uids = sorted(planned.keys())
    for i in range(len(uids)):
        for j in range(i + 1, len(uids)):
            a, b = uids[i], uids[j]
            ax, ay, az = planned[a]
            bx, by, bz = planned[b]
            dxy = math.hypot(ax - bx, ay - by)
            dz = abs(az - bz)
            min_xy = min(min_xy, dxy)
            if dxy < MIN_SEP_XY and dz < MIN_SEP_Z:
                sep_ok = False
                errors.append(f"Çarpışma riski: U{a} ve U{b} arası {dxy:.1f} m yatay, {dz:.1f} m dikey (min {MIN_SEP_XY:.0f} m veya {MIN_SEP_Z:.0f} m irtifa farkı)")

    sep_detail = f"En yakın çift {min_xy:.0f} m (min {MIN_SEP_XY:.0f} m)" if min_xy < float("inf") else "Tekil/bekleme"
    checks.append({"name": "Çarpışma Ayrımı", "ok": sep_ok, "detail": sep_detail})
    return {"ok": len(errors) == 0, "errors": errors, "checks": checks}


def crc8(data: bytes) -> int:
    c = 0
    for b in data:
        c ^= b
        for _ in range(8):
            c = ((c << 1) ^ 0x07) & 0xFF if c & 0x80 else (c << 1) & 0xFF
    return c


def encode_frame(s: Sentence) -> dict[str, Any]:
    """Gramer-güdümlü bit paketleme + CRC-8 (1B) + RS t=1 (2B) çerçeve hesabı."""
    bits = 0
    nbits = 0
    fields: list[dict[str, Any]] = []

    def put(name: str, val: int, n: int, shown: str) -> None:
        nonlocal bits, nbits
        bits = (bits << n) | (val & ((1 << n) - 1))
        nbits += n
        fields.append({"f": name, "n": n, "v": shown})

    # gönderen
    if s.src == "Y":
        put("gönderen", 0, 1, "Y")
    else:
        put("gönderen", 1, 1, "U")
        put("gönderen.no", int(s.src[1:]) - 1, 4, s.src)

    # alıcı
    if s.dst == "*":
        put("alıcı", 0, 2, "*")
    elif s.dst == "Y":
        put("alıcı", 1, 2, "Y")
    else:
        put("alıcı", 2, 2, "U")
        put("alıcı.no", int(s.dst[1:]) - 1, 4, s.dst)

    # fiil (10 fiil → 4 bit)
    put("fiil", VERBS.index(s.verb), 4, s.verb)

    if s.verb == "FORM" and s.shape:
        put("şekil", SHAPES.index(s.shape), 3, s.shape)
    if s.x is not None and s.y is not None:
        qx = max(0, min(511, s.x + 256))
        qy = max(0, min(511, s.y + 256))
        put("x", qx, 9, f"{s.x} m")
        put("y", qy, 9, f"{s.y} m")
    if s.radius is not None:
        put("yarıçap", max(0, min(255, s.radius)), 8, f"{s.radius} m")
    if s.alt is not None:
        put("irtifa?", 1, 1, "var")
        put("irtifa", max(0, min(127, s.alt)), 7, f"{s.alt} m")
    elif s.verb in ("GOTO", "FORM", "SCAN"):
        put("irtifa?", 0, 1, "yok")
    if s.bat is not None:
        put("batarya", max(0, min(100, s.bat)), 7, f"%{s.bat}")
    if s.snr is not None:
        put("snr", max(0, min(127, s.snr + 64)), 7, f"{s.snr} dB")
    if s.pri is not None:
        put("öncelik", s.pri, 2, f"pri={s.pri}")

    pad = (8 - nbits % 8) % 8
    if pad:
        bits <<= pad
        nbits += pad
        fields.append({"f": "PAD", "n": pad, "v": "0" * pad})

    payload = bits.to_bytes(nbits // 8, "big")
    c = crc8(payload)
    # 2 bayt RS parite yer tutucusu (gerçek CRC-8 + deterministik parite gösterimi)
    p1 = (c ^ 0xA5) & 0xFF
    p2 = ((c << 1) ^ 0x3C) & 0xFF
    frame = payload + bytes([c, p1, p2])
    return {
        "payload_bits": nbits,
        "payload_bytes": len(payload),
        "frame_bytes": len(frame),
        "hex": " ".join(f"{b:02X}" for b in frame),
        "fields": fields,
    }


def turkish(s: Sentence) -> str:
    who = "YKİ" if s.src == "Y" else f"İHA-{s.src[1:]}"
    to = "" if s.dst == "*" else ("YKİ, " if s.dst == "Y" else f"İHA-{s.dst[1:]}, ")
    shape_tr = {"TRIANGLE": "üçgen", "LINE": "çizgi", "CIRCLE": "daire", "VFORM": "V", "SQUARE": "kare"}
    if s.verb == "GOTO":
        alt = f", {s.alt} m irtifada" if s.alt is not None else ""
        body = f"({s.x} m, {s.y} m) noktasına git{alt}."
    elif s.verb == "FORM":
        sh = shape_tr.get(s.shape or "", s.shape or "")
        rad = f" ({s.radius} m yarıçap)" if s.radius is not None else ""
        body = f"({s.x} m, {s.y} m) merkezli {sh} formasyonu kur{rad}."
    elif s.verb == "HOLD":
        body = "Mevcut konumda bekle (havada kal)."
    elif s.verb == "RTL":
        body = "Üsse dön (RTL)."
    elif s.verb == "ACK":
        lbl = f" ({s.label})" if s.label else ""
        body = f"Görevi aldım{lbl}, harekete geçiyorum."
    elif s.verb == "ARRIVED":
        pos = f" ({s.x} m, {s.y} m)" if s.x is not None else ""
        body = f"Hedef noktaya{pos} ulaştım, formasyondayım."
    elif s.verb == "LOWBAT":
        b = f" (%{s.bat})" if s.bat is not None else ""
        body = f"Bataryam kritik{b}, üsse dönüyorum."
    elif s.verb == "SCAN":
        alt = f", {s.alt} m irtifada" if s.alt is not None else ""
        body = f"({s.x} m, {s.y} m) sektöründe tarama başlat{alt}."
    elif s.verb == "FOUND":
        body = f"({s.x} m, {s.y} m) noktasında kazazede tespit ettim!"
    else:
        sn = f" (SNR {s.snr} dB)" if s.snr is not None else ""
        body = f"({s.x} m, {s.y} m) bölgesinde sinyal zayıfladı{sn}."
    return f"{who}: {to}{body}"


def to_json_equivalent(s: Sentence) -> str:
    return json.dumps(
        {"proto": "swarm/2", "sender": s.src, "recipient": s.dst, "action": s.to_dict()},
        ensure_ascii=False,
    )


def analyze(text: str, n_drones: int = 5) -> dict[str, Any]:
    s = parse(text)
    errs = check_sentence(s, n_drones=n_drones)
    enc = encode_frame(s)
    j = to_json_equivalent(s)
    saving = round(100.0 * (1.0 - enc["frame_bytes"] / max(1, len(j.encode("utf-8")))), 1)
    return {
        "ok": True,
        "text": s.to_text(),
        "tr": turkish(s),
        "ast": s.to_dict(),
        "safety_ok": len(errs) == 0,
        "safety_errors": errs,
        "json_bytes": len(j.encode("utf-8")),
        "saving_pct": saving,
        **enc,
    }

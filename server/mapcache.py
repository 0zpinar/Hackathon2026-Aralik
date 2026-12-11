"""İnternetsiz harita: OpenFreeMap stilini, karolarını, yazı tiplerini ve sprite'larını diske önbellekler.

Tarayıcı haritayı yalnızca bu sunucudan ister (/map/...). İlk istekte dosya internetten alınıp
data/mapcache/ altına yazılır; sonraki isteklerde (ve MAP_OFFLINE=1 iken her zaman) diskten verilir.
`python server/mapcache.py` Antakya görev alanını önceden indirir.
"""
from __future__ import annotations

import math
import os
import pathlib
import sys

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response

UPSTREAM = "https://tiles.openfreemap.org/"
CACHE = pathlib.Path(__file__).resolve().parent.parent / "data" / "mapcache"
OFFLINE = os.environ.get("MAP_OFFLINE") == "1"
TEXTUAL = (".json", "liberty", "dark", "planet")

router = APIRouter()


def _ctype(path: str) -> str:
    if path.endswith(".png"):
        return "image/png"
    if path.endswith(".pbf"):
        return "application/x-protobuf"
    return "application/json"


def _file(path: str) -> pathlib.Path:
    p = (CACHE / path).resolve()
    if CACHE.resolve() not in p.parents:
        raise HTTPException(400, "geçersiz yol")
    # "planet" ve "styles/liberty" uzantısız: dosya adı olarak .json ekle
    return p if p.suffix else p.with_suffix(".json")


def fetch(path: str) -> bytes | None:
    f = _file(path)
    if f.exists():
        return f.read_bytes()
    if OFFLINE:
        return None
    r = httpx.get(UPSTREAM + path, timeout=20, follow_redirects=True)
    if r.status_code == 204 or (r.status_code == 200 and not r.content):
        data = b""  # boş karo (ör. açık deniz) da önbelleğe girer
    elif r.status_code != 200:
        return None
    else:
        data = r.content
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_bytes(data)
    return data


def _rewrite(data: bytes, base: str) -> bytes:
    return data.replace(UPSTREAM.encode(), (base + "map/ofm/").encode())


STYLES = ("liberty", "dark")


@router.get("/map/style.json")
def style(request: Request, name: str = "dark"):
    if name not in STYLES:
        raise HTTPException(400, "bilinmeyen stil")
    data = fetch(f"styles/{name}")
    if data is None:
        raise HTTPException(503, "harita stili önbellekte yok (önce: python server/mapcache.py)")
    return Response(_rewrite(data, str(request.base_url)), media_type="application/json")


@router.get("/map/ofm/{path:path}")
def ofm(path: str, request: Request):
    data = fetch(path)
    if data is None:
        raise HTTPException(404, "önbellekte yok")
    if path.endswith(TEXTUAL) or path == "planet":
        data = _rewrite(data, str(request.base_url))
    if not data:
        return Response(status_code=204)
    return Response(data, media_type=_ctype(path), headers={"Cache-Control": "max-age=86400"})


# ---------------------------------------------------------------- önceden indirme
def _tile(lat: float, lon: float, z: int) -> tuple[int, int]:
    n = 2**z
    x = int((lon + 180) / 360 * n)
    y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    return x, y


def prewarm(lat: float = 36.1985, lon: float = 36.1525, km: float = 4.0) -> None:
    import json

    tj = json.loads(fetch("planet"))
    tmpl = tj["tiles"][0].replace(UPSTREAM, "")
    maxz = tj.get("maxzoom", 14)
    fonts = set()
    for name in STYLES:
        style = json.loads(fetch(f"styles/{name}"))
        sprite = style.get("sprite")
        for sp in ([sprite] if isinstance(sprite, str) else [x["url"] for x in sprite or []]):
            for sfx in ("", "@2x"):
                for ext in (".json", ".png"):
                    fetch(sp.replace(UPSTREAM, "") + sfx + ext)
        fonts |= {f for l in style["layers"] for f in [",".join(l.get("layout", {}).get("text-font", []))] if f}
    for f in fonts:
        for start in (0, 256, 512, 768, 7936, 8192):  # Latin, Latin-genişletilmiş (ç ğ ı ö ş ü İ), noktalama
            fetch(f"fonts/{f}/{start}-{start + 255}.pbf")
    dlat = km / 111.0
    dlon = km / (111.0 * math.cos(math.radians(lat)))
    n = 0
    for z in range(0, maxz + 1):
        x0, y0 = _tile(lat + dlat, lon - dlon, z)
        x1, y1 = _tile(lat - dlat, lon + dlon, z)
        for x in range(x0, x1 + 1):
            for y in range(y0, y1 + 1):
                fetch(tmpl.format(z=z, x=x, y=y))
                n += 1
    for z in range(0, 7):  # gölgeli kabartma katmanı (düşük zoom)
        x, y = _tile(lat, lon, z)
        fetch(f"natural_earth/ne2sr/{z}/{x}/{y}.png")
    size = sum(p.stat().st_size for p in CACHE.rglob("*") if p.is_file())
    print(f"{n} karo, {len(fonts)} yazı tipi; önbellek {size / 1e6:.1f} MB → {CACHE}")


if __name__ == "__main__":
    prewarm(km=float(sys.argv[1]) if len(sys.argv) > 1 else 4.0)

"""6 standart İHA haberleşme protokolünün TSG (Taktik Sürü Grameri) ile aynı kanal modelinde ölçümü ve özetleri."""
from __future__ import annotations

import json
import pathlib
import statistics as st
from typing import Any

import swarm_core

RESULTS_PATH = pathlib.Path(__file__).resolve().parent.parent / "results" / "protocols.json"
SAMPLE_SENTENCE = "U2>* HELP @C3 conf=62"
COND_SENTENCE = "U5>* IF bat>30 & dist<700 THEN BID @K7 [pri=1 ttl=60]"

PROTOCOLS_META: list[dict[str, Any]] = [
    {
        "id": "json",
        "name": "JSON",
        "subtitle": "Metin Tabanlı (REST / WebSocket)",
        "fec": "Yok (0 bayt düzeltme)",
        "adapt": "Yok — sabit anahtar-değer dizgesi",
        "safety": "Şema yok, serbest alanlar",
        "pros_cons": [
            "Her pakette alan adları (\"timestamp\", \"sentence\", \"verb\") tekrar taşınır.",
            "TSG'ye göre ~23× daha büyük çerçeve; dar bant kanal sırasını hızla doldurur.",
            "%30 üstü gürültüde hem bit hatası hem kuyruk TTL düşmesiyle paket kaybı fırlar.",
        ],
    },
    {
        "id": "mavlink",
        "name": "MAVLink v2",
        "subtitle": "Standart Otopilot Telemetri (#76/#253)",
        "fec": "Yok — yalnız CRC-16/MCRF4XX hata tespiti",
        "adapt": "Yok — sabit 10B başlık + 33–53B yapı",
        "safety": "Komut ID kontrolü; sürü niyet grameri yok",
        "pros_cons": [
            "Nokta-nokta telemetri için tasarlanmıştır; tekil komutlarda COMMAND_ACK el sıkışması ek yük getirir.",
            "Koşullu açık artırma dili olmadığı için STATUSTEXT (65 B) gerekir.",
            "Tek bit hatasında CRC-16 tüm paketi düşürür; bizde MAVLink yalnız İHA içi SITL/UART köprüsündedir.",
        ],
    },
    {
        "id": "protobuf",
        "name": "Protobuf (CBOR)",
        "subtitle": "İkili Şema / RFC 8949 Etiket-Değer",
        "fec": "Yok — yalnız CRC-16 çerçeve kontrolü",
        "adapt": "Yok — alan etiketleri her gürültüde sabit",
        "safety": "Tip şeması var, fiziksel emniyet kapısı yok",
        "pros_cons": [
            "JSON'dan ~3.5× küçüktür ama alan etiketleri ve zarf başlığı her pakette taşınır.",
            "TSG gramer-güdümlü olduğu için alan etiketi 0 bittir (TSG hala ~6× daha küçük).",
            "İleri hata düzeltme (Reed-Solomon) ve lehçe budaması olmadığı için yüksek karıştırmada çöker.",
        ],
    },
    {
        "id": "flatbuffers",
        "name": "FlatBuffers",
        "subtitle": "Sıfır-Kopya (vtable + Hizalı Tablo)",
        "fec": "Yok — yalnız CRC-16 çerçeve kontrolü",
        "adapt": "Yok — sabit vtable ve 4/8-bayt hizalama dolgusu",
        "safety": "Tablo şeması var, operasyonel kural denetimi yok",
        "pros_cons": [
            "RAM'de sıfır-kopya okuma için her mesaja 22 B vtable + ofset işaretçileri ve hizalama sıfırları ekler.",
            "Küçük taktik mesajlarda paket boyutunun %65'i yapısal işaretçi ve dolgu baytıdır (~11× TSG).",
            "Dar bant telsizde gereksiz havada kalma süresi (airtime) yüzünden gürültüye hızla yenilir.",
        ],
    },
    {
        "id": "ros2",
        "name": "ROS 2 (CDR/DDS)",
        "subtitle": "OMG DDS-RTPS v2.3 + CDR Kapsülleme",
        "fec": "Yok — RTPS alt mesaj bütünlük kontrolü",
        "adapt": "Yok — 56B RTPS + std_msgs/Header zorunlu yük",
        "safety": "IDL veri tipi; biçimsel emniyet otomatı yok",
        "pros_cons": [
            "Wi-Fi tabanlı akademik robot sürülerinde standarttır ancak yalnızca RTPS+CDR başlığı ~84 bayttır.",
            "Tek bir ROS 2 başlığı, bizim tüm TSG mesajımızdan (7 B) 12 kat büyüktür (~17× toplam boyut).",
            "Karıştırma altında dar bant kanalı saniyeler içinde tıkayıp yüksek TTL kaybı üretir.",
        ],
    },
    {
        "id": "msp",
        "name": "MSP",
        "subtitle": "MultiWii Serial Protocol v2 ($X<)",
        "fec": "Yok — yalnız 1 bayt CRC8-DVB-S2 hata tespiti",
        "adapt": "Yok — sabit ikili telemetri/komut yapısı",
        "safety": "Komut kodu dışında gramer/emniyet denetimi yok",
        "pros_cons": [
            "FPV/Betaflight İHA'larda kullanılan hafif seri protokoldür (~35 B); standartların en küçüğüdür.",
            "Sürü içi çok-atlamalı niyet/koşul grameri yoktur ve TSG'den hala ~5× daha büyüktür.",
            "FEC (Reed-Solomon) ve ACİL lehçe budaması olmadığı için %50–%85 gürültüde CRC hatalarıyla paket kaybeder.",
        ],
    },
]


def measure_all(seeds: int = 30) -> dict[str, Any]:
    sample = json.loads(swarm_core.analyze(SAMPLE_SENTENCE))
    cond = json.loads(swarm_core.analyze(COND_SENTENCE))
    tsg_dialects = {d["dialect"]: d for d in sample["dialects"]}
    sample_by_proto = {p["proto"]: p for p in sample["protocols"]}
    cond_by_proto = {p["proto"]: p for p in cond["protocols"]}

    jams = [0.0, 0.30, 0.50, 0.85]
    wires = ["grammar"] + [m["id"] for m in PROTOCOLS_META]
    bench: dict[str, dict[str, Any]] = {w: {} for w in wires}

    for jam in jams:
        jkey = f"{int(round(jam * 100))}"
        for w in wires:
            runs = [
                json.loads(
                    swarm_core.World(
                        seed=s, wire=w, jam=jam, auto_operator=True, emit_events=False
                    ).run_to_end(0.2)
                )
                for s in range(seeds)
            ]
            delivery = st.mean(r["delivery_rate"] for r in runs)
            bench[w][jkey] = {
                "delivery_pct": round(delivery * 100, 1),
                "loss_pct": round((1.0 - delivery) * 100, 1),
                "bytes_air": round(st.mean(r["bytes_air"] for r in runs)),
                "mean_latency": round(st.mean(r["mean_latency"] for r in runs), 2),
                "ttl_dropped": round(st.mean(r["ttl_dropped"] for r in runs), 1),
                "confirmed_true": round(st.mean(r["confirmed_true"] for r in runs), 2),
                "t_done": round(st.mean((r["t_done"] or 1500.0) for r in runs)),
            }

    ours_sample_bytes = tsg_dialects["tam"]["frame_bytes"]
    ours_acil_bytes = tsg_dialects["acil"]["frame_bytes"]

    items = []
    for meta in PROTOCOLS_META:
        pid = meta["id"]
        sp = sample_by_proto[pid]
        cp = cond_by_proto[pid]
        b_ratio = round(sp["bytes"] / max(1, ours_sample_bytes), 1)
        items.append(
            {
                **meta,
                "sample_bytes": sp["bytes"],
                "cond_bytes": cp["bytes"],
                "size_ratio_vs_ours": b_ratio,
                "sample_wire": sp["wire_msg"],
                "sample_hex": sp["hex"],
                "stats_by_noise": bench[pid],
            }
        )

    out = {
        "seeds": seeds,
        "sample_sentence": SAMPLE_SENTENCE,
        "ours": {
            "id": "grammar",
            "name": "Bizim SİHA (TSG)",
            "subtitle": "Biçimsel Taktik Sürü Grameri + Bit Paketleme + Reed-Solomon",
            "tam_bytes": ours_sample_bytes,
            "taktik_bytes": tsg_dialects["taktik"]["frame_bytes"],
            "acil_bytes": ours_acil_bytes,
            "fec": "Adaptif Reed-Solomon (2 / 4 / 6 B → 1..3 bayt onarım) + CRC-8",
            "adapt": "Histerezisli (±1.5 dB) TAM → TAKTİK → ACİL lehçe budaması",
            "safety": "Biçimsel PEG ayrıştırıcı + gönderici/alıcı çift emniyet kapısı",
            "stats_by_noise": bench["grammar"],
        },
        "protocols": items,
    }
    RESULTS_PATH.parent.mkdir(parents=True, exist_ok=True)
    RESULTS_PATH.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    return out


_CACHE: dict[str, Any] | None = None


def get_protocols_summary() -> dict[str, Any]:
    global _CACHE
    if _CACHE is not None:
        return _CACHE
    if RESULTS_PATH.exists():
        try:
            _CACHE = json.loads(RESULTS_PATH.read_text(encoding="utf-8"))
            return _CACHE
        except Exception:
            pass
    _CACHE = measure_all(seeds=30)
    return _CACHE


if __name__ == "__main__":
    data = measure_all(seeds=30)
    print(f"Ölçüm tamamlandı ({data['seeds']} senaryo × 4 gürültü seviyesi):")
    g = data["ours"]["stats_by_noise"]
    print(f"  TSG (Bizim): 7-10 B | kayıp %0→%{g['0']['loss_pct']}, %30→%{g['30']['loss_pct']}, %50→%{g['50']['loss_pct']}, %85→%{g['85']['loss_pct']}")
    for p in data["protocols"]:
        s = p["stats_by_noise"]
        print(
            f"  {p['name']:15s}: {p['sample_bytes']:3d} B ({p['size_ratio_vs_ours']}x) | "
            f"kayıp %0→%{s['0']['loss_pct']}, %30→%{s['30']['loss_pct']}, %50→%{s['50']['loss_pct']}, %85→%{s['85']['loss_pct']}"
        )

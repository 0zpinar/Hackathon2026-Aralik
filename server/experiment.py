"""Üç sürü politikasının karşılaştırması + Rust çekirdek ölçek kıyaslaması.

Deneyde YKİ operatörü simüle edilir: soruları sırayla, soru başına 15 sn'de cevaplar
ve "doğrulayın" der. LLM kullanılmaz (aynı kural ve aynı tohumlar → tekrarlanabilir).

Çalıştırma:  python server/experiment.py [tohum_sayısı]
"""
from __future__ import annotations

import json
import statistics as stats
import sys
from pathlib import Path

import swarm_core

POLICIES = {
    "never_ask": "Hiç sormayan sürü",
    "each_asks": "Her İHA ayrı soruyor",
    "ours": "Konuşan İHA (önce sürü çözer, tek soru)",
}
KEYS = ["confirmed_true", "confirmed_false", "questions", "t_done", "msgs", "bytes_air", "bytes_json"]


def run(seeds: int = 30) -> dict:
    rows = {}
    for p in POLICIES:
        ms = [json.loads(swarm_core.World(seed=s, policy=p, auto_operator=True, emit_events=False).run_to_end(0.2)) for s in range(seeds)]
        rows[p] = {
            k: {"mean": round(stats.mean((m[k] or 0) for m in ms), 2), "sd": round(stats.pstdev((m[k] or 0) for m in ms), 2)} for k in KEYS
        }
    bench = {n: round(swarm_core.bench(n, 50), 3) for n in (5, 100, 1000)}
    return {"seeds": seeds, "policies": POLICIES, "rows": rows, "bench_ms_per_step": bench}


def to_markdown(r: dict) -> str:
    h = "| Sürü | Doğrulanan kazazede (/6) | Yanlış alarm onayı | YKİ'ye soru | Görev süresi (sn) | Telsiz baytı (TSG çerçeve) | Aynı mesajlar JSON olsaydı |\n|---|---|---|---|---|---|---|\n"
    for p, name in r["policies"].items():
        x = r["rows"][p]
        f = lambda k: f"{x[k]['mean']} ± {x[k]['sd']}"
        h += f"| {name} | {f('confirmed_true')} | {f('confirmed_false')} | {f('questions')} | {f('t_done')} | {x["bytes_air"]["mean"]:.0f} | {x["bytes_json"]["mean"]:.0f} |\n"
    h += "\n**Rust çekirdek ölçek:** " + ", ".join(f"{n} İHA → {ms} ms/adım" for n, ms in r["bench_ms_per_step"].items())
    return h


if __name__ == "__main__":
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 30
    r = run(n)
    md = to_markdown(r)
    print(md)
    out = Path(__file__).parent.parent / "results"
    out.mkdir(exist_ok=True)
    (out / "experiment.json").write_text(json.dumps(r, indent=2, ensure_ascii=False))
    (out / "experiment.md").write_text(f"# Deney sonuçları ({n} tohum)\n\n{md}\n")

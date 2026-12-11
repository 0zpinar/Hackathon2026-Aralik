"""A/B deneyi: aynı senaryolar, karıştırma seviyeleri × telsiz dili (JSON / TSG)."""
import json, pathlib, statistics as st
import swarm_core

JAMS = [0.0, 0.5, 0.85]
KEYS = ["confirmed_true", "confirmed_false", "delivery_rate", "mean_latency", "ttl_dropped", "t_done", "bytes_air", "questions", "coverage"]


def run(seeds=30):
    rows = []
    for jam in JAMS:
        for wire in ["json", "grammar"]:
            rs = [json.loads(swarm_core.World(seed=s, wire=wire, jam=jam, auto_operator=True, emit_events=False).run_to_end(0.2)) for s in range(seeds)]
            row = {"jam": jam, "wire": wire, **{k: round(st.mean((r[k] or 0) for r in rs), 3) for k in KEYS}}
            row["hit_max_t"] = sum(1 for r in rs if (r["t_done"] or 0) >= 1499)
            rows.append(row)
    out = pathlib.Path(__file__).parent.parent / "results"
    out.mkdir(exist_ok=True)
    (out / "experiment_ab.json").write_text(json.dumps(rows, indent=1))
    md = ["| Karıştırma | Dil | Bulunan (/6) | Yanlış onay | Teslim | Gecikme (sn) | Düşen (TTL) | Telsiz baytı | Taranan | Süre (sn) | Zamanında bitmedi |", "|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in rows:
        md.append(f"| %{r['jam']*100:.0f} | {r['wire'].upper()} | {r['confirmed_true']:.2f} | {r['confirmed_false']:.2f} | %{r['delivery_rate']*100:.0f} | {r['mean_latency']:.2f} | {r['ttl_dropped']:.1f} | {r['bytes_air']:.0f} | %{r['coverage']*100:.0f} | {r['t_done']:.0f} | {r['hit_max_t']}/{seeds} |")
    (out / "experiment_ab.md").write_text("\n".join(md) + "\n")
    return "\n".join(md)


if __name__ == "__main__":
    print(run())

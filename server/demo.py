"""Sabit demo senaryosu: simülasyon saatine bağlı sahneler (karıştırma, bağlantı kopması) ve altyazılar."""
from __future__ import annotations

DEMO_SEED = 17  # find_seed(): gramer 6/6, 0 yanlış, 1 soru, 650 sn; JSON ikiz 4/6, bitiremiyor

# (sim saniyesi, eylemler, altyazı başlığı, altyazı metni)
TIMELINE: list[tuple[float, list[dict], str, str]] = [
    (0, [{"type": "jam", "level": 0.0}, {"type": "link", "up": True}],
     "Sahne 1 · Temiz kanal",
     "Sürü biçimsel gramerle (TSG) konuşuyor. Belirsiz tespitte İHA yardım çağırıyor, diğerleri teklif veriyor."),
    (110, [{"type": "jam", "level": 0.5}],
     "Sahne 2 · Karıştırma %50",
     "SNR düştü: sürü TAKTİK lehçeye geçti, cümleler budandı. JSON konuşan ikiz sürünün mesajları kanal sırasında ölüyor."),
    (180, [{"type": "jam", "level": 0.85}],
     "Sahne 3 · Karıştırma %85",
     "ACİL mikro-sözdizimi: yalnızca fiil + yer, en güçlü hata düzeltme. JSON ikiz artık hiç mesaj iletemiyor."),
    (250, [{"type": "link", "up": False}],
     "Sahne 4 · YKİ bağlantısı koptu",
     "Sürü kendi başına devam ediyor: yardımı kendi aralarında çözüyor, çözemediğini YKİ dönünce sormak üzere bekletiyor."),
    (320, [{"type": "link", "up": True}],
     "Sahne 5 · Bağlantı döndü",
     "Bekleyen tırmandırmalar YKİ'ye ulaşıyor; aracı LLM onları tek soruda birleştiriyor. Türkçe emir verebilirsiniz."),
    (420, [],
     "Sahne 6 · Sonuç",
     "Karıştırma sürüyor. A/B paneli: aynı senaryo, aynı kanal — JSON sürüsü takıldı, gramer sürüsü görevi bitiriyor."),
]


def due(t_prev: float, t_now: float):
    """(t_prev, t_now] aralığına düşen sahneler."""
    return [s for s in TIMELINE if t_prev < s[0] <= t_now or (s[0] == 0 and t_prev < 0)]


def find_seed(seeds=range(40)):
    import json

    import swarm_core

    rows = []
    for seed in seeds:
        res = {}
        for wire in ("grammar", "json"):
            w = swarm_core.World(seed=seed, wire=wire, auto_operator=True, emit_events=False)
            t_prev = -1.0
            while not w.done:
                t = json.loads(w.metrics())["t"]
                for _, acts, *_ in due(t_prev, t):
                    for a in acts:
                        w.apply(json.dumps(a))
                t_prev = t
                w.step(0.2, 5)
            res[wire] = json.loads(w.metrics())
        g, j = res["grammar"], res["json"]
        rows.append((seed, g["questions"], g["confirmed_true"], g["confirmed_false"], round(g["t_done"]), j["confirmed_true"], round(j["t_done"])))
    for r in rows:
        print(r)


if __name__ == "__main__":
    find_seed()

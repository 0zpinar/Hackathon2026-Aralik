# Deney sonuçları (100 tohum)

| Sürü | Doğrulanan kazazede (/6) | Yanlış alarm onayı | YKİ'ye soru | Görev süresi (sn) | Telsiz baytı (TSG çerçeve) | Aynı mesajlar JSON olsaydı |
|---|---|---|---|---|---|---|
| Hiç sormayan sürü | 4.8 ± 1.04 | 0.84 ± 0.86 | 0 ± 0.0 | 461.6 ± 0.0 | 933 | 26372 |
| Her İHA ayrı soruyor | 5.06 ± 0.99 | 0.82 ± 0.77 | 5.01 ± 1.53 | 546.06 ± 63.92 | 1065 | 29685 |
| Konuşan İHA (önce sürü çözer, tek soru) | 5.05 ± 0.8 | 0.83 ± 0.78 | 0.94 ± 0.94 | 536.52 ± 68.87 | 1161 | 31702 |

**Rust çekirdek ölçek:** 5 İHA → 0.0 ms/adım, 100 İHA → 0.01 ms/adım, 1000 İHA → 0.93 ms/adım

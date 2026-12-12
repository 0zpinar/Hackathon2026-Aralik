# Konuşan İHA 2.0 — SUPERINTELLIGENCE

Operatörün doğal Türkçe emrini **LangGraph + NVIDIA Nemotron API** çoklu-ajan hattıyla planlayıp, emniyet kontrollü biçimsel **TSG v2** sürü gramerine (**148 bayt JSON → 8 bayt TSG v2, %94,6 tasarruf**) çeviren ve **5× gerçek ArduPilot SITL** üzerinde uçan İHA sürüsünü canlı **3B dünyada** koordine eden prototip.

## Yetenekler
- **5 formasyon:** Üçgen (`TRIANGLE`), Daire (`CIRCLE`), Kare (`SQUARE`), Çizgi (`LINE`), V (`VFORM`) + canlı formasyon onarımı (*"İHA-2 üsse dönsün ama üçgen bozulmasın"*).
- **3 dinamik görev modu:** Arama-Kurtarma Taraması (`SAR` — 5 paralel koridor, 3B tarama konileri, `FOUND`/`ACK` kazazede tespiti ve doğrulaması), Çevre Devriyesi (`PATROL`), Keşif Yayılımı (`DISPERSE`).
- **Çift koruma (Emniyet + Anti-Halüsinasyon):** 15–120 m irtifa, ±250 m geofence, ≥15 m çarpışma ayrımı; sistemde olmayan isteklerde (ör. *"Yıldız çiz"*) uydurma yapmadan LangGraph koşullu red (`DESTEKLENMEYEN KOMUT`).
- **3 katmanlı dayanıklı AI:** NVIDIA Nemotron NIM API (bulut) → yerel Ollama (afet/kenar AI) → deterministik yedek (0 ms).

## Hızlı Başlatma

### 1. Dahili 3B Fizik Yedeğiyle
```bash
cp .env.example .env          # NVIDIA_API_KEY eklerseniz Nemotron API kullanılır
scripts/dev.sh                # http://127.0.0.1:8002 (3B Demo) · /sunum (Sunum)
```

### 2. Gerçek 5× ArduPilot SITL ile
```bash
# Terminal 1: 5× arducopter (TCP 5760–5800)
scripts/sitl.sh

# Terminal 2: Sunucu (SIM=sitl)
SIM=sitl scripts/dev.sh
```

## Test ve Derleme
```bash
(cd server && ../.venv/bin/python -m pytest -q)   # 7 birim testi
(cd web && npm run build)                         # TypeScript + Vite 8 derleme
```

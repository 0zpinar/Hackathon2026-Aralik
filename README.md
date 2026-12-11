# Konuşan İHA

Afet bölgesinde kazazede arayan İHA sürüsü. İHA'lar **LLM'in görev başında tasarladığı kısa bir ortak dille**
kendi aralarında konuşur, belirsiz tespitlerde birbirini **yardıma çağırır** (açık artırma), çözemediklerini
**aracı LLM** üzerinden YKİ'ye **tek birleşik soru** olarak iletir ve cevaba göre birlikte yeniden plan yapar.

```
İHA-2:  Y2>*·C10·70   → "C10'da olası kazazede (%70), kim müsait?"
İHA-1:  T1>2·C10·254  → "Ben gelebilirim, 254 m uzaktayım."
İHA-2:  K2>1·C10·0    → "Sen gel."
İHA-1:  D1>*·C10·66   → "C10 doğrulandı!"
```

## Çalıştırma

```bash
scripts/dev.sh          # kurar (venv, Rust modülü, qwen3:4b, web) ve http://127.0.0.1:8000 başlatır
```

Ön koşullar: Rust, uv, Node, Ollama. LLM yoksa (veya `LLM_OFF=1`) her adım şablonlu yedeğe düşer.

### Sayfalar

| Adres | İçerik |
|---|---|
| `/` | Ayrıntılı YKİ: harita, sohbet, dil röntgeni, kanal ve A/B, gramer, deney |
| `/sade` | Sade YKİ: yavaş demo (×2, her sahnede 8 sn bekleme), karar kartı |
| `/sunum` | Bölüm bölüm jüri sunumu |
| `/sunum-sade` | Kaydırdıkça değişen görsel anlatım (6 bölüm: giriş ve arı sürüsü, daha önce, gramer ve otomat, kazanç, demo, kapanış; 1–6 tuşları bölüme atlar) |

YKİ'ye açık bir soru varken simülasyon durur ve operatörün kararını bekler (`POST /api/hold {"decision": false}` ile kapatılır).
Harita önbelleği repoda yok: ilk kurulumda internet varken `.venv/bin/python server/mapcache.py` çalıştırın.

## Mimari

| Katman | Teknoloji | Görev |
|---|---|---|
| `core/` | Rust + PyO3 | Simülasyon, menzili sınırlı/kayıplı mesh telsiz (3 sekme röle), kod kitabıyla kodlama/çözme, yardım çağrısı + açık artırma, batarya devri, YKİ'ye tırmandırma |
| `server/mediator.py` | LangGraph + Ollama (Qwen3 4B) | Ortak dili tasarlar (Rust doğrular), tırmandırmaları toplar → kendi çözer ya da YKİ'ye sorar (`interrupt`) → cevabı plana çevirir; rapor yazar; doğal dil emrini komuta çevirir |
| `server/app.py` | FastAPI + WebSocket | 10 Hz döngü, YKİ uç noktaları |
| `web/` | React + MapLibre | Antakya haritası, 2D/3D, İHA üstünde konuşma baloncukları, soru kartları, sohbet, raporlar |

## Deney (100 senaryo, `python server/experiment.py 100`)

| Sürü | Bulunan kazazede (/6) | Yanlış onay | YKİ'ye soru | Süre (sn) |
|---|---|---|---|---|
| Hiç sormayan | 4.80 | 0.84 | 0 | 462 |
| Her İHA ayrı soruyor | 5.06 | 0.82 | 5.01 | 546 |
| **Konuşan İHA** | **5.05** | 0.83 | **0.94** | 537 |

Okuma: aynı başarı, ~5 kat az soru. Yanlış onayda fark yok. (TSG gramerine geçtikten sonra yeniden ölçüldü.)

Rust çekirdek: 1000 İHA'lık sürüde simülasyon adımı ≈ 0.9 ms.
Deneyde YKİ operatörü simüle edilir (soru başına 15 sn, hep "doğrulayın"); LLM kullanılmaz.

## Senaryo B: Taktik Sürü Grameri (TSG)

İHA'lar artık LLM'in tasarladığı bir kod kitabıyla değil, **biçimsel bir gramerle** konuşuyor.

- **Gramer:** [core/src/tsg.pest](core/src/tsg.pest) (PEG). Ayrıştırıcı + AST + emniyet denetimi: [core/src/tsg.rs](core/src/tsg.rs).
  Örnek: `U5>* IF bat>30 & dist<700 THEN BID @K7 [pri=1 ttl=60]`
- **Gramer güdümlü bit paketleme:** fiil 4 bit, İHA no 4 bit, hücre 8 bit; argüman anahtarı 0 bit (gramer her fiilin argümanını sabitliyor).
  `U2>* HELP @C3 conf=74` → 4 bayt yük, 7 bayt çerçeve. Aynı cümlenin JSON'u ~170 bayt.
- **Lehçeler (SNR'ye göre):** TAM (her şey, RS t=1) → TAKTİK (meta ve 2. koşul budanır, 4 bit değerler, RS t=2) → ACİL (yalnız fiil + yer, RS t=3). Koşullu davet ACİL'de `HANDOFF`a dönüşür.
- **Çerçeve:** yük + CRC-8 + Reed-Solomon. Lehçe başlıkta değil; alıcı her lehçenin ECC uzunluğunu dener, CRC tutanı kabul eder.
- **Kanal:** [core/src/channel.rs](core/src/channel.rs): karıştırma seviyesi J → SNR, BER, hız (2400 → ~100 bps), Gilbert-Elliott patlamalı kayıp. Ortak kanal sırası, TTL'i dolan mesaj düşer.
- **LLM güvenliği:** LLM dil tasarlamaz. YKİ'nin Türkçe emrini TSG cümlesine çevirir; cümle ayrıştırıcı + emniyet denetiminden geçmezse telsize çıkmaz (bir kez hata mesajıyla yeniden denenir, sonra kural tabanlı yedek).
- **Arayüz:** karıştırma kaydırıcısı, lehçe rozeti, mesaja tıklayınca **dil röntgeni** (AST, bit alanları, hex, JSON ↔ TSG bayt, "Emniyet: GEÇTİ"), gramer kutusu (cümle yaz → ayrıştır → gönder), canlı **A/B paneli** (aynı senaryoyu JSON konuşan ikiz sürü).

### A/B deneyi (30 senaryo, `python server/experiment_ab.py`)

| Karıştırma | Dil | Bulunan (/6) | Yanlış onay | Teslim | Gecikme (sn) | Düşen (TTL) | Telsiz baytı | Taranan | Süre (sn) | Zamanında bitmedi |
|---|---|---|---|---|---|---|---|---|---|---|
| %0 | JSON | 5.03 | 0.83 | %81 | 0.75 | 0.0 | 31972 | %100 | 541 | 0/30 |
| %0 | GRAMMAR | 5.13 | 0.87 | %83 | 0.21 | 0.0 | 1172 | %100 | 547 | 0/30 |
| %50 | JSON | 5.03 | 0.83 | %34 | 8.24 | 14.9 | 35025 | %100 | 663 | 0/30 |
| %50 | GRAMMAR | 5.00 | 0.73 | %84 | 0.22 | 0.0 | 1557 | %100 | 539 | 0/30 |
| %85 | JSON | 3.67 | 0.50 | %0 | 0.00 | 186.3 | 18968 | %100 | 1399 | 27/30 |
| %85 | GRAMMAR | 5.10 | 0.83 | %74 | 0.78 | 0.0 | 1878 | %100 | 537 | 0/30 |

Okuma: Karıştırma yokken iki dil aynı işi yapıyor, TSG ~27 kat az bayt kullanıyor. %50'de JSON sürüsünün mesajlarının üçte ikisi kanal sırasında ölüyor (sıra uzar, gecikme 8 sn). %85'te JSON sürüsü hiç mesaj iletemiyor: İHA'lar yalnızca kendi başlarına emin oldukları kazazedeleri bulabiliyor (3.7/6) ve 30 görevin 27'si süre dolana kadar bitmiyor. TSG sürüsü ACİL lehçeye geçip aynı başarıyı koruyor (5.1/6).

Sınırlar: kanal modeli analitik (gerçek telsiz ölçümü değil); JSON sürüsü FEC kullanmıyor (gerçek sistemlerde JSON da bir FEC'li bağlantı katmanının üstünden gidebilir, ama bayt sayısı yine ~20 kat fazla). MAVLink TUNNEL zarfı yazılmadı.

### Karar raporundan alınanlar

Histerezisli lehçe seçimi (±1.5 dB), alıcı tarafı emniyet kapısı, ACİL'de emniyetli irtifa (60 m), kayıpsız irtifa,
açık PAD alanı ve İHA içi köprü için MAVLink v2 TUNNEL çerçevesi eklendi. Daha güçlü Reed-Solomon (2/6/8) ölçüldü
ve reddedildi. Ayrıntı: [docs/karar-raporu-degerlendirmesi.md](docs/karar-raporu-degerlendirmesi.md).

## Demo paketi

- **İnternetsiz harita:** `python server/mapcache.py` Antakya alanını (~10 MB) `data/mapcache/` altına indirir. Sunucu haritayı yalnızca buradan verir; `MAP_OFFLINE=1` ile hiç internete çıkmaz.
- **Sabit senaryo:** arayüzde **▶ Demo senaryosu** (ya da `POST /api/demo`). Tohum 17, zaman çizelgesi [server/demo.py](server/demo.py): temiz kanal → %50 → %85 karıştırma → YKİ bağlantısı kopar → döner (tek soru) → sonuç. Her sahne haritada altyazıyla görünür.
- **Başlatma (etkinlikte, internetsiz):**

```bash
MAP_OFFLINE=1 .venv/bin/uvicorn app:app --app-dir server --port 8000
```

## SITL ile çalıştırma (ArduPilot)

`SIM=sitl` ortam değişkeniyle açıldığında bizim SİHA sürüsünün uçuşunu 5 ayrı ArduCopter SITL süreci yapar; kararları (TSG grameri, kanal, kurallar, YKİ soruları) yine Rust çekirdeği verir (`server/sitl.py`, ayrıntı: [docs/sitl-entegrasyonu.md](docs/sitl-entegrasyonu.md)). Standart protokol ikiz sürüsü ve deneyler iç simülasyonda kalır.

```bash
# 1. Sunumdan ~90 sn önce 5 ArduCopter SITL örneğini ayrı klasörlerde başlatın (GPS/EKF ısınması):
scripts/sitl.sh

# 2. Açık SITL örneklerine bağlanarak sunucuyu başlatın:
SIM=sitl SITL_ATTACH=1 MAP_OFFLINE=1 .venv/bin/uvicorn app:app --app-dir server --port 8000
```

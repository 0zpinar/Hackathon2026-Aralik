# "Karar Verilen Proje Fikri" (TactiGram-RF, revize v3) — değerlendirme

Rapor, Konuşan İHA'nın dil katmanına çok benzeyen bir tasarım öneriyor. Her kararı bizim koda göre
değerlendirdik: **uygulandı**, **ölçüldü ve reddedildi** veya **alınmadı**. Rakamlar `results/` deneylerinden.

## Uygulananlar

| Karar | Bizdeki karşılığı |
|---|---|
| ±1.5 dB histerezisli lehçe seçimi | `Dialect::for_snr_hyst`, `HYST_DB = 1.5`. Eşik çevresinde lehçe titremesini önler. A/B sonuçlarını değiştirmedi (sapma yok). |
| Çift taraflı (gönderici + alıcı) emniyet kapısı | Alıcı, çözdüğü cümleyi yeniden `check`'ten geçirir; geçemezse mesaj `rx_reject` olur ve uygulanmaz. Röntgende "Gönderici + alıcı GEÇTİ". |
| İrtifa budanınca emniyetli irtifa (MSA) | ACİL lehçede `RELAY` irtifası düşer; alıcı `MSA_M = 60 m` uygular (20–120 m emniyet bandı içinde). Hücre başına tablo yok, tek değer. |
| Kayıpsız irtifa | İrtifa artık her lehçede 1 m adımla, 7 bit (0..127 m). Eskiden TAKTİK'te 10 m'ye yuvarlanıyordu. |
| Açık PAD segmenti | Bayt dolgusu röntgende ayrı alan; Σ bit = yük baytı × 8 testle garanti. |
| Hava arayüzü ile UART köprüsünün ayrılması | Havada yalnız ham TSG çerçevesi uçar. İHA içi köprü için MAVLink v2 TUNNEL (#385) çerçevesi üretilir; pymavlink çıktısıyla bayt bayt aynı (test). |

## Ölçüldü, reddedildi

| Karar | Sonuç |
|---|---|
| Reed-Solomon `nsym` 2/6/8 (bizde 2/4/6) | A/B deneyinde (30 senaryo) teslim artmadı (%85 karıştırmada %74 → %73), telsiz baytı %22 arttı (1878 → 2282), %50 karıştırmada bulunan kazazede 5.00 → 4.67'ye düştü. Kayıp bizim kanal modelimizde bayt hatasından çok yayın süresi/kuyruktan geliyor. 2/4/6 korundu. |

## Alınmayanlar (gerekçeli)

- **Ürünün TactiGram-RF'e dönüşmesi** (3 İHA, Erzurum vadisi, röle senaryosu). Projenin özü afette konuşan ve YKİ'ye soru soran sürü; rapor bunu kapsamıyor.
- **Python Lark LALR(1)'e geçiş.** Gramerimiz zaten Rust/pest ile biçimsel ve test edilmiş; geçiş geri adım olur.
- **SVG harita (Leaflet/MapLibre yerine).** Harita zaten tamamen çevrimdışı (önbellek, `MAP_OFFLINE=1`).
- **"Mission-Seed" permütasyonuyla "0-bit LPI ve anti-spoofing".** Tablo karıştırmak gizlilik ya da kimlik doğrulama sağlamaz: LPI fiziksel katman özelliğidir, sahteciliğe karşı gerçek çözüm bir MAC'tir (ör. kısaltılmış HMAC, birkaç bayt). Yapılırsa bu şekilde yapılmalı.
- **RSSI/JAM/LOS ile 5 metrik.** Bizim koşullar `snr/bat/dist/conf`; arama-kurtarma senaryosu ek metrik istemiyor.
- **STM32 C99 çözücü.** Değerli ama demo dışı; yol haritasında.
- **Protobuf / MAVLink el sıkışması karşılaştırması.** Rapordaki sayılar (%55 teslim, %72 kapsama, 35× vb.) ölçülmemiş hedefler. Eklenirse aynı kanal modelinde ölçülerek eklenmeli.

## Raporun genel sorunları

- **Ölçülmemiş rakamlar ölçülmüş gibi sunuluyor** ("doğrulanmış metrikler", "70/70 — Jüri 98/100"). Sunumda yalnız ölçtüğümüzü söylüyoruz.
- **"%100 garanti" ifadeleri fazla.** `nsym=6` 3 bayt hatasını düzeltir; 24 bitlik bir patlama 4 bayta yayılırsa düzeltilemez. CRC-8 yanlış onarımı ~255/256 oranında yakalar, "%99.61 süzme" yalnız rastgele hata varsayımında geçerli.

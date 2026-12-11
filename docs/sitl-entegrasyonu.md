# SITL entegrasyonu: devir notu

Bu iş sana devredildi. Amaç: Konuşan İHA'daki 5 İHA'nın **uçuşunu gerçek ArduPilot otopilotu (SITL)** yapsın; sürünün **kararlarını** (gramer, telsiz, kurallar, YKİ soruları) ise mevcut Rust çekirdeği vermeye devam etsin. Bitince testi Alper'in makinesinde yapacağız.

Önce `AGENTS.md` ve `README.md` dosyalarını oku. Bu notta yalnızca SITL işine özel olanlar var.

## 1. Kapsam

**Yapılacak**
- Sunucu `SIM=sitl` ortam değişkeniyle açıldığında 5 ArduCopter SITL örneğine bağlanır.
- İHA'ların konumu SITL'den gelir; İHA'nın gideceği nokta SITL'e MAVLink komutu olarak gider.
- Varsayılan mod (`SIM` yok ya da `SIM=internal`) **bugünkü gibi** çalışır. Testler, deneyler ve JSON ikiz sürü hep iç simülasyonu kullanır.

**Yapılmayacak**
- Telsiz kanalı, TSG grameri, kurallar, aracı LLM ve arayüz değişmez. İHA'lar arası mesajlar yine Rust'taki kanal modelinden geçer, MAVLink'ten **geçmez**.
- Gazebo, kamera, gerçek donanım yok.
- `results/` altındaki deney rakamları SITL ile yeniden ölçülmez (100 senaryo gerçek zamanlı SITL ile saatler sürer).

## 2. Makinedeki SITL (Alper'in kurulumu, doğrulandı)

- ArduPilot kaynağı: `~/ardupilot` (4.6 sonrası `master`, Ekim 2026). İkili dosya: `~/ardupilot/build/sitl/bin/arducopter` (Apple Silicon, arm64).
- MAVProxy ve Docker **yok** ve gerekmiyor. `arducopter` doğrudan çalıştırılıp `pymavlink` ile TCP'den bağlanılıyor.
- Denendi: tek İHA Antakya'da açıldı, GUIDED → arm → 40 m kalkış → 280 m ötedeki noktaya 32 sn'de vardı.

Tek örnek açmak:
```bash
~/ardupilot/build/sitl/bin/arducopter -w --model + --speedup 1 \
  --defaults ~/ardupilot/Tools/autotest/default_params/copter.parm \
  --home 36.1982,36.1522,90,0 -I0
```
- `-I<n>` örnek numarası; TCP portu `5760 + 10*n` (5760, 5770, … 5800). Her örneği **ayrı bir çalışma klasöründe** başlat, yoksa `eeprom.bin` ve log dosyaları çakışır.
- `-w` parametreleri sıfırlar. Her örnekte `SYSID_THISMAV = n+1` ayarla (MAVLink sistem kimliği).
- **Tuzaklar (denemede görüldü):**
  - Arm için GPS + EKF'nin hazır olması ~90 sn sürüyor. Arm denemesini 2 sn arayla tekrarla; demo için İHA'lar sunumdan önce açılıp hazır bekletilecek.
  - SERIAL0 (TCP) bağlantısı kapanınca SITL süreci kapanabiliyor. Bağlantıyı sunucu ömrü boyunca **açık tut**, kopunca yeniden başlat.
  - Bağlantı ilk saniyelerde "Connection refused" verir; `mavlink_connection(..., retries=30)` kullan.

## 3. Bugünkü kodda hareket nerede

- `core/src/world.rs` → `World::step(dt)` sırayla `channel.step → move_drones → sense → protocol_timers → gcs_side → transmit → deliver_flights → check_done` çağırır.
- `move_drones(dt)` (≈ satır 469) her İHA için:
  1. bataryayı düşürür (`0.05 * dt`), %20 altında BAT/HANDOFF mesajı ve `Returning`;
  2. bir **hedef nokta** seçer: `Returning` → `gcs_pos`; `Verifying` → tespitin konumu; `Scanning` → `path.front()` hücresinin merkezi (`cell_center`);
  3. `cfg.speed` (12 m/s) ile hedefe doğru konumu **kendisi ilerletir**; 3 m'den yakınsa "vardı" sayar (hücre taranmış olur, CLEARED gider, `Returning` → `Landed`).
- Koordinatlar metre cinsinden yerel düzlem: `x` doğu, `y` kuzey, orijin `server/app.py` içindeki `ORIGIN = {lat: 36.1985, lon: 36.1525}` (sahanın güney-batı köşesi). Saha 12×12 hücre × 100 m. YKİ `(-30, -30)`.
- Metre ↔ enlem/boylam dönüşümü arayüzde `web/src/App.tsx → project()`: `lat = lat0 + y/111320`, `lon = lon0 + x/(111320·cos(lat0))`. Python tarafında da aynısı kullanılmalı.
- `server/app.py` → `Sim.tick()` her 0.1 s'de `self.world.step(0.1, self.speed)` ve ikiz için `self.twin.step(...)` çağırır; `loop()` her tick'te durumu WebSocket'ten yayınlar.

## 4. Önerilen tasarım

Rust çekirdeği **karar** verir, SITL **uçar**. Arada ince bir Python köprüsü olur.

```
Rust World ──hedef noktalar──▶ server/sitl.py ──SET_POSITION_TARGET_GLOBAL_INT──▶ 5× arducopter
     ▲                              │
     └──────konum + batarya─────────┘◀──GLOBAL_POSITION_INT / SYS_STATUS──
```

### Rust tarafı (`core/src/world.rs`, `core/src/lib.rs`)
- `Config`'e `external_motion: bool` ekle (varsayılan `false`). `false` iken davranış **birebir** aynı kalmalı; A/B ve deney sonuçları değişmemeli.
- `move_drones` içinde hedef seçimi aynen kalsın; yalnızca "konumu ilerlet" adımı `external_motion` ise atlansın. Varış kontrolü (`d <= 3 m` yerine SITL için ~5 m) dışarıdan gelen konumla yapılsın.
- Yeni PyO3 yöntemleri:
  - `targets() -> str`: JSON `[{id, x, y, alt, state}]` (her İHA'nın şu anki hedefi; `Landed/Crashed` için hedef yok).
  - `set_telemetry(json: str)`: `[{id, x, y, battery}]` alır, `drones[i].pos` ve isteğe bağlı `battery`'yi günceller.
- Batarya: ilk sürümde Rust'taki model kalsın (senaryodaki "batarya krizi" İHA-4'te %27 ile başlıyor ve demo buna dayanıyor). SITL bataryasını kullanmak ikinci adım.

### Python tarafı (yeni `server/sitl.py`)
- `SitlFleet` sınıfı: 5 `arducopter` sürecini ayrı klasörlerde başlatır (ya da `SITL_ATTACH=1` ise zaten açık olanlara bağlanır), her birine `pymavlink` bağlantısı açar ve **ayrı bir iş parçacığında** mesajları okur (ana tick döngüsünü bloklamasın).
- Açılış: GUIDED → arm (tekrar dene) → `MAV_CMD_NAV_TAKEOFF` 40 m. Hepsi havadayken "hazır" olur.
- Her tick: `world.targets()` → metreden enlem/boylama çevir → değişen hedefler için `SET_POSITION_TARGET_GLOBAL_INT` (frame `GLOBAL_RELATIVE_ALT_INT`, type_mask `0b110111111000`). Aynı hedefi her tick'te tekrar gönderme.
- Her tick: son `GLOBAL_POSITION_INT` değerlerini metreye çevirip `world.set_telemetry(...)`.
- `Landed` → `LAND` modu. `Returning` → YKİ noktasına git (RTL kullanma; ev noktası YKİ değil).
- İHA'lar çarpışmasın diye irtifaları ayır: İHA n için `30 + 5n` m.
- `server/app.py`: `SIM=sitl` ise `Sim` içinde `World(..., external_motion=True)` oluştur ve `tick()`'te `step`'ten önce telemetriyi, sonra hedefleri aktar. İkiz (`self.twin`) iç simülasyonda kalır.
- Hız: SITL gerçek zamanlı. `SIM=sitl` iken hız kaydırıcısını ×1'de kilitle (ya da `--speedup` ile tüm örnekleri aynı katsayıda başlat ve `World.step`'e aynı katsayıyı ver; ×2–×4 üstü kararsız).

### Arayüz
- Değişiklik gerekmez; konumlar zaten `state.drones[].x/y`'den çiziliyor.
- İsteğe bağlı: üst çubukta küçük bir "ArduPilot SITL" rozeti ve İHA kartında mod (GUIDED/LAND).

## 5. Bozulmaması gerekenler (`AGENTS.md`'den)
- Telsize giden her cümle ayrıştırıcıdan ve emniyet kontrolünden geçer; alıcı da kontrol eder.
- Lehçe eşikleri ve histerezis sabit; RS 2/4/6.
- YKİ cevapları telsizden cümle olarak gider.
- Demo tohumu 17.
- `cargo test --no-default-features` (24/24) ve `LLM_OFF=1 pytest` (6/6) geçmeye devam etmeli; `external_motion=false` iken `results/` deneyleri aynı sayıları vermeli.

## 6. Bitti sayılma ölçütleri (Alper'in makinesinde test edilecek)
1. `scripts/sitl.sh` (yeni) 5 örneği açar; `SIM=sitl` ile sunucu bağlanır, 5 İHA ~2 dk içinde havada.
2. `/sade` ve `/` sayfalarında İHA'lar SITL'in konumlarıyla haritada hareket ediyor.
3. Demo senaryosu (tohum 17) baştan sona koşuyor: yardım çağrısı, batarya krizi + görev devri, YKİ bağlantı kopması, tek soru, kararda durma.
4. Karar beklerken (simülasyon duruyorken) İHA'lar SITL'de **havada bekliyor** (son hedefte asılı kalıyor), sürüklenmiyor.
5. Bir SITL süreci öldürülürse sunucu çökmüyor; o İHA `crashed` görünüyor.
6. Testler ve deney sayıları değişmedi.
7. README'ye "SITL ile çalıştırma" bölümü ve AGENTS.md'ye yeni değişmezler eklendi.

## 7. Bilinen riskler
- **İşlemci:** 5 SITL örneği + sunucu + tarayıcı laptopu zorlar. Gerekirse `--speedup 1` ve 4 İHA.
- **Zaman uyumu:** Rust tarafı 0.1 s'lik adımlarla, SITL kendi saatiyle ilerler. Varış eşiğini çok küçük tutarsan İHA hedefte salınır ve hücre "taranmadı" kalır.
- **Kararda durma:** Sunucu dururken SITL uçmaya devam eder; son hedefte bekledikleri için sorun olmamalı, ama 4. ölçütle mutlaka dene.

# AGENTS.md — Konuşan İHA

Bu dosya bu repoda çalışan yapay zekâ kodlama ajanları (Claude Code, Codex, Antigravity, Cursor vb.) içindir.
İnsanlar için genel tanıtım `README.md`'de.

## Proje ne yapıyor

Afette arama-kurtarma yapan 5 İHA'lık bir sürünün simülasyonu. İHA'lar biçimsel bir dille (TSG, Taktik Sürü Grameri)
kısa cümlelerle konuşur, belirsiz tespitte birbirini yardıma çağırır, çözemediğini aracı LLM üzerinden YKİ'ye
(yer kontrol istasyonu) **tek soru** olarak sorar. Kanal karıştırıldıkça (jamming) dil küçülür: TAM → TAKTİK → ACİL lehçe.
Her şey simülasyondur; gerçek İHA veya telsiz yok.

## Dizin yapısı

| Yol | İçerik |
|---|---|
| `core/` | Rust çekirdek (`swarm_core`, PyO3 ile Python modülü) |
| `core/src/world.rs` | Simülasyon: İHA'lar, tespitler, yardım çağrısı/teklif, YKİ komutları, metrikler |
| `core/src/tsg.pest`, `tsg.rs` | TSG grameri, AST, emniyet kontrolü (`check`), lehçeye budama, bit paketleme, CRC-8 + Reed-Solomon çerçeve |
| `core/src/channel.rs` | Karıştırılmış kanal: SNR, bit hata oranı, hız, Gilbert-Elliott patlamalı kayıp |
| `core/src/radio.rs` | Menzil ve çok atlamalı (mesh) iletim |
| `core/src/lang.rs` | Eski kod kitabı sürümünden kalan `Kind`/`To` tipleri (hâlâ `world.rs` kullanıyor) |
| `core/src/lib.rs` | Python bağlamaları: `World`, `analyze`, `grammar`, `bench` |
| `server/app.py` | FastAPI + WebSocket, `Sim` döngüsü, demo sahneleri, karar bekletme, statik sayfalar |
| `server/mediator.py` | Aracı: LangGraph (YKİ'ye sor → bekle → uygula), Türkçe emir → TSG cümlesi, durum raporu |
| `server/llm.py` | Ollama istemcisi (JSON şemalı çıktı, `think: false`) |
| `server/demo.py` | Sabit demo zaman çizelgesi (tohum 17, 6 sahne) |
| `server/mapcache.py` | İnternetsiz harita önbelleği / vekil sunucu |
| `server/experiment*.py` | Deneyler; çıktılar `results/` altına |
| `web/` | React + Vite + MapLibre arayüzü |
| `web/src/App.tsx` | Ayrıntılı YKİ (`/`) — ortak tipler ve yardımcılar da buradan dışa aktarılır |
| `web/src/Sade.tsx` | Sade YKİ (`/sade`) |
| `web/src/sunum.ts`, `sunum-sade.ts` | Sunum sayfaları (`/sunum`, `/sunum-sade`), framework'süz TS |

## Komutlar

Hepsi repo kökünden.

```bash
scripts/dev.sh                                             # ilk kurulum + sunucu (http://127.0.0.1:8000)
VIRTUAL_ENV=$PWD/.venv .venv/bin/maturin develop --release -m core/Cargo.toml   # Rust değişince yeniden derle
(cd core && cargo test --no-default-features)              # Rust testleri (24)
(cd server && LLM_OFF=1 ../.venv/bin/python -m pytest -q)  # Python testleri (6)
(cd web && npx tsc -p . && npx vite build)                 # tip denetimi + derleme (4 sayfa)
.venv/bin/uvicorn app:app --app-dir server --port 8000     # sunucu
MAP_OFFLINE=1 .venv/bin/uvicorn app:app --app-dir server --port 8000   # internetsiz (önbellekten)
.venv/bin/python server/mapcache.py                        # harita önbelleğini indir (internet gerekir)
.venv/bin/python server/experiment.py 100                  # 3 sürü politikası deneyi
.venv/bin/python server/experiment_ab.py                   # JSON vs TSG A/B deneyi
```

Geliştirirken arayüz için `cd web && npx vite` (5173) kullanılabilir; `/api`, `/map`, `/ws` 8000'e yönlenir.

## Bilinmesi gereken tuzaklar

- **`cargo build` / `cargo test` özelliksiz çalışmaz.** PyO3 sembolleri yalnız maturin ile bağlanır; testlerde her zaman `--no-default-features`.
- **Rust değişikliği sunucuya kendiliğinden geçmez.** `maturin develop` sonrası uvicorn'u yeniden başlatın.
- **Web değişikliği için `vite build` gerekir.** Sunucu `web/dist`'i servis eder; yeni bir HTML sayfası eklerseniz hem `web/vite.config.ts` girdilerine hem `server/app.py`'deki rotalara ekleyin.
- **`web/dist`, `.venv`, `core/target`, `node_modules`, `data/mapcache` repoda yok** (`.gitignore`). Commit'e eklemeyin.
- **Ortam değişkenleri:** `LLM_OFF=1` (LLM'siz, kural tabanlı yedek), `LLM_MODEL` (varsayılan `qwen3:4b`), `OLLAMA_URL`, `MAP_OFFLINE=1`.
- **Yüksek hız (×16 üstü) simülasyonu bozar:** adım 0.1 × hız saniye; kaba adımlarda tırmandırma/soru oluşmayabilir. Davranış testlerini ×8 veya altında yapın.
- **Karar bekletme varsayılan açık:** YKİ'ye açık bir soru varken `Sim.tick` dünyayı ilerletmez. Otomatik testlerde ya soruyu `/api/answer` ile cevaplayın ya da `POST /api/hold {"decision": false}` gönderin.
- **Gramer en fazla 16 İHA destekler** (gönderen no 4 bit). `bench` bu sınırın dışındadır.

## Değişmezler (bozmayın)

- **Telsize giden her cümle ayrıştırıcıdan ve `check` emniyet kontrolünden geçer.** LLM yalnız cümle *önerir*; geçersiz cümle reddedilir, bir kez hata mesajıyla yeniden denenir, sonra kural tabanlı yedeğe düşülür (`mediator.command_to_sentences`).
- **Lehçe başlıkta yazmaz.** Alıcı her lehçenin hata düzeltme uzunluğunu dener, CRC-8'i tutanı kabul eder. Lehçe eşikleri: SNR ≥ 10 → TAM, ≥ 0 → TAKTİK, aksi ACİL; seçim ±1.5 dB histerezislidir (`for_snr_hyst`).
- **Emniyet iki taraflıdır:** alıcı çözdüğü cümleyi yeniden `check`'ten geçirir (`rx_reject`). İrtifa her lehçede kayıpsızdır; ACİL'de düşen irtifa yerine `MSA_M` uygulanır.
- **Reed-Solomon 2/4/6 bayt ölçümle seçildi;** 2/6/8 A/B'de daha kötü çıktı. Değiştirecekseniz `experiment_ab.py` ile ölçün.
- **Havada MAVLink başlığı yok.** `mavlink_tunnel` yalnız İHA içi UART köprüsü içindir; pymavlink başvuru çerçevesiyle test edilir.
- **YKİ cevapları da telsizden cümle olarak gider** (`Y>U3 GO @L3` gibi); doğrudan dünya durumunu değiştirmeyin.
- **İkiz (standart protokol) sürüsü** aynı tohum, karıştırma ve bağlantıyla koşar (`json`, `mavlink`, `protobuf`, `flatbuffers`, `ros2`, `msp`); karşılaştırmayı adil tutmak için ikisine aynı olayları uygulayın (`/api/jam`, `/api/link`, `/api/protocol`, demo sahneleri).
- **SITL dış hareket ayrımı (`SIM=sitl`):** `external_motion=false` (varsayılan) iken iç simülasyon ve deney sonuçları birebir korunur. `SIM=sitl` açıldığında yalnız bizim sürü (`self.world`) `external_motion=true` ile `server/sitl.py` üzerinden 5 ArduCopter SITL örneğine (`5760 + 10*n`, ayrık irtifa `30 + 5n` m) bağlanır; ikiz sürü iç simülasyonda kalır ve sürü içi mesajlar yine Rust kanal modelinden geçer.
- **Demo tohumu 17** sahnelerle birlikte seçildi. `demo.TIMELINE`'ı değiştirirseniz `demo.find_seed()` ile yeniden kontrol edin.

## Devam eden iş

- **ArduPilot SITL entegrasyonu:** kapsam, tasarım ve bitti ölçütleri [docs/sitl-entegrasyonu.md](docs/sitl-entegrasyonu.md) içinde. Varsayılan iç simülasyon ve deney sonuçları değişmemeli.

## Kurallar

- **Arayüz metinleri ve yorumlar Türkçe.** Büyük harfe çevirirken `toLocaleUpperCase("tr")` kullanın (İ/I).
- **Rakamlar ölçülmüş olmalı.** Sunum veya README'ye yazılan her sayı `results/` altındaki bir deneyden ya da `/api/analyze` çıktısından gelmeli. Ölçmediğiniz iddiayı eklemeyin; "dünyada ilk" demeyin. Simülasyon olduğu her yerde belirtilir.
- **Gizli bilgi yok.** LLM yerel (Ollama); API anahtarı gerektirmez. `.env` dosyası commit'lemeyin.
- **Davranış değişikliğinde test ekleyin:** çekirdek için `core/src/*.rs` içindeki `#[cfg(test)]`, aracı için `server/test_mediator.py`.
- Değişiklik sonrası en azından: Rust testleri, Python testleri, `tsc` + `vite build`.

## API özeti

`GET /api/health`, `GET /api/analyze?text=`, `GET /api/experiment?seeds=`, `WS /ws` (her 0.1 sn durum anlık görüntüsü);
`POST /api/answer {qid, option}`, `/api/command {text}`, `/api/say {text}`, `/api/link {up}`, `/api/jam {level}`,
`/api/demo {seed?, speed?, scene_hold?}`, `/api/speed {speed}`, `/api/hold {decision?, resume_scene?}`, `/api/pause {pause}`,
`/api/reset {policy, seed}`, `/api/report`.

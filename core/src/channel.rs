//! Karıştırmalı (jamming) dar-bant kanal modeli.
//!
//! - Karıştırma seviyesi J ∈ [0, 1]: SNR'ı düşürür, bit hata oranını (BER) artırır,
//!   kullanılabilir veri hızını düşürür (2400 bps → ~140 bps).
//! - Gilbert-Elliott: kanal "iyi"/"kötü" durumları arasında geçer (patlamalı kayıp).
//! - Ortak kanal: aynı anda tek yayın; mesajlar sıraya girer, yayın süresi = bit / hız.
//! - Çerçeve başarısı: Reed-Solomon t bayt hatayı düzeltir → P(bayt hatası ≤ t).

use rand::Rng;
use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
pub struct Channel {
    pub jam: f64,
    pub bad: bool,
}

impl Default for Channel {
    fn default() -> Self {
        Channel { jam: 0.0, bad: false }
    }
}

impl Channel {
    pub fn step<R: Rng>(&mut self, rng: &mut R, dt: f64) {
        let (p_gb, p_bg) = (0.06 * self.jam * dt, 0.35 * dt);
        if self.bad {
            if rng.gen::<f64>() < p_bg {
                self.bad = false;
            }
        } else if rng.gen::<f64>() < p_gb {
            self.bad = true;
        }
    }

    /// Alıcıda tahmini SNR (dB) — lehçe seçimi bununla yapılır.
    pub fn snr_db(&self) -> f64 {
        20.0 - 30.0 * self.jam - if self.bad { 8.0 } else { 0.0 }
    }

    /// Bit hata oranı; `r` = mesafe / menzil.
    pub fn ber(&self, r: f64) -> f64 {
        let base = 1e-5 * 10f64.powf(3.3 * self.jam) * if self.bad { 8.0 } else { 1.0 };
        (base * (1.0 + 3.0 * r * r)).min(0.5)
    }

    /// Kullanılabilir veri hızı (bit/sn).
    pub fn rate_bps(&self) -> f64 {
        (2400.0 * (1.0 - self.jam).powf(1.5) * if self.bad { 0.5 } else { 1.0 }).max(100.0)
    }
}

/// n baytlık çerçevenin, t bayt hata düzeltmeyle doğru çözülme olasılığı.
pub fn frame_success(n_bytes: usize, t: usize, ber: f64) -> f64 {
    let p = 1.0 - (1.0 - ber).powi(8); // bayt hata olasılığı
    let mut sum = 0.0;
    let mut c = 1.0; // C(n, k)
    for k in 0..=t.min(n_bytes) {
        if k > 0 {
            c = c * (n_bytes - k + 1) as f64 / k as f64;
        }
        sum += c * p.powi(k as i32) * (1.0 - p).powi((n_bytes - k) as i32);
    }
    sum.min(1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jamming_hurts_long_packets_much_more() {
        let ch = Channel { jam: 0.85, bad: false };
        let ber = ch.ber(0.5);
        let json = frame_success(150, 0, ber);
        let tsg = frame_success(4 + 1 + 6, 3, ber);
        assert!(json < 0.01, "json {json}");
        assert!(tsg > 0.9, "tsg {tsg}");
        assert!(ch.rate_bps() < 200.0);
    }

    #[test]
    fn clean_channel_is_clean() {
        let ch = Channel::default();
        assert!(frame_success(150, 0, ch.ber(0.5)) > 0.95);
        assert!(ch.snr_db() >= 10.0);
    }
}

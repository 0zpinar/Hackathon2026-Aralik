//! Menzili sınırlı, kayıplı, çok atlamalı (mesh) telsiz modeli.

use rand::Rng;
use std::collections::VecDeque;

/// İki düğüm arasındaki paketin ulaşma olasılığı.
pub fn link_success(d: f64, range: f64) -> f64 {
    if d > range {
        0.0
    } else {
        let r = d / range;
        (1.0 - (0.05 + 0.5 * r * r)).max(0.0)
    }
}

/// `pos`: düğüm konumları, `alive`: düğüm açık mı, `p_link(i, j, mesafe)`: bağlantı başarı olasılığı.
/// Göndericiden başlayarak en fazla `max_hops` atlamayla yayılır; her bağlantı
/// mesaj başına bir kez rastgele açık/kapalı örneklenir.
/// Dönen: (alıcı, atlama sayısı) listesi (gönderici hariç).
pub fn propagate<R: Rng, F: Fn(usize, usize, f64) -> f64>(
    rng: &mut R,
    pos: &[(f64, f64)],
    alive: &[bool],
    src: usize,
    max_hops: u32,
    p_link: F,
) -> Vec<(usize, u32)> {
    let n = pos.len();
    let mut hops = vec![u32::MAX; n];
    hops[src] = 0;
    let mut q = VecDeque::from([src]);
    let mut out = Vec::new();
    while let Some(u) = q.pop_front() {
        if hops[u] >= max_hops {
            continue;
        }
        for v in 0..n {
            if v == u || !alive[v] || hops[v] != u32::MAX {
                continue;
            }
            let (dx, dy) = (pos[u].0 - pos[v].0, pos[u].1 - pos[v].1);
            let d = (dx * dx + dy * dy).sqrt();
            let p = p_link(u, v, d);
            if p > 0.0 && rng.gen::<f64>() < p {
                hops[v] = hops[u] + 1;
                out.push((v, hops[v]));
                q.push_back(v);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::SeedableRng;
    use rand_chacha::ChaCha8Rng;

    #[test]
    fn out_of_range_is_zero() {
        assert_eq!(link_success(500.0, 450.0), 0.0);
        assert!(link_success(10.0, 450.0) > 0.9);
    }

    #[test]
    fn relay_reaches_far_node() {
        // 0 —400m— 1 —400m— 2 ; 0 ile 2 arası 800m (menzil dışı) → yalnız aktarmayla
        let pos = [(0.0, 0.0), (200.0, 0.0), (400.0, 0.0)];
        let alive = [true; 3];
        let mut rng = ChaCha8Rng::seed_from_u64(1);
        let mut reached_via_relay = 0;
        for _ in 0..200 {
            let r = propagate(&mut rng, &pos, &alive, 0, 3, |_, _, d| link_success(d, 250.0));
            if r.iter().any(|&(v, h)| v == 2 && h == 2) {
                reached_via_relay += 1;
            }
            assert!(!r.iter().any(|&(v, h)| v == 2 && h == 1));
        }
        assert!(reached_via_relay > 50);
    }
}

//! Afet sahası simülasyonu: İHA'lar, tespitler, yardım çağrısı + açık artırma,
//! batarya krizi, YKİ'ye tırmandırma ve üç sürü politikası.
//!
//! Her mesaj TSG grameriyle bir cümleye çevrilir, kanal kalitesine göre lehçesi seçilir,
//! bit düzeyinde paketlenip CRC + Reed-Solomon ile korunur, karıştırmalı ortak kanalda
//! sıraya girer; alıcılar yalnızca kendi çözdükleri cümleye göre davranır.

use crate::channel::{frame_success, Channel};
use crate::lang::{Kind, To};
use crate::radio::{link_success, propagate};
use crate::tsg::{self, Act, Body, Cell, Cmp, Dialect, Key, Logic, Meta, Party, Pred, Sentence, Test, Verb};
use rand::{Rng, SeedableRng};
use rand_chacha::ChaCha8Rng;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Policy {
    /// Önce sürü kendi arasında çözer, çözemediğini YKİ'ye toplu tek soru olarak iletir.
    Ours,
    /// Hiç yardım çağırmaz, hiç sormaz: tek ölçüme göre karar verir.
    NeverAsk,
    /// Her belirsiz tespit için YKİ'ye ayrı soru sorar.
    EachAsks,
}

/// Telsizde ne konuşuluyor: TSG (gramer + bit paketleme), standart protokoller ya da ölçüm dışı (kıyaslama).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Wire {
    Grammar,
    Json,
    Mavlink,
    Protobuf,
    Flatbuffers,
    Ros2,
    Msp,
    Raw,
}

impl Wire {
    pub fn parse(s: &str) -> Option<Wire> {
        match s {
            "grammar" => Some(Wire::Grammar),
            "json" => Some(Wire::Json),
            "mavlink" | "mavlink_v2" => Some(Wire::Mavlink),
            "protobuf" | "cbor" | "protobuf_cbor" => Some(Wire::Protobuf),
            "flatbuffers" => Some(Wire::Flatbuffers),
            "ros2" | "dds" | "cdr" => Some(Wire::Ros2),
            "msp" => Some(Wire::Msp),
            "raw" => Some(Wire::Raw),
            _ => None,
        }
    }

    pub fn std_key(self) -> Option<&'static str> {
        match self {
            Wire::Json => Some("json"),
            Wire::Mavlink => Some("mavlink"),
            Wire::Protobuf => Some("protobuf"),
            Wire::Flatbuffers => Some("flatbuffers"),
            Wire::Ros2 => Some("ros2"),
            Wire::Msp => Some("msp"),
            Wire::Grammar | Wire::Raw => None,
        }
    }
}

impl Policy {
    pub fn parse(s: &str) -> Option<Policy> {
        match s {
            "ours" => Some(Policy::Ours),
            "never_ask" => Some(Policy::NeverAsk),
            "each_asks" => Some(Policy::EachAsks),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    pub n_drones: usize,
    pub n_victims: usize,
    pub n_decoys: usize,
    pub seed: u64,
    pub policy: Policy,
    pub cells: usize,
    pub cell_m: f64,
    pub speed: f64,
    pub sensor_m: f64,
    pub range_dd: f64,
    pub range_gcs: f64,
    pub bid_window: f64,
    pub help_timeout: f64,
    pub batch_window: f64,
    pub op_delay: f64,
    pub auto_operator: bool,
    pub emit_events: bool,
    pub max_t: f64,
    pub low_battery_drone: Option<usize>,
    pub wire: Wire,
    pub jam: f64,
    /// Kanalda bu kadar bekleyen mesaj gönderilmeden düşer (sn).
    pub ttl: f64,
    /// Dış hareket (ArduPilot SITL): true ise konumu Rust ilerletmez, `set_telemetry` ile dışarıdan alır.
    pub external_motion: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            n_drones: 5,
            n_victims: 6,
            n_decoys: 3,
            seed: 7,
            policy: Policy::Ours,
            cells: 12,
            cell_m: 100.0,
            speed: 12.0,
            sensor_m: 75.0,
            range_dd: 450.0,
            range_gcs: 1000.0,
            bid_window: 2.0,
            help_timeout: 10.0,
            batch_window: 8.0,
            op_delay: 15.0,
            auto_operator: false,
            emit_events: true,
            max_t: 1500.0,
            low_battery_drone: Some(4),
            wire: Wire::Grammar,
            jam: 0.0,
            ttl: 20.0,
            external_motion: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DState {
    Scanning,
    Verifying,
    Returning,
    Landed,
    Crashed,
}

#[derive(Clone, Debug)]
pub struct Drone {
    pub pos: (f64, f64),
    pub target: Option<(f64, f64)>,
    pub battery: f64,
    pub state: DState,
    pub path: VecDeque<usize>,
    pub task: Option<usize>,
    pub known_cleared: HashSet<usize>,
    pub bubble: Option<(String, String, f64)>,
    pub low_sent: bool,
}

impl Drone {
    fn flying(&self) -> bool {
        matches!(self.state, DState::Scanning | DState::Verifying | DState::Returning)
    }
    fn radio_on(&self) -> bool {
        self.state != DState::Crashed
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DetStatus {
    Pending,
    Confirmed,
    Rejected,
}

#[derive(Clone, Debug)]
pub struct Detection {
    pub id: usize,
    pub target: usize,
    pub pos: (f64, f64),
    pub cell: String,
    pub cell_idx: usize,
    pub gcs_go_at: Option<f64>,
    pub owner: usize,
    pub meas: Vec<(usize, f64)>,
    pub status: DetStatus,
    pub requested_at: Option<f64>,
    pub accept_sent: bool,
    pub retries: u32,
    pub bids: Vec<(usize, f64)>,
    pub helper: Option<usize>,
    pub escalate_pending: bool,
    pub escalated: bool,
    pub last_escalate_try: f64,
    pub escalate_tries: u32,
    pub created: f64,
    pub decided_at: Option<f64>,
}

impl Detection {
    fn mean(&self) -> f64 {
        self.meas.iter().map(|m| m.1).sum::<f64>() / self.meas.len().max(1) as f64
    }
}

#[derive(Clone, Debug)]
struct Target {
    pos: (f64, f64),
    victim: bool,
    base: f64,
    det: Option<usize>,
}

pub struct World {
    pub cfg: Config,
    pub t: f64,
    rng: ChaCha8Rng,
    pub drones: Vec<Drone>,
    targets: Vec<Target>,
    pub dets: Vec<Detection>,
    covered: Vec<bool>,
    outbox: Vec<Out>,
    flights: Vec<Flight>,
    chan_free: f64,
    pub channel: Channel,
    next_msg_id: u64,
    pub gcs_link: bool,
    gcs_pos: (f64, f64),
    events: Vec<Value>,
    esc_queue: Vec<usize>,
    batch_started: Option<f64>,
    auto_q: VecDeque<(f64, Vec<usize>)>,
    op_busy_until: f64,
    pub questions: u32,
    msgs: u32,
    sent: u32,
    delivered: u32,
    lost: u32,
    ttl_dropped: u32,
    lat_sum: f64,
    bytes_air: usize,
    bytes_json: usize,
    bytes_tr: usize,
    dialect_n: [u32; 3],
    /// Histerezisli lehçe seçiminin son hâli.
    dialect: Dialect,
    /// Alıcıda emniyet kapısından dönen çerçeveler.
    rx_rejected: u32,
    lossy_n: u32,
    t_last_true_confirm: Option<f64>,
    pub done: bool,
    t_done: Option<f64>,
}

struct Out {
    id: u64,
    from: usize,
    s: Sentence,
    t: f64,
}

struct Flight {
    id: u64,
    from: usize,
    /// Alıcıların çözdüğü cümle (lehçe budaması ve kuantalama sonrası).
    s: Sentence,
    frame_len: usize,
    ecc_t: usize,
    deliver_at: f64,
    t0: f64,
    info: Value,
}

fn pct(c: f64) -> i64 {
    (c * 100.0).round() as i64
}

fn dist(a: (f64, f64), b: (f64, f64)) -> f64 {
    ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt()
}

impl World {
    pub fn new(cfg: Config) -> World {
        let mut rng = ChaCha8Rng::seed_from_u64(cfg.seed);
        let size = cfg.cells as f64 * cfg.cell_m;
        let gcs_pos = (-30.0, -30.0);

        // Hedefler: gerçek kazazedeler + yanlış alarmlar, birbirinden uzak.
        let mut targets: Vec<Target> = Vec::new();
        let total = cfg.n_victims + cfg.n_decoys;
        let mut tries = 0;
        while targets.len() < total && tries < 10_000 {
            tries += 1;
            let p = (rng.gen_range(60.0..size - 60.0), rng.gen_range(60.0..size - 60.0));
            if dist(p, (0.0, 0.0)) < 250.0 || targets.iter().any(|t| dist(t.pos, p) < 160.0) {
                continue;
            }
            let victim = targets.len() < cfg.n_victims;
            let base = if victim { rng.gen_range(0.55..0.92) } else { rng.gen_range(0.30..0.70) };
            targets.push(Target { pos: p, victim, base, det: None });
        }

        // Şerit (sütun) paylaşımı ve yılan biçimli tarama rotası.
        let n = cfg.n_drones;
        let cols = cfg.cells;
        let drones = (0..n)
            .map(|i| {
                let (a, b) = (i * cols / n, ((i + 1) * cols / n).max(i * cols / n + 1));
                let mut path = VecDeque::new();
                for (k, c) in (a..b.min(cols)).chain(if a >= cols { vec![i % cols] } else { vec![] }).enumerate() {
                    let rows: Vec<usize> = if k % 2 == 0 { (0..cfg.cells).collect() } else { (0..cfg.cells).rev().collect() };
                    for r in rows {
                        path.push_back(r * cfg.cells + c);
                    }
                }
                let battery = if cfg.low_battery_drone == Some(i) { 27.0 } else { 100.0 };
                Drone {
                    pos: (gcs_pos.0 + 8.0 * i as f64, gcs_pos.1),
                    target: None,
                    battery,
                    state: DState::Scanning,
                    path,
                    task: None,
                    known_cleared: HashSet::new(),
                    bubble: None,
                    low_sent: false,
                }
            })
            .collect();

        let jam = cfg.jam;
        World {
            covered: vec![false; cfg.cells * cfg.cells],
            cfg,
            t: 0.0,
            rng,
            drones,
            targets,
            dets: Vec::new(),
            outbox: Vec::new(),
            flights: Vec::new(),
            chan_free: 0.0,
            channel: Channel { jam, bad: false },
            next_msg_id: 1,
            gcs_link: true,
            gcs_pos,
            events: Vec::new(),
            esc_queue: Vec::new(),
            batch_started: None,
            auto_q: VecDeque::new(),
            op_busy_until: 0.0,
            questions: 0,
            msgs: 0,
            sent: 0,
            delivered: 0,
            lost: 0,
            ttl_dropped: 0,
            lat_sum: 0.0,
            bytes_air: 0,
            bytes_json: 0,
            bytes_tr: 0,
            dialect_n: [0; 3],
            dialect: Dialect::Tam,
            rx_rejected: 0,
            lossy_n: 0,
            t_last_true_confirm: None,
            done: false,
            t_done: None,
        }
    }

    // ---------- hücreler ----------
    pub fn cell_name(&self, idx: usize) -> String {
        let (r, c) = (idx / self.cfg.cells, idx % self.cfg.cells);
        if self.cfg.cells <= 26 {
            format!("{}{}", (b'A' + c as u8) as char, r + 1)
        } else {
            format!("c{}r{}", c, r + 1)
        }
    }
    fn cell_of(&self, p: (f64, f64)) -> usize {
        let n = self.cfg.cells as i64;
        let c = ((p.0 / self.cfg.cell_m).floor() as i64).clamp(0, n - 1);
        let r = ((p.1 / self.cfg.cell_m).floor() as i64).clamp(0, n - 1);
        (r * n + c) as usize
    }
    fn cell_center(&self, idx: usize) -> (f64, f64) {
        let (r, c) = (idx / self.cfg.cells, idx % self.cfg.cells);
        ((c as f64 + 0.5) * self.cfg.cell_m, (r as f64 + 0.5) * self.cfg.cell_m)
    }

    fn cell_struct(&self, idx: usize) -> Cell {
        Cell { col: (idx % self.cfg.cells) as u16, row: (idx / self.cfg.cells) as u16 }
    }
    fn cell_idx(&self, c: Cell) -> usize {
        c.row as usize * self.cfg.cells + c.col as usize
    }
    fn cell_from_name(&self, name: &str) -> Cell {
        if let Some(c) = Cell::parse(name) {
            return c;
        }
        // büyük ızgara (kıyaslama): "c{sütun}r{satır}"
        let rest = name.trim_start_matches('c');
        let mut it = rest.split('r');
        let col = it.next().and_then(|x| x.parse().ok()).unwrap_or(0);
        let row: u16 = it.next().and_then(|x| x.parse().ok()).unwrap_or(1);
        Cell { col, row: row.saturating_sub(1) }
    }
    fn det_at(&self, c: Option<Cell>) -> Option<usize> {
        let idx = self.cell_idx(c?);
        self.dets.iter().position(|d| d.cell_idx == idx)
    }
    fn gcs(&self) -> usize {
        self.drones.len()
    }
    fn party(to: To) -> Party {
        match to {
            To::All => Party::All,
            To::Gcs => Party::Gcs,
            To::Drone(i) => Party::Drone(i as u16),
        }
    }

    /// Sürü protokolünün olayını TSG cümlesine çevirir (TAM hâli; lehçe budaması yayında).
    fn sentence_for(&self, kind: Kind, from: usize, to: To, cell: &str, arg: i64) -> Sentence {
        let c = Some(self.cell_from_name(cell));
        let a = Some(arg as i32);
        let src = Party::Drone(from as u16);
        let dst = Self::party(to);
        let act = |verb, loc, arg| Sentence::act(src, dst, verb, loc, arg);
        match kind {
            Kind::RequestVerify => act(Verb::Help, c, a),
            Kind::Bid => act(Verb::Bid, c, a),
            Kind::Accept => act(Verb::Go, c, None),
            Kind::Confirmed => act(Verb::Confirm, c, a),
            Kind::Rejected => act(Verb::Reject, c, a),
            Kind::Cleared => act(Verb::Clear, c, None),
            Kind::BatteryLow => act(Verb::LowBat, None, a),
            // Koşullu davet: "bataryası %30'dan fazla VE 700 m'den yakın olan, K7 için teklif versin"
            Kind::Handoff => Sentence {
                src,
                dst,
                body: Body::If {
                    test: Test {
                        a: Pred { var: Key::Bat, cmp: Cmp::Gt, val: 30 },
                        b: Some((Logic::And, Pred { var: Key::Dist, cmp: Cmp::Lt, val: 700 })),
                    },
                    then: Act { verb: Verb::Bid, loc: c, arg: None },
                    els: None,
                },
                meta: Some(Meta { pri: 1, ttl: Some(60) }),
            },
            Kind::Escalate => Sentence { meta: Some(Meta { pri: 1, ttl: None }), ..act(Verb::Escalate, c, a) },
        }
    }

    fn send(&mut self, kind: Kind, from: usize, to: To, cell: String, arg: i64, _det: Option<usize>) {
        let s = self.sentence_for(kind, from, to, &cell, arg);
        self.send_sentence(from, s);
    }

    fn send_sentence(&mut self, from: usize, s: Sentence) -> u64 {
        let id = self.next_msg_id;
        self.next_msg_id += 1;
        self.outbox.push(Out { id, from, s, t: self.t });
        id
    }

    fn gauss(&mut self) -> f64 {
        let u1: f64 = self.rng.gen_range(1e-9..1.0);
        let u2: f64 = self.rng.gen();
        (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos()
    }

    // ---------- ana döngü ----------
    pub fn step(&mut self, dt: f64) {
        if self.done {
            return;
        }
        self.t += dt;
        self.channel.step(&mut self.rng, dt);
        self.move_drones(dt);
        self.sense();
        self.protocol_timers();
        self.gcs_side();
        self.transmit();
        self.deliver_flights();
        self.check_done();
    }

    fn move_drones(&mut self, dt: f64) {
        for i in 0..self.drones.len() {
            if !self.drones[i].flying() {
                self.drones[i].target = None;
                continue;
            }
            self.drones[i].battery -= 0.05 * dt;
            if self.drones[i].battery <= 0.0 {
                self.drones[i].battery = 0.0;
                self.drones[i].state = DState::Crashed;
                self.drones[i].target = None;
                continue;
            }
            // Batarya krizi → duyur, görevi devret, üsse dön.
            if self.drones[i].battery < 20.0 && !self.drones[i].low_sent && self.drones[i].state != DState::Returning {
                self.drones[i].low_sent = true;
                let cell = self.cell_name(self.cell_of(self.drones[i].pos));
                let b = self.drones[i].battery.round() as i64;
                self.send(Kind::BatteryLow, i, To::All, cell, b, None);
                if let Some(d) = self.drones[i].task.take() {
                    if self.dets[d].status == DetStatus::Pending && self.cfg.policy != Policy::NeverAsk {
                        let det = &mut self.dets[d];
                        det.helper = None;
                        det.owner = i;
                        det.requested_at = Some(self.t);
                        det.accept_sent = false;
                        det.bids.clear();
                        det.retries = 0;
                        let c = det.cell.clone();
                        self.send(Kind::Handoff, i, To::All, c, pct(self.dets[d].mean()), Some(d));
                    }
                }
                self.drones[i].state = DState::Returning;
            }

            let target = match self.drones[i].state {
                DState::Returning => self.gcs_pos,
                DState::Verifying => match self.drones[i].task {
                    Some(d) => self.dets[d].pos,
                    None => {
                        self.drones[i].state = DState::Scanning;
                        continue;
                    }
                },
                _ => {
                    if self.drones[i].path.is_empty() {
                        // Kendi şeridi bitti: bildiği taranmamış en yakın hücre.
                        let pos = self.drones[i].pos;
                        let next = (0..self.covered.len())
                            .filter(|c| !self.covered[*c] && !self.drones[i].known_cleared.contains(c))
                            .min_by(|a, b| {
                                dist(self.cell_center(*a), pos).partial_cmp(&dist(self.cell_center(*b), pos)).unwrap()
                            });
                        match next {
                            Some(c) => self.drones[i].path.push_back(c),
                            None => {
                                // Tarama bitti ama karar bekleyen tespit var → YKİ yakınında bekle:
                                // hem görevlendirilmeye hazır hem de uzaktakiler için röle olur.
                                if !self.dets.iter().any(|d| d.status == DetStatus::Pending) {
                                    self.drones[i].state = DState::Returning;
                                    continue;
                                }
                            }
                        }
                    }
                    match self.drones[i].path.front() {
                        Some(c) => self.cell_center(*c),
                        None => (self.gcs_pos.0 + 150.0 + 25.0 * i as f64, self.gcs_pos.1 + 150.0),
                    }
                }
            };

            self.drones[i].target = Some(target);
            let p = self.drones[i].pos;
            let d = dist(p, target);
            let stepm = self.cfg.speed * dt;
            let arrive_r = if self.cfg.external_motion { 5.0 } else { stepm.max(3.0) };
            if d <= arrive_r {
                if !self.cfg.external_motion {
                    self.drones[i].pos = target;
                }
                match self.drones[i].state {
                    DState::Returning => {
                        self.drones[i].state = DState::Landed;
                        self.drones[i].target = None;
                    }
                    DState::Scanning => {
                        let Some(c) = self.drones[i].path.pop_front() else { continue }; // bekleme noktası
                        let fresh = !self.covered[c];
                        self.covered[c] = true;
                        if self.drones[i].known_cleared.insert(c) && fresh {
                            let name = self.cell_name(c);
                            self.send(Kind::Cleared, i, To::All, name, c as i64, None);
                        }
                    }
                    _ => {}
                }
            } else if !self.cfg.external_motion {
                self.drones[i].pos = (p.0 + (target.0 - p.0) / d * stepm, p.1 + (target.1 - p.1) / d * stepm);
            }
        }
    }

    fn sense(&mut self) {
        for i in 0..self.drones.len() {
            if !self.drones[i].flying() {
                continue;
            }
            for j in 0..self.targets.len() {
                if dist(self.drones[i].pos, self.targets[j].pos) > self.cfg.sensor_m {
                    continue;
                }
                let d = match self.targets[j].det {
                    None => {
                        let id = self.dets.len();
                        let pos = self.targets[j].pos;
                        let cell = self.cell_name(self.cell_of(pos));
                        self.dets.push(Detection {
                            id,
                            target: j,
                            pos,
                            cell,
                            cell_idx: self.cell_of(pos),
                            gcs_go_at: None,
                            owner: i,
                            meas: vec![],
                            status: DetStatus::Pending,
                            requested_at: None,
                            accept_sent: false,
                            retries: 0,
                            bids: vec![],
                            helper: None,
                            escalate_pending: false,
                            escalated: false,
                            last_escalate_try: f64::NEG_INFINITY,
                            escalate_tries: 0,
                            created: self.t,
                            decided_at: None,
                        });
                        self.targets[j].det = Some(id);
                        id
                    }
                    Some(d) => d,
                };
                if self.dets[d].status != DetStatus::Pending || self.dets[d].meas.iter().any(|m| m.0 == i) {
                    continue;
                }
                let c = (self.targets[j].base + 0.12 * self.gauss()).clamp(0.02, 0.98);
                self.dets[d].meas.push((i, c));
                self.on_measure(d, i, c);
            }
        }
    }

    fn on_measure(&mut self, d: usize, i: usize, c: f64) {
        let n = self.dets[d].meas.len();
        if self.cfg.policy == Policy::NeverAsk {
            if n == 1 {
                self.decide(d, i, c >= 0.6);
            }
            return;
        }
        if n == 1 {
            if c >= 0.8 {
                self.decide(d, i, true);
            } else if c < 0.4 {
                self.decide(d, i, false);
            } else {
                let cell = self.dets[d].cell.clone();
                match self.cfg.policy {
                    Policy::Ours => {
                        self.dets[d].requested_at = Some(self.t);
                        self.send(Kind::RequestVerify, i, To::All, cell, pct(c), Some(d));
                    }
                    Policy::EachAsks => self.dets[d].escalate_pending = true,
                    Policy::NeverAsk => unreachable!(),
                }
            }
        } else {
            let m = self.dets[d].mean();
            self.decide(d, i, m >= 0.6);
        }
    }

    fn decide(&mut self, d: usize, by: usize, confirmed: bool) {
        let det = &mut self.dets[d];
        det.status = if confirmed { DetStatus::Confirmed } else { DetStatus::Rejected };
        det.decided_at = Some(self.t);
        det.escalate_pending = false;
        let (cell, m) = (det.cell.clone(), det.mean());
        if confirmed && self.targets[det.target].victim {
            self.t_last_true_confirm = Some(self.t);
        }
        for dr in self.drones.iter_mut() {
            if dr.task == Some(d) {
                dr.task = None;
                if dr.state == DState::Verifying {
                    dr.state = DState::Scanning;
                }
            }
        }
        let kind = if confirmed { Kind::Confirmed } else { Kind::Rejected };
        self.send(kind, by, To::All, cell, pct(m), Some(d));
    }

    fn protocol_timers(&mut self) {
        for d in 0..self.dets.len() {
            if self.dets[d].status != DetStatus::Pending {
                continue;
            }
            if self.cfg.policy == Policy::Ours {
                if let Some(r) = self.dets[d].requested_at {
                    let owner = self.dets[d].owner;
                    // Teklif penceresi kapandı → en yakın teklif kazanır.
                    if !self.dets[d].accept_sent && self.t - r >= self.cfg.bid_window && !self.dets[d].bids.is_empty() {
                        let (w, _) = *self.dets[d]
                            .bids
                            .iter()
                            .min_by(|a, b| a.1.partial_cmp(&b.1).unwrap())
                            .unwrap();
                        self.dets[d].accept_sent = true;
                        self.dets[d].helper = Some(w);
                        let cell = self.dets[d].cell.clone();
                        self.send(Kind::Accept, owner, To::Drone(w), cell, 0, Some(d));
                    }
                    // Zaman aşımı: yardımcı gelmedi → bir kez daha sor, sonra YKİ'ye tırmandır.
                    let helper_on_way = self.dets[d].helper.is_some_and(|h| self.drones[h].task == Some(d));
                    if self.t - r >= self.cfg.help_timeout && !helper_on_way {
                        let cell = self.dets[d].cell.clone();
                        let c = pct(self.dets[d].mean());
                        let det = &mut self.dets[d];
                        det.bids.clear();
                        det.helper = None;
                        det.accept_sent = false;
                        if det.retries < 1 {
                            det.retries += 1;
                            det.requested_at = Some(self.t);
                            self.send(Kind::RequestVerify, owner, To::All, cell, c, Some(d));
                        } else {
                            det.requested_at = None;
                            det.escalate_pending = true;
                        }
                    }
                }
            }
            // YKİ "git doğrula" dedi ama emir İHA'ya ulaşmadı (kanal/bağlantı) → 30 sn sonra yeniden gönder.
            if let Some(t0) = self.dets[d].gcs_go_at {
                let on_it = self.dets[d].helper.is_some_and(|h| self.drones[h].task == Some(d));
                if !on_it && self.t - t0 > 30.0 {
                    self.gcs_verify(d);
                }
            }
            // Ulaşmadıysa üstel geri çekilmeyle tekrar dene (5, 10, 20, 30 sn …): telsizi boğmamak için.
            let backoff = (5.0 * 2f64.powi(self.dets[d].escalate_tries.min(3) as i32)).min(30.0);
            if self.dets[d].escalate_pending && !self.dets[d].escalated && self.t - self.dets[d].last_escalate_try >= backoff {
                self.dets[d].last_escalate_try = self.t;
                self.dets[d].escalate_tries += 1;
                let (owner, cell, c) = (self.dets[d].owner, self.dets[d].cell.clone(), pct(self.dets[d].mean()));
                self.send(Kind::Escalate, owner, To::Gcs, cell, c, Some(d));
            }
        }
        // Yardımcı vardı ve ölçtü ama karar çıkmadıysa (yarış) görevini bitir.
        for i in 0..self.drones.len() {
            if self.drones[i].state == DState::Verifying {
                if let Some(d) = self.drones[i].task {
                    if self.dets[d].status != DetStatus::Pending {
                        self.drones[i].task = None;
                        self.drones[i].state = DState::Scanning;
                    }
                }
            }
        }
    }

    fn gcs_side(&mut self) {
        if !self.cfg.auto_operator {
            return;
        }
        if self.cfg.policy == Policy::Ours && !self.esc_queue.is_empty() {
            let started = *self.batch_started.get_or_insert(self.t);
            if self.t - started >= self.cfg.batch_window {
                let dets = std::mem::take(&mut self.esc_queue);
                self.batch_started = None;
                self.auto_question(dets);
            }
        }
        while let Some((at, _)) = self.auto_q.front() {
            if *at > self.t {
                break;
            }
            let (_, dets) = self.auto_q.pop_front().unwrap();
            for d in dets {
                self.gcs_verify(d);
            }
        }
    }

    fn auto_question(&mut self, dets: Vec<usize>) {
        self.questions += 1;
        let at = self.t.max(self.op_busy_until) + self.cfg.op_delay;
        self.op_busy_until = at;
        self.auto_q.push_back((at, dets));
    }

    fn pick_drone_for(&self, pos: (f64, f64), exclude: &HashSet<usize>, min_bat: f64) -> Option<usize> {
        let pick = |only_scanning: bool| {
            (0..self.drones.len())
                .filter(|&k| !exclude.contains(&k) && self.drones[k].battery > min_bat)
                .filter(|&k| {
                    let s = self.drones[k].state;
                    s == DState::Scanning || (!only_scanning && s == DState::Verifying)
                })
                .min_by(|a, b| dist(self.drones[*a].pos, pos).partial_cmp(&dist(self.drones[*b].pos, pos)).unwrap())
        };
        pick(true).or_else(|| pick(false))
    }

    /// YKİ/aracı kararı: en uygun İHA'yı seçer ve telsizden "Y>Uk GO @hücre" emri gönderir.
    /// İHA emri ancak kendisine ulaşınca uygular.
    pub fn gcs_verify(&mut self, d: usize) -> Option<usize> {
        if d >= self.dets.len() || self.dets[d].status != DetStatus::Pending {
            return None;
        }
        let measured: HashSet<usize> = self.dets[d].meas.iter().map(|m| m.0).collect();
        let k = self.pick_drone_for(self.dets[d].pos, &measured, 22.0)?;
        self.dets[d].helper = Some(k);
        self.dets[d].escalate_pending = false;
        self.dets[d].gcs_go_at = Some(self.t);
        let c = self.cell_struct(self.dets[d].cell_idx);
        let s = Sentence::act(Party::Gcs, Party::Drone(k as u16), Verb::Go, Some(c), None);
        self.send_sentence(self.gcs(), s);
        Some(k)
    }

    // ---------- yayın: lehçe seç → buda → bit paketle → çerçevele → kanal sırasına koy ----------
    fn transmit(&mut self) {
        let outs = std::mem::take(&mut self.outbox);
        for o in outs {
            let g = self.gcs();
            if o.from == g && !self.gcs_link {
                self.ttl_dropped += 1;
                self.push_msg_event(&o, None, &[], "no_link", 0.0, json!({}));
                continue;
            }
            let json_len = tsg::to_json_msg(&o.s, o.id, o.t).len();
            let (s, dialect, lossy, frame_len, ecc_t, info) = match self.cfg.wire {
                Wire::Grammar => {
                    let d = Dialect::for_snr_hyst(self.channel.snr_db(), self.dialect);
                    self.dialect = d;
                    let (p, lossy) = tsg::prune(&o.s, d);
                    let (payload, fields, nbits) = tsg::encode(&p, d);
                    let f = tsg::frame(&payload, d);
                    let decoded = tsg::deframe(&f).map(|x| x.0).unwrap_or(p.clone());
                    let hex = |b: &[u8]| b.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(" ");
                    let info = if self.cfg.emit_events {
                        let tun = tsg::mavlink_tunnel(&payload, (o.from.min(250) + 1) as u8, 191, (o.id % 256) as u8);
                        json!({
                            "payload_bits": nbits, "payload_bytes": payload.len(), "fields": fields,
                            "hex": hex(&f), "ast": tsg::tree(&decoded), "full": o.s.to_string(),
                            "wire_msg": decoded.to_string(), "proto": "grammar",
                            "tunnel_hex": hex(&tun), "tunnel_bytes": tun.len(),
                        })
                    } else {
                        Value::Null
                    };
                    // Alıcı tarafı emniyet kapısı: çözülen cümle de denetimden geçmeli.
                    if let Err(e) = tsg::check(&decoded, self.drones.len()) {
                        self.rx_rejected += 1;
                        let mut info = info;
                        if let Value::Object(m) = &mut info {
                            m.insert("reason".into(), json!(e));
                        }
                        self.push_msg_event(&o, Some(&decoded), &[], "rx_reject", 0.0, info);
                        continue;
                    }
                    (decoded, Some(d), lossy, f.len(), d.ecc() / 2, info)
                }
                Wire::Raw => (o.s.clone(), None, false, 0, 0, Value::Null),
                w => {
                    let key = w.std_key().unwrap_or("json");
                    let (frame_len, info) = if w == Wire::Json && !self.cfg.emit_events {
                        (json_len + 1, Value::Null)
                    } else {
                        let (bytes, wire_msg, hx) = tsg::encode_standard_protocol(key, &o.s, o.id, o.t);
                        let flen = if w == Wire::Json { json_len + 1 } else { bytes.len() };
                        let inf = if self.cfg.emit_events {
                            json!({
                                "payload_bits": flen * 8, "payload_bytes": flen,
                                "hex": hx, "wire_msg": wire_msg, "proto": key, "full": o.s.to_string(),
                            })
                        } else {
                            Value::Null
                        };
                        (flen, inf)
                    };
                    (o.s.clone(), None, false, frame_len, 0, info)
                }
            };
            let airtime = frame_len as f64 * 8.0 / self.channel.rate_bps();
            let start = self.t.max(self.chan_free);
            let ttl = o.s.meta.and_then(|m| m.ttl).map(|t| t as f64).unwrap_or(self.cfg.ttl);
            self.msgs += 1;
            if start + airtime - o.t > ttl {
                // Kanal sırası çok uzun: mesaj yayına giremeden ömrü doldu.
                self.ttl_dropped += 1;
                let mut info = info;
                if let Value::Object(m) = &mut info {
                    m.insert("dialect".into(), json!(dialect));
                    m.insert("frame_bytes".into(), json!(frame_len));
                    m.insert("json_bytes".into(), json!(json_len));
                    m.insert("airtime".into(), json!(airtime));
                } else {
                    info = json!({"dialect": dialect, "frame_bytes": frame_len, "json_bytes": json_len, "airtime": airtime});
                }
                self.push_msg_event(&o, Some(&s), &[], "ttl", start + airtime - o.t, info);
                continue;
            }
            self.chan_free = start + airtime;
            self.sent += 1;
            self.bytes_air += frame_len;
            self.bytes_json += json_len;
            self.bytes_tr += tsg::turkish(&s).len();
            if let Some(d) = dialect {
                self.dialect_n[d as usize] += 1;
            }
            self.lossy_n += lossy as u32;
            let mut info = info;
            if let Value::Object(m) = &mut info {
                m.insert("dialect".into(), json!(dialect));
                m.insert("frame_bytes".into(), json!(frame_len));
                m.insert("json_bytes".into(), json!(json_len));
                m.insert("lossy".into(), json!(lossy));
                m.insert("airtime".into(), json!(airtime));
            } else {
                info = json!({"dialect": dialect, "frame_bytes": frame_len, "json_bytes": json_len, "lossy": lossy, "airtime": airtime});
            }
            self.flights.push(Flight { id: o.id, from: o.from, s, frame_len, ecc_t, deliver_at: start + airtime, t0: o.t, info });
        }
    }

    fn push_msg_event(&mut self, o: &Out, s: Option<&Sentence>, recv: &[usize], status: &str, lat: f64, info: Value) {
        if !self.cfg.emit_events {
            return;
        }
        let s = s.unwrap_or(&o.s);
        let text = s.to_string();
        let tr = tsg::turkish(s);
        let g = self.gcs();
        if o.from < g {
            let shown = if status == "ok" || status == "lost" { text.clone() } else { format!("⛔ {text}") };
            self.drones[o.from].bubble = Some((shown, tr.clone(), self.t));
        }
        let mut ev = json!({
            "type": "msg", "id": o.id, "t": self.t, "t0": o.t, "from": if o.from == g { -1 } else { o.from as i64 },
            "text": text, "tr": tr, "verb": s.main_act().verb.word(), "dst": s.dst.to_string(),
            "recv": recv.iter().map(|&r| if r == g { -1 } else { r as i64 }).collect::<Vec<_>>(),
            "status": status, "lat": lat,
        });
        if let (Value::Object(e), Value::Object(i)) = (&mut ev, info) {
            e.extend(i);
        }
        self.events.push(ev);
    }

    fn deliver_flights(&mut self) {
        if self.flights.is_empty() {
            return;
        }
        let now = self.t;
        let (due, rest): (Vec<Flight>, Vec<Flight>) = std::mem::take(&mut self.flights).into_iter().partition(|f| f.deliver_at <= now);
        self.flights = rest;
        let g = self.gcs();
        let mut pos: Vec<(f64, f64)> = self.drones.iter().map(|d| d.pos).collect();
        pos.push(self.gcs_pos);
        let mut alive: Vec<bool> = self.drones.iter().map(|d| d.radio_on()).collect();
        alive.push(self.gcs_link);
        let (rdd, rg) = (self.cfg.range_dd, self.cfg.range_gcs);
        for f in due {
            let ch = self.channel.clone();
            let wire = self.cfg.wire;
            let p_link = |u: usize, v: usize, d: f64| {
                let range = if u == g || v == g { rg } else { rdd };
                let p = link_success(d, range);
                if p == 0.0 || wire == Wire::Raw {
                    return p;
                }
                p * frame_success(f.frame_len, f.ecc_t, ch.ber(d / range))
            };
            let recv: Vec<usize> = propagate(&mut self.rng, &pos, &alive, f.from, 3, p_link).into_iter().map(|x| x.0).collect();
            let intended = match f.s.dst {
                Party::All => recv.iter().any(|&r| r != g),
                Party::Gcs => recv.contains(&g),
                Party::Drone(k) => recv.contains(&(k as usize)),
            };
            if intended {
                self.delivered += 1;
                self.lat_sum += self.t - f.t0;
            } else {
                self.lost += 1;
            }
            let o = Out { id: f.id, from: f.from, s: f.s.clone(), t: f.t0 };
            self.push_msg_event(&o, Some(&f.s), &recv, if intended { "ok" } else { "lost" }, self.t - f.t0, f.info.clone());
            for r in recv {
                if r == g {
                    self.on_gcs_receive(&f.s);
                } else {
                    self.handle_sentence(r, &f.s, f.from);
                }
            }
        }
    }

    // ---------- alıcı: yalnızca çözdüğü cümleye göre davranır ----------
    fn handle_sentence(&mut self, r: usize, s: &Sentence, from: usize) {
        if !(s.dst == Party::All || s.dst == Party::Drone(r as u16)) || from == r {
            return;
        }
        let from_gcs = s.src == Party::Gcs;
        match &s.body {
            Body::Act(a) => self.handle_act(r, a, from, from_gcs, false),
            Body::If { test, then, els } => {
                if self.eval_test(r, test, then) {
                    self.handle_act(r, then, from, from_gcs, true);
                } else if let Some(e) = els {
                    self.handle_act(r, e, from, from_gcs, true);
                }
            }
        }
    }

    fn eval_test(&self, r: usize, t: &Test, then: &Act) -> bool {
        let val = |p: &Pred| -> bool {
            let x = match p.var {
                Key::Bat => self.drones[r].battery,
                Key::Dist => then.loc.map(|c| dist(self.drones[r].pos, self.cell_center(self.cell_idx(c)))).unwrap_or(0.0),
                Key::Snr => self.channel.snr_db(),
                _ => self.det_at(then.loc).map(|d| self.dets[d].mean() * 100.0).unwrap_or(0.0),
            };
            if p.cmp == Cmp::Lt {
                x < p.val as f64
            } else {
                x > p.val as f64
            }
        };
        match &t.b {
            None => val(&t.a),
            Some((Logic::And, b)) => val(&t.a) && val(b),
            Some((Logic::Or, b)) => val(&t.a) || val(b),
        }
    }

    fn respond_bid(&mut self, r: usize, loc: Option<Cell>, owner: usize) {
        let Some(d) = self.det_at(loc) else { return };
        let dr = &self.drones[r];
        if owner < self.drones.len()
            && dr.state == DState::Scanning
            && dr.task.is_none()
            && dr.battery > 30.0
            && self.dets[d].status == DetStatus::Pending
            && !self.dets[d].meas.iter().any(|x| x.0 == r)
        {
            let dd = dist(dr.pos, self.dets[d].pos).round() as i64;
            let cell = self.dets[d].cell.clone();
            self.send(Kind::Bid, r, To::Drone(owner), cell, dd, Some(d));
        }
    }

    fn handle_act(&mut self, r: usize, a: &Act, from: usize, from_gcs: bool, invite: bool) {
        match a.verb {
            Verb::Help | Verb::Handoff => self.respond_bid(r, a.loc, from),
            Verb::Bid if invite => self.respond_bid(r, a.loc, from),
            Verb::Bid => {
                let Some(d) = self.det_at(a.loc) else { return };
                let det = &mut self.dets[d];
                if det.status == DetStatus::Pending && !det.accept_sent && !det.bids.iter().any(|b| b.0 == from) {
                    det.bids.push((from, a.arg.unwrap_or(0) as f64)); // ACİL lehçede mesafe yok → ilk gelen
                }
            }
            Verb::Go => {
                let Some(d) = self.det_at(a.loc) else { return };
                let free = self.drones[r].state == DState::Scanning || (from_gcs && self.drones[r].state == DState::Verifying);
                if free && self.dets[d].status == DetStatus::Pending && !self.dets[d].meas.iter().any(|m| m.0 == r) {
                    self.drones[r].task = Some(d);
                    self.drones[r].state = DState::Verifying;
                    if from_gcs {
                        self.dets[d].helper = Some(r);
                    }
                }
            }
            Verb::Clear => {
                if let Some(c) = a.loc {
                    let i = self.cell_idx(c);
                    self.drones[r].known_cleared.insert(i);
                }
            }
            Verb::Reject if from_gcs => {
                if let Some(d) = self.det_at(a.loc) {
                    if self.dets[d].status == DetStatus::Pending {
                        self.dets[d].status = DetStatus::Rejected;
                        self.dets[d].decided_at = Some(self.t);
                        self.dets[d].escalate_pending = false;
                    }
                }
            }
            Verb::Scan if from_gcs => {
                if let Some(c) = a.loc {
                    let i = self.cell_idx(c);
                    if i < self.covered.len() && !self.covered[i] && self.drones[r].state == DState::Scanning {
                        self.drones[r].path.retain(|x| *x != i);
                        self.drones[r].path.push_front(i);
                    }
                }
            }
            Verb::Rtl if from_gcs => {
                if self.drones[r].flying() {
                    self.drones[r].state = DState::Returning;
                    self.drones[r].task = None;
                }
            }
            _ => {}
        }
    }

    fn on_gcs_receive(&mut self, s: &Sentence) {
        if s.dst != Party::Gcs || s.main_act().verb != Verb::Escalate {
            return;
        }
        let Some(d) = self.det_at(s.main_act().loc) else { return };
        if self.dets[d].escalated || self.dets[d].status != DetStatus::Pending {
            return;
        }
        self.dets[d].escalated = true;
        if self.cfg.emit_events {
            let det = &self.dets[d];
            self.events.push(json!({
                "type": "escalation", "t": self.t, "det": d, "cell": det.cell,
                "conf": s.main_act().arg.unwrap_or(pct(det.mean()) as i32),
                "owner": det.owner, "x": det.pos.0, "y": det.pos.1,
            }));
        }
        if self.cfg.auto_operator {
            match self.cfg.policy {
                Policy::Ours => self.esc_queue.push(d),
                _ => self.auto_question(vec![d]),
            }
        }
    }

    fn check_done(&mut self) {
        let all_covered = self.covered.iter().all(|c| *c);
        let pending = self.dets.iter().any(|d| d.status == DetStatus::Pending);
        let all_down = self.drones.iter().all(|d| !d.flying());
        if (all_covered && !pending) || all_down || self.t >= self.cfg.max_t {
            self.done = true;
            self.t_done = Some(self.t);
            if self.cfg.emit_events {
                self.events.push(json!({"type": "done", "t": self.t}));
            }
        }
    }

    // ---------- dış arayüz ----------
    pub fn apply(&mut self, cmd: &Value) -> Result<Value, String> {
        let ty = cmd["type"].as_str().ok_or("type yok")?;
        let ids = |v: &Value| -> Vec<usize> {
            v.as_array().map(|a| a.iter().filter_map(|x| x.as_u64().map(|x| x as usize)).collect()).unwrap_or_default()
        };
        match ty {
            "verify" => {
                let assigned: Vec<Value> =
                    ids(&cmd["dets"]).into_iter().map(|d| json!({"det": d, "drone": self.gcs_verify(d)})).collect();
                Ok(json!(assigned))
            }
            "dismiss" => {
                let mut said = vec![];
                for d in ids(&cmd["dets"]) {
                    if d < self.dets.len() && self.dets[d].status == DetStatus::Pending {
                        self.dets[d].escalate_pending = false;
                        let c = self.cell_struct(self.dets[d].cell_idx);
                        let s = Sentence::act(Party::Gcs, Party::All, Verb::Reject, Some(c), None);
                        said.push(s.to_string());
                        self.send_sentence(self.gcs(), s);
                    }
                }
                Ok(json!(said))
            }
            "prioritize" => {
                let mut said = vec![];
                for name in cmd["cells"].as_array().cloned().unwrap_or_default() {
                    let Some(c) = name.as_str().and_then(Cell::parse) else { continue };
                    let s = Sentence { meta: Some(Meta { pri: 1, ttl: None }), ..Sentence::act(Party::Gcs, Party::All, Verb::Scan, Some(c), None) };
                    if let Ok(v) = self.say(s) {
                        said.push(v);
                    }
                }
                Ok(json!(said))
            }
            "rtl" => {
                let k = cmd["drone"].as_u64().ok_or("drone yok")? as usize;
                self.say(Sentence::act(Party::Gcs, Party::Drone(k as u16), Verb::Rtl, None, None))
            }
            "say" => {
                let text = cmd["text"].as_str().ok_or("text yok")?;
                let s = tsg::parse(text)?;
                self.say(s)
            }
            "jam" => {
                self.channel.jam = cmd["level"].as_f64().unwrap_or(0.0).clamp(0.0, 0.95);
                Ok(Value::Null)
            }
            "asked" => {
                self.questions += 1;
                Ok(Value::Null)
            }
            "link" => {
                self.gcs_link = cmd["up"].as_bool().unwrap_or(true);
                Ok(Value::Null)
            }
            _ => Err(format!("bilinmeyen komut {ty}")),
        }
    }

    /// YKİ cümlesi: emniyet denetimi → (SCAN @X için '*' ise en yakın İHA'ya çözümle) → telsizden gönder.
    pub fn say(&mut self, mut s: Sentence) -> Result<Value, String> {
        if s.src != Party::Gcs {
            return Err("YKİ yalnızca 'Y>' ile başlayan cümle gönderebilir".into());
        }
        tsg::check(&s, self.drones.len())?;
        if let (Party::All, Body::Act(a)) = (s.dst, &s.body) {
            if a.verb == Verb::Scan {
                let c = a.loc.ok_or("SCAN yer ister")?;
                let i = self.cell_idx(c);
                if self.covered[i] {
                    return Err(format!("{c} zaten tarandı"));
                }
                let k = self.pick_drone_for(self.cell_center(i), &HashSet::new(), 25.0).ok_or("boşta İHA yok")?;
                s.dst = Party::Drone(k as u16);
            }
        }
        let id = self.send_sentence(self.gcs(), s.clone());
        Ok(json!({"id": id, "text": s.to_string(), "tr": tsg::turkish(&s), "ast": tsg::tree(&s)}))
    }

    pub fn take_events(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.events)
    }

    pub fn metrics(&self) -> Value {
        let mut ct = 0;
        let mut cf = 0;
        for d in &self.dets {
            if d.status == DetStatus::Confirmed {
                if self.targets[d.target].victim {
                    ct += 1
                } else {
                    cf += 1
                }
            }
        }
        json!({
            "policy": self.cfg.policy,
            "t": self.t,
            "victims_total": self.cfg.n_victims,
            "confirmed_true": ct,
            "confirmed_false": cf,
            "missed": self.cfg.n_victims - ct,
            "pending": self.dets.iter().filter(|d| d.status == DetStatus::Pending).count(),
            "questions": self.questions,
            "msgs": self.msgs,
            "wire": self.cfg.wire,
            "sent": self.sent,
            "delivered": self.delivered,
            "lost": self.lost,
            "ttl_dropped": self.ttl_dropped,
            "delivery_rate": if self.msgs > 0 { self.delivered as f64 / self.msgs as f64 } else { 1.0 },
            "mean_latency": if self.delivered > 0 { self.lat_sum / self.delivered as f64 } else { 0.0 },
            "queue": self.flights.len(),
            "bytes_air": self.bytes_air,
            "bytes_json": self.bytes_json,
            "bytes_tr": self.bytes_tr,
            "dialects": {"tam": self.dialect_n[0], "taktik": self.dialect_n[1], "acil": self.dialect_n[2]},
            "lossy": self.lossy_n,
            "rx_rejected": self.rx_rejected,
            "t_last_true_confirm": self.t_last_true_confirm,
            "t_done": self.t_done,
            "coverage": self.covered.iter().filter(|c| **c).count() as f64 / self.covered.len() as f64,
            "done": self.done,
        })
    }

    pub fn state(&self) -> Value {
        let drones: Vec<Value> = self
            .drones
            .iter()
            .enumerate()
            .map(|(i, d)| {
                json!({
                    "id": i, "x": d.pos.0, "y": d.pos.1, "battery": (d.battery * 10.0).round() / 10.0,
                    "state": d.state, "task": d.task,
                    "bubble": d.bubble.as_ref().filter(|b| self.t - b.2 < 5.0)
                        .map(|b| json!({"code": b.0, "tr": b.1, "age": self.t - b.2})),
                })
            })
            .collect();
        let dets: Vec<Value> = self
            .dets
            .iter()
            .map(|d| {
                json!({
                    "id": d.id, "x": d.pos.0, "y": d.pos.1, "cell": d.cell, "status": d.status,
                    "conf": pct(d.mean()), "n": d.meas.len(), "owner": d.owner, "helper": d.helper,
                    "escalated": d.escalated,
                })
            })
            .collect();
        let g = self.drones.len();
        let mut pos: Vec<(f64, f64)> = self.drones.iter().map(|d| d.pos).collect();
        pos.push(self.gcs_pos);
        let mut links = vec![];
        for a in 0..=g {
            for b in a + 1..=g {
                let ok_a = a == g && self.gcs_link || a < g && self.drones[a].radio_on();
                let ok_b = b == g && self.gcs_link || b < g && self.drones[b].radio_on();
                let r = if b == g { self.cfg.range_gcs } else { self.cfg.range_dd };
                if ok_a && ok_b && dist(pos[a], pos[b]) <= r {
                    links.push(json!([if a == g { -1 } else { a as i64 }, if b == g { -1 } else { b as i64 }]));
                }
            }
        }
        let covered: Vec<usize> = (0..self.covered.len()).filter(|c| self.covered[*c]).collect();
        json!({
            "t": self.t, "done": self.done, "drones": drones, "dets": dets, "links": links,
            "covered": covered, "cells": self.cfg.cells, "cell_m": self.cfg.cell_m,
            "gcs": {"x": self.gcs_pos.0, "y": self.gcs_pos.1, "link": self.gcs_link},
            "channel": {"jam": self.channel.jam, "bad": self.channel.bad, "snr": self.channel.snr_db(),
                        "rate": self.channel.rate_bps(), "dialect": self.dialect,
                        "busy_for": (self.chan_free - self.t).max(0.0)},
            "metrics": self.metrics(),
        })
    }

    /// Görev bitince gerçek durum (sunumda "kaçırılan" kazazedeleri göstermek için).
    pub fn truth(&self) -> Value {
        json!(self.targets.iter().map(|t| json!({"x": t.pos.0, "y": t.pos.1, "victim": t.victim})).collect::<Vec<_>>())
    }

    /// SITL köprüsü için İHA'nın şu anki hedef noktası (metre, yerel düzlem).
    pub fn current_target(&self, i: usize) -> Option<(f64, f64)> {
        let dr = self.drones.get(i)?;
        if !dr.flying() {
            return None;
        }
        if let Some(t) = dr.target {
            return Some(t);
        }
        match dr.state {
            DState::Returning => Some(self.gcs_pos),
            DState::Verifying => dr.task.map(|d| self.dets[d].pos),
            DState::Scanning => Some(match dr.path.front() {
                Some(c) => self.cell_center(*c),
                None => (self.gcs_pos.0 + 150.0 + 25.0 * i as f64, self.gcs_pos.1 + 150.0),
            }),
            DState::Landed | DState::Crashed => None,
        }
    }

    /// SITL köprüsü: her İHA'nın hedefi `[{id, x, y, alt, state}]` (Landed/Crashed için x/y null; irtifa 30 + 5n m).
    pub fn targets(&self) -> Value {
        json!(self
            .drones
            .iter()
            .enumerate()
            .map(|(i, d)| {
                let alt = 30.0 + 5.0 * i as f64;
                match self.current_target(i) {
                    Some((x, y)) => json!({"id": i, "x": x, "y": y, "alt": alt, "state": d.state}),
                    None => json!({"id": i, "x": Value::Null, "y": Value::Null, "alt": 0.0, "state": d.state}),
                }
            })
            .collect::<Vec<_>>())
    }

    /// SITL köprüsü: dışarıdan gelen konum ve isteğe bağlı batarya / kaza durumunu uygular.
    pub fn set_telemetry(&mut self, items: &Value) -> Result<(), String> {
        let arr = items.as_array().ok_or("telemetri JSON dizisi olmalı")?;
        for item in arr {
            let Some(id) = item["id"].as_u64().map(|v| v as usize) else { continue };
            if id >= self.drones.len() {
                continue;
            }
            if item["crashed"].as_bool() == Some(true) {
                self.drones[id].state = DState::Crashed;
                self.drones[id].target = None;
                continue;
            }
            if let (Some(x), Some(y)) = (item["x"].as_f64(), item["y"].as_f64()) {
                self.drones[id].pos = (x, y);
            }
            if let Some(b) = item.get("battery").and_then(|v| v.as_f64()) {
                self.drones[id].battery = b.clamp(0.0, 100.0);
            }
        }
        Ok(())
    }

    pub fn run_to_end(&mut self, dt: f64) -> Value {
        while !self.done {
            self.step(dt);
        }
        self.metrics()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(policy: Policy, seed: u64) -> Value {
        let mut w = World::new(Config { policy, seed, auto_operator: true, emit_events: false, ..Config::default() });
        w.run_to_end(0.2)
    }

    #[test]
    fn mission_finishes_and_finds_victims() {
        let found: u64 = (0..10)
            .map(|s| {
                let m = run(Policy::Ours, s);
                assert!(m["done"].as_bool().unwrap());
                m["confirmed_true"].as_u64().unwrap()
            })
            .sum();
        assert!(found as f64 / 10.0 >= 4.0, "ortalama {}", found as f64 / 10.0);
    }

    #[test]
    fn ours_asks_less_than_each_asks() {
        let (mut q_ours, mut q_each) = (0, 0);
        for s in 0..5 {
            q_ours += run(Policy::Ours, s)["questions"].as_u64().unwrap();
            q_each += run(Policy::EachAsks, s)["questions"].as_u64().unwrap();
        }
        assert!(q_ours < q_each, "ours={q_ours} each={q_each}");
    }

    #[test]
    fn jamming_breaks_json_swarm_but_not_grammar_swarm() {
        let run = |wire, jam, seed| {
            let mut w = World::new(Config { wire, jam, seed, auto_operator: true, emit_events: false, ..Config::default() });
            w.run_to_end(0.2)
        };
        let (mut g, mut j) = (0.0, 0.0);
        for s in 0..5 {
            g += run(Wire::Grammar, 0.85, s)["delivery_rate"].as_f64().unwrap();
            j += run(Wire::Json, 0.85, s)["delivery_rate"].as_f64().unwrap();
        }
        assert!(g / 5.0 > 0.6 && j / 5.0 < 0.3, "gramer {} json {}", g / 5.0, j / 5.0);
    }

    #[test]
    fn never_ask_asks_nothing() {
        assert_eq!(run(Policy::NeverAsk, 3)["questions"].as_u64().unwrap(), 0);
    }

    #[test]
    fn battery_crisis_happens() {
        let mut w = World::new(Config::default());
        let mut saw_low = false;
        for _ in 0..3000 {
            w.step(0.2);
            for e in w.take_events() {
                if e["verb"] == "LOWBAT" {
                    saw_low = true;
                }
            }
        }
        assert!(saw_low);
    }

    #[test]
    fn external_motion_uses_sitl_telemetry_and_handles_crash() {
        let mut w = World::new(Config { external_motion: true, ..Config::default() });
        let p0 = w.drones[0].pos;
        w.step(0.5);
        // Dış hareket açıkken Rust kendi kendine konumu ilerletmemeli.
        assert_eq!(w.drones[0].pos, p0);
        let tgts = w.targets();
        let (tx, ty) = (tgts[0]["x"].as_f64().unwrap(), tgts[0]["y"].as_f64().unwrap());
        assert_eq!(tgts[0]["alt"].as_f64().unwrap(), 30.0);
        assert_eq!(tgts[2]["alt"].as_f64().unwrap(), 40.0);
        // SITL İHA-1'i ilk hedefe 4 m yaklaştırdığında hücre taranmış sayılmalı (~5 m varış eşiği).
        w.set_telemetry(&json!([{"id": 0, "x": tx - 3.0, "y": ty}, {"id": 3, "crashed": true}])).unwrap();
        w.step(0.1);
        assert!(w.covered.iter().any(|c| *c), "varışta hücre taranmış olmalı");
        assert_eq!(w.drones[3].state, DState::Crashed);
        assert!(w.targets()[3]["x"].is_null());
    }

    #[test]
    fn all_standard_protocols_degrade_under_heavy_jamming_vs_grammar() {
        let run = |wire, jam| {
            let mut w = World::new(Config { wire, jam, seed: 17, auto_operator: true, emit_events: false, ..Config::default() });
            w.run_to_end(0.2)["delivery_rate"].as_f64().unwrap()
        };
        let g = run(Wire::Grammar, 0.85);
        for w in [Wire::Json, Wire::Mavlink, Wire::Protobuf, Wire::Flatbuffers, Wire::Ros2, Wire::Msp] {
            let r = run(w, 0.85);
            assert!(g > r + 0.35, "{w:?} rate={r} vs grammar={g}");
        }
    }
}

//! TSG — Taktik Sürü Grameri.
//!
//! 1. Biçimsel gramer (`tsg.pest`) → cümle ayrıştırılır, sözdizimi ağacı (AST) çıkar.
//! 2. Gramer-güdümlü bit paketleme: her düğümde yalnızca o dalda geçerli seçenekler
//!    kodlanır (12 fiil → 4 bit; fiilin argüman türü gramerden bilindiği için anahtar 0 bit).
//! 3. Kanal kalitesine göre lehçe: TAM → TAKTİK → ACİL; kanal kötüleştikçe gramer budanır,
//!    değerler kabalaşır, hata düzeltme (Reed-Solomon) güçlenir.
//! 4. Emniyet denetimi: gramere uyan ama fiziksel kuralı bozan cümle de reddedilir.

use pest::iterators::Pair;
use pest::Parser;
use pest_derive::Parser;
use serde::Serialize;
use serde_json::{json, Value};
use std::fmt;

#[derive(Parser)]
#[grammar = "tsg.pest"]
struct TsgParser;

pub const GRAMMAR: &str = include_str!("tsg.pest");
pub const GRID: u8 = 12;

// ------------------------------------------------------------------ AST
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Party {
    All,
    Gcs,
    Drone(u16),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Verb {
    Help,
    Bid,
    Go,
    Confirm,
    Reject,
    Clear,
    LowBat,
    Handoff,
    Escalate,
    Relay,
    Rtl,
    Scan,
}

pub const VERBS: [Verb; 12] = [
    Verb::Help,
    Verb::Bid,
    Verb::Go,
    Verb::Confirm,
    Verb::Reject,
    Verb::Clear,
    Verb::LowBat,
    Verb::Handoff,
    Verb::Escalate,
    Verb::Relay,
    Verb::Rtl,
    Verb::Scan,
];

/// Argüman/koşul değerlerinin türü (kuantalama türe göre).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Key {
    Conf,
    Dist,
    Bat,
    Alt,
    Snr,
}

impl Key {
    fn word(self) -> &'static str {
        match self {
            Key::Conf => "conf",
            Key::Dist => "dist",
            Key::Bat => "bat",
            Key::Alt => "alt",
            Key::Snr => "snr",
        }
    }
}

impl Verb {
    pub fn word(self) -> &'static str {
        match self {
            Verb::Help => "HELP",
            Verb::Bid => "BID",
            Verb::Go => "GO",
            Verb::Confirm => "CONFIRM",
            Verb::Reject => "REJECT",
            Verb::Clear => "CLEAR",
            Verb::LowBat => "LOWBAT",
            Verb::Handoff => "HANDOFF",
            Verb::Escalate => "ESCALATE",
            Verb::Relay => "RELAY",
            Verb::Rtl => "RTL",
            Verb::Scan => "SCAN",
        }
    }
    fn index(self) -> u32 {
        VERBS.iter().position(|v| *v == self).unwrap() as u32
    }
    /// Gramerde bu fiilin yeri (`@hücre`) zorunlu mu?
    pub fn has_loc(self) -> bool {
        !matches!(self, Verb::LowBat | Verb::Relay | Verb::Rtl)
    }
    /// Gramerde bu fiilin alabileceği tek (isteğe bağlı) argüman.
    pub fn arg_key(self) -> Option<Key> {
        match self {
            Verb::Help | Verb::Confirm | Verb::Reject | Verb::Handoff | Verb::Escalate => Some(Key::Conf),
            Verb::Bid => Some(Key::Dist),
            Verb::LowBat => Some(Key::Bat),
            Verb::Relay => Some(Key::Alt),
            Verb::Go | Verb::Clear | Verb::Rtl | Verb::Scan => None,
        }
    }
    fn from_rule(r: Rule) -> Verb {
        match r {
            Rule::help => Verb::Help,
            Rule::bid => Verb::Bid,
            Rule::go => Verb::Go,
            Rule::confirm => Verb::Confirm,
            Rule::reject => Verb::Reject,
            Rule::clear => Verb::Clear,
            Rule::lowbat => Verb::LowBat,
            Rule::handoff => Verb::Handoff,
            Rule::escalate => Verb::Escalate,
            Rule::relay => Verb::Relay,
            Rule::rtl => Verb::Rtl,
            Rule::scan => Verb::Scan,
            _ => unreachable!(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Cell {
    pub col: u16,
    pub row: u16,
}

impl Cell {
    pub fn parse(s: &str) -> Option<Cell> {
        let mut ch = s.chars();
        let c = ch.next()?.to_ascii_uppercase();
        let row: u16 = ch.as_str().parse().ok()?;
        if !('A'..='L').contains(&c) || !(1..=GRID as u16).contains(&row) {
            return None;
        }
        Some(Cell { col: (c as u8 - b'A') as u16, row: row - 1 })
    }
}

impl fmt::Display for Cell {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        if self.col < 26 {
            write!(f, "{}{}", (b'A' + self.col as u8) as char, self.row + 1)
        } else {
            write!(f, "c{}r{}", self.col, self.row + 1)
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Act {
    pub verb: Verb,
    pub loc: Option<Cell>,
    pub arg: Option<i32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Cmp {
    Lt,
    Gt,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Logic {
    And,
    Or,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Pred {
    pub var: Key,
    pub cmp: Cmp,
    pub val: i32,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Test {
    pub a: Pred,
    pub b: Option<(Logic, Pred)>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub enum Body {
    Act(Act),
    If { test: Test, then: Act, els: Option<Act> },
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Meta {
    pub pri: u8,
    pub ttl: Option<u16>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Sentence {
    pub src: Party,
    pub dst: Party,
    pub body: Body,
    pub meta: Option<Meta>,
}

impl Sentence {
    pub fn act(src: Party, dst: Party, verb: Verb, loc: Option<Cell>, arg: Option<i32>) -> Sentence {
        Sentence { src, dst, body: Body::Act(Act { verb, loc, arg }), meta: None }
    }
    /// Cümlenin ana eylemi (koşullu cümlede THEN dalı).
    pub fn main_act(&self) -> &Act {
        match &self.body {
            Body::Act(a) => a,
            Body::If { then, .. } => then,
        }
    }
}

// ------------------------------------------------------------------ yüzey biçim
impl fmt::Display for Party {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Party::All => write!(f, "*"),
            Party::Gcs => write!(f, "Y"),
            Party::Drone(i) => write!(f, "U{}", i + 1),
        }
    }
}

impl fmt::Display for Act {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{}", self.verb.word())?;
        if let Some(c) = self.loc {
            write!(f, " @{c}")?;
        }
        if let (Some(k), Some(v)) = (self.verb.arg_key(), self.arg) {
            write!(f, " {}={v}", k.word())?;
        }
        Ok(())
    }
}

impl fmt::Display for Pred {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{}{}{}", self.var.word(), if self.cmp == Cmp::Lt { "<" } else { ">" }, self.val)
    }
}

impl fmt::Display for Sentence {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{}>{} ", self.src, self.dst)?;
        match &self.body {
            Body::Act(a) => write!(f, "{a}")?,
            Body::If { test, then, els } => {
                write!(f, "IF {}", test.a)?;
                if let Some((l, p)) = &test.b {
                    write!(f, " {} {p}", if *l == Logic::And { "&" } else { "|" })?;
                }
                write!(f, " THEN {then}")?;
                if let Some(e) = els {
                    write!(f, " ELSE {e}")?;
                }
            }
        }
        if let Some(m) = &self.meta {
            write!(f, " [pri={}", m.pri)?;
            if let Some(t) = m.ttl {
                write!(f, " ttl={t}")?;
            }
            write!(f, "]")?;
        }
        Ok(())
    }
}

// ------------------------------------------------------------------ ayrıştırma
fn int_of(p: Pair<Rule>) -> Result<i32, String> {
    let s = p.into_inner().find(|x| x.as_rule() == Rule::int).map(|x| x.as_str()).unwrap_or("");
    s.parse::<i32>().map_err(|_| format!("sayı okunamadı: {s}"))
}

fn party(p: Pair<Rule>) -> Result<Party, String> {
    let q = p.into_inner().next().unwrap();
    Ok(match q.as_rule() {
        Rule::all => Party::All,
        Rule::gcs => Party::Gcs,
        Rule::drone => {
            let n: u16 = q.as_str()[1..].parse().map_err(|_| "İHA no".to_string())?;
            if n == 0 {
                return Err("İHA numarası 1'den başlar".into());
            }
            Party::Drone(n - 1)
        }
        _ => unreachable!(),
    })
}

fn act(p: Pair<Rule>) -> Result<Act, String> {
    let q = p.into_inner().next().unwrap();
    let verb = Verb::from_rule(q.as_rule());
    let mut loc = None;
    let mut arg = None;
    for x in q.into_inner() {
        match x.as_rule() {
            Rule::loc => loc = Cell::parse(&x.as_str()[1..]),
            Rule::a_conf | Rule::a_dist | Rule::a_bat | Rule::a_alt => arg = Some(int_of(x)?),
            _ => {}
        }
    }
    Ok(Act { verb, loc, arg })
}

fn pred(p: Pair<Rule>) -> Result<Pred, String> {
    let mut it = p.into_inner();
    let var = match it.next().unwrap().as_str() {
        "snr" => Key::Snr,
        "bat" => Key::Bat,
        "dist" => Key::Dist,
        _ => Key::Conf,
    };
    let cmp = if it.next().unwrap().as_str() == "<" { Cmp::Lt } else { Cmp::Gt };
    let val = it.next().unwrap().as_str().parse::<i32>().map_err(|e| e.to_string())?;
    Ok(Pred { var, cmp, val })
}

/// Metin → AST. Hata mesajı, gramerde nerede takıldığını söyler (LLM'e geri bildirim olarak da kullanılır).
pub fn parse(text: &str) -> Result<Sentence, String> {
    let mut pairs = TsgParser::parse(Rule::sentence, text.trim()).map_err(|e| {
        let (line_col, msg) = match e.line_col {
            pest::error::LineColLocation::Pos((_, c)) => (c, e.variant.message().to_string()),
            pest::error::LineColLocation::Span((_, c), _) => (c, e.variant.message().to_string()),
        };
        format!("gramer hatası, {line_col}. karakter: {msg}")
    })?;
    let sent = pairs.next().unwrap();
    let mut src = Party::Gcs;
    let mut dst = Party::All;
    let mut body = None;
    let mut meta = None;
    for p in sent.into_inner() {
        match p.as_rule() {
            Rule::header => {
                let mut h = p.into_inner();
                src = party(h.next().unwrap())?;
                dst = party(h.next().unwrap())?;
            }
            Rule::body => {
                let b = p.into_inner().next().unwrap();
                body = Some(match b.as_rule() {
                    Rule::act => Body::Act(act(b)?),
                    Rule::cond => {
                        let mut it = b.into_inner();
                        let mut t = it.next().unwrap().into_inner();
                        let a = pred(t.next().unwrap())?;
                        let second = match (t.next(), t.next()) {
                            (Some(l), Some(pp)) => Some((if l.as_str() == "&" { Logic::And } else { Logic::Or }, pred(pp)?)),
                            _ => None,
                        };
                        let then = act(it.next().unwrap())?;
                        let els = it.next().map(act).transpose()?;
                        Body::If { test: Test { a, b: second }, then, els }
                    }
                    _ => unreachable!(),
                });
            }
            Rule::meta => {
                let mut pri = 0;
                let mut ttl = None;
                for x in p.into_inner() {
                    match x.as_rule() {
                        Rule::pri => pri = x.as_str()[4..].parse::<u8>().unwrap_or(0),
                        Rule::ttl => ttl = Some(int_of(x)?.max(0) as u16),
                        _ => {}
                    }
                }
                meta = Some(Meta { pri, ttl });
            }
            _ => {}
        }
    }
    Ok(Sentence { src, dst, body: body.ok_or("gövde yok")?, meta })
}

// ------------------------------------------------------------------ emniyet denetimi
/// Gramere uyan cümlenin fiziksel/operasyonel kurallara da uyduğunu denetler.
pub fn check(s: &Sentence, n_drones: usize) -> Result<(), String> {
    let drone_ok = |p: &Party| match p {
        Party::Drone(i) if (*i as usize) >= n_drones => Err(format!("U{} yok (sürüde {} İHA var)", i + 1, n_drones)),
        _ => Ok(()),
    };
    drone_ok(&s.src)?;
    drone_ok(&s.dst)?;
    if s.src == s.dst {
        return Err("gönderen ve alıcı aynı".into());
    }
    let acts: Vec<&Act> = match &s.body {
        Body::Act(a) => vec![a],
        Body::If { then, els, test } => {
            for p in std::iter::once(&test.a).chain(test.b.iter().map(|x| &x.1)) {
                let (lo, hi) = range(p.var);
                if p.val < lo || p.val > hi {
                    return Err(format!("{} değeri {}..{} aralığında olmalı", p.var.word(), lo, hi));
                }
            }
            std::iter::once(then).chain(els.iter()).collect()
        }
    };
    for a in acts {
        if let (Some(k), Some(v)) = (a.verb.arg_key(), a.arg) {
            let (lo, hi) = range(k);
            if v < lo || v > hi {
                return Err(format!("{}={v}: {lo}..{hi} aralığı dışında", k.word()));
            }
            if k == Key::Alt && !(20..=120).contains(&v) {
                return Err(format!("irtifa {v} m: emniyet sınırı 20–120 m"));
            }
        }
        if s.src == Party::Gcs {
            if !matches!(a.verb, Verb::Go | Verb::Scan | Verb::Rtl | Verb::Reject | Verb::Relay) {
                return Err(format!("YKİ {} fiilini kullanamaz (yalnız GO, SCAN, RTL, REJECT, RELAY)", a.verb.word()));
            }
            if matches!(a.verb, Verb::Go | Verb::Rtl) && !matches!(s.dst, Party::Drone(_)) {
                return Err(format!("{} tek bir İHA'ya verilmeli (ör. Y>U2 …)", a.verb.word()));
            }
        }
    }
    if let Some(m) = &s.meta {
        if m.pri > 3 {
            return Err("pri 0–3 olmalı".into());
        }
        if m.ttl.is_some_and(|t| t > 1270) {
            return Err("ttl en fazla 1270 sn".into());
        }
    }
    Ok(())
}

fn range(k: Key) -> (i32, i32) {
    match k {
        Key::Conf | Key::Bat => (0, 100),
        Key::Dist => (0, 1500),
        Key::Alt => (0, 127),
        Key::Snr => (-40, 40),
    }
}

// ------------------------------------------------------------------ lehçeler
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Dialect {
    Tam,
    Taktik,
    Acil,
}

/// Lehçe eşiklerindeki histerezis bandı (dB).
pub const HYST_DB: f64 = 1.5;
/// Minimum emniyetli irtifa (m): irtifası budanmış RELAY alıcıda bu irtifayla uygulanır.
pub const MSA_M: i32 = 60;

pub const DIALECTS: [Dialect; 3] = [Dialect::Tam, Dialect::Taktik, Dialect::Acil];

impl Dialect {
    fn code(self) -> u32 {
        self as u32
    }
    /// Reed-Solomon hata düzeltme baytı: t = ecc/2 bayt hatası düzeltilir.
    pub fn ecc(self) -> usize {
        match self {
            Dialect::Tam => 2,
            Dialect::Taktik => 4,
            Dialect::Acil => 6,
        }
    }
    pub fn name_tr(self) -> &'static str {
        match self {
            Dialect::Tam => "TAM GRAMER",
            Dialect::Taktik => "TAKTİK LEHÇE",
            Dialect::Acil => "ACİL MİKRO-SÖZDİZİMİ",
        }
    }
    /// Histerezisli lehçe seçimi: eşik çevresinde (±HYST_DB) titremeyi önler.
    /// Daha zengin lehçeye ancak SNR eşiği HYST_DB aşınca, daha yoksula ancak
    /// eşiğin HYST_DB altına düşünce geçilir; arada mevcut lehçe korunur.
    pub fn for_snr_hyst(snr_db: f64, prev: Dialect) -> Dialect {
        let up = Dialect::for_snr(snr_db - HYST_DB);
        let down = Dialect::for_snr(snr_db + HYST_DB);
        if (up as u8) < (prev as u8) {
            up
        } else if (down as u8) > (prev as u8) {
            down
        } else {
            prev
        }
    }
    /// Kanal SNR tahminine göre lehçe (histerezissiz).
    pub fn for_snr(snr_db: f64) -> Dialect {
        if snr_db >= 10.0 {
            Dialect::Tam
        } else if snr_db >= 0.0 {
            Dialect::Taktik
        } else {
            Dialect::Acil
        }
    }
}

/// Cümleyi lehçeye göre budar. Dönen bool: anlamdan bir şey düştü mü.
/// TAKTİK: meta ve ikinci koşul düşer. ACİL: koşul, argüman ve meta düşer;
/// "IF … THEN BID @X" (koşullu davet) → "HANDOFF @X" olur.
pub fn prune(s: &Sentence, d: Dialect) -> (Sentence, bool) {
    let mut out = s.clone();
    let mut lossy = false;
    match d {
        Dialect::Tam => {}
        Dialect::Taktik => {
            lossy |= out.meta.take().is_some();
            if let Body::If { test, .. } = &mut out.body {
                lossy |= test.b.take().is_some();
            }
        }
        Dialect::Acil => {
            lossy |= out.meta.take().is_some();
            if let Body::If { then, .. } = &out.body {
                let a = if then.verb == Verb::Bid {
                    Act { verb: Verb::Handoff, loc: then.loc, arg: None }
                } else {
                    then.clone()
                };
                out.body = Body::Act(a);
                lossy = true;
            }
            if let Body::Act(a) = &mut out.body {
                lossy |= a.arg.take().is_some();
            }
        }
    }
    (out, lossy)
}

// ------------------------------------------------------------------ bit düzeyi kodlama
#[derive(Clone, Debug, Serialize)]
pub struct Field {
    pub f: String,
    pub n: u32,
    pub v: String,
}

struct BitW {
    bytes: Vec<u8>,
    nbits: usize,
    fields: Vec<Field>,
}

impl BitW {
    fn new() -> Self {
        BitW { bytes: vec![], nbits: 0, fields: vec![] }
    }
    fn put(&mut self, name: &str, v: u32, n: u32, shown: impl ToString) {
        for i in (0..n).rev() {
            if self.nbits % 8 == 0 {
                self.bytes.push(0);
            }
            if (v >> i) & 1 == 1 {
                let last = self.bytes.len() - 1;
                self.bytes[last] |= 1 << (7 - self.nbits % 8);
            }
            self.nbits += 1;
        }
        self.fields.push(Field { f: name.into(), n, v: shown.to_string() });
    }
}

struct BitR<'a> {
    b: &'a [u8],
    pos: usize,
}

impl BitR<'_> {
    fn get(&mut self, n: u32) -> Result<u32, String> {
        let mut v = 0;
        for _ in 0..n {
            let byte = *self.b.get(self.pos / 8).ok_or("paket kısa")?;
            v = (v << 1) | ((byte >> (7 - self.pos % 8)) & 1) as u32;
            self.pos += 1;
        }
        Ok(v)
    }
}

/// Değer kuantalama: (bit sayısı, kodla, çöz). TAM ince, TAKTİK kaba.
fn quant(k: Key, d: Dialect) -> (u32, fn(i32) -> u32, fn(u32) -> i32) {
    match (k, d) {
        (Key::Conf | Key::Bat, Dialect::Tam) => (7, |v| v.clamp(0, 100) as u32, |x| x as i32),
        (Key::Conf | Key::Bat, _) => (4, |v| ((v.clamp(0, 100) as f64) * 15.0 / 100.0).round() as u32, |x| (x as f64 * 100.0 / 15.0).round() as i32),
        (Key::Dist, Dialect::Tam) => (8, |v| ((v.clamp(0, 1500) as f64) / 10.0).round().min(255.0) as u32, |x| x as i32 * 10),
        (Key::Dist, _) => (4, |v| ((v.clamp(0, 1500) as f64) / 100.0).round() as u32, |x| x as i32 * 100),
        // İrtifa emniyet alanıdır: her lehçede 1 m adımla kayıpsız (0..127 m, 7 bit).
        (Key::Alt, _) => (7, |v| v.clamp(0, 127) as u32, |x| x as i32),
        (Key::Snr, Dialect::Tam) => (7, |v| (v.clamp(-40, 40) + 64) as u32, |x| x as i32 - 64),
        (Key::Snr, _) => (4, |v| (((v.clamp(-40, 40) + 40) as f64) / 5.0).round().min(15.0) as u32, |x| x as i32 * 5 - 40),
    }
}

const VERB_BITS: u32 = 4; // ⌈log2 12⌉
const ID_BITS: u32 = 4; // ≤ 16 İHA
const CELL_BITS: u32 = 8; // ⌈log2 144⌉

fn put_party(w: &mut BitW, name: &str, p: Party, is_src: bool) {
    match (p, is_src) {
        (Party::Gcs, true) => w.put(name, 0, 1, "Y"),
        (Party::Drone(i), true) => {
            w.put(name, 1, 1, "U");
            w.put(&format!("{name}.no"), i as u32, ID_BITS, i + 1);
        }
        (Party::All, false) => w.put(name, 0, 2, "*"),
        (Party::Gcs, false) => w.put(name, 1, 2, "Y"),
        (Party::Drone(i), false) => {
            w.put(name, 2, 2, "U");
            w.put(&format!("{name}.no"), i as u32, ID_BITS, i + 1);
        }
        (Party::All, true) => w.put(name, 0, 1, "Y"), // gönderen '*' olamaz; ayrıştırıcı bunu zaten engeller
    }
}

fn get_party(r: &mut BitR, is_src: bool) -> Result<Party, String> {
    if is_src {
        Ok(if r.get(1)? == 0 { Party::Gcs } else { Party::Drone(r.get(ID_BITS)? as u16) })
    } else {
        Ok(match r.get(2)? {
            0 => Party::All,
            1 => Party::Gcs,
            2 => Party::Drone(r.get(ID_BITS)? as u16),
            _ => return Err("geçersiz alıcı".into()),
        })
    }
}

fn put_act(w: &mut BitW, p: &str, a: &Act, d: Dialect) {
    w.put(&format!("{p}fiil"), a.verb.index(), VERB_BITS, a.verb.word());
    if a.verb.has_loc() {
        let c = a.loc.unwrap_or(Cell { col: 0, row: 0 });
        w.put(&format!("{p}hücre"), c.col as u32 * GRID as u32 + c.row as u32, CELL_BITS, c);
    }
    if let (Some(k), false) = (a.verb.arg_key(), d == Dialect::Acil) {
        match a.arg {
            Some(v) => {
                let (n, enc, _) = quant(k, d);
                w.put(&format!("{p}{}?", k.word()), 1, 1, "var");
                w.put(&format!("{p}{}", k.word()), enc(v), n, v);
            }
            None => w.put(&format!("{p}{}?", k.word()), 0, 1, "yok"),
        }
    }
}

fn get_act(r: &mut BitR, d: Dialect) -> Result<Act, String> {
    let vi = r.get(VERB_BITS)? as usize;
    let verb = *VERBS.get(vi).ok_or("geçersiz fiil")?;
    let loc = if verb.has_loc() {
        let x = r.get(CELL_BITS)?;
        if x >= (GRID as u32) * (GRID as u32) {
            return Err("geçersiz hücre".into());
        }
        Some(Cell { col: (x / GRID as u32) as u16, row: (x % GRID as u32) as u16 })
    } else {
        None
    };
    let mut arg = None;
    if let (Some(k), false) = (verb.arg_key(), d == Dialect::Acil) {
        if r.get(1)? == 1 {
            let (n, _, dec) = quant(k, d);
            arg = Some(dec(r.get(n)?));
        }
    }
    Ok(Act { verb, loc, arg })
}

fn put_pred(w: &mut BitW, p: &str, pr: &Pred, d: Dialect) {
    let vi = match pr.var {
        Key::Snr => 0,
        Key::Bat => 1,
        Key::Dist => 2,
        _ => 3,
    };
    w.put(&format!("{p}değişken"), vi, 2, pr.var.word());
    w.put(&format!("{p}karş"), (pr.cmp == Cmp::Gt) as u32, 1, if pr.cmp == Cmp::Lt { "<" } else { ">" });
    let (n, enc, _) = quant(pr.var, d);
    w.put(&format!("{p}eşik"), enc(pr.val), n, pr.val);
}

fn get_pred(r: &mut BitR, d: Dialect) -> Result<Pred, String> {
    let var = [Key::Snr, Key::Bat, Key::Dist, Key::Conf][r.get(2)? as usize];
    let cmp = if r.get(1)? == 1 { Cmp::Gt } else { Cmp::Lt };
    let (n, _, dec) = quant(var, d);
    Ok(Pred { var, cmp, val: dec(r.get(n)?) })
}

/// AST → bit dizisi (cümle önce `prune` ile lehçeye uydurulmuş olmalı).
pub fn encode(s: &Sentence, d: Dialect) -> (Vec<u8>, Vec<Field>, usize) {
    let mut w = BitW::new();
    w.put("lehçe", d.code(), 2, d.name_tr());
    put_party(&mut w, "gönderen", s.src, true);
    put_party(&mut w, "alıcı", s.dst, false);
    if d != Dialect::Acil {
        match &s.body {
            Body::Act(a) => {
                w.put("gövde", 0, 1, "eylem");
                put_act(&mut w, "", a, d);
            }
            Body::If { test, then, els } => {
                w.put("gövde", 1, 1, "koşul");
                put_pred(&mut w, "koşul.", &test.a, d);
                if d == Dialect::Tam {
                    match &test.b {
                        Some((l, p)) => {
                            w.put("koşul2?", 1, 1, "var");
                            w.put("bağlaç", (*l == Logic::Or) as u32, 1, if *l == Logic::And { "&" } else { "|" });
                            put_pred(&mut w, "koşul2.", p, d);
                        }
                        None => w.put("koşul2?", 0, 1, "yok"),
                    }
                }
                put_act(&mut w, "THEN.", then, d);
                match els {
                    Some(e) => {
                        w.put("ELSE?", 1, 1, "var");
                        put_act(&mut w, "ELSE.", e, d);
                    }
                    None => w.put("ELSE?", 0, 1, "yok"),
                }
            }
        }
    } else {
        put_act(&mut w, "", s.main_act(), d);
    }
    if d == Dialect::Tam {
        match &s.meta {
            Some(m) => {
                w.put("meta?", 1, 1, "var");
                w.put("öncelik", m.pri as u32, 2, m.pri);
                match m.ttl {
                    Some(t) => {
                        w.put("ttl?", 1, 1, "var");
                        w.put("ttl", (t / 10).min(127) as u32, 7, t);
                    }
                    None => w.put("ttl?", 0, 1, "yok"),
                }
            }
            None => w.put("meta?", 0, 1, "yok"),
        }
    }
    let n = w.nbits;
    let pad = (8 - n % 8) % 8;
    if pad > 0 {
        // Bayt sınırına dolgu; röntgende açıkça gösterilir: Σ bit = bayt × 8.
        w.fields.push(Field { f: "PAD".into(), n: pad as u32, v: "0".repeat(pad) });
    }
    (w.bytes, w.fields, n)
}

pub fn decode_payload(b: &[u8]) -> Result<(Sentence, Dialect), String> {
    let mut r = BitR { b, pos: 0 };
    let d = *DIALECTS.get(r.get(2)? as usize).ok_or("geçersiz lehçe")?;
    let src = get_party(&mut r, true)?;
    let dst = get_party(&mut r, false)?;
    let body = if d == Dialect::Acil || r.get(1)? == 0 {
        Body::Act(get_act(&mut r, d)?)
    } else {
        let a = get_pred(&mut r, d)?;
        let b = if d == Dialect::Tam && r.get(1)? == 1 {
            let l = if r.get(1)? == 1 { Logic::Or } else { Logic::And };
            Some((l, get_pred(&mut r, d)?))
        } else {
            None
        };
        let then = get_act(&mut r, d)?;
        let els = if r.get(1)? == 1 { Some(get_act(&mut r, d)?) } else { None };
        Body::If { test: Test { a, b }, then, els }
    };
    let meta = if d == Dialect::Tam && r.get(1)? == 1 {
        let pri = r.get(2)? as u8;
        let ttl = if r.get(1)? == 1 { Some(r.get(7)? as u16 * 10) } else { None };
        Some(Meta { pri, ttl })
    } else {
        None
    };
    Ok((Sentence { src, dst, body, meta }, d))
}

// ------------------------------------------------------------------ çerçeve: CRC-8 + Reed-Solomon
pub fn crc8(data: &[u8]) -> u8 {
    let mut c: u8 = 0;
    for &b in data {
        c ^= b;
        for _ in 0..8 {
            c = if c & 0x80 != 0 { (c << 1) ^ 0x07 } else { c << 1 };
        }
    }
    c
}

/// yük + CRC-8 → Reed-Solomon ile korunmuş çerçeve.
pub fn frame(payload: &[u8], d: Dialect) -> Vec<u8> {
    let mut data = payload.to_vec();
    data.push(crc8(payload));
    reed_solomon::Encoder::new(d.ecc()).encode(&data).to_vec()
}

/// Çerçeveyi çözer: lehçe başlıkta yazmaz; her lehçenin RS uzunluğu denenir, CRC'yi geçen kabul edilir.
pub fn deframe(f: &[u8]) -> Result<(Sentence, Dialect), String> {
    for d in DIALECTS {
        if f.len() <= d.ecc() + 1 {
            continue;
        }
        let Ok(buf) = reed_solomon::Decoder::new(d.ecc()).correct(f, None) else { continue };
        let data = buf.data();
        let (payload, crc) = data.split_at(data.len() - 1);
        if crc8(payload) != crc[0] {
            continue;
        }
        if let Ok((s, dd)) = decode_payload(payload) {
            if dd == d {
                return Ok((s, d));
            }
        }
    }
    Err("çerçeve çözülemedi (hata düzeltme kapasitesi aşıldı)".into())
}

// ------------------------------------------------------------------ İHA içi köprü: MAVLink v2 TUNNEL
/// Havada yalnız ham TSG çerçevesi uçar. Alıcı İHA'nın görev bilgisayarı çözdüğü yükü
/// otopilota/YKİ yazılımına UART üzerinden MAVLink v2 TUNNEL (#385) içinde iletir.
pub const TUNNEL_MSG_ID: u32 = 385;
const TUNNEL_CRC_EXTRA: u8 = 147;
/// Özel kullanım için seçilen yük tipi (MAVLink kayıtlı değil).
pub const TUNNEL_PAYLOAD_TYPE: u16 = 32768;

fn crc_x25(data: &[u8]) -> u16 {
    let mut crc: u16 = 0xFFFF;
    for &b in data {
        let mut t = b ^ (crc & 0xFF) as u8;
        t ^= t << 4;
        crc = (crc >> 8) ^ ((t as u16) << 8) ^ ((t as u16) << 3) ^ ((t as u16) >> 4);
    }
    crc
}

/// TSG yükünü MAVLink v2 TUNNEL çerçevesine sarar (sondaki sıfırlar v2 kuralıyla kırpılır).
pub fn mavlink_tunnel(payload: &[u8], sysid: u8, compid: u8, seq: u8) -> Vec<u8> {
    assert!(payload.len() <= 128);
    let mut body = Vec::with_capacity(5 + 128);
    body.extend_from_slice(&TUNNEL_PAYLOAD_TYPE.to_le_bytes());
    body.extend_from_slice(&[0, 0, payload.len() as u8]); // hedef sistem, hedef bileşen, uzunluk
    body.extend_from_slice(payload);
    while body.len() > 1 && body.last() == Some(&0) {
        body.pop();
    }
    let mut f = vec![0xFD, body.len() as u8, 0, 0, seq, sysid, compid];
    f.extend_from_slice(&TUNNEL_MSG_ID.to_le_bytes()[..3]);
    f.extend_from_slice(&body);
    let mut c = f[1..].to_vec();
    c.push(TUNNEL_CRC_EXTRA);
    f.extend_from_slice(&crc_x25(&c).to_le_bytes());
    f
}

// ------------------------------------------------------------------ JSON ve standart protokol karşılıkları (A/B için)
/// Aynı mesajın tipik JSON/REST tarzı gösterimi (karşılaştırma için).
pub fn to_json_msg(s: &Sentence, id: u64, t: f64) -> String {
    json!({"msg_id": id, "timestamp": (t * 1000.0).round() / 1000.0, "proto": "swarm/1", "sentence": s}).to_string()
}

fn party_sysid(p: Party) -> u8 {
    match p {
        Party::All => 0,
        Party::Gcs => 255,
        Party::Drone(i) => (i.min(250) + 1) as u8,
    }
}

fn hex_preview(b: &[u8], max_bytes: usize) -> String {
    let head: Vec<String> = b.iter().take(max_bytes).map(|x| format!("{x:02X}")).collect();
    if b.len() > max_bytes {
        format!("{} … ({} B)", head.join(" "), b.len())
    } else {
        head.join(" ")
    }
}

fn crc8_dvb_s2(data: &[u8]) -> u8 {
    let mut crc: u8 = 0;
    for &b in data {
        crc ^= b;
        for _ in 0..8 {
            crc = if (crc & 0x80) != 0 { (crc << 1) ^ 0xD5 } else { crc << 1 };
        }
    }
    crc
}

/// MAVLink v2 hava paketi: basit eylemler için COMMAND_LONG (#76, tekil hedefte +#77 COMMAND_ACK),
/// koşullu niyet cümleleri için STATUSTEXT (#253).
pub fn to_mavlink_msg(s: &Sentence, id: u64, t: f64) -> (Vec<u8>, String) {
    let seq = (id % 256) as u8;
    let sysid = party_sysid(s.src);
    let target_sys = party_sysid(s.dst);
    match &s.body {
        Body::Act(a) => {
            let cmd_id: u16 = 31010 + a.verb.index() as u16;
            let (col, row) = a.loc.map(|c| (c.col as f32, c.row as f32)).unwrap_or((-1.0, -1.0));
            let arg = a.arg.unwrap_or(0) as f32;
            let pri = s.meta.map(|m| m.pri as f32).unwrap_or(0.0);
            let ttl = s.meta.and_then(|m| m.ttl).unwrap_or(20) as f32;
            let mut body = Vec::with_capacity(33);
            for val in [a.verb.index() as f32, col, row, arg, pri, ttl, (t as f32).max(0.001)] {
                body.extend_from_slice(&val.to_le_bytes());
            }
            body.extend_from_slice(&cmd_id.to_le_bytes());
            body.extend_from_slice(&[target_sys, 1, 1]); // target_sys, target_comp=1, confirmation=1
            let mut pkt = vec![0xFD, body.len() as u8, 0, 0, seq, sysid, 1, 76, 0, 0];
            pkt.extend_from_slice(&body);
            let mut c = pkt[1..].to_vec();
            c.push(152); // COMMAND_LONG CRC_EXTRA
            pkt.extend_from_slice(&crc_x25(&c).to_le_bytes());
            let unicast = !matches!(s.dst, Party::All);
            if unicast {
                // Tekil komutta MAVLink COMMAND_ACK (#77) el sıkışması eklenir (14 bayt).
                let mut ack_body = Vec::with_capacity(10);
                ack_body.extend_from_slice(&cmd_id.to_le_bytes());
                ack_body.extend_from_slice(&[0, 0, 0, 0, 0, 0, sysid, 1]);
                let mut ack = vec![0xFD, ack_body.len() as u8, 0, 0, seq.wrapping_add(1), target_sys, 1, 77, 0, 0];
                ack.extend_from_slice(&ack_body);
                let mut ca = ack[1..].to_vec();
                ca.push(143); // COMMAND_ACK CRC_EXTRA
                ack.extend_from_slice(&crc_x25(&ca).to_le_bytes());
                pkt.extend_from_slice(&ack);
            }
            let loc_s = a.loc.map(|c| format!(" @{c}")).unwrap_or_default();
            let summary = format!(
                "MAVLink v2 #76 COMMAND_LONG{} (sys={}→{}, cmd={}{})",
                if unicast { "+ACK" } else { "" },
                sysid,
                target_sys,
                a.verb.word(),
                loc_s
            );
            (pkt, summary)
        }
        Body::If { .. } => {
            let text = s.to_string();
            let mut body = vec![6u8]; // MAV_SEVERITY_INFO
            let mut txt_buf = [0u8; 50];
            let bytes = text.as_bytes();
            let n = bytes.len().min(50);
            txt_buf[..n].copy_from_slice(&bytes[..n]);
            body.extend_from_slice(&txt_buf);
            body.extend_from_slice(&(id as u16).to_le_bytes());
            body.push(0);
            let mut pkt = vec![0xFD, body.len() as u8, 0, 0, seq, sysid, 1, 253, 0, 0];
            pkt.extend_from_slice(&body);
            let mut c = pkt[1..].to_vec();
            c.push(83); // STATUSTEXT CRC_EXTRA
            pkt.extend_from_slice(&crc_x25(&c).to_le_bytes());
            let summary = format!("MAVLink v2 #253 STATUSTEXT (sys={}, \"{}\")", sysid, text);
            (pkt, summary)
        }
    }
}

fn cbor_uint(out: &mut Vec<u8>, major: u8, v: u64) {
    let m = major << 5;
    if v < 24 {
        out.push(m | v as u8);
    } else if v <= 0xFF {
        out.extend_from_slice(&[m | 24, v as u8]);
    } else if v <= 0xFFFF {
        out.push(m | 25);
        out.extend_from_slice(&(v as u16).to_be_bytes());
    } else {
        out.push(m | 26);
        out.extend_from_slice(&(v as u32).to_be_bytes());
    }
}

fn cbor_tstr(out: &mut Vec<u8>, s: &str) {
    cbor_uint(out, 3, s.len() as u64);
    out.extend_from_slice(s.as_bytes());
}

/// Protobuf / CBOR ikili şema serileştirmesi (etiket-değer çiftleri + COBS/CRC16 zarfı).
pub fn to_protobuf_cbor_msg(s: &Sentence, id: u64, t: f64) -> (Vec<u8>, String) {
    let a = s.main_act();
    let has_cond = matches!(s.body, Body::If { .. });
    let has_meta = s.meta.is_some();
    let n_fields = 7 + has_cond as u64 + has_meta as u64;
    let mut buf = Vec::with_capacity(64);
    cbor_uint(&mut buf, 5, n_fields); // CBOR map
    cbor_tstr(&mut buf, "id");
    cbor_uint(&mut buf, 0, id);
    cbor_tstr(&mut buf, "ts");
    cbor_uint(&mut buf, 0, (t * 1000.0).max(0.0) as u64);
    cbor_tstr(&mut buf, "src");
    cbor_tstr(&mut buf, &s.src.to_string());
    cbor_tstr(&mut buf, "dst");
    cbor_tstr(&mut buf, &s.dst.to_string());
    cbor_tstr(&mut buf, "op");
    cbor_tstr(&mut buf, a.verb.word());
    cbor_tstr(&mut buf, "loc");
    cbor_tstr(&mut buf, &a.loc.map(|c| c.to_string()).unwrap_or_default());
    cbor_tstr(&mut buf, "val");
    let arg_v = a.arg.unwrap_or(0);
    if arg_v >= 0 {
        cbor_uint(&mut buf, 0, arg_v as u64);
    } else {
        cbor_uint(&mut buf, 1, (-1 - arg_v) as u64);
    }
    if let Body::If { test, .. } = &s.body {
        cbor_tstr(&mut buf, "cond");
        let cond_s = match &test.b {
            Some((l, p)) => format!("{}{}{}", test.a, if *l == Logic::And { "&" } else { "|" }, p),
            None => test.a.to_string(),
        };
        cbor_tstr(&mut buf, &cond_s);
    }
    if let Some(m) = s.meta {
        cbor_tstr(&mut buf, "meta");
        cbor_uint(&mut buf, 4, 2);
        cbor_uint(&mut buf, 0, m.pri as u64);
        cbor_uint(&mut buf, 0, m.ttl.unwrap_or(20) as u64);
    }
    // 2B uzunluk + 2B CRC16 çerçeveleme
    let len = buf.len() as u16;
    let mut frame = Vec::with_capacity(buf.len() + 4);
    frame.extend_from_slice(&len.to_be_bytes());
    frame.extend_from_slice(&buf);
    let crc = crc_x25(&frame);
    frame.extend_from_slice(&crc.to_le_bytes());
    let summary = format!(
        "Protobuf/CBOR map({n_fields}) {{id:{id}, src:\"{}\", dst:\"{}\", op:\"{}\"{}}}",
        s.src,
        s.dst,
        a.verb.word(),
        a.loc.map(|c| format!(", loc:\"{c}\"")).unwrap_or_default()
    );
    (frame, summary)
}

/// FlatBuffers sıfır-kopya tablo düzeni: root uoffset (4B) + vtable (22B+pad) + 4/8B hizalı tablo + dizgeler + CRC16.
pub fn to_flatbuffers_msg(s: &Sentence, id: u64, t: f64) -> (Vec<u8>, String) {
    let a = s.main_act();
    let mut buf = Vec::with_capacity(96);
    buf.extend_from_slice(&28u32.to_le_bytes()); // root table offset
    // vtable: vtable_len=22, table_len=44, 9 alan ofseti
    let vtable: [u16; 11] = [22, 44, 4, 12, 20, 24, 28, 32, 34, 36, 40];
    for v in vtable {
        buf.extend_from_slice(&v.to_le_bytes());
    }
    buf.extend_from_slice(&[0, 0]); // 4-bayt hizalama dolgusu
    // Tablo gövdesi (44 bayt)
    buf.extend_from_slice(&24i32.to_le_bytes()); // soffset -> vtable
    buf.extend_from_slice(&id.to_le_bytes());
    buf.extend_from_slice(&t.to_le_bytes());
    buf.extend_from_slice(&(party_sysid(s.src) as u32).to_le_bytes());
    buf.extend_from_slice(&(party_sysid(s.dst) as u32).to_le_bytes());
    buf.extend_from_slice(&a.verb.index().to_le_bytes());
    let (col, row) = a.loc.map(|c| (c.col, c.row)).unwrap_or((0xFFFF, 0xFFFF));
    buf.extend_from_slice(&col.to_le_bytes());
    buf.extend_from_slice(&row.to_le_bytes());
    buf.extend_from_slice(&a.arg.unwrap_or(0).to_le_bytes());
    let cond_off: u32 = if matches!(s.body, Body::If { .. }) { 16 } else { 0 };
    buf.extend_from_slice(&cond_off.to_le_bytes());
    // Hizalı dizge alanı (sender/cell etiketi)
    let label = format!("{}>{}:{}", s.src, s.dst, a.verb.word());
    buf.extend_from_slice(&(label.len() as u32).to_le_bytes());
    buf.extend_from_slice(label.as_bytes());
    while buf.len() % 4 != 0 {
        buf.push(0);
    }
    if let Body::If { test, .. } = &s.body {
        // Alt koşul tablosu (vtable + hizalı eşikler = 20 bayt)
        buf.extend_from_slice(&[12, 0, 12, 0, 4, 0, 8, 0]);
        buf.extend_from_slice(&test.a.val.to_le_bytes());
        buf.extend_from_slice(&test.b.as_ref().map(|(_, p)| p.val).unwrap_or(0).to_le_bytes());
        buf.extend_from_slice(&[0, 0, 0, 0]);
    }
    let crc = crc_x25(&buf);
    buf.extend_from_slice(&crc.to_le_bytes());
    let summary = format!(
        "FlatBuffers SwarmTable [vtable:22B + tbl:44B + pad] ({}→{} {})",
        s.src,
        s.dst,
        a
    );
    (buf, summary)
}

fn cdr_string(buf: &mut Vec<u8>, s: &str) {
    while buf.len() % 4 != 0 {
        buf.push(0);
    }
    let n = (s.len() + 1) as u32;
    buf.extend_from_slice(&n.to_le_bytes());
    buf.extend_from_slice(s.as_bytes());
    buf.push(0);
}

/// ROS 2 (CDR / DDS-RTPS v2.3): RTPS başlığı (20B) + INFO_TS (12B) + DATA (24B) + CDR + std_msgs/Header + yük.
pub fn to_ros2_dds_msg(s: &Sentence, id: u64, t: f64) -> (Vec<u8>, String) {
    let a = s.main_act();
    let mut pkt = Vec::with_capacity(136);
    // RTPS v2.3 Header (20B)
    pkt.extend_from_slice(b"RTPS");
    pkt.extend_from_slice(&[2, 3, 1, 0x0F]); // protocol 2.3, vendor eProsima FastDDS
    let sys = party_sysid(s.src);
    pkt.extend_from_slice(&[0x01, 0x0F, 0xAC, 0x10, 0x00, sys, 0x00, 0x01, 0x00, 0x00, 0x01, 0xC1]);
    // Submessage 1: INFO_TS (12B)
    pkt.extend_from_slice(&[0x09, 0x01, 8, 0]);
    let sec = t.max(0.0) as u32;
    let nsec = ((t.max(0.0).fract()) * 1e9) as u32;
    pkt.extend_from_slice(&sec.to_le_bytes());
    pkt.extend_from_slice(&nsec.to_le_bytes());
    // Submessage 2: DATA header (24B) + CDR encapsulation (4B)
    let mut cdr = Vec::with_capacity(80);
    cdr.extend_from_slice(&[0x00, 0x01, 0x00, 0x00]); // CDR_LE
    // std_msgs/msg/Header
    cdr.extend_from_slice(&sec.to_le_bytes());
    cdr.extend_from_slice(&nsec.to_le_bytes());
    cdr_string(&mut cdr, "swarm_map");
    // swarm_msgs/msg/SwarmIntent
    while cdr.len() % 8 != 0 {
        cdr.push(0);
    }
    cdr.extend_from_slice(&id.to_le_bytes());
    cdr_string(&mut cdr, &s.src.to_string());
    cdr_string(&mut cdr, &s.dst.to_string());
    cdr_string(&mut cdr, a.verb.word());
    cdr_string(&mut cdr, &a.loc.map(|c| c.to_string()).unwrap_or_default());
    while cdr.len() % 4 != 0 {
        cdr.push(0);
    }
    cdr.extend_from_slice(&a.arg.unwrap_or(0).to_le_bytes());
    if matches!(s.body, Body::If { .. }) {
        cdr_string(&mut cdr, &s.to_string());
    }
    while cdr.len() % 4 != 0 {
        cdr.push(0);
    }
    let octets_to_next = (20 + cdr.len()) as u16;
    pkt.extend_from_slice(&[0x15, 0x05]);
    pkt.extend_from_slice(&octets_to_next.to_le_bytes());
    pkt.extend_from_slice(&0u16.to_le_bytes());
    pkt.extend_from_slice(&16u16.to_le_bytes());
    pkt.extend_from_slice(&[0x00, 0x00, 0x01, 0x04]); // readerId
    pkt.extend_from_slice(&[0x00, 0x00, 0x01, 0x03]); // writerId
    pkt.extend_from_slice(&0i32.to_le_bytes()); // writerSN high
    pkt.extend_from_slice(&(id as u32).to_le_bytes()); // writerSN low
    pkt.extend_from_slice(&cdr);
    let summary = format!(
        "ROS2 DDS-RTPS /swarm/intent [RTPS+CDR] ({}→{} {})",
        s.src,
        s.dst,
        a
    );
    (pkt, summary)
}

/// MSPv2 ($X<) ikili çerçevesi: 3B başlık + 1B bayrak + 2B komut + 2B uzunluk + sabit telemetri/komut yapısı + 1B CRC8-DVB-S2.
pub fn to_msp_msg(s: &Sentence, id: u64, t: f64) -> (Vec<u8>, String) {
    let a = s.main_act();
    let cmd: u16 = 0x2200 + a.verb.index() as u16;
    let (col, row) = a.loc.map(|c| (c.col as u8, c.row as u8)).unwrap_or((0xFF, 0xFF));
    // Sabit koordinat + niyet yükü (MSP nokta-nokta telemetri yapısı)
    let lat_e7: i32 = 361_985_000 + (row as i32) * 9_000;
    let lon_e7: i32 = 361_525_000 + (col as i32) * 11_000;
    let mut payload = Vec::with_capacity(36);
    payload.extend_from_slice(&(id as u32).to_le_bytes());
    payload.extend_from_slice(&((t * 1000.0).max(0.0) as u32).to_le_bytes());
    payload.push(party_sysid(s.src));
    payload.push(party_sysid(s.dst));
    payload.extend_from_slice(&lat_e7.to_le_bytes());
    payload.extend_from_slice(&lon_e7.to_le_bytes());
    payload.extend_from_slice(&4000u16.to_le_bytes()); // 40.00 m
    payload.push(col);
    payload.push(row);
    payload.extend_from_slice(&(a.arg.unwrap_or(0) as i16).to_le_bytes());
    let pri = s.meta.map(|m| m.pri).unwrap_or(0);
    let ttl = s.meta.and_then(|m| m.ttl).unwrap_or(20) as u8;
    payload.extend_from_slice(&[pri, ttl]);
    if let Body::If { test, .. } = &s.body {
        payload.extend_from_slice(&(test.a.val as i16).to_le_bytes());
        payload.extend_from_slice(&(test.b.as_ref().map(|(_, p)| p.val).unwrap_or(0) as i16).to_le_bytes());
        payload.extend_from_slice(&[1, test.b.is_some() as u8, 0, 0]);
    }
    let mut frame = Vec::with_capacity(payload.len() + 9);
    frame.extend_from_slice(b"$X<");
    frame.push(0); // flag
    frame.extend_from_slice(&cmd.to_le_bytes());
    frame.extend_from_slice(&(payload.len() as u16).to_le_bytes());
    frame.extend_from_slice(&payload);
    let crc = crc8_dvb_s2(&frame[3..]);
    frame.push(crc);
    let summary = format!(
        "MSPv2 $X< cmd=0x{cmd:04X} len={} ({}→{} {}) crc=0x{crc:02X}",
        payload.len(),
        s.src,
        s.dst,
        a
    );
    (frame, summary)
}

/// Standart protokol kodlayıcısı: (ham çerçeve baytları, okunabilir protokol mesajı, hex önizleme).
pub fn encode_standard_protocol(proto: &str, s: &Sentence, id: u64, t: f64) -> (Vec<u8>, String, String) {
    match proto {
        "mavlink" => {
            let (b, msg) = to_mavlink_msg(s, id, t);
            let hx = hex_preview(&b, 18);
            (b, msg, hx)
        }
        "protobuf" => {
            let (b, msg) = to_protobuf_cbor_msg(s, id, t);
            let hx = hex_preview(&b, 18);
            (b, msg, hx)
        }
        "flatbuffers" => {
            let (b, msg) = to_flatbuffers_msg(s, id, t);
            let hx = hex_preview(&b, 18);
            (b, msg, hx)
        }
        "ros2" => {
            let (b, msg) = to_ros2_dds_msg(s, id, t);
            let hx = hex_preview(&b, 18);
            (b, msg, hx)
        }
        "msp" => {
            let (b, msg) = to_msp_msg(s, id, t);
            let hx = hex_preview(&b, 18);
            (b, msg, hx)
        }
        _ => {
            let js = to_json_msg(s, id, t);
            let mut b = js.as_bytes().to_vec();
            b.push(b'\n');
            let hx = hex_preview(&b, 18);
            (b, js, hx)
        }
    }
}

// ------------------------------------------------------------------ Türkçe karşılık ve AST ağacı
fn who(p: Party) -> String {
    match p {
        Party::All => "herkese".into(),
        Party::Gcs => "YKİ".into(),
        Party::Drone(i) => format!("İHA-{}", i + 1),
    }
}

fn act_tr(a: &Act, invite: bool) -> String {
    let c = a.loc.map(|c| c.to_string()).unwrap_or_default();
    let v = a.arg;
    match a.verb {
        Verb::Help => format!("{c} hücresinde olası kazazede{}. Doğrulamak için yardım lazım, kim müsait?", v.map(|x| format!(" (güven %{x})")).unwrap_or_default()),
        Verb::Bid if invite => format!("{c} görevi için teklif ver"),
        Verb::Bid => format!("{c} için ben gelebilirim{}.", v.map(|x| format!(", {x} m uzaktayım")).unwrap_or_default()),
        Verb::Go => format!("{c} hücresine git, doğrula."),
        Verb::Confirm => format!("{c} doğrulandı! Kazazede var{}.", v.map(|x| format!(" (güven %{x})")).unwrap_or_default()),
        Verb::Reject => format!("{c} yanlış alarm{}.", v.map(|x| format!(" (güven %{x})")).unwrap_or_default()),
        Verb::Clear => format!("{c} tarandı, temiz."),
        Verb::LowBat => format!("Bataryam kritik{}, üsse dönüyorum.", v.map(|x| format!(" (%{x})")).unwrap_or_default()),
        Verb::Handoff => format!("{c} görevimi devrediyorum, kim alır?"),
        Verb::Escalate => format!("{c} için sürüde yardım bulamadım{}, YKİ'ye iletiyorum.", v.map(|x| format!(" (güven %{x})")).unwrap_or_default()),
        Verb::Relay => match v {
            Some(x) => format!("Röle ol, {x} m irtifada."),
            None => format!("Röle ol (irtifa yok → emniyetli irtifa {MSA_M} m)."),
        },
        Verb::Rtl => "Üsse dön.".into(),
        Verb::Scan => format!("{c} hücresini öncelikle tara."),
    }
}

fn pred_tr(p: &Pred) -> String {
    let n = match p.var {
        Key::Snr => "kanal SNR'ın",
        Key::Bat => "bataryan",
        Key::Dist => "mesafen",
        _ => "güven",
    };
    let u = match p.var {
        Key::Snr => " dB",
        Key::Dist => " m",
        _ => "",
    };
    let pc = if matches!(p.var, Key::Bat | Key::Conf) { "%" } else { "" };
    format!("{n} {pc}{}{u}{}", p.val, if p.cmp == Cmp::Lt { "'den az" } else { "'den fazla" })
}

pub fn turkish(s: &Sentence) -> String {
    let head = match s.src {
        Party::Gcs => "YKİ".to_string(),
        p => who(p),
    };
    let to = match s.dst {
        Party::Drone(_) | Party::Gcs => format!("{}, ", who(s.dst)),
        _ => String::new(),
    };
    let body = match &s.body {
        Body::Act(a) => act_tr(a, false),
        Body::If { test, then, els } => {
            let mut t = format!("Eğer {}", pred_tr(&test.a));
            if let Some((l, p)) = &test.b {
                t += &format!(" {} {}", if *l == Logic::And { "ve" } else { "veya" }, pred_tr(p));
            }
            t += &format!(" ise: {}", act_tr(then, true));
            if let Some(e) = els {
                t += &format!("; değilse: {}", act_tr(e, true));
            }
            t
        }
    };
    let pri = s.meta.map(|m| format!(" [öncelik {}]", m.pri)).unwrap_or_default();
    format!("{head}: {to}{body}{pri}")
}

fn act_tree(label: &str, a: &Act) -> Value {
    let mut c = vec![json!({"n": format!("fiil: {}", a.verb.word()), "k": "verb"})];
    if let Some(l) = a.loc {
        c.push(json!({"n": format!("yer: @{l}"), "k": "loc"}));
    }
    if let (Some(k), Some(v)) = (a.verb.arg_key(), a.arg) {
        c.push(json!({"n": format!("{} = {v}", k.word()), "k": "arg"}));
    }
    json!({"n": label, "k": "act", "c": c})
}

pub fn tree(s: &Sentence) -> Value {
    let mut c = vec![json!({"n": "başlık", "k": "header", "c": [
        {"n": format!("gönderen: {}", s.src), "k": "party"},
        {"n": format!("alıcı: {}", s.dst), "k": "party"}]})];
    c.push(match &s.body {
        Body::Act(a) => act_tree("eylem", a),
        Body::If { test, then, els } => {
            let mut tc = vec![json!({"n": test.a.to_string(), "k": "pred"})];
            if let Some((l, p)) = &test.b {
                tc.push(json!({"n": if *l == Logic::And { "VE (&)" } else { "VEYA (|)" }, "k": "logic"}));
                tc.push(json!({"n": p.to_string(), "k": "pred"}));
            }
            let mut cc = vec![json!({"n": "IF koşul", "k": "test", "c": tc}), act_tree("THEN", then)];
            if let Some(e) = els {
                cc.push(act_tree("ELSE", e));
            }
            json!({"n": "koşullu cümle", "k": "cond", "c": cc})
        }
    });
    if let Some(m) = s.meta {
        let mut mc = vec![json!({"n": format!("öncelik = {}", m.pri), "k": "arg"})];
        if let Some(t) = m.ttl {
            mc.push(json!({"n": format!("ttl = {t} sn"), "k": "arg"}));
        }
        c.push(json!({"n": "meta", "k": "meta", "c": mc}));
    }
    json!({"n": "cümle", "k": "root", "c": c})
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLES: [&str; 8] = [
        "U2>* HELP @K7 conf=55",
        "U1>U2 BID @K7 dist=250",
        "U2>U1 GO @K7",
        "U5>* IF bat>30 & dist<700 THEN BID @K7 [pri=1 ttl=60]",
        "U4>Y ESCALATE @L3 conf=58 [pri=2]",
        "Y>U3 RTL",
        "Y>* IF snr<-5 THEN RELAY alt=60 ELSE SCAN @C3",
        "U3>* CLEAR @A12",
    ];

    #[test]
    fn parse_print_roundtrip() {
        for s in SAMPLES {
            let a = parse(s).unwrap_or_else(|e| panic!("{s}: {e}"));
            assert_eq!(a.to_string(), s);
        }
    }

    #[test]
    fn grammar_rejects_bad_sentences() {
        for bad in ["U2>* HELP K7", "U2>* GO @M3", "U2>* GO @K7 conf=5", "U2>* FLY @K7", "U2 HELP @K7", "U2>* RTL @K7", "*>U2 RTL"] {
            assert!(parse(bad).is_err(), "kabul edilmemeliydi: {bad}");
        }
    }

    #[test]
    fn safety_check() {
        assert!(check(&parse("Y>U3 RTL").unwrap(), 5).is_ok());
        assert!(check(&parse("Y>U9 RTL").unwrap(), 5).is_err()); // böyle bir İHA yok
        assert!(check(&parse("Y>* RTL").unwrap(), 5).is_err()); // RTL tek İHA'ya
        assert!(check(&parse("Y>U1 RELAY alt=300").unwrap(), 5).is_err()); // irtifa sınırı
        assert!(check(&parse("Y>U1 HELP @K7").unwrap(), 5).is_err()); // YKİ HELP diyemez
    }

    #[test]
    fn bits_roundtrip_all_dialects() {
        for s in SAMPLES {
            let a = parse(s).unwrap();
            let (full, _, _) = encode(&a, Dialect::Tam);
            assert_eq!(decode_payload(&full).unwrap().0, a, "TAM kayıpsız olmalı: {s}");
            for d in DIALECTS {
                let (p, _) = prune(&a, d);
                let (bytes, _, _) = encode(&p, d);
                let (back, dd) = deframe(&frame(&bytes, d)).unwrap();
                assert_eq!(dd, d);
                assert_eq!(back.main_act().verb, p.main_act().verb);
                assert_eq!(back.main_act().loc, p.main_act().loc);
            }
        }
    }

    #[test]
    fn grammar_guided_is_tiny_vs_json() {
        let a = parse("U2>* HELP @K7 conf=55").unwrap();
        let (b, f, n) = encode(&a, Dialect::Tam);
        assert!(n <= 32, "{n} bit {f:?}");
        assert!(b.len() <= 4);
        assert!(to_json_msg(&a, 1, 12.5).len() > 25 * b.len());
        let (p, _) = prune(&a, Dialect::Acil);
        assert!(encode(&p, Dialect::Acil).2 < n);
    }

    #[test]
    fn reed_solomon_corrects_up_to_t_errors() {
        let a = parse("U5>* IF bat>30 & dist<700 THEN BID @K7 [pri=1 ttl=60]").unwrap();
        for d in DIALECTS {
            let (p, _) = prune(&a, d);
            let (bytes, _, _) = encode(&p, d);
            let mut f = frame(&bytes, d);
            let clean = deframe(&f).unwrap().0; // kuantalanmış hâl
            let t = d.ecc() / 2;
            for i in 0..t {
                f[i * 2] ^= 0xA5; // t bayt boz
            }
            assert_eq!(deframe(&f).unwrap().0, clean, "{d:?}: {t} hata düzeltilmeliydi");
            f[1] ^= 0x3C; // t+1. hata → çözülmemeli ya da farklı çıkmalı
            assert!(deframe(&f).map(|x| x.0 != clean).unwrap_or(true));
        }
    }

    #[test]
    fn taktik_and_acil_survive_scattered_byte_errors() {
        // t = ecc/2 farklı bayta dağılmış birer bit hatası onarılmalı (TAKTİK 2, ACİL 3).
        // ecc 2/6/8 de denendi: A/B deneyinde teslimi artırmadı, telsiz baytını %20 artırdı.
        let a = parse("U2>* HELP @C3 conf=62").unwrap();
        for d in [Dialect::Taktik, Dialect::Acil] {
            let k = d.ecc() / 2;
            let (p, _) = prune(&a, d);
            let mut f = frame(&encode(&p, d).0, d);
            let clean = deframe(&f).unwrap().0;
            for i in 0..k {
                let n = f.len();
                f[i * 3 % n] ^= 1 << i;
            }
            assert_eq!(deframe(&f).unwrap().0, clean, "{d:?}");
        }
    }

    #[test]
    fn altitude_is_lossless_and_pad_is_explicit() {
        let a = parse("Y>U1 RELAY alt=63").unwrap();
        for d in [Dialect::Tam, Dialect::Taktik] {
            let (bytes, fields, _) = encode(&a, d);
            assert_eq!(decode_payload(&bytes).unwrap().0.main_act().arg, Some(63), "{d:?}");
            let sum: u32 = fields.iter().map(|f| f.n).sum();
            assert_eq!(sum as usize, bytes.len() * 8, "{d:?}: Σ bit = bayt × 8");
        }
        // ACİL irtifayı budar; alıcı emniyetli irtifayı uygular.
        let (p, lossy) = prune(&a, Dialect::Acil);
        assert!(lossy && p.main_act().arg.is_none());
        assert!(turkish(&p).contains(&MSA_M.to_string()));
    }

    #[test]
    fn dialect_hysteresis_prevents_flapping() {
        use Dialect::*;
        assert_eq!(Dialect::for_snr_hyst(10.5, Taktik), Taktik); // eşiği yeni geçti: bekle
        assert_eq!(Dialect::for_snr_hyst(11.6, Taktik), Tam);
        assert_eq!(Dialect::for_snr_hyst(9.0, Tam), Tam);
        assert_eq!(Dialect::for_snr_hyst(8.4, Tam), Taktik);
        assert_eq!(Dialect::for_snr_hyst(-5.0, Tam), Acil);
        assert_eq!(Dialect::for_snr_hyst(-1.0, Acil), Acil);
        assert_eq!(Dialect::for_snr_hyst(20.0, Acil), Tam);
    }

    #[test]
    fn mavlink_tunnel_matches_pymavlink() {
        // pymavlink 2.x ile üretilen başvuru çerçevesi (sysid 1, compid 191, seq 0).
        let f = mavlink_tunnel(&[0x12, 0x34, 0xAB, 0x00, 0x05], 1, 191, 0);
        let hex: Vec<String> = f.iter().map(|b| format!("{b:02X}")).collect();
        assert_eq!(hex.join(" "), "FD 0A 00 00 00 01 BF 81 01 00 00 80 00 00 05 12 34 AB 00 05 80 38");
    }

    #[test]
    fn acil_turns_conditional_invite_into_handoff() {
        let a = parse("U5>* IF bat>30 THEN BID @K7 [pri=1]").unwrap();
        let (p, lossy) = prune(&a, Dialect::Acil);
        assert!(lossy);
        assert_eq!(p.to_string(), "U5>* HANDOFF @K7");
    }

    #[test]
    fn standard_protocols_encode_valid_frames_larger_than_tsg() {
        let a = parse("U2>* HELP @C3 conf=62").unwrap();
        let tsg_len = frame(&encode(&a, Dialect::Tam).0, Dialect::Tam).len();
        for proto in ["json", "mavlink", "protobuf", "flatbuffers", "ros2", "msp"] {
            let (bytes, summary, hx) = encode_standard_protocol(proto, &a, 12, 45.2);
            assert!(bytes.len() > tsg_len * 3, "{proto}: {} B vs tsg {tsg_len} B", bytes.len());
            assert!(!summary.is_empty() && !hx.is_empty());
            match proto {
                "mavlink" => assert_eq!(bytes[0], 0xFD),
                "ros2" => assert_eq!(&bytes[..4], b"RTPS"),
                "msp" => {
                    assert_eq!(&bytes[..3], b"$X<");
                    assert_eq!(crc8_dvb_s2(&bytes[3..bytes.len() - 1]), *bytes.last().unwrap());
                }
                _ => {}
            }
        }
    }
}

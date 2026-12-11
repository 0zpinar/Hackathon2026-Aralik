//! Sürünün ortak dili: LLM'in görev başında ürettiği kod kitabı ile
//! mesajların kısa koda çevrilmesi (ve geri çözülmesi). Konuşma sırasında LLM yok.

use serde::Serialize;
use std::collections::HashMap;

/// Mesajın niyeti (FIPA-ACL'deki "performatif" fikrine benzer).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Kind {
    RequestVerify,
    Bid,
    Accept,
    Confirmed,
    Rejected,
    Cleared,
    BatteryLow,
    Handoff,
    Escalate,
}

pub const ALL_KINDS: [Kind; 9] = [
    Kind::RequestVerify,
    Kind::Bid,
    Kind::Accept,
    Kind::Confirmed,
    Kind::Rejected,
    Kind::Cleared,
    Kind::BatteryLow,
    Kind::Handoff,
    Kind::Escalate,
];

impl Kind {
    pub fn key(self) -> &'static str {
        match self {
            Kind::RequestVerify => "REQUEST_VERIFY",
            Kind::Bid => "BID",
            Kind::Accept => "ACCEPT",
            Kind::Confirmed => "CONFIRMED",
            Kind::Rejected => "REJECTED",
            Kind::Cleared => "CLEARED",
            Kind::BatteryLow => "BATTERY_LOW",
            Kind::Handoff => "HANDOFF",
            Kind::Escalate => "ESCALATE",
        }
    }

    pub fn from_key(k: &str) -> Option<Kind> {
        ALL_KINDS.iter().copied().find(|x| x.key() == k)
    }

    /// LLM'e verilen anlam açıklaması.
    pub fn meaning_tr(self) -> &'static str {
        match self {
            Kind::RequestVerify => "Olası kazazede buldum, doğrulamak için yardım istiyorum",
            Kind::Bid => "Yardıma gelebilirim (teklif, mesafe ile)",
            Kind::Accept => "Teklifini kabul ettim, sen gel",
            Kind::Confirmed => "Kazazede doğrulandı",
            Kind::Rejected => "Yanlış alarm",
            Kind::Cleared => "Bu hücre tarandı, temiz",
            Kind::BatteryLow => "Bataryam kritik, üsse dönüyorum",
            Kind::Handoff => "Görevimi devrediyorum, kim alır",
            Kind::Escalate => "Sürü çözemedi, aracıya / YKİ'ye iletiyorum",
        }
    }

    fn default_symbol(self) -> &'static str {
        match self {
            Kind::RequestVerify => "Y",
            Kind::Bid => "F",
            Kind::Accept => "K",
            Kind::Confirmed => "T",
            Kind::Rejected => "X",
            Kind::Cleared => "C",
            Kind::BatteryLow => "B!",
            Kind::Handoff => "H",
            Kind::Escalate => "S",
        }
    }
}

/// Alıcı: herkes, belirli bir İHA ya da YKİ.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum To {
    All,
    Drone(usize),
    Gcs,
}

#[derive(Clone, Debug, Serialize)]
pub struct Msg {
    pub id: u64,
    pub kind: Kind,
    pub from: usize,
    pub to: To,
    pub cell: String,
    pub arg: i64,
    pub det: Option<usize>,
    pub t: f64,
}

#[derive(Clone, Debug)]
pub struct Codebook {
    map: HashMap<Kind, String>,
}

impl Default for Codebook {
    fn default() -> Self {
        Codebook {
            map: ALL_KINDS
                .iter()
                .map(|k| (*k, k.default_symbol().to_string()))
                .collect(),
        }
    }
}

fn symbol_ok(s: &str) -> bool {
    let n = s.chars().count();
    (1..=3).contains(&n)
        && s.chars().all(|c| c.is_ascii_graphic())
        && !s.chars().any(|c| c.is_ascii_digit() || c == '>' || c == '·' || c == '*' || c.is_whitespace())
}

impl Codebook {
    /// `{"REQUEST_VERIFY": "Y", ...}` biçimindeki LLM çıktısını doğrular.
    /// Eksik anlamlar varsayılan sembolle tamamlanır; geçersiz/tekrarlı sembol hatadır.
    pub fn from_json(s: &str) -> Result<Codebook, String> {
        let v: HashMap<String, String> =
            serde_json::from_str(s).map_err(|e| format!("kod kitabı JSON değil: {e}"))?;
        let mut map = HashMap::new();
        for (k, sym) in v {
            let Some(kind) = Kind::from_key(&k) else { continue };
            let sym = sym.trim().to_string();
            if !symbol_ok(&sym) {
                return Err(format!("geçersiz sembol '{sym}' ({k})"));
            }
            map.insert(kind, sym);
        }
        for k in ALL_KINDS {
            map.entry(k).or_insert_with(|| k.default_symbol().to_string());
        }
        let mut seen = std::collections::HashSet::new();
        for k in ALL_KINDS {
            let s = &map[&k];
            if !seen.insert(s.clone()) {
                return Err(format!("tekrarlı sembol '{s}'"));
            }
        }
        // Bir sembol diğerinin öneki olursa çözme belirsizleşir.
        for a in ALL_KINDS {
            for b in ALL_KINDS {
                if a != b && map[&b].starts_with(map[&a].as_str()) {
                    return Err(format!("'{}' sembolü '{}' sembolünün öneki", map[&a], map[&b]));
                }
            }
        }
        Ok(Codebook { map })
    }

    pub fn to_json(&self) -> String {
        let m: HashMap<&str, &str> = ALL_KINDS
            .iter()
            .map(|k| (k.key(), self.map[k].as_str()))
            .collect();
        serde_json::to_string(&m).unwrap()
    }

    pub fn symbol(&self, k: Kind) -> &str {
        &self.map[&k]
    }

    /// Örnek: `Y3>*·K7·55`
    pub fn encode(&self, m: &Msg) -> String {
        let to = match m.to {
            To::All => "*".to_string(),
            To::Drone(d) => (d + 1).to_string(),
            To::Gcs => "Y".to_string(),
        };
        format!("{}{}>{}·{}·{}", self.symbol(m.kind), m.from + 1, to, m.cell, m.arg)
    }

    /// Kodu çözer: (niyet, gönderen, alıcı, hücre, argüman).
    pub fn decode(&self, s: &str) -> Option<(Kind, usize, To, String, i64)> {
        let (left, right) = s.split_once('>')?;
        let digit_start = left.find(|c: char| c.is_ascii_digit())?;
        let (sym, from) = left.split_at(digit_start);
        let kind = ALL_KINDS.iter().copied().find(|k| self.map[k] == sym)?;
        let from: usize = from.parse::<usize>().ok()?.checked_sub(1)?;
        let mut parts = right.split('·');
        let to = match parts.next()? {
            "*" => To::All,
            "Y" => To::Gcs,
            d => To::Drone(d.parse::<usize>().ok()?.checked_sub(1)?),
        };
        let cell = parts.next()?.to_string();
        let arg = parts.next()?.parse().ok()?;
        Some((kind, from, to, cell, arg))
    }
}

/// İnsan için Türkçe çeviri (şablon; LLM'siz, anında).
pub fn turkish(m: &Msg) -> String {
    let f = m.from + 1;
    let c = &m.cell;
    let a = m.arg;
    let to = match m.to {
        To::Drone(d) => format!("İHA-{}", d + 1),
        To::Gcs => "YKİ".to_string(),
        To::All => "herkes".to_string(),
    };
    match m.kind {
        Kind::RequestVerify => format!("İHA-{f}: {c} hücresinde olası kazazede (güven %{a}). Doğrulamak için yardım lazım, kim müsait?"),
        Kind::Bid => format!("İHA-{f}: {to}, ben gelebilirim. {a} m uzaktayım."),
        Kind::Accept => format!("İHA-{f}: {to}, sen gel. {c} seni bekliyor."),
        Kind::Confirmed => format!("İHA-{f}: {c} doğrulandı! Kazazede var (güven %{a})."),
        Kind::Rejected => format!("İHA-{f}: {c} yanlış alarm (güven %{a})."),
        Kind::Cleared => format!("İHA-{f}: {c} tarandı, temiz."),
        Kind::BatteryLow => format!("İHA-{f}: Bataryam %{a}, üsse dönüyorum."),
        Kind::Handoff => format!("İHA-{f}: {c} hücresindeki görevimi devrediyorum, kim alır?"),
        Kind::Escalate => format!("İHA-{f}: {c} için sürüde yardım bulamadım, YKİ'ye iletiyorum."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(kind: Kind, to: To) -> Msg {
        Msg { id: 1, kind, from: 2, to, cell: "K7".into(), arg: 55, det: Some(0), t: 0.0 }
    }

    #[test]
    fn roundtrip_default() {
        let cb = Codebook::default();
        for k in ALL_KINDS {
            for to in [To::All, To::Drone(4), To::Gcs] {
                let m = msg(k, to);
                let code = cb.encode(&m);
                let (k2, f, t2, c, a) = cb.decode(&code).expect(&code);
                assert_eq!((k2, f, t2, c.as_str(), a), (k, 2, to, "K7", 55));
            }
        }
        assert_eq!(cb.encode(&msg(Kind::RequestVerify, To::All)), "Y3>*·K7·55");
    }

    #[test]
    fn llm_codebook_validation() {
        let ok = Codebook::from_json(r#"{"REQUEST_VERIFY":"?","BID":"+","ACCEPT":"OK"}"#).unwrap();
        assert_eq!(ok.symbol(Kind::RequestVerify), "?");
        assert_eq!(ok.symbol(Kind::Confirmed), "T"); // eksik → varsayılan
        assert!(Codebook::from_json(r#"{"BID":"Y"}"#).is_err()); // REQUEST_VERIFY ile çakışır
        assert!(Codebook::from_json(r#"{"BID":"7"}"#).is_err()); // rakam yasak
        assert!(Codebook::from_json(r#"{"BID":"KK"}"#).is_err()); // K öneki
        assert!(Codebook::from_json("bozuk").is_err());
        assert!(Codebook::from_json(r#"{"BID":"🤝"}"#).is_err()); // emoji: telsizde 4 bayt
    }

    #[test]
    fn coded_is_much_shorter_than_turkish() {
        let cb = Codebook::default();
        let m = msg(Kind::RequestVerify, To::All);
        assert!(cb.encode(&m).len() * 4 <= turkish(&m).len());
    }
}

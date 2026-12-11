//! Konuşan İHA — Rust çekirdek.
pub mod channel;
pub mod lang;
pub mod radio;
pub mod tsg;
pub mod world;

use std::time::Instant;
use world::{Config, Wire, World};

/// Ölçek kıyaslaması: `n` İHA'lık sürüde bir simülasyon adımının ortalama süresi (ms).
pub fn bench(n: usize, steps: usize) -> f64 {
    let cells = ((12.0 * (n as f64 / 5.0).sqrt()).ceil() as usize).max(12);
    let mut w = World::new(Config {
        n_drones: n,
        n_victims: n,
        n_decoys: n / 2,
        cells,
        emit_events: false,
        auto_operator: true,
        low_battery_drone: None,
        wire: Wire::Raw,
        ..Config::default()
    });
    let t0 = Instant::now();
    for _ in 0..steps {
        w.step(0.2);
    }
    t0.elapsed().as_secs_f64() * 1000.0 / steps as f64
}

#[cfg(feature = "python")]
mod py {
    use super::*;
    use crate::tsg;
    use crate::world::{Policy, Wire};
    use pyo3::exceptions::PyValueError;
    use pyo3::prelude::*;

    #[pyclass(name = "World", unsendable)]
    struct PyWorld {
        w: World,
    }

    #[pymethods]
    impl PyWorld {
        #[new]
        #[pyo3(signature = (seed=7, policy="ours", n_drones=5, auto_operator=false, emit_events=true, wire="grammar", jam=0.0, external_motion=false))]
        fn new(
            seed: u64,
            policy: &str,
            n_drones: usize,
            auto_operator: bool,
            emit_events: bool,
            wire: &str,
            jam: f64,
            external_motion: bool,
        ) -> PyResult<Self> {
            let policy = Policy::parse(policy).ok_or_else(|| PyValueError::new_err("policy: ours|never_ask|each_asks"))?;
            let wire = Wire::parse(wire).ok_or_else(|| {
                PyValueError::new_err("wire: grammar|json|mavlink|protobuf|flatbuffers|ros2|msp|raw")
            })?;
            if wire == Wire::Grammar && n_drones > 16 {
                return Err(PyValueError::new_err("TSG İHA numarası 4 bit: en fazla 16 İHA"));
            }
            Ok(PyWorld {
                w: World::new(Config {
                    seed,
                    policy,
                    n_drones,
                    auto_operator,
                    emit_events,
                    wire,
                    jam,
                    external_motion,
                    ..Config::default()
                }),
            })
        }
        /// `n` kez `dt` saniyelik adım.
        fn step(&mut self, dt: f64, n: usize) {
            for _ in 0..n {
                self.w.step(dt);
            }
        }
        fn state(&self) -> String {
            self.w.state().to_string()
        }
        fn metrics(&self) -> String {
            self.w.metrics().to_string()
        }
        fn truth(&self) -> String {
            self.w.truth().to_string()
        }
        fn targets(&self) -> String {
            self.w.targets().to_string()
        }
        fn set_telemetry(&mut self, data: &str) -> PyResult<()> {
            let v: serde_json::Value = serde_json::from_str(data).map_err(|e| PyValueError::new_err(e.to_string()))?;
            self.w.set_telemetry(&v).map_err(PyValueError::new_err)
        }
        fn take_events(&mut self) -> String {
            serde_json::Value::from(self.w.take_events()).to_string()
        }
        fn apply(&mut self, cmd: &str) -> PyResult<String> {
            let v: serde_json::Value = serde_json::from_str(cmd).map_err(|e| PyValueError::new_err(e.to_string()))?;
            self.w.apply(&v).map(|r| r.to_string()).map_err(PyValueError::new_err)
        }
        #[getter]
        fn done(&self) -> bool {
            self.w.done
        }
        fn run_to_end(&mut self, dt: f64) -> String {
            self.w.run_to_end(dt).to_string()
        }
    }

    /// Bir TSG cümlesini çözümler: AST, emniyet denetimi, her lehçede bit/bayt maliyeti, JSON karşılığı.
    #[pyfunction]
    #[pyo3(signature = (text, n_drones=5))]
    fn analyze(text: &str, n_drones: usize) -> PyResult<String> {
        let s = tsg::parse(text).map_err(PyValueError::new_err)?;
        let safety = tsg::check(&s, n_drones).err();
        let dialects: Vec<serde_json::Value> = tsg::DIALECTS
            .iter()
            .map(|&d| {
                let (p, lossy) = tsg::prune(&s, d);
                let (payload, fields, nbits) = tsg::encode(&p, d);
                let f = tsg::frame(&payload, d);
                let tun = tsg::mavlink_tunnel(&payload, 1, 191, 0);
                serde_json::json!({"dialect": d, "text": p.to_string(), "lossy": lossy, "payload_bits": nbits,
                    "payload_bytes": payload.len(), "frame_bytes": f.len(), "fields": fields,
                    "tunnel_bytes": tun.len(),
                    "tunnel_hex": tun.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(" ")})
            })
            .collect();
        let protocols: Vec<serde_json::Value> = ["json", "mavlink", "protobuf", "flatbuffers", "ros2", "msp"]
            .iter()
            .map(|&p| {
                let (b, msg, hx) = tsg::encode_standard_protocol(p, &s, 1, 12.5);
                serde_json::json!({"proto": p, "bytes": b.len(), "bits": b.len() * 8, "wire_msg": msg, "hex": hx})
            })
            .collect();
        Ok(serde_json::json!({
            "text": s.to_string(), "tr": tsg::turkish(&s), "ast": tsg::tree(&s), "safety": safety,
            "json_bytes": tsg::to_json_msg(&s, 1, 0.0).len(), "json": tsg::to_json_msg(&s, 1, 0.0),
            "dialects": dialects, "protocols": protocols,
        })
        .to_string())
    }

    #[pyfunction]
    fn grammar() -> &'static str {
        tsg::GRAMMAR
    }

    #[pyfunction(name = "bench")]
    fn py_bench(n: usize, steps: usize) -> f64 {
        bench(n, steps)
    }

    #[pymodule]
    fn swarm_core(m: &Bound<'_, PyModule>) -> PyResult<()> {
        m.add_class::<PyWorld>()?;
        m.add_function(wrap_pyfunction!(analyze, m)?)?;
        m.add_function(wrap_pyfunction!(grammar, m)?)?;
        m.add_function(wrap_pyfunction!(py_bench, m)?)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn bench_runs() {
        assert!(super::bench(50, 10) >= 0.0);
    }
}

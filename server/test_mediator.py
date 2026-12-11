"""LLM kapalıyken (LLM_OFF=1) tüm yedek yolların çalıştığını doğrular."""
import json
import os

os.environ["LLM_OFF"] = "1"

import swarm_core  # noqa: E402

import mediator  # noqa: E402


def validate(c):
    a = json.loads(swarm_core.analyze(c))
    if a["safety"]:
        raise ValueError(a["safety"])


def test_analyze_reports_ast_dialects_and_safety():
    a = json.loads(swarm_core.analyze("U5>* IF bat>30 & dist<700 THEN BID @K7 [pri=1 ttl=60]"))
    sizes = [d["frame_bytes"] for d in a["dialects"]]
    assert a["json_bytes"] > 10 * sizes[0]
    assert a["dialects"][2]["text"] == "U5>* HANDOFF @K7"
    assert json.loads(swarm_core.analyze("Y>U1 RELAY alt=300"))["safety"]


def test_single_escalation_with_free_drone_is_resolved_without_asking():
    esc = [{"det": 3, "cell": "K7", "conf": 55, "owner": 1, "x": 0, "y": 0}]
    out = mediator.start_escalation("t1", esc, {"free_pos": {2: (100, 100)}, "low": []})
    assert "question" not in out
    assert out["actions"] == [{"type": "verify", "dets": [3]}]


def test_single_escalation_with_far_drone_asks_gcs():
    esc = [{"det": 3, "cell": "K7", "conf": 55, "owner": 1, "x": 0, "y": 0}]
    out = mediator.start_escalation("t1b", esc, {"free_pos": {2: (900, 900)}, "low": []})
    assert "K7" in out["question"] and [o["id"] for o in out["options"]] == ["all", "skip"]


def test_batch_asks_one_question_then_applies_answer():
    esc = [{"det": 1, "cell": "B2", "conf": 50, "owner": 0, "x": 0, "y": 0}, {"det": 4, "cell": "F9", "conf": 70, "owner": 3, "x": 50, "y": 50}]
    q = mediator.start_escalation("t2", esc, {"free_pos": {}, "low": [5]})
    assert "B2" in q["question"] and len(q["options"]) == 3
    res = mediator.answer_escalation("t2", "top")
    assert res["actions"][0] == {"type": "verify", "dets": [4]}  # en yüksek güven önce
    assert res["actions"][1] == {"type": "dismiss", "dets": [1]}


def test_command_rule_fallback_produces_valid_sentences():
    assert mediator.command_to_sentences("Önce C3 ve D4 hücrelerini tarayın", validate)[0] == ["Y>* SCAN @C3 [pri=1]", "Y>* SCAN @D4 [pri=1]"]
    assert mediator.command_to_sentences("İHA-2 üsse dönsün", validate)[0] == ["Y>U2 RTL"]
    assert mediator.command_to_sentences("İHA-9 üsse dönsün", validate)[0] == []  # emniyet: böyle İHA yok
    assert mediator.command_to_sentences("merhaba", validate)[0] == []


def test_world_accepts_mediator_actions():
    w = swarm_core.World()
    w.step(0.2, 300)
    w.apply(json.dumps({"type": "verify", "dets": [0]}))
    out = json.loads(w.apply(json.dumps({"type": "say", "text": "Y>U2 RTL"})))
    assert out["text"] == "Y>U2 RTL"
    w.apply(json.dumps({"type": "link", "up": False}))
    assert json.loads(w.state())["gcs"]["link"] is False


def test_sitl_projection_and_external_motion_bridge():
    import sitl

    origin = {"lat": 36.1985, "lon": 36.1525}
    lat, lon = sitl.meters_to_latlon(origin, 250.0, -30.0)
    x, y = sitl.latlon_to_meters(origin, lat, lon)
    assert abs(x - 250.0) < 0.01 and abs(y - (-30.0)) < 0.01
    assert [sitl.cruise_alt_m(i) for i in range(5)] == [30.0, 35.0, 40.0, 45.0, 50.0]

    w = swarm_core.World(seed=17, external_motion=True)
    tgts = json.loads(w.targets())
    assert len(tgts) == 5 and tgts[0]["x"] is not None
    w.set_telemetry(json.dumps([{"id": 0, "x": tgts[0]["x"], "y": tgts[0]["y"]}, {"id": 4, "crashed": True}]))
    w.step(0.1, 1)
    st = json.loads(w.state())
    assert len(st["covered"]) >= 1
    assert st["drones"][4]["state"] == "crashed"


def test_protocols_summary_includes_all_six_protocols():
    import protocols

    summary = protocols.get_protocols_summary()
    ids = [p["id"] for p in summary["protocols"]]
    assert ids == ["json", "mavlink", "protobuf", "flatbuffers", "ros2", "msp"]
    for p in summary["protocols"]:
        assert p["sample_bytes"] > summary["ours"]["tam_bytes"]
        assert p["stats_by_noise"]["85"]["loss_pct"] > summary["ours"]["stats_by_noise"]["85"]["loss_pct"]


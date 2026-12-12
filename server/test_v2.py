"""Konuşan İHA 2.0 — TSG v2, LangGraph planlayıcı ve filo birim testleri."""
import os

os.environ["LLM_OFF"] = "1"

import fleet  # noqa: E402
import planner  # noqa: E402
import tsg  # noqa: E402


def test_tsg_parse_pack_and_safety():
    info = tsg.analyze("Y>U1 GOTO @x-45,y-26 alt=35 [pri=1]")
    assert info["safety_ok"] is True
    assert info["frame_bytes"] <= 10
    assert info["json_bytes"] > info["frame_bytes"] * 10
    assert "İHA-1" in info["tr"]

    # Emniyet: 500 m irtifa reddedilmeli
    bad_alt = tsg.analyze("Y>U1 GOTO @x0,y0 alt=500")
    assert bad_alt["safety_ok"] is False
    assert any("İrtifa" in e for e in bad_alt["safety_errors"])

    # Emniyet: geofence dışı reddedilmeli
    bad_geo = tsg.analyze("Y>U1 GOTO @x400,y0 alt=35")
    assert bad_geo["safety_ok"] is False


def test_triangle_plan_assigns_3_of_5_and_executes():
    fm = fleet.FleetManager(mode="internal")
    st = fm.snapshot()
    plan = planner.run_plan("Üçgen oluşturun", st["drones"], st["active_formation"])
    assert plan["approved"] is True
    assert len(plan["selected_ids"]) == 3
    assert len(plan["standby_ids"]) == 2
    assert plan["new_formation"]["shape"] == "TRIANGLE"
    assert len(plan["trace"]) == 5

    fm.apply_plan(plan)
    # Fizik adımlarıyla 3 İHA üçgene ulaşmalı
    for _ in range(250):
        fm.step(0.1)
    after = fm.snapshot()
    assert any(m["verb"] == "ARRIVED" for m in after["messages"])


def test_rtl_repairs_active_triangle_automatically():
    fm = fleet.FleetManager(mode="internal")
    p1 = planner.run_plan("Üçgen oluşturun", fm.snapshot()["drones"], None)
    fm.apply_plan(p1)
    leaving = p1["selected_ids"][1]
    p2 = planner.run_plan(f"İHA-{leaving} üsse dönsün ama üçgen bozulmasın", fm.snapshot()["drones"], fm.active_formation)
    assert p2["approved"] is True
    assert leaving not in p2["new_formation"]["members"]
    assert len(p2["new_formation"]["members"]) == 3
    assert any(s["text"].startswith(f"Y>U{leaving} RTL") for s in p2["sentences"])


def test_safety_gate_rejects_500m_and_collision():
    fm = fleet.FleetManager(mode="internal")
    st = fm.snapshot()

    p_alt = planner.run_plan("İHA-1 500 metreye çıksın", st["drones"], None)
    assert p_alt["approved"] is False
    assert any("İrtifa" in e for e in p_alt["safety"]["errors"])

    p_col = planner.run_plan("Hepsi aynı noktaya gidip çarpışsın", st["drones"], None)
    assert p_col["approved"] is False
    assert any("Çarpışma" in e for e in p_col["safety"]["errors"])


def test_sar_mission_scans_and_detects_targets():
    # Yeni SCAN ve FOUND fiilleri de 8 bayt/emniyet sınırında çalışmalı
    scan_info = tsg.analyze("Y>U1 SCAN @x-90,y-70 alt=35 [pri=1]")
    assert scan_info["safety_ok"] is True
    assert scan_info["frame_bytes"] == 8
    found_info = tsg.analyze("U2>* FOUND @x-52,y18")
    assert found_info["safety_ok"] is True
    assert "kazazede" in found_info["tr"]

    fm = fleet.FleetManager(mode="internal")
    p = planner.run_plan("Arama kurtarma moduna geçin", fm.snapshot()["drones"], None)
    assert p["approved"] is True
    assert p["new_mission"]["type"] == "SAR"
    assert len(p["selected_ids"]) == 5

    fm.apply_plan(p)
    # 30 saniyelik simülasyonda dronlar koridorları tarayıp kazazede tespit etmeli
    for _ in range(300):
        fm.step(0.1)
    after = fm.snapshot()
    assert after["active_mission"]["type"] == "SAR"
    assert after["active_mission"]["found_count"] >= 1
    assert any(m["verb"] == "FOUND" for m in after["messages"])


def test_patrol_and_disperse_modes():
    fm = fleet.FleetManager(mode="internal")
    p_patrol = planner.run_plan("Çevre devriyesine geçin", fm.snapshot()["drones"], None)
    assert p_patrol["approved"] is True
    assert p_patrol["new_mission"]["type"] == "PATROL"
    fm.apply_plan(p_patrol)
    for _ in range(120):
        fm.step(0.1)
    assert all(d["scanning"] for d in fm.snapshot()["drones"])

    p_disp = planner.run_plan("Keşif için sektörlere dağılın", fm.snapshot()["drones"], None)
    assert p_disp["approved"] is True
    assert p_disp["new_mission"]["type"] == "DISPERSE"


def test_unsupported_commands_are_rejected_without_hallucinating():
    fm = fleet.FleetManager(mode="internal")
    # Önce geçerli bir üçgen kuralım; desteklenmeyen komut mevcut formasyonu bozmamalı
    p_tri = planner.run_plan("Üçgen oluşturun", fm.snapshot()["drones"], None)
    assert p_tri["approved"] is True
    fm.apply_plan(p_tri)
    before_msgs = len(fm.messages)

    for bad_cmd in ("Yıldız çiz", "Kalp şekli oluşturun", "Takla atın", "Kahve yap"):
        p = planner.run_plan(bad_cmd, fm.snapshot()["drones"], fm.active_formation)
        assert p["approved"] is False, f"Reddedilmeliydi: {bad_cmd}"
        assert p["intent"]["kind"] == "unsupported"
        assert p["sentences"] == []
        assert p["assignments"] == []
        assert p["trace"][-1]["node"] == "reject_unsupported"
        assert p["trace"][-1]["status"] == "rejected"
        # apply_plan onaylanmayan planı asla uygulamamalı
        emitted = fm.apply_plan(p)
        assert emitted == []
        assert fm.active_formation["shape"] == "TRIANGLE"
        assert len(fm.messages) == before_msgs


def test_chained_command_sequence_runs_and_rejects_bad_step():
    fm = fleet.FleetManager(mode="internal")
    # 1. Geçerli 3 aşamalı zincir: Üçgen → Keşif → Kare
    p = planner.run_plan(
        "Önce üçgen oluşturun sonra keşif yapın sonra kare oluşturun",
        fm.snapshot()["drones"],
        None,
    )
    assert p["approved"] is True
    assert p["intent"]["kind"] == "sequence"
    assert len(p["sequence"]) == 3
    assert [s["label"] for s in p["sequence"]] == ["Üçgen", "Keşif Yayılımı", "Kare"]

    fm.apply_plan(p)
    assert fm.active_formation["shape"] == "TRIANGLE"
    # Adım 1 (Üçgen) + 3.5s bekleme → Adım 2 (Keşif Yayılımı) otomatik başlamalı
    for _ in range(180):
        fm.step(0.1)
    assert fm.active_mission is not None
    assert fm.active_mission["type"] == "DISPERSE"
    assert fm.snapshot()["active_sequence"]["current"] == 2

    # Adım 2 (Keşif 12s) → Adım 3 (Kare) otomatik başlamalı
    for _ in range(130):
        fm.step(0.1)
    assert fm.active_formation is not None
    assert fm.active_formation["shape"] == "SQUARE"
    assert fm.snapshot()["active_sequence"]["current"] == 3

    # 2. Zincirin bir adımında desteklenmeyen komut ("yıldız çiz") varsa tüm zincir reddedilmeli
    p_bad = planner.run_plan("Önce üçgen oluşturun sonra yıldız çiz", fm.snapshot()["drones"], fm.active_formation)
    assert p_bad["approved"] is False
    assert p_bad["sentences"] == []

    # 3. Zincirin bir adımında emniyet ihlali (500 m) varsa tüm zincir reddedilmeli
    p_unsafe = planner.run_plan("Önce üçgen oluşturun sonra İHA-1 500 metreye çıksın", fm.snapshot()["drones"], fm.active_formation)
    assert p_unsafe["approved"] is False
    assert p_unsafe["sentences"] == []


def test_drone_crash_in_triangle_triggers_spare_takeover():
    fm = fleet.FleetManager(mode="internal")
    p1 = planner.run_plan("Üçgen oluşturun", fm.snapshot()["drones"], None)
    assert p1["approved"] is True
    fm.apply_plan(p1)
    # Üçgen köşelerine ulaşsınlar (canlı demo gerçeği)
    for _ in range(250):
        fm.step(0.1)

    fallen = p1["selected_ids"][1]
    st = fm.snapshot()
    p2 = planner.run_plan(f"İHA-{fallen} düştü", st["drones"], st["active_formation"], st["active_mission"])
    assert p2["approved"] is True
    assert p2["crashed_id"] == fallen
    assert fallen not in p2["new_formation"]["members"]
    assert len(p2["new_formation"]["members"]) == 3
    assert any("[pri=3]" in s["text"] for s in p2["sentences"])

    fm.apply_plan(p2)
    for _ in range(60):
        fm.step(0.1)
    after = fm.snapshot()
    fallen_drone = after["drones"][fallen - 1]
    assert fallen_drone["state"] == "crashed"
    assert fallen_drone["z"] <= 0.5
    assert fallen_drone["mode"] == "FAILSAFE"


def test_drone_crash_in_sar_redistributes_corridors_and_keeps_targets():
    fm = fleet.FleetManager(mode="internal")
    p1 = planner.run_plan("Arama kurtarma moduna geçin", fm.snapshot()["drones"], None)
    assert p1["approved"] is True
    fm.apply_plan(p1)
    for _ in range(260):
        fm.step(0.1)
    before = fm.snapshot()
    found_before = before["active_mission"]["found_count"]
    assert found_before >= 1

    p2 = planner.run_plan("İHA-2 düştü, diğerleri görevi devralsın", before["drones"], before["active_formation"], before["active_mission"])
    assert p2["approved"] is True
    assert p2["crashed_id"] == 2
    assert len(p2["selected_ids"]) == 4
    assert 2 not in p2["selected_ids"]
    assert p2["new_mission"]["type"] == "SAR"

    fm.apply_plan(p2)
    mid = fm.snapshot()
    # Önceden bulunan kazazedeler sıfırlanmamalı
    assert mid["active_mission"]["found_count"] >= found_before
    assert mid["drones"][1]["state"] == "crashed"

    # Sonraki komutta düşmüş İHA tekrar havalanmamalı
    p3 = planner.run_plan("Çevre devriyesine geçin", mid["drones"], mid["active_formation"], mid["active_mission"])
    assert p3["approved"] is True
    assert 2 not in p3["selected_ids"]
    assert 2 not in p3["standby_ids"]
    fm.apply_plan(p3)
    for _ in range(40):
        fm.step(0.1)
    assert fm.snapshot()["drones"][1]["state"] == "crashed"


def test_chained_triangle_then_crash_sequence():
    fm = fleet.FleetManager(mode="internal")
    p = planner.run_plan("Önce üçgen oluşturun, sonra İHA-2 düşsün", fm.snapshot()["drones"], None)
    assert p["approved"] is True
    assert p["intent"]["kind"] == "sequence"
    assert len(p["sequence"]) == 2
    fm.apply_plan(p)
    assert fm.active_formation["shape"] == "TRIANGLE"

    # 1. aşama yerleşip 3.5s bekledikten sonra 2. aşama (İHA-2 düşüşü + yedek devralma) otomatik başlamalı
    for _ in range(260):
        fm.step(0.1)
    after = fm.snapshot()
    assert after["active_sequence"]["current"] == 2
    assert after["drones"][1]["state"] == "crashed"
    assert after["active_formation"] is not None
    assert after["active_formation"]["shape"] == "TRIANGLE"
    assert 2 not in after["active_formation"]["members"]
    assert len(after["active_formation"]["members"]) == 3


def test_reset_restores_initial_positions_and_clears_trails_and_crashes():
    fm = fleet.FleetManager(mode="internal")
    p = planner.run_plan("Üçgen oluşturun", fm.snapshot()["drones"], None)
    fm.apply_plan(p)
    for _ in range(120):
        fm.step(0.1)
    fm.crash_drone(2)
    assert fm.drones[1].state == "crashed"

    fm.reset("internal")
    snap = fm.snapshot()
    assert snap["active_formation"] is None
    assert snap["active_mission"] is None
    assert snap["active_sequence"] is None
    for i, d in enumerate(snap["drones"]):
        ix, iy, iz = fleet.INITIAL_POSITIONS[i]
        assert (d["x"], d["y"], d["z"]) == (ix, iy, iz)
        assert d["state"] == "hover"
        assert d["trail"] == []

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { FleetState } from "./types";

export type CamPreset = "iso" | "top" | "low";

// Loumi paletiyle uyumlu rafine İHA vurgu renkleri (lila, grafit-mavi, adaçayı, sıcak mercan, erik)
export const LOUMI_DRONE_COLORS = ["#8b6be0", "#1e201f", "#4a8b7c", "#d96b43", "#6b5ca5"];

// Simülasyon (x=Doğu, y=Kuzey, z=İrtifa) → Three.js (X=x, Y=z, Z=-y)
const to3D = (x: number, y: number, z: number) => new THREE.Vector3(x, z, -y);

// Loumi estetiğinde açık tonlu mimari 3B şehir maketi (merkez ve güney pisti ferah ve açık)
function buildArchitecturalCity(scene: THREE.Scene) {
  const grp = new THREE.Group();
  const blockMat = new THREE.MeshStandardMaterial({
    color: 0xefedf5,
    roughness: 0.85,
    metalness: 0.04,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: 0xe6e1f4,
    roughness: 0.78,
    metalness: 0.08,
  });
  const edgeMat = new THREE.LineBasicMaterial({ color: 0xcbc4dd, transparent: true, opacity: 0.7 });

  let seed = 42;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let i = 0; i < 64; i++) {
    const bx = (rnd() - 0.5) * 440;
    const bz = (rnd() - 0.5) * 440;
    if (Math.hypot(bx, bz) < 96) continue;
    if (bz > 68 && Math.abs(bx) < 95) continue;
    const w = 14 + rnd() * 24;
    const d = 14 + rnd() * 24;
    const h = 10 + rnd() * 34;
    const geom = new THREE.BoxGeometry(w, h, d);
    const mesh = new THREE.Mesh(geom, i % 4 === 0 ? accentMat : blockMat);
    mesh.position.set(bx, h / 2, bz);
    grp.add(mesh);

    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geom), edgeMat);
    edges.position.copy(mesh.position);
    grp.add(edges);
  }
  scene.add(grp);
}

function buildDroneMesh(colorHex: string) {
  const root = new THREE.Group();
  const col = new THREE.Color(colorHex);

  // Mat kömür gövde (Loumi #1e201f)
  const body = new THREE.Mesh(
    new THREE.OctahedronGeometry(2.6, 1),
    new THREE.MeshStandardMaterial({ color: 0x1e201f, roughness: 0.35, metalness: 0.45 }),
  );
  body.scale.set(1.25, 0.5, 1.25);
  root.add(body);

  // Üst ışık kubbesi
  const beacon = new THREE.Mesh(
    new THREE.SphereGeometry(1.1, 14, 14),
    new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.75, roughness: 0.2 }),
  );
  beacon.position.y = 1.2;
  root.add(beacon);

  // 4 kol + 4 dönen yarı-saydam lila/renkli pervane diski
  const armMat = new THREE.MeshStandardMaterial({ color: 0x3b3842, metalness: 0.55, roughness: 0.35 });
  const rotorMat = new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.34, side: THREE.DoubleSide });
  const rotors: THREE.Mesh[] = [];
  for (let i = 0; i < 4; i++) {
    const ang = Math.PI / 4 + (i * Math.PI) / 2;
    const arm = new THREE.Mesh(new THREE.BoxGeometry(8.2, 0.34, 0.44), armMat);
    arm.rotation.y = ang;
    root.add(arm);

    const rx = Math.cos(ang) * 4.2;
    const rz = Math.sin(ang) * 4.2;
    const rotor = new THREE.Mesh(new THREE.RingGeometry(0.6, 2.25, 18), rotorMat);
    rotor.rotation.x = -Math.PI / 2;
    rotor.position.set(rx, 0.65, rz);
    root.add(rotor);
    rotors.push(rotor);
  }
  return { root, rotors, beacon };
}

export function World3D({ fleet, camPreset }: { fleet: FleetState | null; camPreset: CamPreset }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const fleetRef = useRef<FleetState | null>(fleet);
  const camTargetRef = useRef<{ pos: THREE.Vector3; look: THREE.Vector3 } | null>(null);
  fleetRef.current = fleet;

  useEffect(() => {
    if (camPreset === "top") {
      camTargetRef.current = { pos: new THREE.Vector3(0, 295, 22), look: new THREE.Vector3(0, 12, 0) };
    } else if (camPreset === "low") {
      camTargetRef.current = { pos: new THREE.Vector3(118, 60, 178), look: new THREE.Vector3(0, 32, 0) };
    } else {
      camTargetRef.current = { pos: new THREE.Vector3(155, 136, 198), look: new THREE.Vector3(0, 18, 12) };
    }
  }, [camPreset]);

  useEffect(() => {
    const container = mountRef.current;
    const overlay = overlayRef.current;
    if (!container || !overlay) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xf7f6fb);
    scene.fog = new THREE.FogExp2(0xf7f6fb, 0.00145);

    const camera = new THREE.PerspectiveCamera(44, container.clientWidth / Math.max(1, container.clientHeight), 1, 1600);
    camera.position.set(155, 136, 198);

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(container.clientWidth, container.clientHeight);
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.maxPolarAngle = Math.PI / 2 - 0.05;
    controls.minDistance = 55;
    controls.maxDistance = 480;
    controls.target.set(0, 18, 12);
    controls.addEventListener("start", () => {
      camTargetRef.current = null;
    });

    // Yumuşak stüdyo + lila yansıma ışığı (Loumi estetiği)
    scene.add(new THREE.HemisphereLight(0xffffff, 0xd9d2ec, 1.25));
    const sun = new THREE.DirectionalLight(0xfffdf9, 1.05);
    sun.position.set(140, 240, 120);
    scene.add(sun);
    const lilacFill = new THREE.PointLight(0xb9a7f0, 0.9, 420);
    lilacFill.position.set(-90, 90, -60);
    scene.add(lilacFill);

    // Zemin + ince lila-gri ızgara
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(820, 820),
      new THREE.MeshStandardMaterial({ color: 0xfcfcfe, roughness: 0.95, metalness: 0.02 }),
    );
    ground.rotation.x = -Math.PI / 2;
    scene.add(ground);

    const grid = new THREE.GridHelper(500, 25, 0xc9bee8, 0xe8e4f0);
    grid.position.y = 0.08;
    scene.add(grid);

    // Geofence sınırı (±250 m)
    const gfPts = [
      new THREE.Vector3(-250, 0.35, -250),
      new THREE.Vector3(250, 0.35, -250),
      new THREE.Vector3(250, 0.35, 250),
      new THREE.Vector3(-250, 0.35, 250),
      new THREE.Vector3(-250, 0.35, -250),
    ];
    scene.add(
      new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(gfPts),
        new THREE.LineBasicMaterial({ color: 0xa88be8, transparent: true, opacity: 0.55 }),
      ),
    );

    // Merkez referans halkaları
    for (const r of [40, 80]) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(r - 0.32, r + 0.32, 64),
        new THREE.MeshBasicMaterial({ color: 0xb9a7f0, transparent: true, opacity: 0.38, side: THREE.DoubleSide }),
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.14;
      scene.add(ring);
    }

    // Güney YKİ üssü ve iniş pisti (0, -135)
    const pad = new THREE.Mesh(
      new THREE.BoxGeometry(72, 0.6, 26),
      new THREE.MeshStandardMaterial({ color: 0xe9e5f3, roughness: 0.75 }),
    );
    pad.position.copy(to3D(0, -135, 0.3));
    scene.add(pad);
    const padEdge = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(72, 0.6, 26)),
      new THREE.LineBasicMaterial({ color: 0xa88be8, transparent: true, opacity: 0.6 }),
    );
    padEdge.position.copy(pad.position);
    scene.add(padEdge);

    const tower = new THREE.Mesh(
      new THREE.CylinderGeometry(1.1, 2.0, 15, 16),
      new THREE.MeshStandardMaterial({ color: 0x1e201f, roughness: 0.4, metalness: 0.3 }),
    );
    tower.position.copy(to3D(-42, -135, 7.5));
    scene.add(tower);

    buildArchitecturalCity(scene);

    type DroneVisual = {
      mesh: THREE.Group;
      rotors: THREE.Mesh[];
      beacon: THREE.Mesh;
      baseColor: THREE.Color;
      stem: THREE.Line;
      shadow: THREE.Mesh;
      scanCone: THREE.Mesh;
      scanRing: THREE.Mesh;
      targetRing: THREE.Mesh;
      trail: THREE.Line;
      label: HTMLDivElement;
    };
    const visuals: DroneVisual[] = [];
    overlay.innerHTML = "";

    for (let i = 0; i < 5; i++) {
      const colHex = LOUMI_DRONE_COLORS[i % LOUMI_DRONE_COLORS.length];
      const col = new THREE.Color(colHex);
      const { root, rotors, beacon } = buildDroneMesh(colHex);
      scene.add(root);

      const stem = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
        new THREE.LineBasicMaterial({ color: 0x5c566a, transparent: true, opacity: 0.28 }),
      );
      scene.add(stem);

      const shadow = new THREE.Mesh(
        new THREE.RingGeometry(2.0, 3.1, 24),
        new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.42, side: THREE.DoubleSide }),
      );
      shadow.rotation.x = -Math.PI / 2;
      shadow.position.y = 0.22;
      scene.add(shadow);

      // Görev modlarında (Arama-Kurtarma / Devriye / Keşif) yere vuran yarı-saydam tarama konisi
      const coneGeom = new THREE.CylinderGeometry(1.1, 16.5, 1, 24, 1, true);
      coneGeom.translate(0, -0.5, 0);
      const scanCone = new THREE.Mesh(
        coneGeom,
        new THREE.MeshBasicMaterial({
          color: 0x8b6be0,
          transparent: true,
          opacity: 0.14,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      scanCone.visible = false;
      scene.add(scanCone);

      const scanRing = new THREE.Mesh(
        new THREE.RingGeometry(15.2, 16.8, 32),
        new THREE.MeshBasicMaterial({ color: 0x4a8b7c, transparent: true, opacity: 0.48, side: THREE.DoubleSide }),
      );
      scanRing.rotation.x = -Math.PI / 2;
      scanRing.position.y = 0.26;
      scanRing.visible = false;
      scene.add(scanRing);

      const targetRing = new THREE.Mesh(
        new THREE.RingGeometry(3.0, 4.1, 24),
        new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.65, side: THREE.DoubleSide }),
      );
      targetRing.rotation.x = -Math.PI / 2;
      targetRing.visible = false;
      scene.add(targetRing);

      const trail = new THREE.Line(
        new THREE.BufferGeometry(),
        new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.42 }),
      );
      scene.add(trail);

      const label = document.createElement("div");
      label.className = "d3-label";
      label.style.setProperty("--c", colHex);
      label.innerHTML = `<div class="d3-bub"></div><div class="d3-tag"><i></i><b>U${i + 1}</b><span></span></div>`;
      overlay.appendChild(label);

      visuals.push({ mesh: root, rotors, beacon, baseColor: col, stem, shadow, scanCone, scanRing, targetRing, trail, label });
    }

    // Aktif formasyon 3B çizgileri (havada canlı lila + yerde yumuşak iz)
    const formAir = new THREE.Line(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0x8b6be0, transparent: true, opacity: 0.95 }),
    );
    scene.add(formAir);
    const formGround = new THREE.Line(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0xb9a7f0, transparent: true, opacity: 0.55 }),
    );
    scene.add(formGround);

    // Aktif görev sektörü sınır çizgisi (SAR dikdörtgeni / Devriye halkası)
    const missionZone = new THREE.Line(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0x4a8b7c, transparent: true, opacity: 0.72 }),
    );
    missionZone.visible = false;
    scene.add(missionZone);

    // Arama-Kurtarma (SAR) kazazede işaretçileri (havuz: en fazla 5 hedef)
    type BeaconVisual = {
      dot: THREE.Mesh;
      pulse: THREE.Mesh;
      label: HTMLDivElement;
    };
    const beacons: BeaconVisual[] = [];
    for (let i = 0; i < 5; i++) {
      const dot = new THREE.Mesh(
        new THREE.SphereGeometry(2.4, 16, 16),
        new THREE.MeshStandardMaterial({ color: 0xd96b43, emissive: 0xd96b43, emissiveIntensity: 0.55 }),
      );
      dot.visible = false;
      scene.add(dot);

      const pulse = new THREE.Mesh(
        new THREE.RingGeometry(4.5, 6.2, 32),
        new THREE.MeshBasicMaterial({ color: 0xd96b43, transparent: true, opacity: 0.72, side: THREE.DoubleSide }),
      );
      pulse.rotation.x = -Math.PI / 2;
      pulse.visible = false;
      scene.add(pulse);

      const label = document.createElement("div");
      label.className = "d3-target";
      label.style.display = "none";
      overlay.appendChild(label);
      beacons.push({ dot, pulse, label });
    }

    const onResize = () => {
      if (!container) return;
      camera.aspect = container.clientWidth / Math.max(1, container.clientHeight);
      camera.updateProjectionMatrix();
      renderer.setSize(container.clientWidth, container.clientHeight);
    };
    window.addEventListener("resize", onResize);

    let raf = 0;
    const tmp = new THREE.Vector3();
    const animate = () => {
      raf = requestAnimationFrame(animate);

      if (camTargetRef.current) {
        camera.position.lerp(camTargetRef.current.pos, 0.08);
        controls.target.lerp(camTargetRef.current.look, 0.08);
        if (camera.position.distanceTo(camTargetRef.current.pos) < 0.8) camTargetRef.current = null;
      }
      controls.update();

      const fl = fleetRef.current;
      const w = container.clientWidth;
      const h = container.clientHeight;

      if (fl) {
        fl.drones.forEach((d, idx) => {
          const v = visuals[idx];
          if (!v) return;
          const isCrashed = d.state === "crashed";
          const p = to3D(d.x, d.y, d.z);
          v.mesh.position.lerp(p, 0.28);

          const beaconMat = v.beacon.material as THREE.MeshStandardMaterial;
          const shadowMat = v.shadow.material as THREE.MeshBasicMaterial;
          if (isCrashed) {
            v.mesh.rotation.z = 0.36;
            v.mesh.rotation.x = 0.22;
            beaconMat.color.setHex(0xc83e4d);
            beaconMat.emissive.setHex(0xc83e4d);
            shadowMat.color.setHex(0xc83e4d);
            shadowMat.opacity = 0.78;
            const pulseC = 1.35 + 0.45 * Math.sin(performance.now() * 0.008 + idx);
            v.shadow.scale.set(pulseC, pulseC, 1);
          } else {
            v.mesh.rotation.z = THREE.MathUtils.clamp(-d.vx * 0.015, -0.24, 0.24);
            v.mesh.rotation.x = THREE.MathUtils.clamp(-d.vy * 0.015, -0.24, 0.24);
            beaconMat.color.copy(v.baseColor);
            beaconMat.emissive.copy(v.baseColor);
            shadowMat.color.copy(v.baseColor);
            shadowMat.opacity = 0.42;
            v.shadow.scale.set(1, 1, 1);
          }

          const spin = isCrashed ? 0 : d.state === "landed" ? 0.02 : 0.45;
          for (const r of v.rotors) r.rotation.z += spin;

          const posAttr = v.stem.geometry.attributes.position as THREE.BufferAttribute;
          posAttr.setXYZ(0, v.mesh.position.x, v.mesh.position.y, v.mesh.position.z);
          posAttr.setXYZ(1, v.mesh.position.x, 0.22, v.mesh.position.z);
          posAttr.needsUpdate = true;
          v.shadow.position.set(v.mesh.position.x, 0.22, v.mesh.position.z);

          if (!isCrashed && d.target && d.state === "moving") {
            v.targetRing.position.copy(to3D(d.target[0], d.target[1], d.target[2]));
            v.targetRing.visible = true;
          } else {
            v.targetRing.visible = false;
          }

          if (d.scanning && d.state !== "landed" && !isCrashed) {
            const alt = Math.max(4, v.mesh.position.y);
            v.scanCone.position.set(v.mesh.position.x, v.mesh.position.y, v.mesh.position.z);
            v.scanCone.scale.set(1, alt, 1);
            v.scanCone.visible = true;
            const pulseS = 0.92 + 0.12 * Math.sin(performance.now() * 0.004 + idx);
            v.scanRing.position.set(v.mesh.position.x, 0.26, v.mesh.position.z);
            v.scanRing.scale.set(pulseS, pulseS, 1);
            v.scanRing.visible = true;
          } else {
            v.scanCone.visible = false;
            v.scanRing.visible = false;
          }

          if (d.trail.length > 1) {
            const pts = d.trail.map(([tx, ty, tz]) => to3D(tx, ty, tz));
            v.trail.geometry.dispose();
            v.trail.geometry = new THREE.BufferGeometry().setFromPoints(pts);
          } else {
            v.trail.geometry.dispose();
            v.trail.geometry = new THREE.BufferGeometry();
          }

          tmp.copy(v.mesh.position).add(new THREE.Vector3(0, 5.5, 0)).project(camera);
          const visible = tmp.z < 1 && tmp.z > -1;
          v.label.style.display = visible ? "flex" : "none";
          if (visible) {
            const sx = (tmp.x * 0.5 + 0.5) * w;
            const sy = (-tmp.y * 0.5 + 0.5) * h;
            v.label.style.transform = `translate(${sx}px, ${sy}px) translate(-50%, -100%)`;
            const tag = v.label.querySelector(".d3-tag") as HTMLDivElement;
            tag.classList.toggle("crashed", isCrashed);
            const span = v.label.querySelector(".d3-tag span") as HTMLSpanElement;
            span.textContent = isCrashed ? "DÜŞTÜ ✕" : `${Math.round(d.z)}m`;
            const bub = v.label.querySelector(".d3-bub") as HTMLDivElement;
            if (d.bubble) {
              bub.innerHTML = `<code>${d.bubble.code}</code>`;
              bub.style.display = "block";
            } else {
              bub.style.display = "none";
            }
          }
        });

        const af = fl.active_formation;
        if (af && af.members.length >= 2) {
          const ptsAir = af.members
            .map((uid) => visuals[uid - 1]?.mesh.position.clone())
            .filter(Boolean) as THREE.Vector3[];
          if (ptsAir.length >= 3 && (af.shape === "TRIANGLE" || af.shape === "CIRCLE" || af.shape === "SQUARE")) {
            ptsAir.push(ptsAir[0].clone());
          }
          formAir.geometry.dispose();
          formAir.geometry = new THREE.BufferGeometry().setFromPoints(ptsAir);
          formAir.visible = true;

          const ptsGnd = ptsAir.map((pt) => new THREE.Vector3(pt.x, 0.3, pt.z));
          formGround.geometry.dispose();
          formGround.geometry = new THREE.BufferGeometry().setFromPoints(ptsGnd);
          formGround.visible = true;
        } else {
          formAir.visible = false;
          formGround.visible = false;
        }

        // Aktif görev bölgesi (SAR dikdörtgeni / Devriye çemberi)
        const am = fl.active_mission;
        if (am) {
          const zPts: THREE.Vector3[] = [];
          if (am.type === "SAR") {
            const hx = am.radius + 14;
            const hy = am.radius * 0.78 + 12;
            const corners: [number, number][] = [
              [am.cx - hx, am.cy - hy],
              [am.cx + hx, am.cy - hy],
              [am.cx + hx, am.cy + hy],
              [am.cx - hx, am.cy + hy],
              [am.cx - hx, am.cy - hy],
            ];
            for (const [px, py] of corners) zPts.push(to3D(px, py, 0.45));
          } else {
            const segs = 48;
            for (let k = 0; k <= segs; k++) {
              const ang = (k / segs) * Math.PI * 2;
              zPts.push(to3D(am.cx + Math.cos(ang) * am.radius, am.cy + Math.sin(ang) * am.radius, 0.45));
            }
          }
          missionZone.geometry.dispose();
          missionZone.geometry = new THREE.BufferGeometry().setFromPoints(zPts);
          missionZone.visible = true;
        } else {
          missionZone.visible = false;
        }

        // SAR tespit edilen kazazede işaretçileri
        const tgts = fl.targets ?? [];
        const nowT = performance.now() * 0.003;
        beacons.forEach((b, bi) => {
          const tg = tgts[bi];
          if (!tg) {
            b.dot.visible = false;
            b.pulse.visible = false;
            b.label.style.display = "none";
            return;
          }
          const confirmed = tg.status === "confirmed";
          const colHex = confirmed ? 0x2f855a : 0xd96b43;
          (b.dot.material as THREE.MeshStandardMaterial).color.setHex(colHex);
          (b.dot.material as THREE.MeshStandardMaterial).emissive.setHex(colHex);
          (b.pulse.material as THREE.MeshBasicMaterial).color.setHex(colHex);

          const pos = to3D(tg.x, tg.y, 2.4);
          b.dot.position.copy(pos);
          b.dot.visible = true;

          const ps = 1.0 + ((nowT + bi * 0.9) % 1.4) * 1.4;
          b.pulse.position.set(pos.x, 0.35, pos.z);
          b.pulse.scale.set(ps, ps, 1);
          (b.pulse.material as THREE.MeshBasicMaterial).opacity = Math.max(0.08, 0.85 - (ps - 1) * 0.42);
          b.pulse.visible = true;

          tmp.copy(pos).add(new THREE.Vector3(0, 4.2, 0)).project(camera);
          const vis = tmp.z < 1 && tmp.z > -1;
          b.label.style.display = vis ? "inline-flex" : "none";
          if (vis) {
            const sx = (tmp.x * 0.5 + 0.5) * w;
            const sy = (-tmp.y * 0.5 + 0.5) * h;
            b.label.style.transform = `translate(${sx}px, ${sy}px) translate(-50%, -100%)`;
            b.label.className = "d3-target" + (confirmed ? " ok" : "");
            b.label.textContent = confirmed ? `${tg.label} · Doğrulandı` : `${tg.label} · Tespit (U${tg.found_by})`;
          }
        });
      }

      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onResize);
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) container.removeChild(renderer.domElement);
    };
  }, []);

  return (
    <div className="world3d">
      <div ref={mountRef} className="world3d-canvas" />
      <div ref={overlayRef} className="world3d-overlay" />
    </div>
  );
}

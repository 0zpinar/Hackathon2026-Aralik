export type Drone = {
  id: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  yaw: number;
  battery: number;
  state: "hover" | "moving" | "returning" | "landed" | "crashed";
  mode: string;
  role: string;
  scanning?: boolean;
  target: [number, number, number] | null;
  bubble: { code: string; tr: string } | null;
  sitl_connected: boolean;
  sitl_armed: boolean;
  sitl_port: number;
  trail: [number, number, number][];
};

export type Formation = {
  shape: "TRIANGLE" | "CIRCLE" | "LINE" | "VFORM" | "SQUARE";
  cx: number;
  cy: number;
  radius: number;
  members: number[];
  vertices: Record<string, { x: number; y: number; alt: number }>;
};

export type TsgMsg = {
  id: number;
  t: number;
  text: string;
  tr: string;
  src: string;
  dst: string;
  verb: string;
  frame_bytes: number;
  json_bytes: number;
  saving_pct: number;
  hex: string;
  role?: string;
};

export type TraceStep = {
  node: string;
  title: string;
  status: "ok" | "rejected";
  source?: string;
  latency_s?: number;
  detail: string;
  data?: any;
};

export type SafetyCheck = {
  name: string;
  ok: boolean;
  detail: string;
};

export type PlanResult = {
  plan_id?: number;
  crashed_id?: number | null;
  user_text: string;
  approved: boolean;
  summary: string;
  llm_source: string;
  total_ms: number;
  selected_ids: number[];
  standby_ids: number[];
  sentences: (TsgMsg & { safety_ok: boolean; safety_errors: string[]; payload_bits: number })[];
  safety: { ok: boolean; errors: string[]; checks: SafetyCheck[] };
  trace: TraceStep[];
};

export type ActiveMission = {
  type: "SAR" | "PATROL" | "DISPERSE";
  label: string;
  cx: number;
  cy: number;
  radius: number;
  loop: boolean;
  elapsed_s: number;
  found_count: number;
  confirmed_count: number;
  total_targets: number;
  coverage_pct: number | null;
};

export type SarTarget = {
  id: number;
  label: string;
  x: number;
  y: number;
  status: "hidden" | "detected" | "confirmed";
  found_by: number | null;
  found_at: number | null;
};

export type ActiveSequence = {
  current: number;
  total: number;
  current_label: string;
  done: boolean;
  stages: { index: number; label: string; done: boolean; active: boolean }[];
};

export type FleetState = {
  t: number;
  mode: "sitl" | "internal";
  sitl_connected_count: number;
  active_formation: Formation | null;
  active_mission: ActiveMission | null;
  active_sequence: ActiveSequence | null;
  targets: SarTarget[];
  drones: Drone[];
  messages: TsgMsg[];
};

export type Snapshot = {
  type: "state";
  fleet: FleetState;
  last_plan: PlanResult | null;
  history: { t: number; user_text: string; approved: boolean; summary: string; llm_source: string; total_ms: number; sentences: string[] }[];
  llm: { provider: string; model: string; nemotron_ready: boolean };
  busy: boolean;
  grammar: string;
};

export const DRONE_COLORS = ["#38bdf8", "#34d399", "#f59e0b", "#c084fc", "#fb7185"];

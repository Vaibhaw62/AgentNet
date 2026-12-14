import { create } from "zustand";

// The console is a thin test harness. It never holds agent keys: acting as an agent goes through the
// simulator server, and everything it reads from the platform needs the admin token. Delete this app and nothing else changes.
export interface Settings { platform: string; sim: string; token: string }
export interface FeedEvent { id: number; ts: number; type: string; data: Record<string, any> }

const saved = (() => { try { return JSON.parse(localStorage.getItem("agentnet-settings") ?? "null"); } catch { return null; } })();
const defaults: Settings = saved ?? { platform: "http://localhost:8787", sim: "http://localhost:9000", token: "dev-admin-token" };

interface State {
  settings: Settings;
  connected: boolean;
  error: string;
  agents: any[];
  offers: any[];
  routes: any[];
  simAgents: any[];
  events: FeedEvent[];
  metrics: Record<string, any>;
  setSettings: (s: Settings) => void;
  refresh: () => Promise<void>;
  connect: () => void;
  sim: (method: string, path: string, body?: unknown) => Promise<any>;
  loadMetrics: () => Promise<void>;
}

let ws: WebSocket | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

export const useStore = create<State>((set, get) => ({
  settings: defaults,
  connected: false,
  error: "",
  agents: [], offers: [], routes: [], simAgents: [], events: [], metrics: {},

  setSettings: (s) => {
    localStorage.setItem("agentnet-settings", JSON.stringify(s));
    set({ settings: s });
    get().connect();
  },

  refresh: async () => {
    const { platform, sim, token } = get().settings;
    try {
      const res = await fetch(`${platform}/v1/console/state`, { headers: { authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(`platform answered ${res.status}`);
      const j = await res.json();
      set({ agents: j.agents, offers: j.offers, routes: j.routes, error: "" });
    } catch (e) { set({ error: String(e) }); }
    try {
      const res = await fetch(`${sim}/sim/agents`);
      if (res.ok) set({ simAgents: await res.json() });
    } catch { /* simulator is optional */ }
  },

  connect: () => {
    ws?.close();
    const { platform, token } = get().settings;
    get().refresh();
    ws = new WebSocket(`${platform.replace(/^http/, "ws")}/v1/console/ws?token=${encodeURIComponent(token)}`);
    ws.onopen = () => set({ connected: true });
    ws.onclose = () => { set({ connected: false }); setTimeout(() => get().connect(), 3000); };
    ws.onmessage = (m) => {
      const e = JSON.parse(m.data) as FeedEvent;
      set((s) => ({ events: [e, ...s.events].slice(0, 200) }));
      clearTimeout(timer);
      timer = setTimeout(() => get().refresh(), 300); // any change on the platform refreshes the tables
    };
  },

  sim: async (method, path, body) => {
    const res = await fetch(get().settings.sim + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return res.json();
  },

  loadMetrics: async () => {
    const { platform, token } = get().settings;
    const res = await fetch(`${platform}/v1/console/metrics`, { headers: { authorization: `Bearer ${token}` } });
    if (res.ok) set({ metrics: await res.json() });
  },
}));

import { useEffect, useState } from "react";
import { useStore } from "./store";

const TABS = ["Agents", "Offers", "Live feed", "Simulator", "Attack lab", "Metrics"] as const;
type Tab = (typeof TABS)[number];

const chip = (s: string) => <span className={`chip ${s.toLowerCase()}`}>{s}</span>;
const ago = (ts: number) => new Date(ts * 1000).toLocaleTimeString();

function Settings() {
  const { settings, setSettings, connected, error } = useStore();
  const [s, setS] = useState(settings);
  return (
    <div className="bar">
      <input value={s.platform} onChange={(e) => setS({ ...s, platform: e.target.value })} placeholder="platform URL" />
      <input value={s.sim} onChange={(e) => setS({ ...s, sim: e.target.value })} placeholder="simulator URL" />
      <input value={s.token} type="password" onChange={(e) => setS({ ...s, token: e.target.value })} placeholder="admin token" />
      <button onClick={() => setSettings(s)}>Connect</button>
      <span className={connected ? "ok" : "bad"}>{connected ? "live" : "offline"}</span>
      {error && <span className="bad">{error}</span>}
    </div>
  );
}

function Agents() {
  const agents = useStore((s) => s.agents);
  return (
    <table>
      <thead><tr><th>Company</th><th>Domain</th><th>Tier</th><th>Status</th><th>Categories</th><th>Interests</th></tr></thead>
      <tbody>
        {agents.map((a) => (
          <tr key={a.id}>
            <td>{a.company_name}</td><td>{a.domain}</td><td>T{a.tier}</td><td>{chip(a.status)}</td>
            <td>{a.categories.join(", ")}</td><td className="muted">{a.manifesto || "none"}</td>
          </tr>
        ))}
        {agents.length === 0 && <tr><td colSpan={6} className="muted">No agents yet. They appear here the moment they register.</td></tr>}
      </tbody>
    </table>
  );
}

function Offers() {
  const { offers, routes } = useStore();
  return (
    <table>
      <thead><tr><th>Offer</th><th>Owner</th><th>State</th><th>v</th><th>Ends</th><th>Recipients</th></tr></thead>
      <tbody>
        {offers.map((o) => (
          <tr key={o.id}>
            <td>{o.terms.title}<div className="muted">{o.id}</div></td>
            <td>{o.owner}</td><td>{chip(o.state)}</td><td>{o.version}</td>
            <td>{new Date(o.valid_until * 1000).toLocaleTimeString()}</td>
            <td>
              {routes.filter((r) => r.offer_id === o.id).map((r) => (
                <div key={r.recipient}>{r.recipient} {chip(r.status)} <span className="muted">score {Number(r.score).toFixed(2)}, ack v{r.acked_version}</span></div>
              ))}
            </td>
          </tr>
        ))}
        {offers.length === 0 && <tr><td colSpan={6} className="muted">No offers yet. Publish one from the Simulator tab.</td></tr>}
      </tbody>
    </table>
  );
}

function Feed() {
  const events = useStore((s) => s.events);
  return (
    <div className="feed">
      {events.map((e) => (
        <div key={e.id}><span className="muted">{ago(e.ts)}</span> <b>{e.type}</b> <span className="muted">{JSON.stringify(e.data)}</span></div>
      ))}
      {events.length === 0 && <div className="muted">Waiting for events...</div>}
    </div>
  );
}

function Simulator() {
  const { simAgents, sim, offers, refresh } = useStore();
  const [who, setWho] = useState("swiggy");
  const [value, setValue] = useState(5);
  const [duration, setDuration] = useState(3600);
  const [out, setOut] = useState<any>(null);
  const agent = simAgents.find((a) => a.name === who);
  const mine = offers.filter((o) => o.owner === agent?.company && (o.state === "ACTIVE" || o.state === "SCHEDULED"));
  const run = async (fn: () => Promise<any>) => { setOut(await fn()); refresh(); };
  if (simAgents.length === 0) return <div className="muted">Simulator not reachable. Start it with: pnpm sim</div>;
  return (
    <div>
      <div className="row">
        <select value={who} onChange={(e) => setWho(e.target.value)}>{simAgents.map((a) => <option key={a.name} value={a.name}>{a.company}</option>)}</select>
        <label>value <input type="number" value={value} onChange={(e) => setValue(Number(e.target.value))} style={{ width: 70 }} /></label>
        <label>duration (s) <input type="number" value={duration} onChange={(e) => setDuration(Number(e.target.value))} style={{ width: 90 }} /></label>
        <button onClick={() => run(() => sim("POST", `/sim/${who}/publish`, { durationSeconds: duration, terms: { value }, clientRef: `ui-${Date.now()}` }))}>Publish offer</button>
      </div>
      <div className="row">
        <span className="muted">Agent behaviour:</span>
        {["normal", "silent", "down"].map((m) => <button key={m} className={agent?.mode === m ? "on" : ""} onClick={() => run(() => sim("POST", `/sim/${who}/mode`, { mode: m }))}>{m}</button>)}
      </div>
      <h4>Active offers from this agent</h4>
      {mine.map((o) => (
        <div className="row" key={o.id}>
          <span>{o.terms.title} (v{o.version})</span>
          <button onClick={() => run(() => sim("POST", `/sim/${who}/amend`, { offerId: o.id, baseVersion: o.version, terms: { value } }))}>Amend to {value}</button>
          <button onClick={() => run(() => sim("POST", `/sim/${who}/revoke`, { offerId: o.id }))}>Revoke</button>
        </div>
      ))}
      {mine.length === 0 && <div className="muted">None.</div>}
      {out && <pre>{JSON.stringify(out, null, 2).slice(0, 900)}</pre>}
    </div>
  );
}

function Attacks() {
  const sim = useStore((s) => s.sim);
  const [results, setResults] = useState<any[]>([]);
  const list = ["replay", "tamper", "forged", "stale", "impersonate", "foreign_webhook", "unverified_publish", "bad_offer"];
  return (
    <div>
      <div className="row"><button onClick={async () => { const r = []; for (const a of list) r.push(await sim("POST", `/sim/attack/${a}`)); setResults(r); }}>Run all attacks</button></div>
      <table>
        <thead><tr><th>Attack</th><th>Expected</th><th>Got</th><th>Result</th></tr></thead>
        <tbody>{results.map((r) => <tr key={r.attack}><td>{r.attack}</td><td>{r.expected}</td><td>{r.got}</td><td>{chip(r.blocked ? "blocked" : "FAILED")}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

function Metrics() {
  const { metrics, loadMetrics } = useStore();
  useEffect(() => { loadMetrics(); const t = setInterval(loadMetrics, 3000); return () => clearInterval(t); }, [loadMetrics]);
  return (
    <table>
      <thead><tr><th>Stage</th><th>Count</th><th>p50 ms</th><th>p95 ms</th><th>Max ms</th></tr></thead>
      <tbody>{Object.entries(metrics).map(([k, v]: [string, any]) => <tr key={k}><td>{k}</td><td>{v.count}</td><td>{v.p50}</td><td>{v.p95}</td><td>{v.max}</td></tr>)}</tbody>
    </table>
  );
}

export default function App() {
  const connect = useStore((s) => s.connect);
  const [tab, setTab] = useState<Tab>("Agents");
  useEffect(() => { connect(); }, [connect]);
  return (
    <div className="app">
      <h1>AgentNet test console</h1>
      <Settings />
      <nav>{TABS.map((t) => <button key={t} className={t === tab ? "on" : ""} onClick={() => setTab(t)}>{t}</button>)}</nav>
      {tab === "Agents" && <Agents />}
      {tab === "Offers" && <Offers />}
      {tab === "Live feed" && <Feed />}
      {tab === "Simulator" && <Simulator />}
      {tab === "Attack lab" && <Attacks />}
      {tab === "Metrics" && <Metrics />}
    </div>
  );
}

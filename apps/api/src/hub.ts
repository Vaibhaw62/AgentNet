import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types";

// Live event hub for the test console (WebSocket hibernation, so idle sockets cost nothing).
export class HubDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL)");
  }

  async fetch(_req: Request): Promise<Response> {
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    const history = this.ctx.storage.sql.exec("SELECT id, ts, type, data FROM events ORDER BY id DESC LIMIT 50").toArray().reverse();
    for (const e of history) server.send(JSON.stringify({ id: e.id, ts: e.ts, type: e.type, data: JSON.parse(String(e.data)) }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async emit(type: string, data: unknown): Promise<void> {
    const ts = Math.floor(Date.now() / 1000);
    const cur = this.ctx.storage.sql.exec("INSERT INTO events (ts, type, data) VALUES (?, ?, ?) RETURNING id", ts, type, JSON.stringify(data)).one();
    const id = Number(cur.id);
    if (id % 50 === 0) this.ctx.storage.sql.exec("DELETE FROM events WHERE id <= ?", id - 100);
    const msg = JSON.stringify({ id, ts, type, data });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg); } catch { /* socket already closing */ }
    }
  }

  webSocketMessage(): void {}
  webSocketClose(ws: WebSocket): void {
    try { ws.close(); } catch { /* already closed */ }
  }
}

// Fire-and-forget. A broken console must never break the platform.
export function emit(env: Env, type: string, data: unknown): void {
  try {
    void env.HUB.get(env.HUB.idFromName("main")).emit(type, data).catch(() => {});
  } catch { /* ignore */ }
}

import { DurableObject } from "cloudflare:workers";
import { canonicalJson, sha256B64url, type OfferTerms, type OriginProof } from "@agentnet/core";
import type { Env } from "./types";
import { routeOffer } from "./router";
import { enqueueChange } from "./notify";
import { emit } from "./hub";

export type OfferState = "SCHEDULED" | "ACTIVE" | "EXPIRED" | "REVOKED";
type NoticeKind = "ROUTE" | "CHANGE" | "EXPIRY" | "REVOKE";
const GENESIS = "0".repeat(43);

export interface OfferView {
  id: string;
  owner_id: string;
  state: OfferState;
  version: number;
  terms: OfferTerms;
  head_hash: string;
}

// One instance per offer. It is the single writer, so version numbers and the event chain cannot race,
// and its alarm fires exactly when the offer starts or ends (no polling).
export class OfferDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS versions (version INTEGER PRIMARY KEY, terms TEXT NOT NULL, terms_hash TEXT NOT NULL, ts INTEGER NOT NULL)");
    try { sql.exec("ALTER TABLE versions ADD COLUMN origin TEXT"); } catch { /* column already there */ }
    sql.exec(
      "CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, type TEXT NOT NULL, version INTEGER NOT NULL, data_hash TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL)",
    );
  }

  // ---------- helpers ----------
  private get(k: string): string | null {
    const r = this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0];
    return r ? String(r.v) : null;
  }
  private set(k: string, v: string): void {
    this.ctx.storage.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }
  private now(): number {
    return Math.floor(Date.now() / 1000);
  }
  private current(): { version: number; terms: OfferTerms } {
    const version = Number(this.get("version"));
    const row = this.ctx.storage.sql.exec("SELECT terms FROM versions WHERE version = ?", version).one();
    return { version, terms: JSON.parse(String(row.terms)) as OfferTerms };
  }
  private head(): string {
    const r = this.ctx.storage.sql.exec("SELECT hash FROM events ORDER BY seq DESC LIMIT 1").toArray()[0];
    return r ? String(r.hash) : GENESIS;
  }
  private view(): OfferView {
    const { version, terms } = this.current();
    return { id: this.get("id")!, owner_id: this.get("owner")!, state: this.get("state") as OfferState, version, terms, head_hash: this.head() };
  }
  private eventHash(prev: string, seq: number, ts: number, type: string, version: number, dataHash: string) {
    return sha256B64url([prev, seq, ts, type, version, dataHash].join("|"));
  }

  // Hash-chained log: each entry commits to the one before it, so editing history breaks the chain.
  private async append(type: string, version: number, dataHash: string): Promise<void> {
    const ts = this.now();
    const last = this.ctx.storage.sql.exec("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").toArray()[0];
    const seq = last ? Number(last.seq) + 1 : 1;
    const prev = last ? String(last.hash) : GENESIS;
    const hash = await this.eventHash(prev, seq, ts, type, version, dataHash);
    this.ctx.storage.sql.exec("INSERT INTO events (seq, ts, type, version, data_hash, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)", seq, ts, type, version, dataHash, prev, hash);
  }
  private markerHash(type: string): Promise<string> {
    return sha256B64url(canonicalJson({ type, at: this.now() }));
  }

  // D1 copy of the current state for fast queries. If D1 is down or over quota, flag it and retry later.
  private async project(): Promise<void> {
    try {
      const { version, terms } = this.current();
      await this.env.DB.prepare(
        "UPDATE offers SET state = ?, version = ?, valid_from = ?, valid_until = ?, category = ?, terms = ?, updated_at = ? WHERE id = ?",
      ).bind(this.get("state"), version, terms.valid_from, terms.valid_until, terms.category, JSON.stringify(terms), this.now(), this.get("id")).run();
      if (this.get("dirty") === "1") this.set("dirty", "0");
    } catch (e) {
      console.error("projection failed, will retry", e);
      this.set("dirty", "1");
    }
  }

  // ---------- notices: work that must happen after a state change, retried until it succeeds ----------
  private pushNotice(kind: NoticeKind, version: number): void {
    const list = JSON.parse(this.get("notices") ?? "[]") as Array<{ kind: NoticeKind; version: number }>;
    list.push({ kind, version });
    this.set("notices", JSON.stringify(list));
  }
  private async flush(): Promise<boolean> {
    const list = JSON.parse(this.get("notices") ?? "[]") as Array<{ kind: NoticeKind; version: number }>;
    while (list.length) {
      const n = list[0]!;
      try {
        if (n.kind === "ROUTE") await routeOffer(this.env, this.view());
        else await enqueueChange(this.env, this.get("id")!, n.kind, n.version);
      } catch (e) {
        console.error("notice failed, will retry", n.kind, e);
        this.set("notices", JSON.stringify(list));
        return false;
      }
      list.shift();
    }
    if (this.get("notices") !== "[]") this.set("notices", "[]");
    return true;
  }

  private async schedule(afterFailure = false): Promise<void> {
    const state = this.get("state") as OfferState;
    const { terms } = this.current();
    const times: number[] = [];
    if (state === "SCHEDULED") times.push(terms.valid_from * 1000);
    if (state === "ACTIVE") times.push(terms.valid_until * 1000);
    if ((this.get("notices") ?? "[]") !== "[]") times.push(Date.now() + (afterFailure ? 5000 : 20));
    if (this.get("dirty") === "1") times.push(Date.now() + 30_000);
    if (times.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(Math.min(...times), Date.now() + 20));
  }

  // ---------- public methods (called by the Worker over RPC) ----------
  async init(ownerId: string, offerId: string, terms: OfferTerms, proof: OriginProof | null): Promise<OfferView> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (this.get("owner")) throw new Error("already_exists");
      const now = this.now();
      const termsHash = await sha256B64url(canonicalJson(terms));
      this.set("owner", ownerId);
      this.set("id", offerId);
      this.ctx.storage.sql.exec("INSERT INTO versions (version, terms, terms_hash, ts, origin) VALUES (1, ?, ?, ?, ?)", JSON.stringify(terms), termsHash, now, proof ? JSON.stringify(proof) : null);
      this.set("version", "1");
      this.set("state", terms.valid_from > now ? "SCHEDULED" : "ACTIVE");
      await this.append("PUBLISHED", 1, termsHash);
      this.pushNotice("ROUTE", 1);
      await this.project();
      await this.schedule();
      emit(this.env, "offer.published", { offer_id: offerId, owner_id: ownerId, title: terms.title, state: this.get("state") });
      return this.view();
    });
  }

  async amend(ownerId: string, baseVersion: number, terms: OfferTerms, proof: OriginProof | null): Promise<OfferView> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (this.get("owner") !== ownerId) throw new Error("forbidden");
      let state = this.get("state") as OfferState;
      if (state !== "SCHEDULED" && state !== "ACTIVE") throw new Error("not_amendable");
      const cur = this.current();
      if (baseVersion !== cur.version) throw new Error("version_conflict");
      if (state === "ACTIVE" && terms.valid_from !== cur.terms.valid_from) throw new Error("cannot_change_start");
      const now = this.now();
      if (terms.valid_until <= now || terms.valid_until <= terms.valid_from) throw new Error("invalid_window");

      const version = cur.version + 1;
      const termsHash = await sha256B64url(canonicalJson(terms));
      this.ctx.storage.sql.exec("INSERT INTO versions (version, terms, terms_hash, ts, origin) VALUES (?, ?, ?, ?, ?)", version, JSON.stringify(terms), termsHash, now, proof ? JSON.stringify(proof) : null);
      this.set("version", String(version));
      await this.append("AMENDED", version, termsHash);
      if (state === "SCHEDULED" && now >= terms.valid_from) {
        state = "ACTIVE";
        this.set("state", state);
        await this.append("ACTIVATED", version, await this.markerHash("ACTIVATED"));
      }
      this.pushNotice("CHANGE", version);
      await this.project();
      await this.schedule();
      emit(this.env, "offer.amended", { offer_id: this.get("id"), version });
      return this.view();
    });
  }

  async revoke(ownerId: string): Promise<OfferView> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (this.get("owner") !== ownerId) throw new Error("forbidden");
      const state = this.get("state") as OfferState;
      if (state === "REVOKED") return this.view(); // idempotent
      if (state === "EXPIRED") throw new Error("not_revocable");
      this.set("state", "REVOKED");
      const version = this.current().version;
      await this.append("REVOKED", version, await this.markerHash("REVOKED"));
      this.pushNotice("REVOKE", version);
      await this.project();
      await this.schedule();
      emit(this.env, "offer.revoked", { offer_id: this.get("id") });
      return this.view();
    });
  }

  async getView(): Promise<OfferView> {
    if (!this.get("owner")) throw new Error("not_found");
    return this.view();
  }

  async getProof(version: number): Promise<OriginProof | null> {
    const r = this.ctx.storage.sql.exec("SELECT origin FROM versions WHERE version = ?", version).toArray()[0];
    return r && r.origin ? (JSON.parse(String(r.origin)) as OriginProof) : null;
  }

  // Recomputes every hash from the stored rows and checks each version matches its PUBLISHED/AMENDED event.
  async audit() {
    const sql = this.ctx.storage.sql;
    const events = sql.exec("SELECT seq, ts, type, version, data_hash, prev_hash, hash FROM events ORDER BY seq").toArray();
    const versions = new Map<number, string>(sql.exec("SELECT version, terms_hash FROM versions").toArray().map((r) => [Number(r.version), String(r.terms_hash)]));
    let prev = GENESIS;
    let brokenAt: number | null = null;
    for (const e of events) {
      const expected = await this.eventHash(prev, Number(e.seq), Number(e.ts), String(e.type), Number(e.version), String(e.data_hash));
      const linked = String(e.prev_hash) === prev && String(e.hash) === expected;
      const versionOk = (e.type !== "PUBLISHED" && e.type !== "AMENDED") || versions.get(Number(e.version)) === String(e.data_hash);
      if (!linked || !versionOk) { brokenAt = Number(e.seq); break; }
      prev = String(e.hash);
    }
    return { events, chain: { ok: brokenAt === null, length: events.length, broken_at: brokenAt, head_hash: prev } };
  }

  // Fires when the offer should start or end, to deliver pending notices, and to retry a failed D1 projection.
  async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      if (!this.get("owner")) return;
      let state = this.get("state") as OfferState;
      const { version, terms } = this.current();
      const now = this.now();
      if (state === "SCHEDULED" && now >= terms.valid_from) {
        state = "ACTIVE";
        this.set("state", state);
        await this.append("ACTIVATED", version, await this.markerHash("ACTIVATED"));
        emit(this.env, "offer.activated", { offer_id: this.get("id") });
      }
      if ((state === "SCHEDULED" || state === "ACTIVE") && now >= terms.valid_until) {
        state = "EXPIRED";
        this.set("state", state);
        await this.append("EXPIRED", version, await this.markerHash("EXPIRED"));
        this.pushNotice("EXPIRY", version);
        emit(this.env, "offer.expired", { offer_id: this.get("id") });
      }
      const ok = await this.flush();
      await this.project();
      await this.schedule(!ok);
    });
  }
}

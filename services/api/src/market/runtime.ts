import { createHash } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import { Injectable, Logger, type BeforeApplicationShutdown, type OnApplicationBootstrap } from "@nestjs/common";
import { WebSocket, WebSocketServer } from "ws";
import { AuthService } from "../auth";
import { Database } from "../database";
import { ConnectionManager } from "./connection";
import { ReplayProvider, replayProvider } from "./provider";
import { KrakenProvider, krakenProvider } from "./kraken";
import { MarketStore } from "./store";

@Injectable()
export class MarketRuntime implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(MarketRuntime.name);
  private manager?: ConnectionManager;
  private timer?: NodeJS.Timeout;
  private cycle?: Promise<void>;
  private liveManager?: ConnectionManager;
  private liveTimer?: NodeJS.Timeout;
  private liveCycle?: Promise<void>;
  private liveSymbols="";
  private refreshAt=0;
  private sockets?: WebSocketServer;
  private server?: Server;

  constructor(private readonly market: MarketStore, private readonly auth: AuthService,private readonly db:Database) {}

  async onApplicationBootstrap() {
    const {rows:[boundary]}=await this.db.pool.query("SELECT environment FROM vexel.execution_environment WHERE singleton");
    if (boundary?.environment!=="demo") throw new Error("Demo API requires the demo execution database");
    await this.market.guard(replayProvider, "feed_starting");
    await this.market.guard(krakenProvider,"feed_starting");
    if (process.env.KRAKEN_LIVE_FEED==="enabled") {
      this.liveTimer=setInterval(()=>{
        if (this.liveCycle) return;
        this.liveCycle=this.updateLive().catch(async ()=>{
          this.logger.warn("Live feed processing failed");
          await this.market.guard(krakenProvider,"feed_processing_error").catch(()=>{});
        }).finally(()=>{this.liveCycle=undefined;});
      },100);
    }
    const file = process.env.DEMO_REPLAY_FILE;
    if (!file) return;
    this.manager = new ConnectionManager(new ReplayProvider(file), this.market);
    this.timer = setInterval(() => {
      if (this.cycle) return;
      this.cycle = this.manager!.cycle(Date.now()).catch(async () => {
        this.logger.warn("Market cycle failed. Expired quotes are suppressed.");
        await this.market.guard(replayProvider, "feed_processing_error").catch(() => {});
      }).finally(() => { this.cycle = undefined; });
    }, 100);
  }

  private async updateLive() {
    const now=Date.now();
    if (now>=this.refreshAt) {
      this.refreshAt=now+5000;
      const symbols=await this.market.liveSymbols();
      if (symbols.join(",")!==this.liveSymbols) {
        await this.liveManager?.close();
        this.liveManager=symbols.length ? new ConnectionManager(new KrakenProvider(symbols),this.market,5000) : undefined;
        this.liveSymbols=symbols.join(",");
      }
    }
    await this.liveManager?.cycle(Date.now());
  }

  attach(server: Server) {
    this.server = server;
    this.sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
    server.on("upgrade", this.upgrade);
  }

  private upgrade = (req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
    const origins = (process.env.MARKET_WS_ORIGINS ?? "http://localhost:3102,http://127.0.0.1:3102").split(",").map(value => value.trim());
    if (req.url !== "/v1/market/stream" || (req.headers.origin && !origins.includes(req.headers.origin)) || !this.sockets || this.sockets.clients.size >= 100) {
      socket.destroy();
      return;
    }
    this.sockets.handleUpgrade(req, socket, head, ws => this.subscribe(ws));
  };

  private subscribe(ws: WebSocket) {
    let hash: string | undefined;
    let monitor = false;
    let inFlight = false;
    let last = "";
    const deadline = setTimeout(() => { if (!hash) ws.close(1008, "Authentication required"); }, 5000);
    const publish = async () => {
      if (!hash || inFlight || ws.readyState !== WebSocket.OPEN) return;
      inFlight = true;
      try {
        const actor = await this.auth.identity(hash);
        if (!actor || !(monitor ? ["catalog", "operations", "auditor"] : ["customer", "catalog", "operations", "auditor"]).includes(actor.role)) {
          ws.close(1008, "Subscription denied");
          return;
        }
        const payload = monitor
          ? { type: "monitor", ...await this.market.admin() }
          : { type: "quotes", executionEnvironment:"demo", source: "per_instrument", instruments: await this.market.snapshot() };
        const update = JSON.stringify(payload);
        if (ws.bufferedAmount > 128 * 1024) ws.close(1013, "Consumer too slow");
        else if (last !== update && ws.readyState === WebSocket.OPEN) {
          ws.send(update);
          last = update;
        }
      } catch {
        ws.close(1011, "Market unavailable");
      } finally { inFlight = false; }
    };
    const timer = setInterval(() => void publish(), 250);
    ws.on("message", message => {
      try {
        const input = JSON.parse(message.toString());
        if (hash || typeof input.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(input.token) ||
            !["quotes", "monitor"].includes(input.channel)) {
          ws.close(1008, "Invalid subscription");
          return;
        }
        hash = createHash("sha256").update(input.token).digest("hex");
        monitor = input.channel === "monitor";
        void publish();
      } catch { ws.close(1008, "Invalid subscription"); }
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => { clearTimeout(deadline); clearInterval(timer); });
  }

  async beforeApplicationShutdown() {
    clearInterval(this.timer);
    clearInterval(this.liveTimer);
    this.server?.off("upgrade", this.upgrade);
    for (const ws of this.sockets?.clients ?? []) ws.terminate();
    this.sockets?.close();
    await this.cycle;
    await this.manager?.close();
    await this.liveCycle;
    await this.liveManager?.close();
  }
}

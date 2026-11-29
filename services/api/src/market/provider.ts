import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { sourceTime, type Observation } from "./pricing";

export const replayProvider = "sourced-replay";

export type Delivery = Observation & { provider: string; dataset: string; symbol: string; tradeId?:string };

export interface MarketDataProvider {
  readonly id: string;
  connect(): Promise<void>;
  read(now: number): Promise<Delivery | undefined>;
  close(): Promise<void>;
}

export class ReplayEnded extends Error {}

type RecordData = { symbol: string; bid: unknown; ask: unknown; sourceAt: unknown };
type Manifest = { source: string; quotes: RecordData[] };

export class ReplayProvider implements MarketDataProvider {
  readonly id = replayProvider;
  private manifest?: Manifest;
  private dataset = "";
  private index = 0;
  private started?: number;
  private epoch?: string;
  private deliveredAt?: number;

  constructor(private readonly filename: string) {}

  async connect() {
    if (!this.manifest) {
      if ((await stat(this.filename)).size > 16 * 1024 * 1024) throw new Error("Replay file exceeds size limit");
      const bytes = await readFile(this.filename);
      const data = JSON.parse(bytes.toString("utf8")) as Manifest;
      if (!data || typeof data.source !== "string" || !data.source.trim() || data.source.length > 200 ||
          !Array.isArray(data.quotes) || !data.quotes.length ||
          data.quotes.some(row => !row || typeof row.symbol !== "string" || !row.symbol.length || row.symbol.length > 64) ||
          sourceTime(data.quotes[0].sourceAt) === undefined) {
        throw new Error("Invalid replay manifest");
      }
      this.manifest = data;
      this.dataset = `${data.source}#sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    }
    if (this.index >= this.manifest.quotes.length) throw new ReplayEnded();
    this.epoch = randomUUID();
  }

  async read(now: number): Promise<Delivery | undefined> {
    if (!this.epoch || !this.manifest) throw new Error("Provider disconnected");
    const raw = this.manifest.quotes[this.index];
    if (!raw) {
      if (this.deliveredAt === now) return undefined;
      throw new ReplayEnded();
    }
    this.started ??= now;
    const original = sourceTime(raw.sourceAt);
    const origin = sourceTime(this.manifest.quotes[0].sourceAt)!;
    const replayAt = original === undefined ? now : this.started + original - origin;
    if (replayAt > now) return undefined;
    this.index++;
    this.deliveredAt = now;
    return { ...raw, raw, replayAt, receivedAt: now, epoch: this.epoch, provider: this.id, dataset: this.dataset };
  }

  async close() { this.epoch = undefined; }
}

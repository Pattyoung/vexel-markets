import { ReplayEnded, type Delivery, type MarketDataProvider } from "./provider";

export interface FeedSink {
  ingest(delivery: Delivery): Promise<void>;
  guard(provider: string, reason?: string): Promise<void>;
}

export class ConnectionManager {
  private connected = false;
  private ended = false;
  private retryAt = 0;
  private pending?: Delivery;

  constructor(private readonly provider: MarketDataProvider, private readonly sink: FeedSink,private readonly retryDelay=1000) {}

  async cycle(now: number) {
    if (this.ended) return;
    await this.sink.guard(this.provider.id, this.connected ? undefined : "feed_disconnected");
    if (now < this.retryAt) return;
    if (!this.connected) {
      try {
        await this.provider.connect();
        this.connected = true;
      } catch (error) {
        await this.disconnect(error, now);
        return;
      }
    }
    for (let i = 0; i < 100; i++) {
      if (!this.pending) {
        try {
          const record=await this.provider.read(now);
          if (!record) return;
          this.pending={...record,provider:this.provider.id};
        } catch (error) {
          await this.disconnect(error, now);
          return;
        }
      }
      await this.sink.ingest(this.pending);
      this.pending=undefined;
    }
  }

  private async disconnect(error: unknown, now: number) {
    this.connected = false;
    this.retryAt = now + this.retryDelay;
    const ended = error instanceof ReplayEnded;
    const reason=error instanceof Error && error.message==="Order book integrity failed" ? "book_integrity_failed" :
      error instanceof Error && error.message==="Book requires a fresh snapshot" ? "book_snapshot_required" : "feed_disconnected";
    await this.sink.guard(this.provider.id, ended ? "replay_ended" : reason);
    this.ended = ended;
    await this.provider.close();
  }

  async close() {
    await this.sink.guard(this.provider.id, "feed_stopped");
    await this.provider.close();
  }
}

import { ReplayEnded, type Delivery, type MarketDataProvider } from "./provider";

export interface FeedSink {
  ingest(delivery: Delivery): Promise<void>;
  guard(provider: string, reason?: string): Promise<void>;
}

export class ConnectionManager {
  private connected = false;
  private ended = false;
  private retryAt = 0;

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
      let record;
      try { record = await this.provider.read(now); } catch (error) {
        await this.disconnect(error, now);
        return;
      }
      if (!record) return;
      await this.sink.ingest({ ...record, provider: this.provider.id });
    }
  }

  private async disconnect(error: unknown, now: number) {
    this.connected = false;
    this.retryAt = now + this.retryDelay;
    const ended = error instanceof ReplayEnded;
    await this.sink.guard(this.provider.id, ended ? "replay_ended" : "feed_disconnected");
    this.ended = ended;
    await this.provider.close();
  }

  async close() {
    await this.sink.guard(this.provider.id, "feed_stopped");
    await this.provider.close();
  }
}

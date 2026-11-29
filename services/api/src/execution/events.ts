import type { PoolClient } from "pg";
import { Database } from "../database";

export interface ExecutionEvent {
  stream:"market"|"account";
  subject:string;
  sequence:string;
  source_id:string;
  kind:"quote"|"market_state"|"fill"|"cash"|"financing";
  created_at:Date;
}

export class ExecutionEvents {
  constructor(private readonly db:Database) {}

  async drain(consumer:string,process:(event:ExecutionEvent)=>Promise<void>) {
    const {rows:streams}=await this.db.pool.query<{stream:string;subject:string}>(`SELECT h.stream,h.subject
      FROM vexel.execution_event_heads h LEFT JOIN vexel.execution_event_checkpoints c
        ON c.consumer=$1 AND c.stream=h.stream AND c.subject=h.subject
      LEFT JOIN vexel.execution_events e ON e.stream=h.stream AND e.subject=h.subject AND e.sequence=coalesce(c.sequence,0)+1
      WHERE h.sequence>coalesce(c.sequence,0)
      ORDER BY c.updated_at NULLS FIRST,e.created_at NULLS LAST,h.stream,h.subject`,[consumer]);
    for (const stream of streams) {
      for (let count=0;count<16;count++) {
        let attempted:string|undefined;
        let reason="processing_failed";
        try {
          const advanced=await this.db.transaction(async client=>{
            const lock=await client.query(`SELECT pg_try_advisory_xact_lock(hashtextextended($1,74032853)) AS acquired`,
              [JSON.stringify([consumer,stream.stream,stream.subject])]);
            if (!lock.rows[0].acquired) return false;
            await client.query(`INSERT INTO vexel.execution_event_checkpoints(consumer,stream,subject)
              VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[consumer,stream.stream,stream.subject]);
            const {rows:[state]}=await client.query(`SELECT c.sequence AS checkpoint,h.sequence AS head
              FROM vexel.execution_event_checkpoints c JOIN vexel.execution_event_heads h USING(stream,subject)
              WHERE c.consumer=$1 AND c.stream=$2 AND c.subject=$3`,[consumer,stream.stream,stream.subject]);
            if (state.head===state.checkpoint) return false;
            attempted=String(BigInt(state.checkpoint)+1n);
            const {rows:[event]}=await client.query<ExecutionEvent>(`SELECT * FROM vexel.execution_events
              WHERE stream=$1 AND subject=$2 AND sequence=$3`,[stream.stream,stream.subject,attempted]);
            if (!event) {
              reason="sequence_gap";
              throw new Error("Execution event sequence gap");
            }
            await process(event);
            await client.query(`UPDATE vexel.execution_event_checkpoints SET sequence=$4,updated_at=clock_timestamp()
              WHERE consumer=$1 AND stream=$2 AND subject=$3`,[consumer,stream.stream,stream.subject,event.sequence]);
            return true;
          });
          if (!advanced) break;
        } catch (error) {
          if (!attempted) throw error;
          await this.db.pool.query(`INSERT INTO vexel.execution_event_failures(consumer,stream,subject,sequence,reason)
            SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS (SELECT 1 FROM vexel.execution_event_failures
              WHERE consumer=$1 AND stream=$2 AND subject=$3 AND sequence=$4 AND reason=$5
                AND occurred_at>clock_timestamp()-interval '1 minute')`,[consumer,stream.stream,stream.subject,attempted,reason]);
          break;
        }
      }
    }
  }

  async once(client:PoolClient,consumer:string,event:ExecutionEvent,target:string,work:()=>Promise<string>) {
    const key=[consumer,event.stream,event.subject,event.sequence,target];
    if ((await client.query(`SELECT 1 FROM vexel.execution_event_receipts
      WHERE consumer=$1 AND stream=$2 AND subject=$3 AND sequence=$4 AND target=$5`,key)).rowCount) return;
    const outcome=await work();
    await client.query("INSERT INTO vexel.execution_event_receipts VALUES($1,$2,$3,$4,$5,$6)",[...key,outcome]);
  }

  async status() {
    const {rows:lag}=await this.db.pool.query(`SELECT h.stream,h.subject,h.sequence AS head,c.sequence AS checkpoint,
      h.sequence-coalesce(c.sequence,0) AS outstanding,e.created_at AS oldest_unprocessed_at
      FROM vexel.execution_event_heads h LEFT JOIN vexel.execution_event_checkpoints c
        ON c.consumer='trade-automation' AND c.stream=h.stream AND c.subject=h.subject
      LEFT JOIN vexel.execution_events e ON e.stream=h.stream AND e.subject=h.subject AND e.sequence=coalesce(c.sequence,0)+1
      ORDER BY outstanding DESC,h.stream,h.subject LIMIT 100`);
    const {rows:failures}=await this.db.pool.query(`SELECT f.*,coalesce(c.sequence>=f.sequence,false) AS recovered
      FROM vexel.execution_event_failures f LEFT JOIN vexel.execution_event_checkpoints c USING(consumer,stream,subject)
      ORDER BY f.id DESC LIMIT 100`);
    return {lag,failures};
  }
}

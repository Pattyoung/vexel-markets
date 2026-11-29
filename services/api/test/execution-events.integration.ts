import { randomUUID } from "node:crypto";
import { Database } from "../src/database";
import { ExecutionEvents } from "../src/execution/events";
import { migrate } from "../src/migration-runner";

jest.setTimeout(30000);

test("restarts after interrupted delivery, replays in order and stops at a sequence gap",async()=>{
  const db=new Database();
  const instrument=randomUUID();
  const first=randomUUID();
  const second=randomUUID();
  const consumer="fixture-"+randomUUID();
  const target=randomUUID();
  try {
    await migrate(db.pool);
    await expect(db.transaction(async client=>{
      await client.query("SELECT vexel.append_execution_event('market',$1,'quote',$2)",[instrument,randomUUID()]);
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect((await db.pool.query("SELECT * FROM vexel.execution_events WHERE subject=$1",[instrument])).rowCount).toBe(0);
    await db.pool.query("SELECT vexel.append_execution_event('market',$1,'quote',$2)",[instrument,first]);
    await db.pool.query("SELECT vexel.append_execution_event('market',$1,'quote',$2)",[instrument,second]);
    const events=new ExecutionEvents(db);
    let effects=0;
    await events.drain(consumer,async event=>{
      if (event.subject!==instrument) return;
      await db.transaction(client=>events.once(client,consumer,event,target,async()=>{ effects++; return "recorded"; }));
      throw new Error("checkpoint interrupted");
    });
    const seen:string[]=[];
    const restart=new ExecutionEvents(db);
    await restart.drain(consumer,async event=>{
      if (event.subject!==instrument) return;
      seen.push(event.source_id);
      await db.transaction(client=>restart.once(client,consumer,event,target,async()=>{ effects++; return "recorded"; }));
    });
    expect(seen).toEqual([first,second]);
    expect(effects).toBe(2);

    const replay:string[]=[];
    await restart.drain(consumer+"-audit",async event=>{ if (event.subject===instrument) replay.push(event.sequence); });
    expect(replay).toEqual(["1","2"]);
    await db.pool.query("UPDATE vexel.execution_event_heads SET sequence=3 WHERE stream='market' AND subject=$1",[instrument]);
    await restart.drain(consumer,async event=>{ if (event.subject===instrument) throw new Error("must not advance a gap"); });
    const {rows}=await db.pool.query("SELECT sequence,reason FROM vexel.execution_event_failures WHERE consumer=$1 AND subject=$2 ORDER BY id",
      [consumer,instrument]);
    expect(rows).toEqual([{sequence:"1",reason:"processing_failed"},{sequence:"3",reason:"sequence_gap"}]);
    const checkpoint=await db.pool.query("SELECT sequence FROM vexel.execution_event_checkpoints WHERE consumer=$1 AND subject=$2",[consumer,instrument]);
    expect(checkpoint.rows[0].sequence).toBe("2");
  } finally { await db.onApplicationShutdown(); }
});

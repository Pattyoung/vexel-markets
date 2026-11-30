import type { Pool,PoolClient } from "pg";

type Candidate={batch_id:string;position_id:string;account_id:string};

/** Durable calendar and accrual tables are the queue. The timer only wakes discovery. */
export class StagingFinancing {
  constructor(private readonly pool:Pool) {}

  private async transaction(action:(client:PoolClient)=>Promise<void>) {
    const client=await this.pool.connect();
    let discard=false;
    try {
      await client.query("BEGIN");
      await action(client);
      await client.query("COMMIT");
    } catch(error) {
      try {await client.query("ROLLBACK");} catch {discard=true;}
      throw error;
    } finally {client.release(discard);}
  }

  async work() {
    await this.pool.query(`INSERT INTO vexel_live.financing_batches(specification_id,business_date,cutoff,days)
      SELECT DISTINCT s.id,w.business_date,w.cutoff,w.days
      FROM vexel_live.fills f JOIN vexel_live.trading_versions s ON s.id=f.specification_id
      CROSS JOIN LATERAL vexel_live.financing_windows(CASE WHEN jsonb_typeof(s.terms->'financing')='object'
        THEN s.terms->'financing' ELSE '{"windows":[]}' END) w
      WHERE f.version=1 AND f.executed_at<w.cutoff AND w.cutoff<=statement_timestamp() AND w.days>0
        AND vexel_live.valid_financing(s.terms->'financing')
      ON CONFLICT(specification_id,business_date) DO NOTHING`);
    const {rows:candidates}=await this.pool.query<Candidate>(`SELECT b.id AS batch_id,f.position_id,o.account_id
      FROM vexel_live.financing_batches b JOIN vexel_live.fills f ON f.version=1 AND f.specification_id=b.specification_id
      JOIN vexel_live.orders o ON o.id=f.order_id
      WHERE f.executed_at<b.cutoff AND (SELECT sum(h.delta) FROM vexel_live.fills h
        WHERE h.position_id=f.position_id AND h.executed_at<b.cutoff)<>0
        AND NOT EXISTS (SELECT 1 FROM vexel_live.financing_accruals a WHERE a.batch_id=b.id AND a.position_id=f.position_id)
        AND NOT EXISTS (SELECT 1 FROM vexel_live.financing_failures e
          WHERE e.batch_id=b.id AND e.position_id=f.position_id AND e.occurred_at>statement_timestamp()-interval '1 minute')
      ORDER BY b.cutoff,b.id,f.position_id LIMIT 64`);
    for (const item of candidates) {
      try {await this.accrue(item);}
      catch {await this.failure(item,"financing_accrual_failed");}
    }
    const {rows:accruals}=await this.pool.query(`SELECT a.id,a.account_id,a.batch_id,a.position_id FROM vexel_live.financing_accruals a
      WHERE NOT EXISTS(SELECT 1 FROM vexel_live.financing_postings p WHERE p.accrual_id=a.id)
        AND NOT EXISTS (SELECT 1 FROM vexel_live.financing_failures e
          WHERE e.batch_id=a.batch_id AND e.position_id=a.position_id AND e.occurred_at>statement_timestamp()-interval '1 minute')
      ORDER BY a.created_at,a.id LIMIT 64`);
    for (const item of accruals) {
      try {await this.post(item.id,item.account_id);}
      catch {await this.failure(item,"financing_post_failed");}
    }
  }

  private async failure(item:Candidate,reason:string,db:Pool|PoolClient=this.pool) {
    await db.query(`INSERT INTO vexel_live.financing_failures(batch_id,position_id,reason) VALUES($1,$2,$3)`,
      [item.batch_id,item.position_id,reason]);
  }

  async accrue(item:Candidate) {
    await this.transaction(async client=>{
      await client.query("SELECT id FROM vexel_live.accounts WHERE id=$1 FOR UPDATE",[item.account_id]);
      await client.query("SELECT pg_advisory_xact_lock_shared(84261,13)");
      const prior=await client.query("SELECT 1 FROM vexel_live.financing_accruals WHERE batch_id=$1 AND position_id=$2",
        [item.batch_id,item.position_id]);
      if (prior.rowCount) return;
      const {rowCount}=await client.query(`INSERT INTO vexel_live.financing_accruals(batch_id,position_id,account_id,evidence)
        SELECT $1,$2,$3,e FROM vexel_live.financing_evidence($1,$2) e WHERE e IS NOT NULL
        ON CONFLICT(batch_id,position_id) DO NOTHING`,[item.batch_id,item.position_id,item.account_id]);
      if (!rowCount) await this.failure(item,"financing_evidence_unavailable",client);
    });
  }

  async post(id:string,account:string) {
    await this.transaction(async client=>{
      await client.query("SELECT id FROM vexel_live.accounts WHERE id=$1 FOR UPDATE",[account]);
      await client.query("SELECT pg_advisory_xact_lock_shared(84261,13)");
      const {rowCount}=await client.query(`INSERT INTO vexel_live.financing_postings(accrual_id)
        SELECT id FROM vexel_live.financing_accruals a WHERE id=$1 AND account_id=$2
          AND evidence=vexel_live.financing_evidence(a.batch_id,a.position_id)
        ON CONFLICT(accrual_id) DO NOTHING`,[id,account]);
      if (!rowCount) {
        if (!(await client.query("SELECT 1 FROM vexel_live.financing_postings WHERE accrual_id=$1",[id])).rowCount)
          throw new Error("Accrual no longer matches cutoff evidence");
        return;
      }
      await client.query(`INSERT INTO vexel_live.journals(account_id,chart_id,entity,currency,event_id,kind,book,debit,credit,amount)
        SELECT b.account_id,b.chart_id,b.entity,b.currency,a.id,'financing',l.*
        FROM vexel_live.financing_accruals a JOIN vexel_live.account_books b USING(account_id)
        CROSS JOIN LATERAL vexel_live.financing_lines((a.evidence->'fx'->>'amount')::numeric) l WHERE a.id=$1`,[id]);
      await client.query(`INSERT INTO vexel_live.functional_financing_journals(accrual_id,chart_id,entity,currency,debit,credit,amount)
        SELECT a.id,l.* FROM vexel_live.financing_accruals a
        CROSS JOIN LATERAL vexel_live.functional_financing_line(a.id,a.evidence) l WHERE a.id=$1`,[id]);
      await client.query(`INSERT INTO vexel_live.terminal_events(account_id,source_id,kind,evidence)
        SELECT account_id,id,'financing',jsonb_build_object('batchId',batch_id,'positionId',position_id,'actor','staging_rollover_worker')
        FROM vexel_live.financing_accruals WHERE id=$1`,[id]);
    });
  }

  async history(account:string) {
    return (await this.pool.query(`SELECT a.id,a.position_id,b.cutoff,b.business_date,a.evidence,p.posted_at
      FROM vexel_live.financing_accruals a JOIN vexel_live.financing_batches b ON b.id=a.batch_id
      LEFT JOIN vexel_live.financing_postings p ON p.accrual_id=a.id WHERE a.account_id=$1
      ORDER BY b.cutoff DESC,a.id LIMIT 100`,[account])).rows;
  }

  async status() {
    return (await this.pool.query(`SELECT
      (SELECT coalesce(jsonb_agg(x),'[]') FROM (SELECT * FROM vexel_live.financing_batches ORDER BY cutoff DESC LIMIT 50) x) AS batches,
      (SELECT coalesce(jsonb_agg(x),'[]') FROM (SELECT * FROM vexel_live.financing_failures ORDER BY id DESC LIMIT 50) x) AS failures,
      (SELECT coalesce(jsonb_agg(x),'[]') FROM (
        SELECT s.id AS specification_id,s.instrument_id,w.*
        FROM vexel_live.effective_trading_versions s
        CROSS JOIN LATERAL vexel_live.financing_windows(CASE WHEN jsonb_typeof(s.terms->'financing')='object'
          THEN s.terms->'financing' ELSE '{"windows":[]}' END) w
        WHERE s.kind='specification' AND w.cutoff>statement_timestamp() AND w.days>0 ORDER BY w.cutoff LIMIT 50
      ) x) AS upcoming,
      (SELECT coalesce(jsonb_agg(x),'[]') FROM (
        SELECT a.id,a.position_id,b.cutoff,a.evidence,p.posted_at FROM vexel_live.financing_accruals a
        JOIN vexel_live.financing_batches b ON b.id=a.batch_id LEFT JOIN vexel_live.financing_postings p ON p.accrual_id=a.id
        ORDER BY a.created_at DESC LIMIT 50
      ) x) AS calculations,
      (SELECT count(*)::text FROM vexel_live.financing_accruals a LEFT JOIN vexel_live.financing_postings p ON p.accrual_id=a.id
        WHERE p.accrual_id IS NULL) AS unposted`)).rows[0];
  }
}

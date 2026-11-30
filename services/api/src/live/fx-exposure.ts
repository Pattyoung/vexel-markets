import { createHash,randomUUID } from "node:crypto";
import type { Pool,PoolClient } from "pg";

export async function postExposureJournals(client:PoolClient,event:string) {
  await client.query(`INSERT INTO vexel_live.journals
    (event_id,account_id,kind,chart_id,entity,currency,debit,credit,amount,functional_period_id,book)
    SELECT $1,l.*,'broker' FROM vexel_live.fx_exposure_movements($1) l`,[event]);
}

export class FxExposure {
  constructor(private readonly pool:Pool) {}

  private async audit(kind:string,actor:string,correlation:string,evidence:object) {
    await this.pool.query("INSERT INTO vexel_live.audit_outbox(event_id,kind,actor,correlation,evidence) VALUES($1,$2,$3,$4,$5)",
      [randomUUID(),kind,actor,correlation,evidence]);
  }

  async previewAsStaff(exposure:string,original:string,actor:string,reason:string,correlation:string) {
    await this.audit("staging.fx.previewed.v1",actor,correlation,{exposureId:exposure,original,reason});
    return this.preview(exposure,original);
  }

  async preview(exposure:string,original:string) {
    const {rows:[row]}=await this.pool.query(`SELECT p.carrying::text,p.value::text,
      trim_scale(p.value-p.carrying)::text AS realized,p.evidence
      FROM vexel_live.fx_settlement_plan($1,$2,(SELECT coalesce(sum(r.original),0)
        FROM vexel_live.fx_settlement_requests r JOIN vexel_live.fx_settlements s ON s.id=r.id
        WHERE r.exposure_id=$1),statement_timestamp()) p`,[exposure,original]);
    return row ? {...row,approvalFingerprint:this.fingerprint(row)} : undefined;
  }

  private fingerprint(row:{carrying:string;value:string;evidence:unknown}) {
    return createHash("sha256").update(JSON.stringify([row.carrying,row.value,row.evidence])).digest("hex");
  }

  async request(id:string,exposure:string,requester:string,reason:string,original:string) {
    await this.pool.query(`INSERT INTO vexel_live.fx_settlement_requests(id,exposure_id,requester,reason,original)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING`,[id,exposure,requester,reason,original]);
    return Boolean((await this.pool.query(`SELECT 1 FROM vexel_live.fx_settlement_requests
      WHERE id=$1 AND exposure_id=$2 AND requester=$3 AND reason=$4 AND original=$5`,
    [id,exposure,requester,reason,original])).rowCount);
  }

  async approve(id:string,actor:string,reason:string,correlation:string,fingerprint:string) {
    const client=await this.pool.connect();
    let discard=false;
    try {
      await client.query("BEGIN");
      // Serialize retries of the same request before the database exposure lock serializes allocations.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,181))",[id]);
      const {rows:[existing]}=await client.query(`SELECT approver,reason,carrying::text,value::text,evidence
        FROM vexel_live.fx_settlements WHERE id=$1`,[id]);
      if (existing) {
        await client.query("COMMIT");
        return existing.approver===actor && existing.reason===reason && this.fingerprint(existing)===fingerprint;
      }
      const {rows:[planned]}=await client.query(`INSERT INTO vexel_live.fx_settlements(id,approver,reason) VALUES($1,$2,$3)
        RETURNING carrying::text,value::text,evidence`,[id,actor,reason]);
      if (this.fingerprint(planned)!==fingerprint) {
        await client.query("ROLLBACK");
        return false;
      }
      await postExposureJournals(client,id);
      await client.query(`INSERT INTO vexel_live.audit_outbox(event_id,kind,actor,correlation,evidence)
        SELECT $1,'staging.fx.settled.v1',$2,$3,jsonb_build_object('exposureId',exposure_id,'requester',requester,'reason',$4::text)
        FROM vexel_live.fx_settlement_requests WHERE id=$1`,[id,actor,correlation,reason]);
      await client.query("COMMIT");
      return true;
    } catch(error) {
      try {await client.query("ROLLBACK");} catch {discard=true;}
      if ((error as {code?:string}).code==="P0001") return false;
      throw error;
    } finally {client.release(discard);}
  }

  async dispose(id:string,actor:string,decision:"rejected"|"cancelled",reason:string,correlation:string) {
    try {
      await this.pool.query(`WITH recorded AS (
        INSERT INTO vexel_live.fx_settlement_dispositions(request_id,actor,decision,reason) VALUES($1,$2,$3,$4)
        ON CONFLICT(request_id) DO NOTHING RETURNING *
      ) INSERT INTO vexel_live.audit_outbox(event_id,kind,actor,correlation,evidence)
        SELECT request_id,'staging.fx.'||decision||'.v1',actor,$5,
          jsonb_build_object('requestId',request_id,'reason',reason) FROM recorded`,[id,actor,decision,reason,correlation]);
      return Boolean((await this.pool.query(`SELECT 1 FROM vexel_live.fx_settlement_dispositions
        WHERE request_id=$1 AND actor=$2 AND decision=$3 AND reason=$4`,[id,actor,decision,reason])).rowCount);
    } catch(error) {
      if ((error as {code?:string}).code==="P0001") return false;
      throw error;
    }
  }

  async inspect(account:string,actor:string,reason:string,correlation:string) {
    await this.audit("staging.fx.inspected.v1",actor,correlation,{accountId:account,reason});
    return (await this.pool.query(`SELECT e.id,e.source_journal,e.specification_id,e.currency,e.recognized_at,e.recognition,
      e.original::text,e.carrying::text,j.entity,j.currency AS functional_currency,
      j.functional_period_id,'receivable' AS direction,
      trim_scale(e.original-coalesce(s.original,0))::text AS unsettled,
      trim_scale(e.carrying-coalesce(s.carrying,0))::text AS clearing,
      trim_scale(coalesce(s.realized,0))::text AS realized,s.history
      FROM vexel_live.fx_exposures e JOIN vexel_live.journals j ON j.id=e.source_journal
      CROSS JOIN LATERAL (SELECT sum(r.original) FILTER(WHERE f.id IS NOT NULL) AS original,sum(f.carrying) AS carrying,
        sum(f.value-f.carrying) AS realized,coalesce(jsonb_agg(jsonb_build_object('id',r.id,'reason',r.reason,
          'original',r.original::text,'cutoff',f.cutoff,'carrying',f.carrying::text,'value',f.value::text,'evidence',f.evidence,
          'status',coalesce(d.decision,CASE WHEN f.id IS NOT NULL THEN 'settled' ELSE 'requested' END),
          'disposition',CASE WHEN d.request_id IS NOT NULL THEN to_jsonb(d) END)
          ORDER BY r.created_at),'[]') AS history
        FROM vexel_live.fx_settlement_requests r LEFT JOIN vexel_live.fx_settlements f ON f.id=r.id
        LEFT JOIN vexel_live.fx_settlement_dispositions d ON d.request_id=r.id
        WHERE r.exposure_id=e.id) s
      WHERE e.account_id=$1 ORDER BY e.recognized_at DESC,e.id LIMIT 100`,[account])).rows;
  }
}

import type { PoolClient } from "pg";

export interface IdentityDocumentStorage {
  put(db:PoolClient,id:string,payload:Buffer,days:number):Promise<void>;
  read(db:PoolClient,id:string):Promise<Buffer|undefined>;
  deleteExpired(db:PoolClient,id:string):Promise<boolean>;
}

export interface IdentityDocumentScanner {
  scan(payload:Buffer):Promise<"clean_fixture"|"rejected"|"scanner_unavailable">;
}

export class LocalIdentityDocumentStorage implements IdentityDocumentStorage {
  async put(db:PoolClient,id:string,payload:Buffer,days:number) {
    await db.query(`INSERT INTO vexel.identity_document_objects(submission_id,payload,expires_at)
      VALUES($1,$2,clock_timestamp()+make_interval(days=>$3))`,[id,payload,days]);
  }
  async read(db:PoolClient,id:string) {
    return (await db.query(`SELECT payload FROM vexel.identity_document_objects
      WHERE submission_id=$1 AND expires_at>clock_timestamp()`,[id])).rows[0]?.payload;
  }
  async deleteExpired(db:PoolClient,id:string) {
    return Boolean((await db.query(`DELETE FROM vexel.identity_document_objects
      WHERE submission_id=$1 AND expires_at<=clock_timestamp()`,[id])).rowCount);
  }
}

export class LocalIdentityDocumentScanner implements IdentityDocumentScanner {
  async scan(payload:Buffer) {
    if (process.env.TRADING_MODE!=="demo" || process.env.VEXEL_LOCAL_DOCUMENT_SCANNER!=="fixture") return "scanner_unavailable";
    // This adapter only recognizes fixture documents. A production scanner must isolate and inspect arbitrary content.
    return /^%PDF-1\.4\nfictional [a-zA-Z0-9 ._-]{1,100}$/.test(payload.toString("utf8")) ? "clean_fixture" : "rejected";
  }
}

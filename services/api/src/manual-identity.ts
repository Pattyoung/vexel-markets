import { BadRequestException, Body, ConflictException, Controller, Get, Header, NotFoundException, Param, ParseUUIDPipe, Post } from "@nestjs/common";
import { IsIn, IsString, Length, MaxLength, Matches } from "class-validator";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { Roles } from "./auth";
import { Context, type ApiContext } from "./context";
import { audit, Database, lockActor } from "./database";

const uuid = new ParseUUIDPipe({ version: "4" });
const statusQuery = `SELECT s.id,s.submitted_at AS "submittedAt",coalesce(r.decision,'pending_review') AS status,
  r.feedback,r.reviewed_at AS "reviewedAt" FROM vexel.identity_submissions s
  LEFT JOIN vexel.identity_reviews r ON r.submission_id=s.id`;

class IdentitySubmission {
  @IsString() @MaxLength(349528) @Matches(/^[a-zA-Z0-9+/]+={0,2}$/) document!: string;
}

class IdentityReview {
  @IsIn(["approved","rejected","more_information"]) decision!: string;
  @IsString() @Length(5,300) feedback!: string;
}

export async function requireWithdrawalIdentity(client: PoolClient, actor: string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,74131406))",[actor]);
  const { rows: [latest] } = await client.query(statusQuery +
    " WHERE s.customer_actor=$1 ORDER BY s.submitted_at DESC,s.id DESC LIMIT 1",[actor]);
  if (latest?.status !== "approved") throw new ConflictException("Staff-reviewed identity verification is required for native withdrawals");
}

@Controller()
export class ManualIdentityController {
  constructor(private readonly db: Database) {}

  @Roles("customer") @Get("identity/verification")
  async status(@Context() ctx: ApiContext) {
    const { rows: [latest] } = await this.db.pool.query(statusQuery +
      " WHERE s.customer_actor=$1 ORDER BY s.submitted_at DESC,s.id DESC LIMIT 1",[ctx.actor.id]);
    return { mode:"demo", verification:latest ?? {status:"not_submitted"} };
  }

  @Roles("customer") @Post("identity/verification")
  submit(@Context() ctx: ApiContext,@Body() input: IdentitySubmission) {
    const document = Buffer.from(input.document,"base64");
    if (document.length>262144 || document.toString("base64")!==input.document || document.subarray(0,5).toString()!=="%PDF-") {
      throw new BadRequestException("Use a fictional test PDF up to 256 KiB");
    }
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,74131406))",[ctx.actor.id]);
      const { rows:[latest] } = await client.query(statusQuery +
        " WHERE s.customer_actor=$1 ORDER BY s.submitted_at DESC,s.id DESC LIMIT 1",[ctx.actor.id]);
      if (latest && !["rejected","more_information"].includes(latest.status)) {
        throw new ConflictException("A submission is already pending or approved");
      }
      const id=randomUUID();
      await client.query("INSERT INTO vexel.identity_submissions(id,customer_actor,document) VALUES($1,$2,$3)",[id,ctx.actor.id,document]);
      await audit(client,ctx.actor.id,"identity.submitted","identity_submission",id,ctx.correlation,{previousSubmission:latest?.id});
      return {id,status:"pending_review",mode:"demo"};
    });
  }

  @Roles("operations") @Get("admin/identity")
  async queue() {
    const {rows}=await this.db.pool.query(`SELECT q.*,u.email FROM (
      SELECT DISTINCT ON (s.customer_actor) s.customer_actor AS actor,` +
      statusQuery.slice("SELECT ".length) +
      " ORDER BY s.customer_actor,s.submitted_at DESC,s.id DESC) q JOIN vexel.users u ON u.id=q.actor ORDER BY q.\"submittedAt\" DESC LIMIT 100");
    return {mode:"demo",submissions:rows};
  }

  @Roles("operations") @Get("admin/identity/:id/document")
  @Header("Cache-Control","private, no-store")
  @Header("X-Content-Type-Options","nosniff")
  document(@Context() ctx: ApiContext,@Param("id",uuid) id:string) {
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      const {rows:[row]}=await client.query("SELECT document FROM vexel.identity_submissions WHERE id=$1",[id]);
      if (!row) throw new NotFoundException("Submission unavailable");
      await audit(client,ctx.actor.id,"identity.document_accessed","identity_submission",id,ctx.correlation,{});
      return {document:row.document.toString("base64"),mode:"demo"};
    });
  }

  @Roles("operations") @Post("admin/identity/:id/review")
  review(@Context() ctx:ApiContext,@Param("id",uuid) id:string,@Body() input:IdentityReview) {
    return this.db.transaction(async client=>{
      const feedback=input.feedback.trim();
      if (feedback.length<5) throw new BadRequestException("Enter review feedback");
      await lockActor(client,ctx.actor);
      const {rows:[row]}=await client.query("SELECT customer_actor FROM vexel.identity_submissions WHERE id=$1",[id]);
      if (!row || row.customer_actor===ctx.actor.id) throw new NotFoundException("Submission unavailable");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,74131406))",[row.customer_actor]);
      const inserted=await client.query(`INSERT INTO vexel.identity_reviews(submission_id,reviewer,decision,feedback)
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[id,ctx.actor.id,input.decision,feedback]);
      if (!inserted.rowCount) throw new ConflictException("Submission already reviewed");
      await audit(client,ctx.actor.id,"identity.reviewed","identity_submission",id,ctx.correlation,{decision:input.decision});
      return {id,status:input.decision,mode:"demo"};
    });
  }
}

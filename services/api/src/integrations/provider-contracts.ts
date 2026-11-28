// Planning contracts only. No implementations, runtime registration, or activation controls.
export type DecimalString = string;
export type UtcTimestamp = string;
export type AdapterIdentity = Readonly<{ providerId: string; contractVersion: string }>;
export type RequestContext = Readonly<{ correlationId: string; signal: AbortSignal }>;
export type MutationContext = RequestContext & Readonly<{ idempotencyKey: string }>;

export type ProviderResult<T> =
  | Readonly<{ kind: "observed"; data: T }>
  | Readonly<{ kind: "unavailable"; code: string }>
  | Readonly<{ kind: "unknown"; requestReference: string }>;

export interface ReferenceSubscription {
  readonly sourceSessionId: string;
  readonly events: AsyncIterable<ReferenceFeedEvent>;
  close(): Promise<void>;
}

export type ReferenceFeedEvent =
  | Readonly<{
      kind: "reference_quote";
      providerSymbol: string;
      sourceTime: UtcTimestamp;
      receivedTime: UtcTimestamp;
      bid: DecimalString;
      ask: DecimalString;
      sourceSequence?: string;
      evidenceRef?: string;
    }>
  | Readonly<{ kind: "gap" | "unavailable" | "closed"; providerSymbol?: string; observedAt: UtcTimestamp; reasonCode: string }>;

export interface ReferenceMarketDataAdapter extends AdapterIdentity {
  subscribe(input: Readonly<{
    providerSymbols: readonly string[];
    entitlementVersion: string;
  }>, context: RequestContext): Promise<ProviderResult<ReferenceSubscription>>;
}

export type IdentityObservation = Readonly<{
  caseReference: string;
  observedAt: UtcTimestamp;
  state: "pending" | "evidence_available" | "review_required" | "closed";
  evidenceRef?: string;
}>;

export interface IdentityVerificationAdapter extends AdapterIdentity {
  start(input: Readonly<{ subjectRef: string; profileVersion: string; evidenceHandle?: string }>,
    context: MutationContext): Promise<ProviderResult<IdentityObservation>>;
  lookup(reference: string, context: RequestContext): Promise<ProviderResult<IdentityObservation>>;
}

export type ScreeningObservation = Readonly<{
  caseReference: string;
  observedAt: UtcTimestamp;
  listVersions: Readonly<Record<string, string>>;
  outcome: "potential_match" | "no_match_in_supplied_scope" | "inconclusive";
  evidenceRef: string;
}>;

export interface ScreeningAdapter extends AdapterIdentity {
  screen(input: Readonly<{ subjectRef: string; approvedProfileVersion: string; listScope: readonly string[] }>,
    context: MutationContext): Promise<ProviderResult<ScreeningObservation>>;
  lookup(caseReference: string, context: RequestContext): Promise<ProviderResult<ScreeningObservation>>;
}

export type CashObservation = Readonly<{
  providerReference: string;
  observedAt: UtcTimestamp;
  state: "received" | "pending" | "settled" | "failed" | "returned" | "reversed" | "needs_review";
  currency: string;
  amount: DecimalString;
  settlementReference?: string;
}>;

export interface PaymentProviderAdapter extends AdapterIdentity {
  requestCollection(input: Readonly<{ operationId: string; payerRef: string; currency: string; amount: DecimalString }>,
    context: MutationContext): Promise<ProviderResult<CashObservation>>;
  requestPayout(input: Readonly<{ operationId: string; approvedBeneficiaryRef: string; currency: string; amount: DecimalString }>,
    context: MutationContext): Promise<ProviderResult<CashObservation>>;
  lookupByRequestReference(reference: string, context: RequestContext): Promise<ProviderResult<CashObservation>>;
}

export interface ProviderCallbackVerifier<T> extends AdapterIdentity {
  verify(input: Readonly<{ rawBody: Uint8Array; headers: Readonly<Record<string, string>>; receivedAt: UtcTimestamp }>,
    context: RequestContext): Promise<
      | Readonly<{ kind: "verified"; eventId: string; payloadFingerprint: string; observation: T }>
      | Readonly<{ kind: "rejected"; reasonCode: string }>
    >;
}

export interface SafeguardingStatementAdapter extends AdapterIdentity {
  read(input: Readonly<{ approvedClientFundsAccountRef: string; from: UtcTimestamp; to: UtcTimestamp; cursor?: string }>,
    context: RequestContext): Promise<ProviderResult<Readonly<{
      statementReference: string;
      currency: string;
      records: readonly Readonly<{ entryReference: string; valueTime: UtcTimestamp; signedAmount: DecimalString }>[];
      nextCursor?: string;
    }>>>;
}

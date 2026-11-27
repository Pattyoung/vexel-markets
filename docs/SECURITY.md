# Security architecture

**Status** Proposed controls and verification plan. See the [system architecture](SYSTEM_ARCHITECTURE.md), [API](API_DOCUMENTATION.md) and [compliance design](COMPLIANCE.md). Security approval under T02, T03 and T05 precedes shared deployment.

## Trust boundaries and identity

Use an approved identity provider with OpenID Connect and authorization code flow with PKCE for interactive sign-in. Bind identities to issuer and subject. Prefer server-managed sessions on isolated customer and staff origins using Secure, HttpOnly cookies, appropriate SameSite settings and explicit CSRF controls for mutations. Constrain redirects and CORS, validate WebSocket origins, rotate sessions after authentication or elevation, and enforce expiry and revocation on private subscriptions. Require staff MFA and define approved customer MFA, step-up and recovery controls before enabling sensitive workflows.

Validate issuer, signature, expiry and audience for tokens. Use short-lived workload identity for service calls. Authenticate both the calling service and delegated actor on trading commands. Restrict database roles by schema and function, store secrets in server-side secret management, and define rotation and revocation procedures. Use network controls to confine external feed access to the market-data service and payments connectivity to approved adapters. Keep the trading engine on private infrastructure.

## Authorization

Deny by default. Check object ownership or scoped staff permission on every API request, stream subscription, stored document and export. Recheck revoked or expired sessions and grants on active connections. Design the staff permission matrix around Support, Dealing, Risk, Finance, Compliance and Audit. Restrict sensitive approvals, prohibit self-approval where the approved control requires separation, and record exceptional access with actor, scope, reason and expiry. Customer sessions cannot activate staff features or access another customer's records. Admin access never bypasses trading and ledger invariants.

## Data and application protection

- Encrypt transport, database volumes, backups and object storage using managed secrets and keys. Limit use of production data and keep demo environments in independent identity, network, storage and credential boundaries.
- Minimize personal data, isolate verification evidence, and use scoped export access. Redact credentials, raw identity evidence and sensitive payment data from operational logs, messaging and support views.
- Validate request shapes and numeric bounds, enforce endpoint and subscription quotas, and use request tracing with opaque IDs. Verify future provider webhook signatures and prevent duplicate processing with durable inbox keys. Fail closed for protected actions when trust inputs cannot be validated.
- Append required audit evidence with the originating mutation. Restrict write and read roles separately, monitor evidence gaps and export access, and agree tamper-evidence and retention controls for each environment. Record administrative reads where the approved policy requires it.
- Use reviewed infrastructure changes, protected build identities, dependency and secret checks, and gated deployments. Keep backup keys and restore permissions controlled separately. Test restore and verify audit and ledger history after recovery.

## Threats and acceptance tests

Exercise account takeover and session reuse defenses, cross-account access denial, staff privilege separation, replay and command idempotency, manipulated quote IDs, stream authorization and revocation, provider event authenticity and audit tampering controls. Verify that secrets and private records stay out of browser artifacts and notification payloads. Establish incident triage for revoked credentials, feed integrity problems, ledger inconsistencies and suspected unauthorized access. Assign responders, escalation channels and restoration criteria before shared deployments.
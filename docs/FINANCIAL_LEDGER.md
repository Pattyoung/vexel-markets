# Financial ledger

**Status** Proposed accounting controls. Finance approval under B08–B09 and T01–T02 is required for chart of accounts, event mappings, valuation, rounding, balance definitions and sign-off. See the [schema](DATABASE_SCHEMA.md) and [PRD](PRD.md).

## Books and posting contract

The customer book attributes obligations to individual trading accounts and currencies. The broker book records the broker's own settlement, dealing and expense or income accounts under an approved chart. Related postings share a business event ID and an approved clearing or control-account mapping where applicable. Each affected book and currency balances independently. Access scopes and operational permissions separate the books. A combined report needs an approved mapping and elimination of any duplicated control amounts.

A journal header records business event, book, currency, purpose, occurrence and posting times, posting-policy version, actor and any reversal reference. Lines identify a ledger account, debit or credit and a positive exact amount. Validate line scope, positive representable amounts, total debits equal total credits and required event coverage before commit. Use database-enforced uniqueness for event, book, currency and posting purpose, and a privileged posting boundary with deferred validation or equivalent guarded invariant enforcement. Posted headers and lines are immutable. Use linked reversals and replacement postings for corrections with approval and an audit reason. Disallow backdating or period changes except through an approved accounting procedure.

## Event mappings for approval

| Event | Proposed treatment for review |
| --- | --- |
| Demo funding | Credit virtual customer liability with a balancing demo control line. Record any corresponding broker-book entries according to the approved event map. Demo funds are labeled and cannot be withdrawn or converted into real funds. |
| Opening execution | Record the fill, dealing mirror and risk commitments. Post only amounts recognized under the approved accounting policy, such as an applicable fee. A tracking event can record that no monetary amount was due. |
| Closing execution | Compute realized P&L by approved allocations and marks. Post the customer liability change and its offset, and the broker-side result under the approved chart. Realized gains and losses reverse the relevant posting directions. |
| Commission and financing | Record separate amounts and currency under an approved schedule and posting rule. Tie each charge to the underlying event. Keep spread attribution distinct from standalone charges to prevent double counting. |

In isolated staging, financing debits customer liability for net charges and credits it for net credits. The broker counterpart uses approved financing income or expense mappings. A separately configured functional journal translates the original signed accrual using cutoff FX evidence. It represents reporting and does not settle an actual FX trade. Account balances derive from account-currency journals. Reconciliation rebuilds the signed position quantity, rate, calendar multiplier, and FX amount at cutoff and compares both posting sets. Pending accruals appear separately from posted balance. Dedicated FX clearing and reversal-and-replacement workflows require additional approved account mappings and controls.

Opt-in stage trade P&L and commission also post broker functional journals, with a distinct chart and period reference. These journals represent translation of the same underlying trade, so balances and reports must keep the functional and settlement scopes separate. Reconciliation reconstructs both scopes from original trade and FX evidence. It reports conversion rounding residuals as exact signed fractions of the destination currency. Residual reporting produces no journal, and realized FX requires independently evidenced recognition and settlement of an open currency exposure.

Migration 018 adds a staging-only deferred commission receivable source. An explicitly approved contract enables the source. Recognition reclassifies the existing broker commission control balance into FX clearing without recognizing more commission. Each settlement clears its share of the original carrying amount and posts only the difference from the fresh governed functional value to FX gain or loss. Customer cash is unaffected. Carrying allocation uses cumulative rounding at chart precision, so the final settlement removes the exact original carrying value.
| Deposit, withdrawal and transfer | Later. Approved provider states distinguish instruction, reservation, settlement, failure and reversal. Reserve available funds before dispatch, then consume or release once. Same-currency internal transfers post both account sides atomically. Cross-currency workflows require explicit FX and rounding treatment. |

## Consistency and recovery

Trading and financial posting share the engine transaction. Guard the account and relevant risk rows before evaluating balances and reservations. Bind idempotency to the canonical command, and derive deterministic origin keys for each posting event. Durable provider inbox keys and external settlement references stop duplicate posting even if equivalent provider events arrive with different delivery IDs. The payment process records indeterminate external outcomes and reconciles them with provider evidence before retrying or releasing funds.

Account balance is a view of posted customer ledger activity. Equity and floating P&L use approved marks, conversion inputs and valuation times. Free and used margin and available withdrawal funds use their own approved policies for commitments and reserves. An account balance cache is rebuildable. The engine may maintain a transactionally updated book-derived balance projection for pre-trade checks. Preserve versioned calculation inputs, expose freshness and use decimal strings at service boundaries. Finance must approve computed examples for positive and negative P&L, conversions, fees and rounding.

## Reconciliation

At an approved cutoff and consistent snapshot, check journal balance per book and currency, compare reconstructed customer and broker balances with projections, match recognized trade postings to execution IDs, and compare dealing quantities to customer allocations and broker exposure. Independently reconstruct realized results and valuation using immutable quote and conversion evidence. Compare settlement movements with future provider and bank evidence as applicable. Preserve run identity, cutoff, query or policy versions, totals and named breaks. Assign breaks for review and correction, retain dispositions, and rerun after resolution. Finance approves cadence, tolerances, escalation, and any restrictions for unexplained differences.

Verify unbalanced-entry rejection, immutable histories, duplicate command and settlement handling, rollback between ledger and fill writes, deterministic reversal and restoration of balances from journals.

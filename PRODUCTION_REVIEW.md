# Production review of TheRichScript

This is the pre-implementation review. See [the deployment guide](LEDGER_ROLLOUT.md) for the implemented changes, verification and remaining limits.

Reviewed the Express API, Prisma schema, SQL migrations and deployment workflow for a personal finance tracker. This review assumes the app records financial activity and does not custody or move real funds. The deployed schema, production data, backup settings and infrastructure were not inspected.

## Release decision

Hold production rollout. The first priority is making every committed balance change explainable from durable records. Keep Express, Prisma and PostgreSQL. Use a modular monolith with one shared posting service and a separately run scheduler using that same service.

## Findings in priority order

| Priority | Evidence | Consequence and change |
|---|---|---|
| Blocker | src/controllers/transaction.controller.js lines 239–343 | A description-only edit reverses both sides of a transfer, then debits only the source. An isolated controller test with mocked Prisma returned 200 and changed balances from (90, 60) to (90, 50) for a transfer of 10. Metadata edits must skip balance writes. Financial corrections must reverse the exact original amounts and post the replacement atomically. |
| Blocker | src/controllers/plan.controller.js lines 28–47 and 68–73, src/services/cron.service.js lines 156–180 | Plan references are accepted without establishing that both assets belong to the plan owner. Enforce ownership during creation, updates and execution, backed by composite foreign keys. Check existing references before enabling jobs. |
| Blocker | src/controllers/transaction.controller.js lines 143–186, src/controllers/asset.controller.js lines 192–202 | Concurrent requests can read the same balance and overwrite each other's results. Use conditional atomic debits with a sufficient-funds predicate, check the affected row count and credit atomically. Lock multiple accounts in consistent ID order and retry transaction conflicts with bounded attempts. |
| Blocker | src/server.js lines 19–31, src/routes/cron.routes.js lines 27–31, src/services/cron.service.js lines 156–257 | Multiple API processes, restarts and manual requests can all process the same due occurrence. Remove global execution from ordinary user requests. Claim each occurrence with a database uniqueness constraint in the posting transaction. Report failed items and retry them independently. |
| Blocker | src/services/cron.service.js lines 74–102 and 191–224, src/services/fx.service.js lines 41–53 and 107–116 | Scheduled postings assume equal currency amounts. An unknown FX pair can silently receive a rate of one. Reject unsupported conversions or hold them pending a confirmed quote. Keep estimates for display separate from booked rates. |
| Blocker | src/controllers/asset.controller.js lines 85–97 and 122–130, prisma/schema.prisma lines 146–155 | Direct balance edits bypass history. Hard deletion can cascade through transfers while leaving the other account's changed balance behind. Archive funded accounts, restrict deletion of referenced records and record adjustments explicitly. |
| Before launch | src/config/config.js, src/middlewares/auth.middleware.js | Remove the built-in signing secret and fail startup when required configuration is missing. Enforce disabled and deleted account state for authenticated operations. |
| Before launch | src/app.js, src/server.js, package.json, .github/workflows/main_richscript-backend.yml | Health reports success independently of database readiness. The test command succeeds without running tests. Add database readiness, migration checks, real PostgreSQL integration tests and deployment gates. |

## Database review of all 13 models

The SQL hardening migration already checks positive transaction, plan and debt amounts, debt settlement bounds and goal amounts. Preserve those checks in migration tests. The subsequent transfer migration only prevents self-transfers when a destination exists.

| Existing table | Recommendation |
|---|---|
| User | Separate display currency from the accounting currency used for historical totals. Store an IANA time zone for recurrence and reporting. Define account closure and data removal explicitly. |
| RefreshToken | Keep hashed tokens. Make refresh rotation single-use with a conditional update inside a transaction. Index expiry for cleanup if needed. |
| Asset | Distinguish spendable account balances from investment quantity and market valuation. Keep account currency fixed after posting. Record opening balances and adjustments. |
| Transaction | Retain as an event header. Add a unique owner-scoped operation key, reversal reference, booked timestamp and explicit reporting currency. Store actual account movements as child entries. |
| PlannedExpense | Require frequency and due date for recurring plans. Derive currency from the source or validate it explicitly. Add a due-date index for global pending work after checking the query plan. |
| Goal | Decide whether funds are earmarked inside an account or moved to a separate account. Link every funding event to its goal. Derive or reconcile currentAmount from allocations. |
| Debt | Link repayments and reversals to the original debt. Enforce ownership of the contact and account. Reconcile settledAmount and status with payment history. |
| UserCategory | Keep per-user name uniqueness. Define currency for limits. Add effective dates if changing a budget must preserve historical reports. |
| UserAssetType | Keep as a user-owned label. Store accounting behavior separately from editable type names. |
| IncomeSource | Validate ownership of the default account. Define the currency of expectedAmount even if the account is removed. |
| Contact | Names can repeat. Use the ID for identity and allow duplicate names if the product supports namesakes. |
| Notification | Add an event reference and unique delivery key so retries cannot duplicate reminders. |
| AuditLog | The logAudit helper has no callers in src. Write required audit records in the same transaction as changes. Limit sensitive fields, restrict modification and define retention independently of cascading deletes. |

For owner-scoped relationships, add a unique key on (userId, id) to each referenced table and reference both columns from the child. Start with plan, goal, debt and transaction account references. For optional links, preserve userId when clearing the link. Review existing mismatches before validating constraints.

## Target write path

1. Authenticate, validate ownership and accept amounts as decimal strings. Keep decimal arithmetic through validation, computation and storage. Define rounding per currency and reject invalid precision.
2. Obtain any required FX quote before opening the database transaction. Persist the original units, both booked amounts, quote source, rate and time. Never reconstruct a reversal from a current quote.
3. In one PostgreSQL transaction, reserve the operation key, lock affected accounts, check funds, insert the event and entries, update cached balances, record audit data and enqueue notifications. A repeated key with the same payload returns the original result. Reject a different payload under that key.
4. Deliver messages after commit from a durable outbox. Reconcile cached balances against entries daily and alert on discrepancies. Expose the last successful scheduler run and oldest overdue item.

| Proposed table | Essential contract |
|---|---|
| LedgerEntry | Immutable rows with owner, transaction, account, line number, signed decimal amount and currency. Unique per transaction and line. For double-entry accounting, include income, expense, opening equity and FX clearing accounts and require zero net movement per currency at commit. |
| ScheduleOccurrence | Unique by owner, schedule kind, schedule ID and scheduled instant. Link each successful occurrence to one transaction. |
| OutboxEvent | Stable event key, payload, next attempt, attempt count and delivery state. Consumers deduplicate by event key. |

## Rollout and verification

1. First disable unsafe financial edits and unsupported scheduled FX operations. Add regression tests for metadata edits, two simultaneous debits of 80 against 100, repeated submissions, owner isolation, duplicate workers and exact FX reversals.
2. Test the full migration chain on disposable PostgreSQL. Rehearse restoring a backup. Compare existing balances and history per user and currency. Flag discrepancies for review. Where history is incomplete, use a documented opening snapshot at cutover and preserve earlier records separately to avoid double counting.
3. Route all writers through the shared service, including debt, goal and scheduled operations. Compare new and existing totals before switching reads. Require zero unexplained discrepancies and verify retries after simulated crashes.
4. Track reconciliation failures, rejected duplicates, worker delays and database errors. Document recovery ownership and test restoration against agreed recovery time and data loss limits.

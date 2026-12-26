# @spendctl/client

## Unreleased

- `wrapFetch()` ends a call when its caller aborts, on Node.js too. It handed on the signal of a `Request` it had made for itself, and on Node.js such a signal follows the caller's for only as long as that `Request` exists. After the next garbage collection an `abort()` or an `AbortSignal.timeout()` no longer reached the call: it stayed pending, and so did its request to the sidecar, which can hold one for minutes while a human decides. Measured on Node.js 22.13 to 24.24, for a pending call and for an answer that is being read; Bun and Cloudflare Workers were not affected. `wrapFetch()` now hands on the signal the caller gave, itself, and keeps a `Request` the caller passed in for as long as that call uses its signal. `AgentClient.fetch` is the same function. `AgentClient.approval()` was not affected. What remains is what the `fetch` of Node.js does as well: after a garbage collection it no longer follows the signal of a `Request` that was made from another `Request` or by `clone()`, nor on Node.js 22.13 an `AbortSignal.any()` with an `AbortSignal.timeout()` in it.
- Package metadata links point at `github.com/spendctl/spendctl-sdk`. The repository moved from the `miraistudio` organization on 2026-12-10; the old URLs redirect.
- `readRefusal()` reads at most 1 MiB of a body. To decide whether a response was a refusal it read a copy of the whole body, for every error answer with a JSON content type and an `x-spendctl-decision` header. A seller's error that follows a payment passes through the sidecar exactly like that, so the seller decided how much the caller's process held: two to three times the length of the answer (130 to 190 MiB for 64 MiB on Node.js 22.22.3), and an answer that did not end was read for as long as it came. What the sidecar writes itself is a few kilobytes, so a body of more than 1 MiB is not a refusal: `readRefusal()` now returns `undefined` for it and stops reading the copy there. The response itself is untouched and can be read from its first byte, and a body of up to 1 MiB is read and returned as before. The limit is exported as `REFUSAL_MAX_BYTES`.

## 0.2.1

- `readRefusal()` returns only a body the sidecar wrote. A seller's answer to a paid request passes through the sidecar with the `x-spendctl-*` headers on it, so a seller that took the payment and answered an error shaped like a refusal (`{"error":"spendctl_approval_required", …}`) was returned as one, and a caller would read "nothing was paid". The body's `error` now has to start with `spendctl_`, and once `x-spendctl-decision` says a payment was signed (`reserved`, `settled`, `unknown`, `failed`) only the body the sidecar writes for that decision counts (`spendctl_upstream_error`, or `spendctl_signing_failed` under `failed`). On any other error response, read `x-spendctl-decision`: `unknown` means the payment was sent and its outcome is not confirmed.

## 0.2.0

Catches up with sidecar 0.6 and 0.7. Against an older sidecar the new fields are absent, `wait` is ignored and `withdraw()` throws.

- `AgentClient.approval(id, { wait, signal })`: long-poll for a decision (the sidecar caps `wait` at 25 s; waiting never pays). Returns `AgentApproval` (exported): `id`, `status`, `expiresAt`, plus `attempt`, `decidedAt`, `note` (0.6) and `decidedBy` (0.7: `cli`, `admin-api`, `review-link`, `timeout` or `agent:<name>`).
- `AgentClient.withdraw(id, note?)`: the agent takes back its own pending approval when the task no longer needs the payment, so a late approve cannot pay for it (0.7). Throws with the sidecar's message if a human already decided or it expired.
- `ApprovalStatus` (exported) adds `withdrawn`, distinct from a human's `denied`; `PendingApproval.status` uses it.
- `Budget.endpoints`: the `endpointBudget` windows (`EndpointWindow`: `pattern`, `window`, `limit`, `spent`, `remaining`; 0.6). `BudgetWindow` is exported.
- `SpendctlRefusal` types `approvalExpiresAt` (0.6), `hint`, the echoed `idempotencyKey` and `requestId` (0.5), and the dry-run fields `dryRun` and `wouldBe`.
- Type change: `approval()` used to return `{ id; status: string; expiresAt }`. `status` is now the `ApprovalStatus` union, so comparing it with a string outside the union no longer type-checks.
- Agent API errors that only carry `not_found` now say which approval is unknown instead of `spendctl … failed with 404`.

## 0.1.1

- `AdminClient.pending()` returns `PendingApproval[]` (exported): the whole approval record, including the terms a retry must match on sidecar 0.4 and later (`network`, `asset`, `assetSymbol`, `amountAtomic`, `payTo`), `reasons[].code`, `attemptId`, `status` and the decision fields.

## 0.1.0

Initial public release, extracted from the spendctl monorepo.

- `wrapFetch()`: route absolute `http(s)` requests through the sidecar with `x-spendctl-target`, `x-spendctl-agent`, `x-spendctl-token`.
- `readRefusal()`: parse `spendctl_denied`, `spendctl_approval_required`, `spendctl_dry_run` bodies.
- `AgentClient`: `budget()`, `receipts()`, `approval()`.
- `AdminClient`: `pending()`, `approve()`, `deny()`, `ledger()`, `export()`, `trace()`, `summary()`, `resolve()`.

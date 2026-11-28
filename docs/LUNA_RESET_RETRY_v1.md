# LUNA REVIEW — Reset retry and invite date v1.0

Project: Lumio (`lumio-web-app`)
Date: 2026-11-29. Branch `fix/lumio-reset-retry-and-invite-date` from `feat/lumio-m1-shell` @ `f29765f`.
Input: uncommitted change from Theo (server), Jules (`src/lib/auth-client.ts`) and Quinn (tests). Contract: `ARIA_RESET_RETRY_v1.md`, which amends `ARIA_AUTH_RECOVERY_v1.md`.

## Summary

0 CRITICAL, 0 HIGH, 0 MED, 4 LOW. One LOW was fixed in this review. Three are accepted, and one of those waits on Dep's live check.
Overall status: **PASS**

## Security review of `lumio_recovery`

| Question | Answer |
| --- | --- |
| Replay | Every retry calls isolated `refreshSession`, and Supabase rotates the token. An older sealed value carries a used token and gets `LINK_INVALID` with no `updateUser` call. After success, global `signOut` revokes the family. Tests cover both cases. |
| Theft to escalate | The value is AES-256-GCM sealed with a per-kind HKDF key and origin AAD, and the cookie is HttpOnly and host-only. A holder can only replay it to Lumio within the window. That sets this account's password, the same power as a stolen `lumio_link` or the email link. It never yields an `sb-*` session, a token, or the email address. |
| Beyond 600 s | `exp` is fixed at the first `verifyOtp`. A re-seal passes `previous`, and `openEnvelope` requires `exp - iat === 600`. A race that could renew the window was fixed (LOW-1). |
| Survives success, sign-out, cancel, new link | No. Success calls `clearAll`, and sign-out and cancel call `clearPending`, which now includes `recovery`. `handleEmailLink` clears it before staging. A terminal error leaves it cleared, because the cookie is consumed on read. |
| Different user | The sealed `user_id` and email key are compared against the refreshed identity after `checkedSession`, which checks `session.user.id`, expiry, and a provider `getUser` with the new access token. A mismatch gives `LINK_INVALID` before `updateUser`. The check is correct and runs in the right order. |
| Leaks | The refresh token is never written to a body, a header, a URL or a log. `safeLog` writes codes only. The secrecy test scans every response and every `Set-Cookie` header. |
| Kept branch scope | The `try` wraps only `updateUser`. It keeps state only for `AppError` `VALIDATION` with `field: "password"`. Local `passwordInput` validation runs before any state is read, so it keeps `lumio_link` and writes nothing. Failures in verify, refresh and `getUser` are thrown outside the `try`. |
| Session isolation | Recovery tokens stay in `isolatedAuthClient()` (`persistSession: false`). There is no `setSession` on `scope.client()` and no `finalize`. `handleAuth` does not call `clearAuth` for `reset-password`, so an unrelated `sb-*` session is left alone. |
| CSRF | `assertCsrf` runs before any state read. A cross-origin retry gets 403 with zero provider calls, and the cookie is left as it was. |

Weakened property from `ARIA_AUTH_RECOVERY_v1.md` item 4 ("freshly call `verifyOtp` on each attempt"): a retry is now authorized by a rotated refresh token, not a new `verifyOtp`. Aria's amendment makes this change on purpose. Provider rotation is still the one-use authority. Every other v1 property holds: isolation, no `sb-*` write, one `updateUser` per submission, no automatic retry, and global revoke on success.

## Findings

### LOW-1 — Expiry check and re-seal could cross a second boundary (fixed)
File: `src/services/auth.ts`, `keepRecovery`
Issue: the code checked `openState("recovery", previous)` and then called `sealState(…, previous)`. When `previous` no longer opens, `sealState` quietly falls back to a fresh `now + 600` window. If the clock crossed `exp` between the two calls, the window would be renewed.
Risk: a cookie holder who lands exactly on the boundary gets a new 600 s window. The odds are very low, but the code broke the fixed-window rule.
Fix applied: seal first, then write the cookie only if `previous` still opens. Validity only decreases over time, so if `previous` opens after sealing, it also opened when `sealState` read it. Behavior is otherwise unchanged.

### LOW-2 — Cookie Max-Age can outlive the envelope (accepted, per spec)
File: `src/services/auth.ts`, `keepRecovery`
Issue: a re-seal sets `Max-Age=600` even when less of the window is left.
Risk: none to security, because the envelope `exp` is the authority. After expiry, context reports `link: "invalid"` and clears the cookie. Aria chose this on purpose.

### LOW-3 — `same_password` answers "is this the current password?" (accepted)
Issue: within the window, each kept retry can test one guess against the current password.
Risk: nothing new. Anyone holding the recovery link can already call Supabase directly with the public key and get the same answer. Supabase throttling still applies. Aria's threat model records this.

### LOW-4 — Refresh-token pattern not verified against Production (open, Dep)
File: `src/lib/auth-state.ts`, `valid("recovery")`
Issue: `/^[A-Za-z0-9_-]{8,512}$/` assumes Supabase's refresh-token format.
Risk: if the live format differs, `sealState` throws and `AUTH_RECOVERY_STATE_UNSEALABLE` is logged. The flow then falls back to v1 behavior, where the link is spent and the user needs a new email. That is safe but loses the fix. Dep's live retry (already in Aria's open items) confirms the format.

## Blueprint conformance

- [✓] Files match Aria's table. `src/services/invites.ts`, routes, middleware, `auth-contract.ts`, pages and DB are untouched.
- [✓] The only API change is the optional `error.details.reason`, `"same_password" | "weak_password"`. The envelope keys stay `code`, `message`, `details`.
- [✓] The invite 201 `expires_at` is the raw SQL value, unchanged. The email line is built with `formatToParts`, and `manilaExpiry` never throws.
- [✓] `confirm` is unchanged apart from inlining `purpose` as `"signup"` and the shared `linkInvalid()` constructor.
- [✓] Client: `AuthFailure.reason` is read only for the two exact values, and the copy matches the spec.
- [✓] No dead code. `openState` and `linkInvalid` are used. `PasswordRejection` types `ErrorDetails`.
- [✓] CRLF is kept in every touched file and in both docs.
- [✓] Secret scan of the diff: only test fixture strings (`fixture-password`, `synthetic-*`).

## Plugin gate

- ponytail-review verdict: Ship.
- ponytail-debt: no `shortcut:` or `ponytail:` markers in the diff.
- thermos (nuclear and code quality): no open critical findings.
- pstack applied: poteto-mode (bug-fix playbook), principle-fix-root-causes, principle-prove-it-works, principle-subtract-before-you-add, principle-minimize-reader-load, typescript-best-practices, principle-test-behavior-not-implementation, no-comments (the new comments explain why, so they stay).
- Optimizations applied: `src/services/auth.ts` `keepRecovery` (LOW-1).
- Proof after the fix: `npm run typecheck` and `npm run typecheck:test` are clean. `npm test` passes 357/357 on Node 26.12.1. Quinn reported 357/357 on 24.18.0.
- Local commit: recorded in the handoff. Not pushed.
- Push and prod: BLOCKED until Quinn PASS and **ship it**.

## Handoff

- Ready for Quinn: yes. Re-run once, because Luna changed `keepRecovery`.
- Ready for Dep: only after Quinn PASS and **ship it**. Dep must do one live weak-password retry on `dftcafuvgjbffplyezia`. It checks LOW-4 and the "Secure password change" open item.

## Notes for Quinn

- Optional test for LOW-1: a re-seal whose `previous` expires during the request must write no `lumio_recovery`.

# ARIA BLUEPRINT AMENDMENT — Reset retry and invite date v1.0

Date: 2026-11-29. Branch `fix/lumio-reset-retry-and-invite-date` from `feat/lumio-m1-shell` @ `f29765f`.
Input: live Production end-to-end test 2026-11-29; `ARIA_AUTH_RECOVERY_v1.md`; `THEO_AUTH_RECOVERY_v1.md`.
Status: contract for Theo (server), Jules (one client file), Quinn (tests). No application code here. No schema migration, no new dependency, no new env var, no new route.

This amends `ARIA_AUTH_RECOVERY_v1.md` reset contract item 4 ("Clear link proof on success or failure; consumed proof on provider/update failure requires a new recovery link"). New rule: a password that Supabase rejects as a password keeps a short sealed recovery state, so the user can try another password without a new email. Every other failure still ends the flow.

## Bug 1 — a rejected new password burns the reset link

### Root cause

`reset-password` in `src/services/auth.ts` clears `lumio_link`, calls `verifyOtp` (which consumes the one-time token), then `updateUser`. When `updateUser` returns `same_password`, `weak_password` or `validation_failed`, the proof is gone and nothing replaces it. The client re-reads context, sees `link: "none"` and shows "This link can’t be used." Separately, `passwordInput` runs after `scope.clear(STATE.link)`, so even a local empty/oversized password burns the staged link.

### Decision (ADR)

- Pattern: keep the verified recovery session's **refresh token only** in a new sealed, HttpOnly state cookie `lumio_recovery`. A retry exchanges it on the isolated client with `refreshSession({ refresh_token })`, re-checks identity, then calls `updateUser`.
- Reason: no Supabase dry-run exists, so the token must be consumed before Supabase can judge the password. A refresh token is small (no 3,000-byte risk, unlike a JWT with Google metadata). Provider refresh-token rotation makes every retry single use. The proof never becomes an `sb-*` auth cookie.
- Rejected: (b) admin `updateUserById` with the secret key. It skips the recovery session, does not check `same_password`, and broadens secret-key use. (c) Storing access plus refresh tokens. It is larger and gives no benefit. (d) Validating the password first. Not possible, because the strength policy and current-password check live in Supabase.

### New sealed state (`src/lib/auth-state.ts`)

| Item | Value |
| --- | --- |
| `STATE.recovery` | `"lumio_recovery"` |
| Kind | `recovery` (HKDF label `lumio/auth/v1/recovery`, AAD `${origin}/recovery/v1`, which follows automatically from the existing `key(kind)` and AAD code) |
| Payload type | `export type Recovery = { user_id: string; email: string; refresh_token: string }` |
| Validation in `valid("recovery", …)` | only those 3 keys; `user_id` matches `/^[0-9a-f-]{36}$/i`; `email` is a string, ≤254 characters, and `sessionEmail(email) === email`; `refresh_token` matches `/^[A-Za-z0-9_-]{8,512}$/` |
| `TTL.recovery` | `600` seconds, fixed from the first successful `verifyOtp`. It does not slide. Re-sealing passes the previous raw value to `sealState(…, previous)`, so `iat` and `exp` are kept |
| Cookie flags | existing `cookieFlags(TTL.recovery)`: HttpOnly, host-only, Path=/, SameSite=Lax, Secure in production. Max-Age stays 600 on re-seal. The envelope `exp` is the authority |
| Never exposed | not in any JSON body, header, log or URL. Context reports only `link: "recovery"` |

`src/lib/auth-session.ts`: `clearPending()` also clears `STATE.recovery`, so `cancel`, `sign-out` and reset success (`clearAll`) clear it. `lumio_recovery` does not match `isAuthCookie`, so middleware and `currentIdentity` never treat it as a session.

### Server flow (`src/services/auth.ts`, Theo)

Split `reset-password` out of the shared `reset-password || confirm` block. Leave `confirm` exactly as it is.

1. CSRF, `readJsonObject` and `exactBody(["password"])`: unchanged.
2. `password = passwordInput(body.password)` comes **first**. A local VALIDATION (empty or >1,024 characters) returns 400 `{ field: "password" }` and writes no cookie: `lumio_link` and `lumio_recovery` stay.
3. Keep `rawRecovery = scope.get(STATE.recovery)`. Read `link = scope.state("link")` and `recovery = scope.state("recovery")`, then clear **both** cookies (consume on read).
4. Proof selection. The newest proof wins: GET `/auth/recovery` clears `lumio_recovery` (step 8).
   - `link` present: if `link.purpose !== "recovery"`, throw `LINK_INVALID` 400. Otherwise use the existing isolated `verifyOtp({ token_hash, type: "recovery" })` with mode `"link"`, then `checkedSession`. Set `session = verified.data.session`, `previous = undefined`.
   - else `recovery` present: run `provider(() => isolated.auth.refreshSession({ refresh_token: recovery.refresh_token }), "link")`, then `checkedSession(isolated, refreshed.data.session, refreshed.data.user)`. If `user.id !== recovery.user_id` or `emailKey(user.email) !== emailKey(recovery.email)`, throw `LINK_INVALID` 400. Set `session = refreshed.data.session`, `previous = rawRecovery`.
   - neither present: throw `LINK_INVALID` 400 with **no provider call**.
5. `updateUser({ password })` on the same isolated client. On an error, decide:
   - The error is `AppError` with `code === "VALIDATION"` and `details?.field === "password"` (from provider codes `same_password`, `weak_password` or `validation_failed`): **keep**. Re-seal `lumio_recovery` with `{ user_id: user.id, email: user.email, refresh_token: session.refresh_token }` and `previous`, then rethrow. If `previous` is set but `openState("recovery", previous)` is now null (it expired during the request), do not keep. If `sealState` throws (pattern or size), do not keep, `safeLog("AUTH_RECOVERY_STATE_UNSEALABLE")`, and still rethrow the VALIDATION error.
   - Anything else (429, 5xx, network or thrown error, unknown 4xx, missing or mismatched `updated.data.user`): **clear**. Both cookies stay cleared and the existing mapping applies.
   - Do not call `revoke` on a kept rejection. It would kill the refresh token.
6. Success is unchanged: `revoke(isolated)` (global), `scope.clearAll()`, `scope.csrf(true)`, 200 `{ status: "password_updated", next: "/login?notice=password_updated" }`.
7. `context`: `hadLink = !!scope.get(STATE.link) || !!scope.get(STATE.recovery)`. Also call `scope.state("recovery")`, which clears a tampered cookie. `link` is `"confirmation"` or `"recovery"` from `lumio_link` as today, else `"recovery"` when a valid `lumio_recovery` exists, else `"invalid"` if one of the cookies was present but unreadable, else `"none"`. The `AuthContext` type is unchanged.
8. `handleEmailLink` (both purposes) also clears `STATE.recovery` before it stages. A new email link replaces a pending recovery.
9. `handleAuth` already applies cookie writes on error responses for `reset-password` and does not `clearAuth` for this op. Keep it that way. The re-sealed cookie must reach the 400 response.

Never allowed: `setSession` on `scope.client()` with recovery tokens, an `sb-*` cookie write, a recovery identity in `finalize`, or any automatic `updateUser` retry. One user submission makes at most one `updateUser` call.

### Status codes and body (unchanged except one optional detail)

| Case | Status | Body `error.code` | `details` |
| --- | --- | --- | --- |
| Local password missing or >1,024 | 400 | `VALIDATION` | `{ field: "password" }` (link kept, no provider call) |
| Supabase `same_password` | 400 | `VALIDATION` | `{ field: "password", reason: "same_password" }` (state kept) |
| Supabase `weak_password` | 400 | `VALIDATION` | `{ field: "password", reason: "weak_password" }` (state kept) |
| Supabase `validation_failed` | 400 | `VALIDATION` | `{ field: "password" }` (state kept) |
| No proof, wrong purpose, invalid or replayed refresh, identity mismatch | 400 | `LINK_INVALID` | `null` |
| `otp_expired` on verify | 410 | `LINK_EXPIRED` | `null` |
| 429 / 5xx / network | 429 / 503 | `RATE_LIMITED` / `AUTH_UNAVAILABLE` | `null` (state cleared) |
| Success | 200 | `{ status: "password_updated", next: "/login?notice=password_updated" }` | n/a |

The one new field, named exactly: `error.details.reason`, type `"same_password" | "weak_password"`. It is optional and only appears together with `field: "password"`. `src/services/errors.ts`: `export type PasswordRejection = "same_password" | "weak_password"; export type ErrorDetails = { field: string; reason?: PasswordRejection } | null;`. The envelope keys stay `code`, `message`, `details`.

`providerFailure` (line 55) is split:
- `same_password` → `new AppError("VALIDATION", 400, "Use a password that is different from your current one.", { field: "password", reason: "same_password" })`
- `weak_password` → `new AppError("VALIDATION", 400, "Choose a stronger password.", { field: "password", reason: "weak_password" })`
- `validation_failed` → unchanged `"Choose a valid password."`, `{ field: "password" }`

Sign-up uses the same mapping, so a weak sign-up password also gets `reason: "weak_password"`. That is intended. Sign-up cannot produce `same_password`.

`same_password` tells the caller that the typed password equals the current one. Only a holder of a freshly verified recovery session can see that, and that holder can set the password anyway. Nothing leaks beyond the existing capability.

### Client copy (Jules, `src/lib/auth-client.ts` only)

A client change is needed, because `authMessage` deliberately ignores server messages.
- `AuthFailure` gets a fifth constructor parameter `public reason: "same_password" | "weak_password" | null = null`.
- `bodyOf` reads `error.details.reason` only when it is exactly `"same_password"` or `"weak_password"`. Otherwise it uses `null`.
- `authMessage`, `VALIDATION` with field `password`:
  - `same_password`: **Use a password that is different from your current one.**
  - `weak_password`: **That password is too weak. Try a longer one with letters, numbers and symbols.**
  - otherwise (unchanged): **That password was not accepted. Try a different one.**

No other client change. `redeemLink` already re-reads context after a non-link error. Because the server now answers `link: "recovery"`, the form, the typed values and the password field error stay. `uncertain` re-checks before the next POST. Iris has no new screen or state.

### Threat model

- **Cookie theft.** The value is AES-256-GCM sealed and HttpOnly, so it is unreadable without the server key. Replaying it to Lumio within its window lets the holder set this account's password. That is the same power as stealing today's `lumio_link` cookie or the email link. The window is bounded: at most 600 s after verification, fixed and not sliding. The holder cannot read it, see the account email or get a session.
- **Replay.** Each retry rotates the refresh token, so an older sealed value carries a used token. Supabase rejects it, and that maps to `LINK_INVALID`. On success, global sign-out revokes the recovery session, so any copy is dead. Supabase's refresh-token reuse interval (10 s by default) can accept a replay that lands within seconds of a rotation. Concurrent use then revokes the session family. The outcome is still safe: either `LINK_INVALID` or a password the holder could already set. As in v1, provider rotation is the one-use authority, not the cookie.
- **CSRF.** Unchanged. Origin, `Content-Type` and the `X-CSRF-Token`/`lumio_csrf` checks run before any state read, so a forged POST changes nothing and leaves the cookie as it was. Planting a state needs cookie injection on a host-only cookie. Even then the victim could only set the attacker's password, which gives the attacker nothing.
- **Session isolation.** The recovery identity lives only in the isolated client (`persistSession: false`, `autoRefreshToken: false`) for the request. It is never written as `sb-*`. `/api/me` and middleware stay 401 or anonymous while `lumio_recovery` exists.
- **Shared device.** An abandoned flow stays usable for at most 10 minutes, the same as today's staged link. `cancel` and `sign-out` clear it.
- **Orphan provider session (unchanged risk).** After a terminal failure, or after the cookie expires, the recovery session still exists at Supabase until it expires. This is already true today. No new revocation call is added.

## Bug 2 — invite email shows a raw ISO timestamp

### Decision

- Format the expiry in `src/lib/resend.ts` only. Use `Asia/Manila`, labelled in text, with Node's built-in `Intl` and no dependency. The Philippines has no daylight saving, so `UTC+8` is always correct.
- Keep the `ConnectMail.expiresAt` type as an ISO string. `src/services/invites.ts` and the API 201 body (`expires_at`, raw SQL value) are **unchanged**.
- Build the text from `formatToParts`, so ICU's `" at "`/`", "` and narrow-space differences between Node versions cannot change the output.

### Exact spec (Theo)

```
const MANILA = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Manila", weekday: "long", year: "numeric",
  month: "long", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
export function manilaExpiry(iso: string): string | null
```

- Parse with `new Date(iso)`. If it is not finite, return `null`.
- Take the parts `weekday`, `month`, `day`, `year`, `hour`, `minute`, `dayPeriod`. If any part is missing, return `null`.
- Return `` `${weekday}, ${month} ${day}, ${year}, ${hour}:${minute} ${dayPeriod} Philippine time (UTC+8)` ``.
- Seconds are dropped (truncated), so the shown time is never later than the real expiry.
- Email line: `It expires on ${formatted}.` If `null`, omit the line. The send still succeeds and "It lasts 7 days." remains. Never throw from formatting, because a throw would delete the invite.

Example, from `2026-12-05T17:43:45.345109+00:00`:

```
It expires on Sunday, December 6, 2026, 1:43 AM Philippine time (UTC+8).
```

All other email lines and the subject are unchanged. The web connect page keeps `toLocaleString()` (device local time) and is out of scope.

## File changes

| Seat | File | Change |
| --- | --- | --- |
| Theo | `src/lib/auth-state.ts` | `STATE.recovery`, `Recovery` type, `Payloads.recovery`, `TTL.recovery = 600`, `valid("recovery")` |
| Theo | `src/lib/auth-session.ts` | `clearPending` also clears `recovery` |
| Theo | `src/services/errors.ts` | `PasswordRejection`, optional `reason` on `ErrorDetails` |
| Theo | `src/services/auth.ts` | split `providerFailure` password mapping; new `reset-password` flow (steps 1–6); context `link` (step 7); `handleEmailLink` clears recovery (step 8) |
| Theo | `src/lib/resend.ts` | `manilaExpiry` and the new email line |
| Jules | `src/lib/auth-client.ts` | `AuthFailure.reason`, `bodyOf` reads it, two new messages |
| Quinn | tests below | n/a |

Not touched: routes, middleware, `src/services/invites.ts`, `src/domain/auth-contract.ts`, pages and components, DB, Supabase config.

## Test list (Quinn)

### Fixture changes, `test/support/auth-provider.ts`

- `updateError` changes from boolean to `null as { code: string; message: string; status?: number } | null` (reset to `null`). `updateUser` returns `{ data: { user: updateError ? null : local }, error: updateError }`.
- Unique refresh tokens: `session()` mints `` `${refreshCredential}-${++serial}` `` and adds it to a new `provider.liveRefresh: Set<string>` (reset on fixture reset).
- Isolated `refreshSession(args)` with `args.refresh_token`: record the call. If `provider.error` is set, return it. If the token is not in `liveRefresh`, return `{ data: { user: null, session: null }, error: { code: "refresh_token_already_used", message: "synthetic-private-provider-error", status: 400 } }`. Otherwise delete it, set `local = provider.user` and return `{ user: provider.user, session: session() }`. The non-isolated `refreshSession()` stays exactly as it is.
- `signOut({ scope: "global" })` also clears `liveRefresh`.

### `test/auth-recovery-handlers.test.ts`

Replace "failed password update consumes the staged proof and never retries automatically" with these:
1. Weak password, then retry succeeds with no new link. The first POST gets 400 `VALIDATION` with `details` deepEqual `{ field: "password", reason: "weak_password" }`. After it, `lumio_link` is gone, `lumio_recovery` is present, there is no `sb-*` cookie, and context is `{ authenticated: false, link: "recovery" }`. Then clear `updateError`: the second POST gets 200 `password_updated`. Totals: `verifyOtp` 1, isolated `refreshSession` 1, `updateUser` 2 (all isolated), and a global `signOut`. Afterwards `lumio_recovery` and `lumio_link` are absent.
2. `same_password` gives `reason: "same_password"`, the state is kept and the next POST succeeds.
3. `validation_failed` gives `details` deepEqual `{ field: "password" }` (no `reason`) and the state is kept.
4. Terminal update errors clear the state: `{ code: "unexpected_failure", status: 500 }` gives 503 `AUTH_UNAVAILABLE`, and `{ code: "over_request_rate_limit", status: 429 }` gives 429 with `Retry-After`. Each time `lumio_recovery` is absent and context `link` is `"none"`. The same holds when the kept retry's `refreshSession` returns `provider.error` `{ status: 503 }`.
5. An older sealed value is single use. Fail twice (capture V1, then V2), put V1 back in the jar and POST: 400 `LINK_INVALID`, no `updateUser` in that request, and the cookie is cleared.
6. After success, putting the last kept value back gives `LINK_INVALID` and no `updateUser`.
7. Identity binding: after a kept failure, change `provider.user` to another id or email. The retry gives `LINK_INVALID` and no `updateUser`.
8. Fixed window: with `mock.timers` (Date), fail at t0 and fail again at t0+300 s (re-sealed). At t0+601 s, context `link` is not `"recovery"` and the POST gives `LINK_INVALID` with zero provider calls.
9. A local empty password gives 400 `{ field: "password" }`, no `verifyOtp`, and `lumio_link` stays. The next valid POST succeeds.
10. `cancel` and `sign-out` each clear `lumio_recovery`. A later reset gives `LINK_INVALID` with no provider call.
11. A new `stage("recovery", otherHash)` after a kept failure clears `lumio_recovery`. The next POST verifies `otherHash`.
12. A kept state never authenticates: `/api/me` is 401 and context `authenticated` is false. With an ordinary session signed in for another account, a kept failure leaves that `sb-*` cookie untouched, and every `updateUser` call is isolated.
13. A cross-origin retry gives 403 `CSRF_REJECTED`, zero provider calls, and `lumio_recovery` unchanged.
14. A tampered `lumio_recovery` gives context `link: "invalid"` and clears the cookie. A reset gives `LINK_INVALID` with zero provider calls.
15. Secrecy: no response body, header or `Set-Cookie` value contains `synthetic-private-refresh-credential`.
16. Sign-up `weak_password` gives `details` `{ field: "password", reason: "weak_password" }`.

### `test/auth-recovery-state.test.ts`

17. `recovery` round-trips, `TTL.recovery === 600`, and the tamper or expiry case returns null. Extra key, bad uuid, non-normalized email and bad `refresh_token` pattern are each rejected by `sealState`. Re-sealing with `previous` keeps `exp`.
18. `clearPending()` and `clearAll()` clear `lumio_recovery`.

### `test/auth-recovery-ui.test.tsx`

19. Context `link: "recovery"`, reply 400 `{ code: "VALIDATION", details: { field: "password", reason: "same_password" } }`, and the follow-up context is still `"recovery"`. The form stays, the password error reads "Use a password that is different from your current one.", the password field is focused and no "can’t be used" text appears.
20. The same with `weak_password` shows "That password is too weak. Try a longer one with letters, numbers and symbols."
21. No reason, or an unknown reason such as `"pwned"`, shows "That password was not accepted. Try a different one."

### `test/m2-invites.test.ts`

22. Override the rpc `expires_at` to `2026-12-05T17:43:45.345109+00:00`. The mail text contains exactly `It expires on Sunday, December 6, 2026, 1:43 AM Philippine time (UTC+8).` and does not match `/\d{4}-\d{2}-\d{2}T/`. The 201 `expires_at` equals the raw string.
23. `manilaExpiry`: `2026-12-05T04:05:00Z` gives `Saturday, December 5, 2026, 12:05 PM Philippine time (UTC+8)`. `2026-12-05T16:00:00Z` gives `Sunday, December 6, 2026, 12:00 AM Philippine time (UTC+8)`. The results do not change with `process.env.TZ = "America/New_York"`.
24. An unparseable `expires_at` gives no "It expires" line, the send succeeds, and "It lasts 7 days." is present.

## Notes for Luna

- Check that the kept branch fires only for `VALIDATION` with `field: "password"` that came from `updateUser`, never for local validation and never after verify or refresh failures.
- Check that a `lumio_recovery` value never reaches `scope.client()`, `setSession`, `finalize` or logs, and that the re-seal uses the **new** refresh token from the session just used.
- Check that `confirm` behaviour is byte-for-byte unchanged.

## Open items

- The Supabase password policy (minimum length, character classes, leaked-password check) is not visible locally. The weak copy is deliberately general. Not blocking.
- Supabase "Secure password change" (reauthentication) was not verified on project `dftcafuvgjbffplyezia`. Recovery sessions are new, so it should not apply. Dep should confirm with one live retry. Not blocking.
- The orphan recovery session after a terminal failure is an existing risk, unchanged. Possible follow-up: best-effort `signOut({ scope: "local" })`.

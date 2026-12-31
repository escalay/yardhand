# Monitor credentials

A scheduler can check every upstream and renew one OAuth connection without holding an owner key.
The gateway stores the provider's tokens. The scheduler needs only its own monitor token.

## Set up the monitor

1. As the owner, call `GET /api/credential-health` at the gateway root. Check the upstream ID against
   its address in the owner's connection settings. Finish any pending sign-in before enrollment.
2. Send `POST /api/system/credential-monitor` with JSON such as `{"upstream":"design","scope":"library"}`.
   Use the granted scope. If omitted, the gateway uses the recorded scope. A supplied scope must match
   any recorded scope. For a provider that omits it, confirm the scope with the provider before enrolling.
3. Save the one-time `token` response directly in the scheduler's secret store. A new enrollment replaces the
   previous token. To stop monitoring, the owner sends `DELETE /api/system/credential-monitor`. Revocation
   blocks new requests. A refresh already sent to the issuer may still finish.
4. Send `Authorization: Bearer <monitor token>` on requests to the two health routes. The token grants no
   tool calls, catalog changes, owner access or pack access. Keep it out of logs and tool arguments.

## Schedule checks

Read `GET /api/credential-health` daily. Its `upstreams` array includes disabled connections. Skip those
in your scheduler. Check `status` and `syncedAt` for failing or stale catalogs. A true `configured` means a
credential is stored. The value is null for disabled connections and those without gateway authentication.
An internal bridge can still require credentials of its own.

`expiresAt` is the known OAuth access token expiry in UTC. Null means the gateway lacks a date, including
when it has no trustworthy issue time for an older token. Keep separate records for static keys, service
subscriptions and provider-specific grant deadlines. Catalog sync alone cannot verify these dates.

For the approved upstream, check both `enrolled` and `refreshable`. When renewal is due, POST to
`/api/credential-health/{id}/refresh`. The gateway makes one refresh exchange using the existing registration,
keeps the previous refresh token if the issuer omits its replacement and checks the scope. It saves the result
before checking the tool list because the provider may already have retired the previous credential.
Check the returned expiry and use a separate read-only client for any provider-specific identity check.

## Handle failures

| HTTP status | What to do |
|---|---|
| 401 | Check the monitor token. The owner may have replaced or revoked it. |
| 403 | Check the caller and the upstream grant. Ask the owner for fresh consent if required. |
| 409 | Check for a concurrent refresh, changed enrollment, endpoint or grant. Re-enroll after a new sign-in. |
| 429 | Honor `Retry-After`. A successful exchange starts a 24-hour cooldown for proactive renewal. |
| 503 | Recheck health and provider identity. A failed verification can leave the new tokens active. |

Refresh never opens a consent page. It requires the issuer recorded on the original authorization and a
token endpoint on that issuer's origin. Use HTTPS for upstreams. HTTP is accepted only on loopback for tests.
If consent expires, use the normal owner connection flow and enroll the new grant.

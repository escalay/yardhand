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
4. Send `Authorization: Bearer <monitor token>` to read the inventory, request a refresh or publish a
   scheduled report. The token grants no tool calls, catalog changes, owner access or pack access.
   Keep it out of logs and tool arguments.

## Read the owner dashboard

Open **Tools → Credentials** at `/app/tools/credentials`. The owner sees the current gateway catalog
alongside the most recent scheduled checks. An access token can have a different deadline from the
provider grant. Check both dates and the time of the last report. Reports older than 36 hours are stale.

Only the owner can read `GET /api/credential-health/report`. It returns `report: null` until the monitor
submits a report. Replacing or revoking the enrollment clears the previous report. The live inventory
remains available to the owner without a monitor.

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

## Publish a scheduled report

Only the current monitor token can send `POST /api/credential-health/report`. Send one row per upstream,
including disabled connections. An unavailable connection can remain in the report after removal if its ID
appeared in the previous accepted report and the new row includes the `availability` alert.

```json
{
  "observedAt": "2027-01-03T10:00:00Z",
  "rows": [{
    "id": "design",
    "probe": "ok",
    "grantExpiresAt": "2027-04-03T10:00:00Z",
    "source": "operator",
    "renewedAt": null,
    "alerts": []
  }]
}
```

Replace the example times with UTC observations ending in `Z`. The report must be newer than the last
accepted one, at most 30 minutes old and at most two minutes ahead of gateway time. The gateway returns
200 with `accepted: true` after saving. It keeps the latest known renewal time for each reported ID.

- Use `ok`, `failed` or null for a probe. Send both the grant expiry and its source, or null for both.
  The allowed sources are `UI8`, `Reader log` and `operator`.
- Use only these alert codes, once each, in `alerts` — `catalog`, `sync`, `configuration`, `identity`,
  `renewal`, `expiry`, `availability` and `date`. Never include messages, URLs or provider responses.
- A 409 carries a reason. For `stale_report`, take a new observation. For `unknown_upstream`, check the
  live inventory and any missing IDs carried over from a previous enrollment. For `monitor_changed`,
  verify the enrollment and current connection before publishing again.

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

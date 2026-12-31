# Rotate an upstream key

Give a scheduled job permission to replace one MCP server's bearer key while agents keep using the same address.
The job needs the current key and a dedicated rotation token. Keep the gateway owner key out of the job.

## Enroll one upstream

1. As the owner, check `GET /api/upstreams/{id}`. Verify the URL, `kind: mcp`, `auth: bearer` and
   `enabled: true`. Use HTTPS. Local tests can use HTTP on loopback.
2. Send `POST /api/upstreams/{id}/rotation` as owner with no body. Save the response's `token` directly
   to the job's secret store. Yardhand shows it once. Enrolling again replaces the previous token.
3. Give the job the issuing service's current bearer key through its secret store. Yardhand never returns that key.
   Keep both values out of command arguments, logs and tool calls.

## Switch keys

1. Issue a replacement at the upstream with the same permissions. Keep the previous key active. Verify the
   replacement's identity and access there. Save both keys before sending the request so a restart can resume it.
2. Send the following request over HTTPS at the gateway root. Use a separate client for ordinary gateway reads.

```http
POST /api/rotate-upstream/{id}
Authorization: Bearer <rotation token>
Content-Type: application/json

{"expected":"<current upstream key>","replacement":"<new upstream key>"}
```

3. Yardhand opens a separate connection and checks that it can list tools. It updates the sealed key only if the
   original credential, delegation and connection still match. New calls use the prepared connection. Existing
   pooled calls can finish on the old one. HTTP 200 confirms that the old connection has drained. The tool
   catalog and review settings stay as they were.
4. Run a read through the gateway and check which credential served it at the upstream. A successful tool list
   alone cannot prove permissions. Revoke the old key only after confirming the read and accounting for any
   other consumers of that key.

## Recovery

If the response is lost, retry the same pair. Yardhand recognizes the last successful pair, even after a restart.
On HTTP 409, check for a concurrent switch or an owner edit before proceeding. A failed tool check returns HTTP
503 and leaves the original key in place. Keep both keys until you confirm which one serves calls.

If verification fails after the switch, reverse `expected` and `replacement` and repeat the request. Verify the
old identity through the gateway before revoking the unsuccessful replacement.

To stop rotation, send `DELETE /api/upstreams/{id}/rotation` as owner. This leaves the active upstream key in
place. Disabling or deleting the upstream, setting its URL or replacing its authentication also ends delegation.

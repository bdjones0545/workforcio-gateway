# Workforce Connector Protocol

This protocol is used by each VM connector. The connector calls the public HTTPS API; it never needs inbound access from the internet. Tailscale can remain in place for VM administration, but it is not an application credential.

## Enrollment

1. The authenticated owner creates a 15-minute code with `POST /api/owner/enrollments` and `{ "name": "Build box" }`.
2. The connector exchanges it once at `POST /api/connector/enroll` with `{ "code": "...", "connectorVersion": "1.0.0" }`.
3. Store the returned `wfc_...` token in the VM's secret store with owner-only permissions. The server stores only its hash.

## Authentication and heartbeat

Send `Authorization: Bearer <machine-token>` on every connector request. Report a heartbeat at least every 30 seconds:

```json
{"connectorVersion":"1.0.0","agents":[{"id":"ada","name":"Ada","status":"busy","currentTask":"Running tests"}]}
```

Agent IDs must match `^[a-z][a-z0-9_-]{0,63}$`. A machine is displayed offline after 90 seconds without a heartbeat. A valid connector can recover from offline state with its next heartbeat. HTTP `401` means enrollment or operator intervention is required; `429` means back off with jitter.

## Command loop

1. Long-poll or poll `POST /api/connector/commands/claim` with `{ "leaseSeconds": 30 }`.
2. If `command` is `null`, wait with exponential backoff and jitter.
3. Execute only the returned command ID and agent ID. Never log the lease or machine token.
4. Send progress to `POST /api/connector/commands/{id}/progress` with the lease token.
5. Send the final result to `POST /api/connector/commands/{id}/complete` with outcome `completed`, `failed_retryable`, or `failed_terminal`.

Expired leases return `409 LEASE_INVALID`. Stop that execution immediately: another connector process may have reclaimed it. Commands reported as `failed_retryable`, or left leased/running past expiry, can be leased again. Execution handlers should therefore be idempotent wherever possible.

## Operational requirements

- Use HTTPS and validate certificates.
- Apply exponential backoff with randomized jitter to all retries.
- Never put credentials in source control, logs, crash reports, or command output.
- Rotate credentials by revoking and re-enrolling the VM.
- Treat server plan-limit responses as authoritative.
- Include a stable connector version in enrollment and heartbeats.

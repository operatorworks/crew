# Job notifications

Crew records notification events in the same PostgreSQL transaction as questions, approvals, blocked states, recovery decisions, draft PR openings, and terminal results. Repair-budget parking and prolonged GitHub read failures have separate generic notifications. Routine model progress and unchanged watch polls do not create notifications.

## Inbox

`GET /v1/notifications` returns the installation identity, up to 100 recent notifications, the authenticated device's unread count, and a `next` cursor. Pass `before=next` to load older entries. Entries contain opaque identities, event positions, a kind, a timestamp, and read status. They exclude job content.

`PUT /v1/notifications/read` accepts `{ "jobId": "<uuid>", "through": <event-sequence> }`. Read positions only advance and cannot exceed that job's recorded notification events. They belong to the authenticated device. Reading notifications never admits a job command. The inbox works without push permission or a registered APNs token.

## APNs worker

The optional worker runs independently of coding workers:

```sh
BIRBCREW_DATABASE_URL='<local application database URL>' \
  npm run notifications -- /etc/crew/apns.json
```

The operator-owned settings file has this shape:

```json
{
  "teamId": "TEAM123456",
  "keyId": "KEY1234567",
  "keyFile": "/etc/crew/secrets/apns.p8",
  "destinations": [
    { "topic": "com.birbcrew.CrewIOS", "environment": "sandbox" },
    { "topic": "com.birbcrew.CrewMac", "environment": "sandbox" }
  ]
}
```

Identifiers in this example are placeholders. The signing key must be a P-256 private key in a regular file owned by root or the service user. Group and other permissions must be absent. Symbolic links are rejected. Settings never accept an APNs endpoint override. Production and sandbox destinations use their respective Apple HTTPS/HTTP2 origins.

Authenticated device registration uses `PUT /v1/devices/current/push`. Topics must match the enrolled platform. Each confirmation advances the registration generation. `DELETE` opts out and erases the token while retaining the generation. Device revocation also erases the token.

Each delivery has at most five attempts. Attempts record their registration generation, token digest, topic, environment, and outcome. Active token snapshots are erased when an attempt settles. The worker retries server failures after at least 15 minutes, throttling after at least one minute, and transport failures with increasing delays. Provider JWTs refresh after 50 minutes or an expired-provider-token response. Durable leases recover interrupted dispatches. An ambiguous delivery can produce a duplicate hint; it cannot repeat a job command.

Invalid-token responses disable only the registration generation and token used by that attempt. A 410 timestamp predating the current confirmation does not disable it. The worker checks revocation again before sending. A hint already in flight can arrive after revocation; opening it still requires current authentication.

APNs alerts contain fixed generic text and opaque installation, device, job, and notification identities. They contain no prompt, issue body, diff, test output, credentials, or owner answer. Delivery failure does not change job state or unread state. Fanout considers notifications from the previous 24 hours; older notifications remain available in the inbox.

Restore activation revokes captured devices, clears registrations, and cancels pending delivery attempts. It preserves notification events and read positions. A restored database cannot resume push delivery using captured device credentials.

## Qualification

`tests/service/job-notifications.test.ts` uses an owned TLS HTTP/2 server and generated test signing keys. It checks signed provider requests, destination restrictions, retries, registration rotation, stale invalid-token responses, replay, revocation, and unread isolation. The recovery suite performs an actual PostgreSQL archive and restore with an in-flight notification.

Native permission prompts, registration callbacks, signed entitlements, and authenticated tap navigation remain implementation work. Real signed-device delivery on Mac, iPhone, and iPad is an outstanding release check. Local fixtures and simulator notification injection do not qualify Apple delivery.

The APNs protocol follows Apple's [request format](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns), [response rules](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns), and [provider token contract](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns).

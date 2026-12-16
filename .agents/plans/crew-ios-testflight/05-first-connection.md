# 05 — First connection to a Crew server (Slice B)

TestFlight delivers the app. Dogfooding starts when the app is paired with a server. This slice needs no app code change; it is deployment and operator work. It does not block Slice A.

## What the app requires of the server address

From `CrewKit/Sources/CrewCore/Endpoint.swift` and `LiveRESTTransport`:

- Scheme `https`. Nothing else is accepted in a TestFlight build.
- Origin only: host and optional port, no path, query, fragment or credentials.
- A certificate that iOS trusts by default. The app has no App Transport Security exception, so a self-signed or private-CA certificate fails unless a trust profile is installed on the device, which this plan does not recommend.
- No redirects. The address must answer directly.
- The device API under `/v1/*`, including the server-sent event stream for job observation. The reference Caddy configuration in `deploy/vm/` allowlists `/v1/*` and flushes SSE.
- Reachable from the phone's network.

## Unknown that decides the work

Whether Matt already has a running Crew server with a public HTTPS name. The 2026-12-09 validation deployment was destroyed after its run, per `docs/native-clients.md`.

How to check: from a client on the device's network, `curl -sS -o /dev/null -w '%{http_code}\n' https://<crew-server-host>/v1/devices` (or `/v1/notifications`) should print `401` (reachable, TLS valid, authentication required). A TLS error, redirect, proxy 404, or timeout means the phone will fail too.

## Path 1 — A server already exists

1. Operator creates one invitation per device on the server host:

   ```sh
   BIRBCREW_DATABASE_URL='<application database URL>' node src/service/device-cli.ts invite <owner-id>
   ```

2. On the phone: enter `https://<crew-server-host>`, tap **Connect**, keep or edit the device name, paste the invitation, tap **Pair device**.
3. After the first device is paired, further devices can use **Devices and connection → Pair another device → Create invitation** in the app. That invitation expires after ten minutes.

Treat the invitation as a secret. Do not put it in chat logs, the repository or proof files. Getting it onto the phone: copy on the Mac and paste on the phone through Universal Clipboard, or read it from a private terminal.

## Path 2 — No server exists yet

Stand one up by following `deploy/vm/README.md`, which already covers the gateway on loopback port 8080, Caddy with a public hostname and automatic certificates, the `/v1/*` allowlist, and `check-host.sh --live`. This is a real deployment task with its own cost and credentials, and Matt must approve it separately. It is not part of this plan's implementation scope.

A lighter option for a first look is to put an HTTPS reverse proxy with a publicly trusted certificate in front of a development gateway on a machine Matt already runs, reachable only over his private network. Verify it with the `curl` command above from the phone's network, and prefer the documented VM path for anything lasting.

## Acceptance for Slice B

- The pairing form disappears and the workspace view appears on the phone.
- **Devices and connection** lists the phone as Connected.
- **Updates** refreshes live inbox state; opening an existing job shows live state.
- Force-quit and relaunch: the app reconnects without asking for the invitation again (bearer read from the Keychain).
- Repeat on iPad as its own named device to verify split view and separate persistence.

The relaunch check is also real-device evidence for Keychain persistence, which `docs/native-clients.md` lists as unqualified. Record the result per device; do not claim the full `crew-h-vl4m` handoff from it.

## Push notifications

Not in this slice. The app's **Updates** inbox works without push. Enabling delivery later needs: an APNs signing key from Matt's developer account, the server's notification worker (`npm run notifications -- <settings file>`), and a destination entry for topic `com.birbcrew.CrewIOS` with environment `production`, because TestFlight builds receive production tokens. See `docs/notifications.md`.

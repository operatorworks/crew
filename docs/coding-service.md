# Coding worker service

`npm run jobs -- /etc/crew/coding.json` starts the coding and PR-watch Temporal workers. It uses the same runtime, broker, candidate, and effects clients as the physical job fixture. It checks installation and broker identity before provisioning candidate access. Jobs and watch reads keep their separate queues and concurrency limits.

The protected JSON configuration has this shape. UUIDs, paths, account, groups, and digests are installation-specific; these values are examples.

```json
{
  "version": 1,
  "installationId": "10000000-0000-4000-8000-000000000001",
  "directory": "/var/lib/crew/coding",
  "helper": "/opt/crew/bin/job-worker-lock",
  "runtime": {
    "socket": "/run/crew/runtime.sock",
    "executionUid": 2001,
    "executionGid": 2002,
    "clientGid": 2003
  },
  "broker": {
    "socket": "/run/crew/broker.sock",
    "clientGid": 2004,
    "identity": {
      "installationId": "10000000-0000-4000-8000-000000000001",
      "instanceId": "10000000-0000-4000-8000-000000000002",
      "policyDigest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    }
  },
  "go": {
    "account": "operator-account",
    "credentialFile": "/run/credentials/crew-coding.service/go-key",
    "models": ["glm-5.3", "glm-5.3-flash"]
  },
  "heartbeat": "/run/crew-coding/heartbeat"
}
```

The file must be regular, owned by root or the worker account, and protected against group/other writes. Symbolic links, oversized files, unknown properties, and inline credentials are rejected. The controller directory belongs only to the worker account. Group memberships and socket identities must match the runtime and broker configuration; these example IDs do not provision accounts.

Set `BIRBCREW_DATABASE_URL` through the worker's private service environment. `BIRBCREW_TEMPORAL_ADDRESS` defaults to `127.0.0.1:7233` and `BIRBCREW_TEMPORAL_NAMESPACE` to `default`. Existing Temporal TLS settings apply when connecting across hosts. Do not expose database or Temporal listeners publicly.

The Go credential file is optional; the model allowlist may be empty. Missing or inaccessible credentials disable models while the worker still processes owner controls and reconciliation. Model readiness refreshes at startup and every five minutes. Catalog requests use the fixed Go endpoint. Model execution uses the job's saved profile, account identity, exact descriptor, captured instructions, and memory. It never selects another model or an ambient credential source.

SIGINT/SIGTERM shut down both Temporal workers and their reconcilers, await active activity completion/cancellation, and close connections. Shutdown preserves owner desired state. Physical command uncertainty remains subject to the existing operation journal and recovery protocol. Restarting the service does not authorize repeating an unknown command.

`tests/service/coding-service.test.ts` qualifies protected file loading and actual worker shutdown with disposable PostgreSQL and Temporal. Its waiting activity is controlled and starts no model or tool. The full physical fixture qualifies the shared backend construction against actual services. A compiled entrypoint or lifecycle test alone does not qualify a VM installation or live provider execution.

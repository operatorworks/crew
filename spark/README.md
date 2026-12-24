# Spark model service

The paired device listener and dispatcher share Crew's PostgreSQL database. The dispatcher connects by mTLS to the private proxy. The proxy pins one dispatcher certificate and forwards to the supervisor's owner-only Unix socket. The supervisor journals operation UUIDs in SQLite. Each runner gets its own Bubblewrap PID and network namespaces, a read-only model directory and a per-operation writable directory. Installation requires Linux ARM64 with working unprivileged Bubblewrap, GB10 GPU device access, CUDA 13 build tools, Python 3.12, pip, uv and a user service manager.

## Provisioning

1. Set `OP_SPARK_RUNTIME` to a private runtime directory and run `spark/runtime/bootstrap`. This stages pinned dependency wheels there and installs them offline. The model owner supplies the runtime copies separately under `OP_MODEL_ROOT`.
2. For sets other than Turbo, have the owner run `python3 spark/worker/components.py MODEL --inventory INVENTORY --recommended CSV` on the verified inventory. Place only the resulting public projection at `OP_SPARK_STATE/manifests/MODEL.json`. Verify the runtime copies with `python3 spark/worker/components.py MODEL --manifest MANIFEST`.
3. Prepare a private mode-0600 environment file for each service. For the worker supply `OP_MODEL_ROOT`, `OP_SPARK_RUNTIME`, `OP_SPARK_STATE`, `OP_SPARK_GPU_LOCK` and `OP_SPARK_REQUIRED_MEMORY_BYTES`. The lock must coordinate with other GPU consumers, or cover an owner-reserved window. The memory threshold includes qualified peak and operator reserve. Set the private state directory to mode 0700.
4. For the proxy supply `OP_SPARK_STATE`, `OP_SPARK_BIND`, `OP_SPARK_PORT`, `OP_SPARK_CA`, `OP_SPARK_SERVER_CERT`, `OP_SPARK_SERVER_KEY` and `OP_SPARK_PEER_SHA256` (lowercase DER certificate fingerprint). For the dispatcher supply its `DATABASE_URL`, canonical HTTPS `OP_SPARK_ORIGIN`, `OP_SPARK_CA`, `OP_SPARK_CLIENT_CERT` and `OP_SPARK_CLIENT_KEY`. Run the normal Crew migrations before dispatch.
5. With the appropriate `OP_SPARK_SERVICE_CONFIG`, run `spark/worker/run-service worker`, `spark/worker/run-service proxy` and `spark/worker/run-service dispatcher` on their respective hosts. These are transient user units with cgroup teardown. Install equivalent persistent user units for unattended boot. Restrict the listener and route to the dispatcher.

## Qualification

Keep the paired gateway private during commissioning. Set `OP_SPARK_EVIDENCE` to a private directory. In a coordinated window run `OP_SPARK_E2E=1 python3 spark/runtime/qualify.py --model MODEL`. Inspect the output and private cold-run measurements. The deployed worker verifies the complete selected component manifest at startup. Readiness requires a current, operator-qualified entry in `spark_profiles` with exact supported square sizes, default and maximum steps, and a finite validity deadline. Leave unqualified profiles absent. Validate edits and any additional sizes before enabling them for phones.

For paired acceptance supply the canonical `OP_SPARK_PAIRED_ORIGIN`, a mode-0600 `OP_SPARK_DEVICE_TOKEN_FILE` and private evidence directory. Run `OP_SPARK_E2E=1 npm run test:spark-live -- --model MODEL`. On the private commissioning host the harness also needs read access to the Crew database (DATABASE_URL), worker journal and manifests (OP_SPARK_STATE), and runner installation (OP_SPARK_RUNTIME). Each successful case writes a private correlation record and a separate allowlisted receipt. The image cases require a reviewer at the terminal. The code case checks two Python syntax trees without executing model output. Keep receipts, images, transcripts, backend logs and credentials private.

Quick fixtures run with `python3 -BS -m unittest test_worker` from `spark/worker` and `scripts/test-native-foundations` from Crew. Neither starts a model.

After a passing paired Turbo run, set OP_SPARK_PRIOR_RECEIPT to its red-cup-receipt.json for a recovery run. Supply a private PostgreSQL credential with permission to create a disposable database, the worker/proxy/dispatcher variables above and NODE_EXTRA_CA_CERTS for the commissioning CA. Use a loopback-valid server certificate. The recovery harness allocates its own ports, database, paired device identities and service processes. Keep the same coordinated GPU window and headroom reservation.

```sh
OP_SPARK_E2E=1 npm run test:spark-live -- --model z-image-turbo --recovery
```

This queues two small images, loses the first acceptance acknowledgment, restarts the owned dispatcher, restarts the owned supervisor after durable completion and requires two visual verdicts. It checks serial execution, one execution per worker UUID, repeated reads, cross-owner denial, recovered headroom and durable acknowledgments.

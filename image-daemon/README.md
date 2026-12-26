# Member image execution

Start the daemon with a private state directory and a separate identity file. Keep the identity file outside backups. Use `--initialize` once on a new installation. After restoring state, use `--restore` before starting service. Normal restarts use neither flag.

```sh
python3 -BS image-daemon/service.py --state "$STATE" --identity "$IDENTITY" --backend "$BACKEND" --initialize
```

The daemon binds `worker.sock` inside the state directory. The private HTTPS front end in `image-daemon/proxy.mjs` requires a trusted, fingerprint-pinned client certificate. Configure its `CREW_IMAGE_STATE`, `CREW_IMAGE_BIND`, `CREW_IMAGE_PORT`, `CREW_IMAGE_CA`, `CREW_IMAGE_SERVER_CERT`, `CREW_IMAGE_SERVER_KEY` and `CREW_IMAGE_PEER_SHA256` through the service manager.

Supply `DATABASE_URL` and `CREW_IMAGE_SOURCES` to `npm run image-dispatcher`. The latter names a private JSON file containing an array of sources. Each entry contains a stable `id`, stable `backend`, HTTPS `origin`, paths to `ca`, `certificate` and `key`, and `scope` set to either `"shared"` or an array of owner IDs.

## Backend protocol

`describe` writes one version-1 JSON catalog to stdout. The fixture executable prints a complete example. A ready entry advertises each supported action independently. An incomplete catalog leaves omitted entries to expire. Never include addresses or credentials.

`run` executes in a fresh private working directory. Read `request.json` for the model ID, action, prompt, resolved settings and ordered local input filenames. Emit one JSON line `{"event":"started"}` after acquiring execution capacity. Exit 75 without emitting this event when busy. After emitting the start event, exit 77 for a failed resource allocation. The operation receipt records `resource_exhausted`. Write a bounded PNG to `result.png` and exit zero on success. A backend owns its child and resident-engine cleanup.

Run the CPU-only protocol tests with `python3 -BS -m unittest discover -s image-daemon`.

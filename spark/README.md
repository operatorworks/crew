# Local inference backend

The image daemon runs `spark/worker/image-backend` as its machine-local executable. The adapter requires the offline model runtime, verified component manifests, the shared GPU lock and a qualified memory threshold. The text runner remains in the isolated runtime and has no paired device endpoint.

Use `spark/runtime/bootstrap` to stage the pinned runtime. Supply `OP_MODEL_ROOT`, `OP_SPARK_RUNTIME`, `OP_SPARK_STATE`, `OP_SPARK_GPU_LOCK`, `OP_SPARK_REQUIRED_MEMORY_BYTES` and a private `OP_SPARK_EVIDENCE` directory. Put operator-verified component projections under the private state directory in `manifests`. The bundled Turbo manifest identifies its three expected components.

During a coordinated GPU window, run `OP_SPARK_E2E=1 python3 -BS spark/runtime/qualify.py --model MODEL`. Image qualification exercises eight consecutive seeds under the cooperative lock and verifies distinct decoded pixel hashes. A successful run writes the action-specific seed range, exercised settings and manifest to the private qualified-images directory. The adapter describes those settings and verifies components before use. Inspect the private output before exposing the source to installation owners.

A runner OOM fails the individual operation and cools the qualified model down for one minute. Discovery verifies the existing qualification again after the cooldown. Each new run still requires the shared lease and sufficient memory and disk headroom.

Start the isolated daemon and dispatcher as described in the [daemon documentation](../image-daemon/README.md). For a private paired acceptance run, supply `OP_SPARK_PAIRED_ORIGIN`, `OP_SPARK_DEVICE_TOKEN_FILE` and `OP_SPARK_EVIDENCE`. Run `OP_SPARK_E2E=1 npm run test:spark-live -- --profile PROFILE` with a profile returned by discovery. The harness creates a member, submits and replays the same intent, verifies the returned image and saves the picture for visual review.

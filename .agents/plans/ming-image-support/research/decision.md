# Evidence and design choice

Crew da87ccc8 includes fc97eefb (Spark worker), 50ed075f (discovered image members) and da87ccc8 (hosted members alongside image generation). spark/worker/registry.json maps local directories and component roles. spark/worker/image-backend verifies component fingerprints and qualifications, emits action descriptors, locks capacity and launches isolated-comfy. spark/worker/resources.py measures host headroom. Reuse the describe/run and qualification semantics from that integration. Extending that in-tree registry or its Comfy workflow would put deployment knowledge in Crew and would not supply Ming's custom runtime.

image-daemon/README.md, catalog.py and fake-backend define an executable boundary with per-action settings and bounded PNG output. Switchboard main b13f1fb exposes runtime/session adapters. Its image-input handling is separate from Crew's member image execution path. A new Switchboard registry or plugin API would have no consumer here.

Selection criteria were machine independence, action fidelity, exclusive admission and a verifiable end-to-end result. The private executable satisfies all four through the existing daemon interface. This is a source-inspected plan. The dotfiles implementation-plan skill's full proposal/refinement panel was not performed under the explicit Grok CLI restriction.

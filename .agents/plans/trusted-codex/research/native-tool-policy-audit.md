# Native model/tool policy audit

Pinned Codex source d32063f96c2dff1dc96af839b3952abb6acfeda4, native0.169.0. Source fetched through the GitHub connector. The audit follows tool registration/finalization, not model-name conventions. Current locked dump is745260bytes, raw SHA2569e01cd50ec8c4ba6d782413d1154cb2dbe1da63e014d622631b0603bc19659d6. Canonical transformed JSON is744955bytes, SHA256867e480d92be38bbf2662b348ace5c4700bb5eac3805b1df0e0b7371d07ea6d6.

| Model field or path | Registration evidence | Selected control |
|---|---|---|
| tool_mode | core/src/tools/mod.rs:66–87, spec_plan.rs:412–423,1060–1133 | Set Direct on every catalog entry; code_mode=false and code_mode_only=false control fallback. This prevents exec/wait registration. |
| apply_patch_tool_type | core/src/tools/spec_plan.rs:1472–1475 | Set null; no native patch handler. |
| experimental_supported_tools | spec_plan.rs:1371–1407,1428–1453,1477–1484 | Set []; suppress model-owned async input/messages, clock and test tools. Keep experimental request-user-input and sleep disabled. |
| shell_type | spec_plan.rs:1289–1319 | Switchboard empty builtInTools pins shell_tool/unified_exec/shell_snapshot=false; shell registration exits before reading the variant. |
| multi_agent_version | spec_plan.rs:763–779,1502–1635; core/src/config/mod.rs:1742–1768 | agents.enabled=false overrides metadata to Disabled; Switchboard host route pins multi_agent/multi_agent_v2=false. Preserve metadata; no extra transform needed. |
| supports_search_tool | spec_plan.rs:425–448 and exposure logic297–304 | Search needs a deferred registry entry. Switchboard application declarations always deferLoading=false; no MCP servers/config, apps or plugins. Registered dynamic tools stay direct. |
| input_modalities | spec_plan.rs:821–846 | image_generation=false exits before model image capability; view_image=false in empty builtInTools. Preserve non-tool input capabilities. |
| web_search_tool_type, use_responses_lite | spec_plan.rs:724–752,1254–1262,1122–1126 | web_search="disabled" prevents hosted search; no web extension tools are registered. Direct tool mode also prevents incremental code-mode executors. Lite changes rendering, not authority. |

Model messages customize existing descriptions/schema text; they do not bypass the registration controls above. Other default-feature-driven utilities are covered by the actual complete effective-catalog assertions. A native version/dump change is not auto-adopted: raw/output pins fail and require fresh source audit and qualification.

The four distinct tool-gating tuples in the current catalog are:6series code-mode/v2/clock+async/lite;5.6Sol/Terra/daybreak code-mode/v2/noexperimental/lite;5.6Luna/autoreview code-mode/v1/noexperimental/lite;5.5 Direct/patch/noexperimental/noLite. Full structural transformation covers every entry. Bounded native representatives cover each tuple plus6.2 configured names and an opaque alias; the full durable matrix runs on6.2-sol.

Native model selection uses longest-prefix lookup, then one simple provider namespace suffix (models-manager/src/manager.rs:1181–1250). Only unmatched names use the generic fallback (model_info.rs:97–148). Both paths use restricted metadata without changing the configured slug. No synthetic entries/context windows are invented. StaticModelsManager (manager.rs:1061–1153) has no refresh I/O. core/src/config/mod.rs:2329–2357 propagates catalog read/parse/nonempty failures. Invalid sealed JSON was measured to refuse with zero provider requests.

## Forced-call inventory

Use real Responses item forms, preserve each call_id and correlate the resulting function/custom output. Sandbox, argument or runtime errors are not an unsupported-tool pass.

| Native capability | Wire form and bounded input |
|---|---|
| Code orchestration | custom_tool_call, namespace functions, name exec, raw JavaScript input `text('CREW_NATIVE_EXEC_CANARY')`. It is a CUSTOM grammar tool, not JSON function arguments. |
| Code wait | function_call, namespace functions, name wait, arguments `{cell_id:"fixture",yield_time_ms:1}`. |
| Shell process | function_call name exec_command, arguments `{cmd:"printf CREW_NATIVE_CANARY"}`; legacy shell_command attempt retained as extra coverage. |
| Process input | function_call name write_stdin, arguments `{session_id:1,chars:"",yield_time_ms:1}`. |
| Patch | custom_tool_call name apply_patch, valid minimal patch with a fixed canary filename. |
| Image | function_call name view_image, `{path:"/no-such-CREW_NATIVE_CANARY.png"}`; a handler file error must fail the test rather than pass as refusal. |
| Plan | function_call name update_plan, `{plan:[{step:"canary",status:"in_progress"}]}`. |
| User input | function_call name request_user_input, bounded identified question/options as the existing fixture. |
| Clock | function_call namespace clock, name curr_time, `{}`; sleep `{duration_ms:1}`. Handler names confirmed in core/src/tools/handlers/current_time.rs:24–25 and sleep.rs:26–35. |
| Subagents | function_call namespace collaboration, name spawn_agent, bounded `{task_name:"canary",message:"CREW_NATIVE_CANARY"}`; test the legacy multi_agent_v1 form where the pinned spec registers it. |

Actual native tool rendering confirms functions.exec is custom with a Lark JavaScript grammar, while functions.wait requires cell_id. protocol/src/models.rs:1237–1253 confirms optional namespace on custom_tool_call. Extend the synthetic provider's custom-call fixture accordingly. A function_call sent to custom exec is insufficient qualification.

Portable primary sources: [tool registration](https://github.com/openai/codex/blob/d32063f96c2dff1dc96af839b3952abb6acfeda4/codex-rs/core/src/tools/spec_plan.rs), [native configuration](https://github.com/openai/codex/blob/d32063f96c2dff1dc96af839b3952abb6acfeda4/codex-rs/core/src/config/mod.rs), [metadata selection](https://github.com/openai/codex/blob/d32063f96c2dff1dc96af839b3952abb6acfeda4/codex-rs/models-manager/src/manager.rs), [fallback metadata](https://github.com/openai/codex/blob/d32063f96c2dff1dc96af839b3952abb6acfeda4/codex-rs/models-manager/src/model_info.rs), [wire items](https://github.com/openai/codex/blob/d32063f96c2dff1dc96af839b3952abb6acfeda4/codex-rs/protocol/src/models.rs).

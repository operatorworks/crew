import assert from "node:assert/strict";
import test from "node:test";
import { boundedGoTransport, literalGoCredential, LiveGoBudget, liveGoLimits } from "../proof/live-go-policy.ts";

test("Go profile parser accepts one literal assignment without evaluating other profile lines", () => {
  for (const assignment of ["OPENCODE_GO_API_KEY=synthetic-key", "export OPENCODE_GO_API_KEY='synthetic-key'", ' OPENCODE_GO_API_KEY="synthetic-key" # owned comment'])
    assert.equal(literalGoCredential("# owned profile\nOTHER=unused\necho never-executed\n" + assignment + "\n"), "synthetic-key");
  for (const assignment of ["", "OPENCODE_GO_API_KEY=", "OPENCODE_GO_API_KEY=$(touch owned)", "OPENCODE_GO_API_KEY=`ignored`",
    'OPENCODE_GO_API_KEY="$OTHER"', "OPENCODE_GO_API_KEY=synthetic-key; echo secret", "OPENCODE_GO_API_KEY=escaped\\-key",
    "readonly OPENCODE_GO_API_KEY=synthetic-key", "OPENCODE_GO_API_KEY='synthetic-key'\nOPENCODE_GO_API_KEY=another-key"])
    assert.throws(() => literalGoCredential(assignment), { message: "profile_invalid" });
});

const endpoint = "https://opencode.ai/inference/go/openai/v1", key = "owned-synthetic-credential", model = "glm-5.3-flash";
function request() { return { method: "POST", redirect: "error" as const, headers: { Authorization: "Bearer " + key,
  "User-Agent": "owned-fixture", "x-opencode-session": "owned-session" }, body: JSON.stringify({ model, stream: true, max_tokens: 1200 }) }; }
test("Go request budget refuses a ninth actual dispatch and bounds catalogs independently", async () => {
  const budget = new LiveGoBudget(); let modelDispatches = 0, catalogDispatches = 0;
  try {
    const bounded = boundedGoTransport({ endpoint, key, model, budget, transport: async url => {
      if (String(url).endsWith("/models")) { catalogDispatches++; return Response.json({ data: [{ id: model }] }); }
      modelDispatches++; return new Response("data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    } });
    for (let count = 0; count < liveGoLimits.modelRequests; count++) await bounded.transport(endpoint + "/chat/completions", request());
    await assert.rejects(bounded.transport(endpoint + "/chat/completions", request()), { message: "request_limit" });
    for (let count = 0; count < liveGoLimits.catalogRequests; count++) await bounded.transport(endpoint + "/models", {
      headers: { Authorization: "Bearer " + key, "User-Agent": "owned-fixture" }, redirect: "error" });
    await assert.rejects(bounded.transport(endpoint + "/models", { headers: { Authorization: "Bearer " + key, "User-Agent": "owned-fixture" }, redirect: "error" }), { message: "request_limit" });
    assert.equal(modelDispatches, 8); assert.equal(catalogDispatches, 9);
  } finally { budget.close(); }
});
test("Go deadline and malformed model budgets refuse before dispatch; private failures stay private", async () => {
  let now = 0, dispatches = 0;
  const budget = new LiveGoBudget(() => now);
  const bounded = boundedGoTransport({ endpoint, key, model, budget, transport: async () => { dispatches++; throw new Error("PRIVATE_PROVIDER_BODY " + key); } });
  try {
    await assert.rejects(bounded.transport(endpoint + "/chat/completions", { ...request(), body: JSON.stringify({ model, stream: true, max_tokens: 2049 }) }), { message: "route_invalid" });
    assert.equal(dispatches, 0);
    await assert.rejects(bounded.transport(endpoint + "/chat/completions", request()), { message: "response_invalid" });
    now = liveGoLimits.milliseconds;
    await assert.rejects(bounded.transport(endpoint + "/chat/completions", request()), { message: "deadline" });
    assert.equal(dispatches, 1); assert.equal(budget.signal.aborted, true);
  } finally { budget.close(); }
});

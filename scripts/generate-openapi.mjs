import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import {
  routes,
  jobSchema,jobSnapshotSchema,jobEventSchema,jobCardSchema,jobMessageSchema,jobToolSchema,jobArtifactSchema,
  jobWatchRepairSchema,jobWatchStatusSchema,
  commandReceiptSchema,createJobSchema,jobCommandSchema,recoveryCardSchema,recoveryResolutionSchema,
  codingToolRequest,linkedScopeOfferSchema,
  publicationRecoveryReviewSchema,publicationRecoveryTestSchema,publicationRecoveryWorkflowSchema,publicationRecoveryWorkflowDecisionSchema,
  qualifiedModelSchema,deviceSchema,pairDeviceSchema,revokedDeviceSchema,
  jobNotificationSchema,notificationInboxSchema,markNotificationsReadSchema,
  observerPath, jobObserverPath,
  errorSchema,
  jsonValueSchema,
  instructionsSummarySchema,
  memberSchema,
  retainedConversationStateSchema,
  retainedSnapshotWireSchema,
  conversationClosedSchema,
  conversationCloseRequestedSchema,
  contentErasureCapabilitySchema,
  contentErasureCapabilityV1Schema,
  createHandoffSchema,
  handoffRecordSchema,
  handoffsCapabilitySchema,
  handoffsCapabilityV1Schema,
  decisionReceiptsCapabilitySchema,
  decisionReceiptsCapabilityV1Schema,
} from "../packages/client/src/contract.ts";

const registry = z.registry();
const reference = (id) => `#/components/schemas/${id}`;
const content = (value) => {
  const entry = registry.get(value);
  if (!entry) throw new Error("OpenAPI schema has no stable component name");
  return { "application/json": { schema: { $ref: reference(entry.id) } } };
};
for (const [id, value] of Object.entries({
  Job:jobSchema, JobSnapshot:jobSnapshotSchema, JobEvent:jobEventSchema, JobCard:jobCardSchema,
  JobWatchRepair:jobWatchRepairSchema, JobWatchStatus:jobWatchStatusSchema,
  JobMessage:jobMessageSchema, JobTool:jobToolSchema, JobArtifact:jobArtifactSchema,
  CommandReceipt:commandReceiptSchema, CreateJob:createJobSchema, JobCommand:jobCommandSchema,
  RecoveryCard:recoveryCardSchema, RecoveryResolution:recoveryResolutionSchema,
  CodingToolRequest:codingToolRequest, LinkedScopeOffer:linkedScopeOfferSchema,
  PublicationRecoveryReview:publicationRecoveryReviewSchema, PublicationRecoveryTest:publicationRecoveryTestSchema,
  PublicationRecoveryWorkflow:publicationRecoveryWorkflowSchema, PublicationRecoveryWorkflowDecision:publicationRecoveryWorkflowDecisionSchema,
  QualifiedModel:qualifiedModelSchema, Device:deviceSchema, PairDevice:pairDeviceSchema, RevokedDevice:revokedDeviceSchema,
  JobNotification:jobNotificationSchema, NotificationInbox:notificationInboxSchema, MarkNotificationsRead:markNotificationsReadSchema,
  ConversationContentTombstone: routes.eraseConversationContent.response,
  ConversationClosure: routes.closeConversation.response,
  CloseConversation: routes.closeConversation.body,
  JsonValue: jsonValueSchema,
  Error: errorSchema,
  InstructionsSummary: instructionsSummarySchema,
  Member: memberSchema,
  ConversationState: retainedConversationStateSchema,
  RetainedConversationSnapshot: retainedSnapshotWireSchema,
  ConversationClosed: conversationClosedSchema,
  ConversationCloseRequested: conversationCloseRequestedSchema,
  ContentErasureCapability: contentErasureCapabilitySchema,
  ContentErasureCapabilityV1: contentErasureCapabilityV1Schema,
  Capabilities: routes.capabilities.response,
  Health: routes.health.response,
  MemberPage: routes.listMembers.response,
  GrantList: routes.listGrants.response,
  RevokeGrantResponse: routes.revokeGrant.response,
  RevokeGrant: routes.revokeGrant.body,
  CreateHandoff: createHandoffSchema,
  CreateHandoffBody: routes.createHandoff.body,
  HandoffRecord: handoffRecordSchema,
  CreateHandoffResponse: routes.createHandoff.response,
  ConversationHandoff: routes.handoff.response,
  HandoffsCapability: handoffsCapabilitySchema,
  HandoffsCapabilityV1: handoffsCapabilityV1Schema,
  ConversationSnapshot: routes.conversation.response,
  RequestReceipt: routes.requestStatus.response,
  RetainedRequestReceipt: routes.submit.response,
  OwnerApprovalDetail: routes.approvalDetail.response,
  DecisionReceipt: routes.decide.response,
  DecisionRecord: routes.decisionRecord.response,
  DecisionReceiptsCapability: decisionReceiptsCapabilitySchema,
  DecisionReceiptsCapabilityV1: decisionReceiptsCapabilityV1Schema,
  CreateMember: routes.createMember.body,
  OpenConversation: routes.openConversation.body,
  SubmitRequest: routes.submit.body,
  CancelRequest: routes.cancel.body,
  Decide: routes.decide.body,
}))
  registry.add(value, { id });
for (const [name, route] of Object.entries(routes)) {
  for (const field of ["body", "response"]) {
    if (route[field] && !registry.has(route[field])) registry.add(route[field], { id: name + "_" + field });
  }
}
const observationInput = RunAgentInputSchema.extend({
  messages: z.array(z.never()).length(0),
  tools: z.array(z.never()).length(0),
  context: z.array(z.never()).length(0),
  resume: z.array(z.never()).length(0).optional(),
  state: z.strictObject({}).nullable().optional(),
  forwardedProps: z.strictObject({}).nullable().optional(),
});
registry.add(observationInput, { id: "ObservationInput" });
const errorResponses = {
  Error: {
    description: "Bounded public error code.",
    content: content(errorSchema),
  },
  Unavailable: {
    description: "The service is unavailable.",
    content: content(errorSchema),
  },
  CommandUnavailable: {
    description:
      "The command outcome is unknown. Reconcile the original identity; retry_same_request requires the same request.",
    content: content(errorSchema),
  },
};
const errors = (command, gone) =>
  Object.fromEntries(
    [400, 401, 404, 405, 409, ...(gone ? [410] : []), 413, 429, 500, 503].map((status) => [
      status,
      {
        $ref: `#/components/responses/${status < 500 ? "Error" : command ? "CommandUnavailable" : "Unavailable"}`,
      },
    ]),
  );
const paths = {};
const parameters = (path) =>
  [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    name,
    in: "path",
    required: true,
    schema: name === "provider" ? {type:"string",enum:["openai","anthropic","opencode-go","cursor","opencode"]} : { type: "string", format: "uuid" },
  }));
for (const [operationId, route] of Object.entries(routes)) {
  const operation = {
    operationId,
    parameters: parameters(route.path),
    responses: {
      ...errors(route.command, route.goneErrors),
      ...Object.fromEntries(
        route.statuses.map((status) => [
          status,
          {
            description:
              status < 400 ? "Success" : "Dependency readiness report",
            content: content(route.responses?.[status] ?? route.response),
          },
        ]),
      ),
    },
  };
  const nativeStatus = {
    pairDevice:"implemented",createPairing:"implemented",listDevices:"implemented",revokeDevice:"implemented",listModels:"implemented",
    createJob:"contract-only",listJobs:"contract-only",job:"contract-only",jobCommand:"contract-only",jobCommandStatus:"contract-only",
    jobHistory:"contract-only",jobArtifact:"contract-only",registerPush:"contract-only",unregisterPush:"contract-only",
  };
  if (nativeStatus[operationId]) operation["x-native-implementation"] = nativeStatus[operationId];
  if (route.public) operation.security = [];
  if (operationId === "createPairing") {
    operation.description = "Create one random invitation. This operation is not idempotent. If its reply is lost, the secret cannot be recovered because only its digest is retained. Do not retry automatically. An explicit new request creates another invitation and uses another slot until the ten-minute expiry.";
    for (const status of [500,503]) operation.responses[status] = {
      description: "Creation outcome unknown. An invitation may have been created, but its secret cannot be recovered. Do not retry automatically; an explicit new invitation consumes another outstanding slot until expiry.", content: content(errorSchema),
    };
  }
  if (route.body)
    operation.requestBody = { required: true, content: content(route.body) };
  const binary = {schema:{type:"string",format:"binary"}};
  if (operationId === "removeProvider") operation.parameters.push(
    {in:"header",name:"Idempotency-Key",required:true,schema:{type:"string",format:"uuid"}},
    {in:"header",name:"If-Match",required:true,schema:{type:"string",pattern:"^(0|[1-9][0-9]{0,9})$"}}
  );
  if (operationId === "uploadImage") {
    operation.requestBody = {required:true,content:{"image/png":binary,"image/jpeg":binary}};
    operation.parameters.push({in:"header",name:"Idempotency-Key",required:true,schema:{type:"string",format:"uuid"}});
  }
  if (operationId === "imageContent") operation.responses[200].content = {"image/png":binary};
  if (route.unknownOutcomeErrors) {
    operation["x-unknown-outcome-errors"] = route.unknownOutcomeErrors;
    for (const status of new Set(route.unknownOutcomeErrors.map((failure) => failure.status))) {
      const codes = route.unknownOutcomeErrors
        .filter((failure) => failure.status === status).map((failure) => failure.code);
      operation.responses[status] = {
        description: `The command outcome is unknown for ${codes.join(", ")}. Reconcile the original identity. Other codes follow the ordinary command error rules.`,
        content: content(errorSchema),
      };
    }
  }
  if (route.query) {
    const query = z.toJSONSchema(route.query, { io: "input" });
    operation.parameters.push(
      ...Object.entries(query.properties).map(([name, value]) => ({
        name,
        in: "query",
        ...(query.required?.includes(name) ? { required: true } : {}),
        schema: value,
      })),
    );
  }
  if (operationId === "approvalDetail")
    operation.description =
      "Owner-only immutable complete record_work_item proposal, retained after settlement. Exact conversation, member, request, invocation, approval and decision version required. Unknown or repeated query parameters are rejected. Unsupported tools and scope mismatches return not_found. This read does not claim actionability or change approvals, grants, deadlines or effects. Responses use Cache-Control: no-store.";
  if (operationId === "decisionRecord")
    operation.description =
      "Owner-only durable decision state of one card, for record_work_item and choose_next_step. Same identity, query and not_found rules as approvalDetail. decided reports the exact recorded choice and its decisionId, null when the decision carried none. closed means no decision can ever commit. undecided does not claim the card is still actionable, and a decide command may still commit after it. Responses use Cache-Control: no-store.";
  if (operationId === "decide")
    operation.description =
      "Decide one card. An optional decisionId names this decision on this card and is echoed. Repeating the same decisionId and choice returns the recorded decision without a second effect. With a decisionId, a card that records another decisionId, another choice or a standing grant approval returns 409 decision_conflict: this decision never applied and never will. A card that records the same choice with no decisionId returns 409 decision_unverifiable: Crew cannot tell whether that was this caller's own earlier unnamed send, nothing new applied, and the outcome stays unknown to a caller that cannot rule it out. Without decisionId the behavior is unchanged.";
  if (operationId === "listGrants")
    operation.description =
      "Every active grant for the authenticated owner's member, plus at most twenty inactive rows. No pagination or active-result truncation. A read does not acknowledge an earlier revoke command.";
  if (operationId === "revokeGrant")
    operation.description =
      "Idempotently revoke the exact member/grant identity for later proposals only. Requires an empty JSON object. Already approved calls remain approved. Lost acknowledgement remains an unknown command outcome.";
  if (operationId === "submit")
    operation.description =
      "One admission attempt. Preserve requestId and exact UTF-8 text for reconciliation. Acceptance does not prove completion or effects.";
  if (operationId === "createHandoff")
    operation.description =
      "One handoff attempt using the saved source conversation, requestId and target member. A successful response proves commit. firstRequestAdmitted reports admission, not execution. Reconcile unknown outcomes against the exact outgoing command before an explicit same-identity retry.";
  if (operationId === "handoff")
    operation.description =
      "Read incoming and outgoing handoffs for the owner's conversation. A 404 or incoming-only response does not settle an earlier unknown outgoing command. Compare the outgoing source conversation, requestId and target member with the saved command.";
  if (operationId === "cancel")
    operation.description =
      "Durable cancellation intent. Delivery, native termination and effects are independent facts. This does not claim rollback.";
  (paths[route.path] ??= {})[route.method.toLowerCase()] = operation;
}
paths[observerPath] = {
  post: {
    operationId: "observe",
    description:
      "Official AG-UI snapshot and bounded event tail. threadId must match conversationId. messages, tools and context must be empty, state and forwardedProps empty or null, and resume absent or empty. Reconnect with a fresh snapshot after cursor expiry. This route never submits work.",
    parameters: [
      ...parameters(observerPath),
      {
        name: "after",
        in: "query",
        schema: { type: "string" },
        description:
          "If supplied, must equal the current snapshot cursor as a decimal string.",
      },
    ],
    requestBody: { required: true, content: content(observationInput) },
    responses: {
      ...errors(false),
      410: {
        description: "CURSOR_EXPIRED. Establish a fresh snapshot.",
        content: content(errorSchema),
      },
      200: {
        description:
          "AG-UI Server-Sent Events encoded by @ag-ui/encoder 1.0.4. Each data frame is an official AG-UI event; optional id is the persisted cursor.",
        content: { "text/event-stream": { schema: { type: "string" } } },
      },
    },
  },
};
paths[jobObserverPath] = structuredClone(paths[observerPath]);
paths[jobObserverPath].post.operationId = "observeJob";
paths[jobObserverPath].post.description = "Read-only official AG-UI observation. threadId must equal jobId. Submit empty messages/tools/context/resume and empty or null state/forwardedProps. Last-Event-ID carries the last received job event sequence; the server sends a canonical snapshot at watermark S then committed events after S. An expired cursor returns 410/CURSOR_EXPIRED; reconnect without a cursor for a fresh snapshot. This endpoint never submits work.";
paths[jobObserverPath].post["x-native-implementation"] = "contract-only";
paths[jobObserverPath].post.parameters = [
  ...parameters(jobObserverPath),
  { name: "Last-Event-ID", in: "header", required: false, schema: { type: "string", pattern: "^[0-9]+$" } },
];
// The wire contract describes values received by the parser, before the SDK strips additive fields.
const { schemas } = z.toJSONSchema(registry, { io: "input", uri: reference });
const schemaDefinitions = Object.fromEntries(
  Object.entries(schemas).map(([id, { $id, $schema, ...schema }]) => [
    id,
    schema,
  ]),
);
const document = {
  openapi: "3.1.0",
  info: {
    title: "Crew core integration API",
    version: "1.0.0",
    description:
      "Bounded core integration surface. This document is not the complete Crew API. See x-excluded-routes for the current v1 routes outside its scope. UTF-8 byte bounds and control-character restrictions are enforced by the shared runtime schemas and described with x- extensions.",
  },
  security: [{ bearerAuth: [] }],
  components: {
    schemas: schemaDefinitions,
    responses: errorResponses,
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
  },
  paths,
  "x-excluded-routes": [
    "GET /v1/conversations",
    "/v1/audit",
    "/v1/routines and descendants",
    "/v1/memories and descendants",
    "/v1/instruction-packs and descendants",
    "/v1/webhooks and descendants",
    "/v1/usage and descendants",
    "/v1/members/{memberId}/instructions",
    "/v1/conversations/{conversationId}/inputs (legacy admission)",
    "/v1/conversations/{conversationId}/cancel (legacy cancellation)",
  ],
};
const target = new URL("../packages/client/openapi.json", import.meta.url),
  generated = JSON.stringify(document, null, 2) + "\n";
if (process.argv.includes("--check")) {
  if ((await readFile(target, "utf8")) !== generated)
    throw new Error("OpenAPI is stale. Run npm run openapi.");
} else await writeFile(target, generated);
console.log(
  process.argv.includes("--check")
    ? "OpenAPI is current"
    : "Generated core OpenAPI 3.1",
);

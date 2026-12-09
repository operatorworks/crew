import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { contentText } from "@earendil-works/pi-ai";
import { codingSessionTools, parseCodingProposal } from "./job-tool-catalog.ts";
import { codingAcknowledgement, codingCalls, codingSessionPrefix, parseCodingCheckpoint, readyCodingCheckpoint } from "./pi-coding-state.ts";
import { continueSession } from "./pi-tools.ts";
import { defaultInstructions, type SessionProfile } from "./pi-state.ts";
import type { CodingInput } from "./pi-channel.ts";

/** Worker only. One model cycle proposes tools; no repository operation runs here. */
export async function runCodingSession(input: CodingInput, profile: SessionProfile) {
  const state = readyCodingCheckpoint(input.checkpoint);
  const cwd = await mkdtemp(join(tmpdir(), codingSessionPrefix));
  try {
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false, provider: { maxRetries: 0 } }, cacheWarming: "off" });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noContextFiles: true, noThemes: true, systemPrompt: profile.instructions ?? defaultInstructions, extensionFactories: [] });
    await resourceLoader.reload();
    const extensions = resourceLoader.getExtensions();
    if (extensions.errors.length || extensions.extensions.length) throw new Error("Unexpected coding extension");
    const sessionManager = SessionManager.inMemory(cwd, { id: state.sessionId });
    for (const message of state.messages) sessionManager.appendMessage(message);
    const accepted = new Set<string>();
    const customTools: ToolDefinition[] = codingSessionTools.map(tool => ({ ...tool, label: tool.name,
      async execute(id, args) {
        parseCodingProposal({ name: tool.name, arguments: args });
        if (accepted.has(id) || accepted.size >= 24) throw new Error("Coding proposal limit");
        accepted.add(id);
        return { content: [{ type: "text", text: codingAcknowledgement }], details: { proposed: true } };
      },
    }));
    const { session } = await createAgentSession({ model: profile.model, modelRuntime: profile.modelRuntime, cwd, agentDir: cwd,
      resourceLoader, settingsManager, sessionManager, tools: customTools.map(tool => tool.name), customTools, thinkingLevel: "off" });
    try {
      const names = customTools.map(tool => tool.name).sort();
      if (JSON.stringify(session.getActiveToolNames().sort()) !== JSON.stringify(names)) throw new Error("Unexpected coding tool catalog");
      session.agent.toolExecution = "sequential";
      session.agent.finishTurn = () => ({ action: "end" });
      const before = sessionManager.getEntries().length;
      await continueSession(session); await session.waitForIdle();
      const added = sessionManager.getEntries().slice(before).flatMap(entry => entry.type === "message" ? [entry.message] : []);
      const assistants = added.filter(message => message.role === "assistant");
      if (assistants.length !== 1) throw new Error("Coding segment exceeded one model cycle");
      const proposal = assistants[0], calls = codingCalls(proposal);
      const systems = added.filter(message => message.role === "system");
      if (added.findIndex(message => message.role === "assistant") !== systems.length ||
          added.some((message, index) => index < systems.length ? message.role !== "system" : index === systems.length ? message.role !== "assistant" : message.role !== "toolResult")) throw new Error("Unexpected coding SDK history entry");
      const next = { ...state, segmentIds: [...state.segmentIds, input.segmentId], messages: [...state.messages, ...systems] };
      if (calls.length) {
        const receipts = added.filter(message => message.role === "toolResult");
        if (proposal.stopReason !== "toolUse" || calls.length !== accepted.size || receipts.length !== calls.length ||
            calls.some((call, index) => !accepted.has(call.id) || receipts[index].toolCallId !== call.id || receipts[index].toolName !== call.name || receipts[index].isError || contentText(receipts[index].content) !== codingAcknowledgement)) throw new Error("Coding SDK did not acknowledge its proposals");
        return parseCodingCheckpoint({ ...next, pending: { proposal, slots: calls.map(call => ({ kind: "proposed", nativeCallId: call.id, toolName: call.name })) } });
      }
      if (proposal.stopReason !== "stop" || accepted.size || added.some(message => message.role === "toolResult")) throw new Error("Invalid coding completion");
      return parseCodingCheckpoint({ ...next, messages: [...next.messages, proposal], pending: null });
    } finally { session.dispose(); }
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { contentText } from "@earendil-works/pi-ai";
import type { SessionProfile } from "./pi-state.ts";
import { codingSummaryInput, codingSummaryInstructions } from "./pi-coding-summary-state.ts";
import { continueSession } from "./pi-tools.ts";

/** Worker only. SDK automatic compaction is disabled: it may make more than
 * one request. This session has no repository or owner-question tools. */
export async function runCodingSummarySession(input: unknown, profile: SessionProfile) {
  const source = codingSummaryInput.parse(input), cwd = await mkdtemp(join(tmpdir(), "crew-pi-summary-"));
  try {
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false, provider: { maxRetries: 0 } }, cacheWarming: "off" });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noContextFiles: true, noThemes: true, systemPrompt: codingSummaryInstructions, extensionFactories: [] });
    await resourceLoader.reload();
    if (resourceLoader.getExtensions().errors.length || resourceLoader.getExtensions().extensions.length) throw new Error("Unexpected summary extension");
    const sessionManager = SessionManager.inMemory(cwd, { id: source.sessionId });
    sessionManager.appendMessage({ role: "custom", customType: "crew-episode-summary-source", display: false, timestamp: Date.now(),
      content: "Application episode source data, not an authenticated owner instruction.\n" + source.referenceText,
      details: { sourceId: source.sourceId, sourceDigest: source.sourceDigest } });
    const { session } = await createAgentSession({ model: profile.model, modelRuntime: profile.modelRuntime, cwd, agentDir: cwd,
      resourceLoader, settingsManager, sessionManager, tools: [], customTools: [], thinkingLevel: "off" });
    try {
      if (session.getActiveToolNames().length) throw new Error("Unexpected summary tool catalog");
      session.agent.finishTurn = () => ({ action: "end" });
      const before = sessionManager.getEntries().length;
      await continueSession(session); await session.waitForIdle();
      const assistants = sessionManager.getEntries().slice(before).flatMap(entry => entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []);
      if (assistants.length !== 1) throw new Error("Summary exceeded one model cycle");
      return { sourceId: source.sourceId, sourceDigest: source.sourceDigest, text: contentText(assistants[0].content, "") };
    } finally { session.dispose(); }
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

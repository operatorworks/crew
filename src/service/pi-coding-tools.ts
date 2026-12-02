import { z } from "zod";
import { questionCardSchema } from "@birbcrew/client/contract";
import { codingToolDefinitions, codingToolName, parseCodingTool } from "./job-tools.ts";

export const codingSessionToolName = z.enum([...codingToolName.options, "ask_owner"]);
const question = questionCardSchema.pick({ question: true });
export function parseCodingProposal(input: unknown) {
  const call = z.strictObject({ name: codingSessionToolName, arguments: z.unknown() }).parse(input);
  if (call.name === "ask_owner") return { kind: "ask_owner", ...question.parse(call.arguments) } as const;
  return parseCodingTool(call);
}
const { $schema: _dialect, ...parameters } = z.toJSONSchema(question, { io: "input" });
export const codingSessionTools = [...codingToolDefinitions, {
  name: "ask_owner", description: "Ask the owner a question. This ends the model cycle and waits for a durable owner answer before continuing.", parameters,
}];

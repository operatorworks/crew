import { contentText, type Context } from "@earendil-works/pi-ai";
import { codingSummaryInstructions } from "../../../src/service/pi-coding-summary-state.ts";

export function isRuntimeSummaryRequest(context:Context){
  return context.messages.some(message=>message.role==="system" &&
    (message.sections?.preamble===codingSummaryInstructions || contentText(message.content).includes(codingSummaryInstructions)));
}

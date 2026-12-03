import { HttpAgent, type RunAgentParameters, type RunAgentInput } from "@ag-ui/client";
import { connection, requireNativeTransport, type ConnectionOptions } from "./config.js";
import { conversationIdentitySchema, observerPath, jobIdSchema, jobObserverPath, sequenceSchema } from "./contract.js";
function observationInput(value:RunAgentInput) {
  const {resume:_resume,...input}=value;
  return {...input,messages:[],state:{},tools:[],context:[],forwardedProps:{}};
}
class CrewObserver extends HttpAgent {
  protected override prepareRunAgentInput(parameters?: RunAgentParameters) {
    return observationInput(super.prepareRunAgentInput(parameters));
  }
  protected override requestInit(input:RunAgentInput) {
    return {...super.requestInit(observationInput(input)),redirect:"error" as const};
  }
}
export function createCrewObserver(options: ConnectionOptions & { readonly conversationId: string }): HttpAgent {
  const { baseUrl, headers } = connection(options);
  const { conversationId } = conversationIdentitySchema.parse({ conversationId: options.conversationId });
  return new CrewObserver({ url: baseUrl + observerPath.replace("{conversationId}", conversationId), threadId: conversationId, headers });
}

/** Observe canonical job state with empty AG-UI input on every reconnect. */
export function createJobObserver(options: ConnectionOptions & { readonly jobId: string; readonly after?: number }): HttpAgent {
  requireNativeTransport(new URL(options.baseUrl),options.allowInsecureLoopback===true);
  const {baseUrl,headers}=connection(options),jobId=jobIdSchema.parse(options.jobId);
  const query=options.after===undefined ? "" : "?after="+sequenceSchema.parse(options.after);
  return new CrewObserver({url:baseUrl+jobObserverPath.replace("{jobId}",jobId)+query,threadId:jobId,headers});
}

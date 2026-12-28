import {access} from "node:fs/promises";
import {constants} from "node:fs";
import {goModelIdSchema} from "./go-models.ts";
import {configureGo} from "./live-profiles.ts";
import {recoverClaudeProposal} from "./claude.ts";
import {memberProfiles,type MemberProfile} from "./profiles.ts";
import {checkRunnerTemplate} from "./provider-adapters.ts";
import {providerEngines} from "./provider-bindings.ts";
import {mkdir} from "node:fs/promises";
import {checkpointSchema,conversationKey,turnRequestSchema,engineSchema,isTextEngine} from "./domain.ts";
import {resolvedTemplate} from "./provider-templates.ts";
import {z} from "zod";

const command = z.strictObject({
  template:resolvedTemplate,
  secrets:z.record(z.string(),z.string().regex(/^[!-~]{1,4096}$/)),
  member:conversationKey.extend({memberId:z.uuid(),profile:z.string().regex(/^managed-[a-f0-9]{64}$/),engine:engineSchema}),
  recovery:z.literal(true).optional(),recoveryTool:z.enum(["record_work_item","choose_next_step"]).optional(),runId:z.uuid(),text:turnRequestSchema.shape.text,checkpoint:checkpointSchema.nullable(),projectContext:z.string().optional(),
});

if (import.meta.main) {
  try {
    process.stdout.write("ready\n");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 6*1024*1024) throw new Error();
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    const qualification = z.strictObject({purpose:z.literal("qualify"),template:resolvedTemplate}).safeParse(data);
    if (qualification.success) {
      await checkRunnerTemplate(qualification.data.template);
      await access(new URL("../../.proof/bin/member-launch",import.meta.url),constants.X_OK);
      process.stdout.write("qualified\n");
      process.exit(0);
    }
    const input = command.parse(data);
    const {template,member,secrets} = input;
    if (input.recovery) {
      if (member.engine !== "claude" || template.provider !== "anthropic" || Object.keys(secrets).length) throw new Error();
      if (!input.recoveryTool) {
        await new Promise<void>(resolve => process.stdout.write("null\n",() => resolve()));
        process.exit(0);
      }
      const result = await recoverClaudeProposal({text:input.text,checkpoint:input.checkpoint,threadId:member.conversationId,
        runId:input.runId,signal:AbortSignal.timeout(15000)},{ownerId:member.ownerId,memberId:member.memberId,
        stateDir:"/state",model:template.model,apiKey:"",baseUrl:"https://api.anthropic.com"},input.recoveryTool);
      await new Promise<void>((resolve,reject) => process.stdout.write(JSON.stringify(result)+"\n",error => error ? reject(error) : resolve()));
      process.exit(0);
    }
    const policy = await checkRunnerTemplate(template);
    if (member.engine !== providerEngines[template.provider] || !template.secretFields.every(field => secrets[field]) ||
        Object.keys(secrets).length !== template.secretFields.length) throw new Error();
    const profile: MemberProfile = {accountId:member.profile};
    switch (template.provider) {
      case "opencode-go":
        profile.pi = await configureGo(secrets.apiKey,fetch,goModelIdSchema.parse(template.model),member.conversationId);
        break;
      case "openai":
        profile.codex = {model:template.model,apiKey:secrets.apiKey,authorize:async () => {}};
        break;
      case "anthropic":
        profile.claude = {model:template.model,baseUrl:"https://api.anthropic.com",apiKey:secrets.apiKey};
        break;
      case "cursor":
        profile.cursor = {model:template.model,apiKey:secrets.apiKey,cwd:"/tmp/workspace"};
        break;
      case "opencode": {
        if (!policy) throw new Error();
        profile.opencode = {model:template.model,cwd:"/tmp/workspace",executable:policy.executable,account:member.profile,
          env:Object.fromEntries(Object.entries(policy.environment).map(([name,field]) => [name,secrets[field]]))};
        break;
      }
    }
    await mkdir("/tmp/workspace",{recursive:true,mode:0o700});
    const location = isTextEngine(member.engine) ? {engine:member.engine,directory:"/tmp/workspace",locationId:member.conversationId} : undefined;
    const driver = memberProfiles(new Map([[member.profile,profile]]),"/state",undefined,location).get(member.profile)?.[member.engine];
    if (!driver) throw new Error();
    const result = await driver({text:input.text,checkpoint:input.checkpoint,threadId:member.conversationId,
      runId:input.runId,projectContext:input.projectContext,signal:AbortSignal.timeout(160000)},member);
    if (result.kind !== "complete") throw new Error();
    const output = JSON.stringify(result);
    if (Buffer.byteLength(output) > 5*1024*1024 || Object.values(secrets).some(value => [JSON.stringify(value).slice(1,-1),Buffer.from(value).toString("base64"),Buffer.from(value).toString("hex")].some(form => output.includes(form)))) throw new Error();
    process.stdout.write(output+"\n");
  } catch { process.exitCode = 1; }
}

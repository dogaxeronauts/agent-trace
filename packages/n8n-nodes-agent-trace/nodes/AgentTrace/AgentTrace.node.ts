import type { INodeType, INodeTypeDescription, ISupplyDataFunctions, SupplyData } from "n8n-workflow";

import { setLogSink, traceModel } from "../../src/attach.js";
import { resolveMode, resolveSettings, type CredentialFields } from "../../src/settings.js";

/** Never rejects: a broken session expression falls back to the execution id. */
function sessionOf(ctx: ISupplyDataFunctions, itemIndex: number, executionId: string): string {
  try {
    const v: unknown = ctx.getNodeParameter("sessionId", itemIndex, "");
    if (typeof v === "string" && v.trim() !== "") return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  } catch {
    // expression error: fall through
  }
  return executionId;
}

/** The AI Agent (or AI Agent Tool) consuming this model; n8n sets `parentNode` on sub-node contexts. */
function agentNodeOf(ctx: ISupplyDataFunctions): string {
  const parent = (ctx as unknown as { parentNode?: { name?: unknown } }).parentNode;
  return typeof parent?.name === "string" && parent.name !== "" ? parent.name : ctx.getNode().name;
}

async function credentialOf(ctx: ISupplyDataFunctions): Promise<CredentialFields | undefined> {
  if (ctx.getNode().credentials?.agentTraceApi === undefined) return undefined;
  try {
    return (await ctx.getCredentials("agentTraceApi")) as CredentialFields;
  } catch {
    ctx.logger.warn("Agent Trace: the selected Agent Trace API credential could not be loaded; using environment settings");
    return undefined;
  }
}

export class AgentTrace implements INodeType {
  description: INodeTypeDescription = {
    displayName: "Agent Trace",
    name: "agentTrace",
    icon: "file:agentTrace.svg",
    group: ["transform"],
    version: 1,
    description: "Traces every model call, tool call and sub-agent of the AI Agent it feeds into agent-trace (ATF)",
    defaults: { name: "Agent Trace" },
    codex: {
      categories: ["AI"],
      subcategories: { AI: ["Language Models", "Root Nodes"] },
      resources: { primaryDocumentation: [{ url: "https://www.npmjs.com/package/n8n-nodes-agent-trace" }] },
    },
    inputs: [{ displayName: "Model", type: "ai_languageModel", required: true, maxConnections: 1 }],
    outputs: ["ai_languageModel"],
    outputNames: ["Model"],
    credentials: [{ name: "agentTraceApi", required: false }],
    properties: [
      {
        displayName:
          "Place this node between a Chat Model and an AI Agent (or AI Agent Tool). It passes the model through unchanged and records the agent's turns, model calls, tool calls and sub-agents.",
        name: "notice",
        type: "notice",
        default: "",
      },
      {
        displayName: "Delivery",
        name: "mode",
        type: "options",
        default: "env",
        options: [
          { name: "From Environment (AGENT_TRACE_MODE)", value: "env", description: "Realtime when AGENT_TRACE_MODE=stream, else end of turn" },
          { name: "Realtime", value: "stream", description: "Ship the turn after every model call and tool result" },
          { name: "End of Turn", value: "stop", description: "Ship the turn once, when the agent finishes" },
        ],
      },
      {
        displayName: "Session ID",
        name: "sessionId",
        type: "string",
        default: "={{ $json.sessionId || $execution.id }}",
        description: "Groups turns into one session. Default: the Chat Trigger's sessionId, else the execution ID.",
      },
    ],
  };

  async supplyData(this: ISupplyDataFunctions, itemIndex: number): Promise<SupplyData> {
    const model: unknown = await this.getInputConnectionData("ai_languageModel", itemIndex);
    try {
      const logger = this.logger;
      setLogSink((line) => logger.warn(`Agent Trace: ${line}`));
      const executionId = this.getExecutionId();
      const settings = resolveSettings(resolveMode(this.getNodeParameter("mode", itemIndex, "env")), await credentialOf(this));
      if (!settings.ok) {
        logger.warn(`Agent Trace: tracing disabled for this run: ${settings.reason}`);
        return { response: model };
      }
      const workflow = this.getWorkflow();
      const cancelSignal = this.getExecutionCancelSignal();
      const traced = traceModel({
        model,
        agentNode: agentNodeOf(this),
        execution: {
          executionId,
          sessionId: sessionOf(this, itemIndex, executionId),
          settings: settings.settings,
          ...(workflow.id ? { workflowId: workflow.id } : {}),
          ...(workflow.name ? { workflowName: workflow.name } : {}),
          ...(cancelSignal ? { cancelSignal } : {}),
        },
      });
      return traced.close ? { response: traced.model, closeFunction: traced.close } : { response: traced.model };
    } catch (err) {
      this.logger.warn(`Agent Trace: tracing disabled for this run: ${err instanceof Error ? err.message : String(err)}`);
      return { response: model };
    }
  }
}

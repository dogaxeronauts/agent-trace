import type { ICredentialTestRequest, ICredentialType, INodeProperties } from "n8n-workflow";

/**
 * Where the Agent Trace node ships turns: the test UI (`agent-trace ui`) or a
 * RotaEngine API (e.g. https://musterirotaengine.sirket.com/agenttrace), with
 * a public/secret key pair. The legacy collector endpoint + bearer token still
 * works. Every field is optional at runtime; empty fields fall back to
 * AGENT_TRACE_URL / AGENT_TRACE_PUBLIC_KEY / AGENT_TRACE_SECRET_KEY,
 * AGENT_TRACE_ENDPOINT / AGENT_TRACE_TOKEN and AGENT_TRACE_ORG_ID /
 * AGENT_TRACE_ORG / AGENT_TRACE_ACCOUNT_ID / AGENT_TRACE_ACCOUNT.
 */
export class AgentTraceApi implements ICredentialType {
  name = "agentTraceApi";

  displayName = "Agent Trace API";

  documentationUrl = "https://www.npmjs.com/package/n8n-nodes-agent-trace";

  icon = "file:agentTrace.svg" as const;

  properties: INodeProperties[] = [
    {
      displayName: "Trace URL",
      name: "url",
      type: "string",
      default: "",
      placeholder: "https://musterirotaengine.sirket.com/agenttrace",
      description: "Test UI or RotaEngine API base URL; its path is kept. Empty: AGENT_TRACE_URL.",
    },
    {
      displayName: "Public Key",
      name: "publicKey",
      type: "string",
      default: "",
      placeholder: "pk-at-…",
      description: "Empty: AGENT_TRACE_PUBLIC_KEY",
    },
    {
      displayName: "Secret Key",
      name: "secretKey",
      type: "string",
      typeOptions: { password: true },
      default: "",
      description: "Virtual key paired with the public key. Empty: AGENT_TRACE_SECRET_KEY.",
    },
    {
      displayName: "Collector Endpoint (Legacy)",
      name: "endpoint",
      type: "string",
      default: "",
      placeholder: "http://host.docker.internal:4319",
      description: "Used only when no Trace URL is set. Empty: AGENT_TRACE_ENDPOINT.",
    },
    {
      displayName: "Collector Token (Legacy)",
      name: "token",
      type: "string",
      typeOptions: { password: true },
      default: "",
      description: "Bearer token for the legacy collector endpoint. Empty: AGENT_TRACE_TOKEN.",
    },
    {
      displayName: "Organization ID",
      name: "orgId",
      type: "string",
      default: "",
      description: "Recorded as the trace's organization ID (a key pair's own organization wins). Empty: AGENT_TRACE_ORG_ID.",
    },
    {
      displayName: "Organization Name",
      name: "orgName",
      type: "string",
      default: "",
      description: "Empty: AGENT_TRACE_ORG",
    },
    {
      displayName: "Account ID",
      name: "accountId",
      type: "string",
      default: "",
      description: "Empty: AGENT_TRACE_ACCOUNT_ID",
    },
    {
      displayName: "Account Name",
      name: "accountName",
      type: "string",
      default: "",
      description: "Empty: AGENT_TRACE_ACCOUNT",
    },
  ];

  /**
   * Posts an empty batch to `<url>/v1/turns`: 2xx/400 proves URL + key,
   * 401 means a wrong key. Basic auth with a key pair, else the legacy bearer.
   */
  test: ICredentialTestRequest = {
    request: {
      baseURL: "={{ $credentials.url || $credentials.endpoint }}",
      url: "/v1/turns",
      method: "POST",
      headers: {
        Authorization:
          '={{ $credentials.url ? "Basic " + ($credentials.publicKey + ":" + $credentials.secretKey).base64Encode() : "Bearer " + $credentials.token }}',
        "Content-Type": "application/json",
      },
      body: [],
    },
  };
}

// Offline MCP server (stdio) with two support-desk tools.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const ORDERS = {
  "ORD-1001": { status: "shipped", carrier: "Yurtiçi", eta: "2026-11-29" },
  "ORD-1002": { status: "preparing", carrier: null, eta: "2026-12-02" },
  "ORD-1003": { status: "delivered", carrier: "Aras", eta: "2026-11-20" },
};

let nextTicket = 5001;

const server = new McpServer({ name: "support", version: "1.0.0" });

server.registerTool(
  "lookup_order",
  {
    description: "Look up an order by id (e.g. ORD-1001) and return its shipping status.",
    inputSchema: { orderId: z.string().min(1).describe("Order id, e.g. ORD-1001") },
  },
  async ({ orderId }) => {
    const order = ORDERS[orderId.trim().toUpperCase()];
    const text = order
      ? JSON.stringify({ orderId, ...order })
      : JSON.stringify({ orderId, error: "order not found", known: Object.keys(ORDERS) });
    return { content: [{ type: "text", text }] };
  },
);

server.registerTool(
  "create_ticket",
  {
    description: "Open a support ticket with a priority and a one-line summary.",
    inputSchema: {
      priority: z.enum(["low", "normal", "high"]).describe("Ticket priority"),
      summary: z.string().min(1).max(200).describe("One-line summary of the issue"),
    },
  },
  async ({ priority, summary }) => {
    const ticket = { id: `TCK-${nextTicket++}`, priority, summary, status: "open" };
    return { content: [{ type: "text", text: JSON.stringify(ticket) }] };
  },
);

await server.connect(new StdioServerTransport());

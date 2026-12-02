---
name: ticket-triage
description: How to triage a customer support request about an order.
---

1. Find the order id in the request (format `ORD-####`) and call `mcp__support__lookup_order`.
2. Decide the priority:
   - `high`: the order is lost, the customer was charged twice, or delivery is more than 3 days late.
   - `normal`: the order is still being prepared or the customer wants a status update.
   - `low`: general questions.
3. Call `mcp__support__create_ticket` with that priority and a one-line summary.
4. Reply to the customer in Turkish: order status, ticket id, and the next step.

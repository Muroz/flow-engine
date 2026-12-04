import { MockJudge, MockModelClient, type FlowDeps } from "@flows/core";

/** Offline stand-ins for the delivery flow's model and judge calls. */
export function registerDeliveryMocks(deps: FlowDeps): void {
  if (deps.model instanceof MockModelClient) {
    deps.model.register((req) =>
      req.tag === "delivery.plan"
        ? JSON.stringify({
            summary: "Add a search handler backed by a new repository function, with validation and pagination.",
            steps: [
              "Add searchOrders(filters, page) to src/db/repository.ts using a parameterised query",
              "Add src/routes/search.ts that validates status/date inputs (400 on invalid dates)",
              "Cap page size at 50",
              "Add tests for filters, pagination and invalid dates",
            ],
          })
        : req.tag === "doctor.standards"
          ? JSON.stringify({ conventions: [{ name: "Routes validate input first", rule: "Every route validates its input before it touches the repository.", evidence: ["src/routes/orders.ts:8", "src/routes/users.ts:11"] }] })
        : req.tag === "doctor.adr"
          ? JSON.stringify({ title: "Use Postgres", date: "2024-01-02", status: "Accepted", relations: "None.", context: "We need a database.", clauses: ["Orders live in Postgres."], consequences: "None recorded." })
        : req.tag === "delivery.shape"
          ? JSON.stringify({
              feasibility: "possible",
              findings: ["src/routes/orders.ts:12 lists orders with no filters"],
              questions: [],
              task: {
                title: "Search orders by status and date",
                description: "Adds a search route over orders, filtered by status and date range, in pages of 50.",
                acceptanceCriteria: ["GET /orders/search filters by status and date range", "An invalid date returns 400"],
                outOfScope: ["Full-text search"],
                risk: "medium",
                files: ["src/routes/search.ts"],
              },
            })
        : req.tag === "delivery.walkthrough"
          ? [
              "## In short",
              "Customers can now search their orders by status and date. Results come back in pages of up to 50.",
              "",
              "## How it works",
              "```mermaid",
              "flowchart LR",
              "  A[Search page] -->|filters| B[Search route]",
              "  B -->|checked filters| C[Repository]",
              "  C -->|matching orders| B",
              "```",
              "",
              "## What changed",
              "| File | What it does | Change |",
              "|---|---|---|",
              "| `src/routes/search.ts` | Answers search requests | New |",
              "",
              "## How to try it",
              "1. Run `npm test`.",
              "",
              "## Worth knowing",
              "Nothing to flag.",
            ].join("\n")
          : undefined,
    );
  }
  if (deps.judge instanceof MockJudge) {
    // Fake judge: agrees with the risk the planning flow assigned.
    deps.judge.rule((key, _q, state: any) => {
      if (key !== "risk" || !state?.task) return undefined;
      const levels = ["low", "medium", "high"];
      const index = Math.max(0, levels.indexOf(state.task.risk));
      return { level: levels[index], index, confidence: 0.75 };
    });
  }
}

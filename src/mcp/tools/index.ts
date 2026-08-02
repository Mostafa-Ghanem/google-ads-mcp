import { accountTools } from "./accounts";
import { campaignTools } from "./campaigns";
import { adGroupTools } from "./ad-groups";
import { adTools } from "./ads";
import { keywordTools } from "./keywords";
import { reportTools } from "./reports";
import { advancedTools } from "./advanced";
import { assetTools } from "./assets";
import { audienceTools } from "./audiences";
import { billingTools } from "./billing";
import { extensionTools } from "./extensions";
import { pmaxTools } from "./pmax";
import { riskFor } from "../permissions";
import type { ToolDefinition } from "./shared";

/**
 * Full tool registry.
 *
 * Every tool goes through the same account resolver, permission middleware,
 * confirmation policy, error envelope and audit logging.
 */
export const TOOLS: ToolDefinition[] = [
  ...accountTools,
  ...campaignTools,
  ...adGroupTools,
  ...adTools,
  ...keywordTools,
  ...reportTools,
  ...assetTools,
  ...audienceTools,
  ...billingTools,
  ...extensionTools,
  ...pmaxTools,
  ...advancedTools,
];

const BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

export function getTool(name: string): ToolDefinition | undefined {
  return BY_NAME.get(name);
}

/**
 * Every registered tool must carry the risk level declared in the canonical
 * map; a mismatch is a bug, not a runtime condition.
 */
export function assertRiskConsistency(): void {
  for (const tool of TOOLS) {
    if (riskFor(tool.name) !== tool.risk) {
      throw new Error(`Risk mismatch for ${tool.name}: registry says ${riskFor(tool.name)}, tool says ${tool.risk}`);
    }
  }
}

/** MCP `tools/list` payload. */
export function toolListPayload() {
  return TOOLS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: {
      readOnlyHint: tool.risk === "LOW",
      destructiveHint: tool.risk === "HIGH",
      idempotentHint: tool.risk === "LOW",
      openWorldHint: true,
    },
  }));
}

export type { ToolDefinition } from "./shared";

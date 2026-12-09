import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { mcpApprovalArgumentsDigest } from "../mcp/writeApproval";
import { createToolCallStore } from "./toolCallStore";

function fakeClient() {
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "row", result: null, startedAt: null, ...data }));
  const tx = { $queryRaw: vi.fn(async () => [{ status: "streaming" }]), modelRunToolCall: { create },
    mcpToolApproval: { findFirst: vi.fn(async () => null), updateMany } };
  const client = { $transaction: async (fn: (tx: unknown) => unknown) => fn(tx) } as unknown as PrismaClient;
  return { client, create, updateMany };
}

const call = { arguments: { title: "Test" }, chatId: "chat", ordinal: 0, providerCallId: "call", roundIndex: 1, runId: "run",
  toolName: "mcp_jira_create_issue", userId: "user" };

describe("tool call store: an Allow once under standing consent (review 2026-12-09)", () => {
  it("uses up the Allow once the continuation names when no approval gates its call, in the call's transaction", async () => {
    const { client, create, updateMany } = fakeClient();
    await expect(createToolCallStore(client).begin({ ...call, approvedBy: "allow-1" })).resolves.toMatchObject({ kind: "running" });
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({ data: { consumedAt: expect.any(Date), consumedByRunId: "run" },
      where: { argumentsDigest: mcpApprovalArgumentsDigest({ title: "Test" }), chatId: "chat", consumedAt: null, decision: "allow_once",
        id: "allow-1", modelRunId: { not: "run" }, toolName: "mcp_jira_create_issue", userId: "user" } });
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ state: "running" }) });
  });

  it("consumes nothing for a call no continuation names", async () => {
    const { client, updateMany } = fakeClient();
    await createToolCallStore(client).begin(call);
    expect(updateMany).not.toHaveBeenCalled();
  });
});

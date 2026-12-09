import { describe, expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import { hashCanonicalMcpValue } from "../mcp/definitions";
import { bindCodeMcpEffect, codeMcpEffectDigest, loadCodeMcpUnknownEffects } from "./codeMcpUnknownEffects";
import type { WorkspaceCodeGatewayGrant } from "./codeMcpStore";

const key = { argumentsDigest: "a".repeat(64), definitionHash: "b".repeat(64), serverId: "server", toolName: "tool" };
const grant = { runId: "run", userId: "owner", chatId: "chat" } as WorkspaceCodeGatewayGrant;

describe("durable code MCP effect identity", () => {
  it("keeps the arguments digest under the grant lock, and reads only owned branch ancestors", async () => {
    const after = new Date("2026-10-29T12:00:00Z");
    const query = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ runIds: ["run"], scopeValid: true, unknownAfter: after }]);
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const tx = { $queryRaw: query, modelRunToolCall: { findMany: vi.fn(async () => []) }, workspaceCodeCall: { updateMany } };
    const db = { $transaction: async (fn: (tx: unknown) => unknown) => fn(tx) } as unknown as PrismaClient;
    expect(await bindCodeMcpEffect(db, { callId: "current", grant, key })).toEqual(after);
    // One call is the same tool with the same canonical arguments on the model's path and guest code's.
    expect(updateMany).toHaveBeenCalledWith({ where: { id: "current", modelRunId: "run", state: "dispatching", serverId: "server", toolName: "tool" },
      data: { argumentHash: key.argumentsDigest } });
    const sql = query.mock.calls[1][0] as Prisma.Sql;
    expect(sql.text).toContain('r."assistantMessageId" = b."id" OR r."userMessageId" = b."id" OR r."id" = b."branchSourceModelRunId"');
    expect(sql.text).toContain('prior."sequence" < current."sequence"');
    expect(sql.text).toContain('r."userId" =');
    expect(sql.text).toContain('c."userId" =');
    expect(sql.values).toContain(key.argumentsDigest); // Legacy unknown receipts also fail closed.
    expect(sql.values).toContain(codeMcpEffectDigest(key));
    expect(codeMcpEffectDigest({ ...key, definitionHash: "c".repeat(64) })).not.toBe(codeMcpEffectDigest(key));
  });
  it("refuses dispatch if the receipt was closed while the call was prepared", async () => {
    const tx = { $queryRaw: vi.fn(async () => []), modelRunToolCall: { findMany: vi.fn() },
      workspaceCodeCall: { updateMany: async () => ({ count: 0 }) } };
    const db = { $transaction: async (fn: (tx: unknown) => unknown) => fn(tx) } as unknown as PrismaClient;
    await expect(bindCodeMcpEffect(db, { callId: "closed", grant, key })).rejects.toThrow("code_mcp_receipt_closed");
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("fences a guest call repeating the model's call of the same tool and arguments whose outcome is unknown", async () => {
    const args = { summary: "x" };
    const modelKey = { ...key, argumentsDigest: hashCanonicalMcpValue(args), toolName: "mcp_jira_create_issue" };
    const lost = new Date("2026-12-09T10:00:00Z");
    const findMany = vi.fn(async () => [
      // The model's create lost its response: closed with an unknown outcome.
      { arguments: args, completedAt: lost, startedAt: new Date("2026-12-09T09:59:59Z") },
      // Other arguments are another call.
      { arguments: { summary: "y" }, completedAt: new Date("2026-12-09T11:00:00Z"), startedAt: null }
    ]);
    const query = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ runIds: ["earlier", "run"], scopeValid: true, unknownAfter: null }]);
    const tx = { $queryRaw: query, modelRunToolCall: { findMany }, workspaceCodeCall: { updateMany: vi.fn(async () => ({ count: 1 })) } };
    const db = { $transaction: async (fn: (tx: unknown) => unknown) => fn(tx) } as unknown as PrismaClient;
    expect(await bindCodeMcpEffect(db, { callId: "current", grant, key: modelKey })).toEqual(lost);
    expect(findMany).toHaveBeenCalledWith({ select: { arguments: true, completedAt: true, startedAt: true },
      where: { modelRunId: { in: ["earlier", "run"] }, toolName: "mcp_jira_create_issue", OR: [
        { startedAt: { not: null }, state: "running" },
        { result: { equals: "unknown", path: ["outcome"] }, state: "error" },
        { result: { equals: "unknown", path: ["content", "0", "value", "outcome"] }, state: "error" }
      ] } });
    // The later of the guest's own and the model's uncertain attempts fences.
    const guestLater = new Date("2026-12-09T12:00:00Z");
    query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ runIds: ["run"], scopeValid: true, unknownAfter: guestLater }]);
    expect(await bindCodeMcpEffect(db, { callId: "current", grant, key: modelKey })).toEqual(guestLater);
  });

  it("gives the model's fence the branch's guest calls whose outcome is unknown", async () => {
    const after = new Date("2026-12-09T10:00:00Z");
    const $queryRaw = vi.fn(async () => [{ after, argumentHash: "a".repeat(64), toolName: "mcp_jira_create_issue" }]);
    expect(await loadCodeMcpUnknownEffects({ $queryRaw } as unknown as PrismaClient, { chatId: "chat", runId: "run", userId: "owner" }))
      .toEqual([{ after, argumentsDigest: "a".repeat(64), toolName: "mcp_jira_create_issue" }]);
    const sql = ($queryRaw.mock.calls[0] as unknown as [Prisma.Sql])[0];
    expect(sql.text).toContain('r."assistantMessageId" = b."id" OR r."userMessageId" = b."id" OR r."id" = b."branchSourceModelRunId"');
    expect(sql.text).toContain(`call."state" IN ('unknown', 'dispatching')`);
    expect(sql.values).toEqual(expect.arrayContaining(["run", "owner", "chat"]));
  });
});

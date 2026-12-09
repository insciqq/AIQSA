import { Prisma, type PrismaClient } from "@prisma/client";
import { hashCanonicalMcpValue } from "../mcp/definitions";
import type { McpApprovalCallKey } from "../mcp/writeApproval";
import type { WorkspaceCodeGatewayGrant } from "./codeMcpStore";

/**
 * The definition-bound digest receipts kept before 2026-12-09. They still fence a guest call of the same definition;
 * a receipt now keeps the arguments digest alone (`bindCodeMcpEffect`).
 */
export function codeMcpEffectDigest(key: McpApprovalCallKey): string {
  return hashCanonicalMcpValue({ version: "mcp-effect-v1", definitionHash: key.definitionHash, argumentsDigest: key.argumentsDigest });
}

export type CodeMcpUnknownEffectInput = Readonly<{ callId: string; grant: WorkspaceCodeGatewayGrant; key: McpApprovalCallKey }>;

/** A guest code MCP call on a branch whose outcome is unknown, as the model's effect fence takes it. */
export type CodeMcpUnknownEffect = Readonly<{ after: Date; argumentsDigest: string; toolName: string }>;

/**
 * The runs whose effects count for a run of a chat's branch: the run itself and every run of the branch's
 * messages (including copied source runs and regenerations of an ancestor question), never unrelated branches
 * or other users' runs. `scope` is empty when the run, its chat or its owner does not match.
 */
function branchRunsSql(input: Readonly<{ chatId: string; runId: string; userId: string }>): Prisma.Sql {
  return Prisma.sql`
    WITH RECURSIVE scope AS (
      SELECT r."id", r."chatId", r."userMessageId" FROM "ModelRun" r JOIN "Chat" c ON c."id" = r."chatId"
      WHERE r."id" = ${input.runId} AND r."userId" = ${input.userId} AND c."id" = ${input.chatId}
        AND c."userId" = ${input.userId} AND c."permanentDeletionAt" IS NULL
    ), branch AS (
      SELECT m."id", m."chatId", m."parentMessageId", m."branchSourceModelRunId", ARRAY[m."id"]::text[] AS visited
      FROM "Message" m JOIN scope r ON m."chatId" = r."chatId" AND m."id" = r."userMessageId"
      UNION ALL
      SELECT m."id", m."chatId", m."parentMessageId", m."branchSourceModelRunId", b.visited || m."id"
      FROM "Message" m JOIN branch b ON m."chatId" = b."chatId" AND m."id" = b."parentMessageId"
      WHERE NOT m."id" = ANY(b.visited)
    ), relevant AS (
      SELECT "id" FROM scope
      UNION
      SELECT r."id" FROM "ModelRun" r JOIN branch b
        ON r."assistantMessageId" = b."id" OR r."userMessageId" = b."id" OR r."id" = b."branchSourceModelRunId"
      JOIN "Chat" c ON c."id" = r."chatId"
      WHERE r."userId" = ${input.userId} AND c."userId" = ${input.userId} AND c."permanentDeletionAt" IS NULL
    )`;
}

/**
 * The model's own calls of a tool on the given runs whose outcome is unknown, as `unknownEffects.ts` reads them
 * from the transcript: still running once sent, closed by the run's ending (`runEndedToolCallResult`) or failed
 * after it may have been sent (`toolBatch.ts`). Only those with the same canonical arguments count; the latest
 * attempt's time is the fence. Like a guest receipt's, it is never settled by a later call (fails closed).
 */
async function modelUnknownAfter(tx: Pick<Prisma.TransactionClient, "modelRunToolCall">, runIds: readonly string[],
  key: Pick<McpApprovalCallKey, "argumentsDigest" | "toolName">): Promise<Date | null> {
  if (runIds.length === 0) return null;
  const rows = await tx.modelRunToolCall.findMany({
    select: { arguments: true, completedAt: true, startedAt: true },
    where: { modelRunId: { in: [...runIds] }, toolName: key.toolName, OR: [
      { startedAt: { not: null }, state: "running" },
      { result: { equals: "unknown", path: ["outcome"] }, state: "error" },
      { result: { equals: "unknown", path: ["content", "0", "value", "outcome"] }, state: "error" }
    ] }
  });
  let latest: number | null = null;
  for (const row of rows) {
    if (hashCanonicalMcpValue(row.arguments ?? {}) !== key.argumentsDigest) continue;
    const at = Math.max(row.startedAt?.getTime() ?? 0, row.completedAt?.getTime() ?? 0);
    latest = Math.max(latest ?? 0, at);
  }
  return latest === null ? null : new Date(latest);
}

/**
 * Serialized with other code claims. An earlier identical call still in flight is uncertain too;
 * it must not race a second dispatch. Branch ancestors (`branchRunsSql`) carry unknown effects into the next turn,
 * the model's own calls of the same tool and arguments as well as guest code's (review 2026-12-09: under Always
 * allow a guest repeat of the model's lost write was sent at once). One call is the same tool with the same
 * canonical arguments on both paths, whatever its definition, as the model's fence has it (`unknownEffects.ts`).
 */
export async function bindCodeMcpEffect(db: Pick<PrismaClient, "$transaction">, input: CodeMcpUnknownEffectInput): Promise<Date | null> {
  const { grant, key } = input;
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT "modelRunId" FROM "WorkspaceCodeGrant" WHERE "modelRunId" = ${grant.runId} FOR UPDATE`;
    const receipt = await tx.workspaceCodeCall.updateMany({ where: { id: input.callId, modelRunId: grant.runId, state: "dispatching",
      serverId: key.serverId, toolName: key.toolName }, data: { argumentHash: key.argumentsDigest } });
    if (receipt.count !== 1) throw new Error("code_mcp_receipt_closed");
    const [result] = await tx.$queryRaw<Array<{ runIds: string[] | null; scopeValid: boolean; unknownAfter: Date | null }>>(Prisma.sql`
      ${branchRunsSql(grant)}
      SELECT EXISTS(SELECT 1 FROM scope) AS "scopeValid", (SELECT array_agg("id") FROM relevant) AS "runIds",
        (SELECT max(COALESCE(prior."settledAt", prior."createdAt")) FROM "WorkspaceCodeCall" prior
          JOIN relevant r ON r."id" = prior."modelRunId"
          JOIN "WorkspaceCodeCall" current ON current."id" = ${input.callId} AND current."modelRunId" = ${grant.runId}
          WHERE prior."serverId" = ${key.serverId} AND prior."toolName" = ${key.toolName}
            -- Receipts before 2026-12-09 bound the definition too: they still fence the same definition.
            AND prior."argumentHash" IN (${key.argumentsDigest}, ${codeMcpEffectDigest(key)})
            AND prior."state" IN ('unknown', 'dispatching')
            AND (prior."modelRunId" <> current."modelRunId" OR prior."sequence" < current."sequence")
        ) AS "unknownAfter"
    `);
    if (!result?.scopeValid) throw new Error("code_mcp_scope_unavailable");
    const model = await modelUnknownAfter(tx, result.runIds ?? [], key);
    const times = [result.unknownAfter, model].filter((value): value is Date => value !== null);
    return times.length === 0 ? null : new Date(Math.max(...times.map((value) => value.getTime())));
  });
}

/**
 * The guest code MCP calls of a run's branch whose outcome is unknown (or still dispatching), for the model's
 * effect fence (`lib/server/engine/execution.ts`), so a model call repeating one asks the user too. Receipts
 * before 2026-12-09 kept a definition-bound digest the model cannot match; they still fence guest calls.
 */
export async function loadCodeMcpUnknownEffects(db: Pick<PrismaClient, "$queryRaw">,
  input: Readonly<{ chatId: string; runId: string; userId: string }>): Promise<CodeMcpUnknownEffect[]> {
  const rows = await db.$queryRaw<Array<{ after: Date; argumentHash: string; toolName: string }>>(Prisma.sql`
    ${branchRunsSql(input)}
    SELECT call."toolName", call."argumentHash", COALESCE(call."settledAt", call."createdAt") AS "after"
    FROM "WorkspaceCodeCall" call JOIN relevant r ON r."id" = call."modelRunId"
    WHERE call."state" IN ('unknown', 'dispatching')
  `);
  return rows.map((row) => ({ after: row.after, argumentsDigest: row.argumentHash, toolName: row.toolName }));
}

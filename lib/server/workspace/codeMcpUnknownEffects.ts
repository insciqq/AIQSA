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
 * The model's own calls of a tool on the given runs whose outcome is still unknown, by the engine's rule
 * (`lib/server/engine/unknownEffects.ts`): a call still running once sent, closed by the run's ending
 * (`runEndedToolCallResult`) or failed after it may have been sent (`toolBatch.ts`) stays unknown until a strictly
 * later call of the same agent with the same canonical arguments completes; one agent's completion never settles
 * another's (review 2026-12-09: a repeat the user allowed and that completed must not ask again). Returns the latest
 * open attempt's time.
 */
async function modelUnknownAfter(tx: Pick<Prisma.TransactionClient, "modelRunToolCall">, runIds: readonly string[],
  key: Pick<McpApprovalCallKey, "argumentsDigest" | "toolName">): Promise<Date | null> {
  if (runIds.length === 0) return null;
  const rows = await tx.modelRunToolCall.findMany({
    select: { arguments: true, completedAt: true, startedAt: true, state: true, subagentThreadId: true },
    where: { modelRunId: { in: [...runIds] }, toolName: key.toolName, OR: [
      { startedAt: { not: null }, state: "running" },
      { result: { equals: "unknown", path: ["outcome"] }, state: "error" },
      { result: { equals: "unknown", path: ["content", "0", "value", "outcome"] }, state: "error" },
      { state: "complete" }
    ] }
  });
  // Per agent (the main agent's rows carry no thread): its latest unknown attempt and its latest completion.
  const agents = new Map<string, { completed: number; unknown: number | null }>();
  for (const row of rows) {
    if (hashCanonicalMcpValue(row.arguments ?? {}) !== key.argumentsDigest) continue;
    const agent = agents.get(row.subagentThreadId ?? "") ?? { completed: 0, unknown: null };
    const at = Math.max(row.startedAt?.getTime() ?? 0, row.completedAt?.getTime() ?? 0);
    if (row.state === "complete") agent.completed = Math.max(agent.completed, row.completedAt?.getTime() ?? at);
    else agent.unknown = Math.max(agent.unknown ?? 0, at);
    agents.set(row.subagentThreadId ?? "", agent);
  }
  // A completion settles only when strictly newer; on a tie the uncertainty stays (fails closed).
  const open = [...agents.values()].flatMap((agent) => agent.unknown !== null && agent.completed <= agent.unknown ? [agent.unknown] : []);
  return open.length === 0 ? null : new Date(Math.max(...open));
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
 * When a model MCP call of an interactive run is about to be sent: the latest guest code call of the run's branch
 * of the same server, tool and arguments whose outcome is unknown or still dispatching, matched as the gateway's
 * own check matches (both digest forms), or null. The model's call then asks like a repeat of its own unknown
 * effect, whatever the consent (review 2026-12-09, `resolveApproval` in `lib/server/engine/toolBatch.ts`).
 */
export async function codeMcpUnknownAfter(db: Pick<PrismaClient, "$queryRaw">, input: Readonly<{ chatId: string; key: McpApprovalCallKey;
  runId: string; userId: string }>): Promise<Date | null> {
  const { key } = input;
  const [result] = await db.$queryRaw<Array<{ unknownAfter: Date | null }>>(Prisma.sql`
    ${branchRunsSql(input)}
    SELECT max(COALESCE(call."settledAt", call."createdAt")) AS "unknownAfter"
    FROM "WorkspaceCodeCall" call JOIN relevant r ON r."id" = call."modelRunId"
    WHERE call."serverId" = ${key.serverId} AND call."toolName" = ${key.toolName}
      AND call."argumentHash" IN (${key.argumentsDigest}, ${codeMcpEffectDigest(key)})
      AND call."state" IN ('unknown', 'dispatching')
  `);
  return result?.unknownAfter ?? null;
}

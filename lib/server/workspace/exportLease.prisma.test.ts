// @vitest-environment node

import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { textMessageContent } from "@/lib/domain/content";
import { WORKSPACE_MCP_TOOL_ALLOWLIST, workspaceMessageManifestPath, workspaceRunOutputDirectory } from "@/lib/domain/workspace";
import { hashCanonicalMcpValue } from "@/lib/server/mcp/definitions";
import { databaseFailureCode, databaseFailureKind } from "@/lib/server/observability/databaseFailure";
import { prisma } from "@/lib/server/prisma";
import type { NormalizedRunWorkspace } from "@/lib/server/providers/types";
import { getWorkspaceConfig } from "./config";
import {
  createPrismaWorkspaceCoordinatorRepository, createWorkspaceCoordinator, WORKSPACE_EXPORT_MAX_ATTEMPTS, type WorkspaceExportLease
} from "./coordinator";
import { parseOutputCapture, type WorkspaceOutputIdentity } from "./outputManifest";
import { createPrismaWorkspaceExecutionRegistry, workspaceSyncCleanupId } from "./executionRegistry";
import { WorkspaceRuntimeError } from "./runtime";
import { namespacedWorkspaceToolName } from "./toolCatalog";
import { createWorkspaceLifecycleService } from "./lifecycle";
import { DeterministicWorkspaceRuntime } from "./deterministicRuntime";
import { fenceDeterministicWorkspaceRuntime } from "./fencedRuntime";
import { createMemoryStorageAdapter } from "@/tests/support/storage";
import { createWorkspaceAvailabilityService } from "./availability";
import { createPrismaRetentionRepository } from "@/lib/server/retention/prune";
import { createPrismaChatRepository } from "@/lib/server/chats/prismaRepository";
import { reconcileWorkspaceAfterRestore, runWorkspaceMaintenance } from "./cleanup";
import { failurePayload } from "@/lib/server/engine/execution";
import { createNativeOrphanFinder, reconcileNativeRuns } from "@/lib/server/engine/recovery";
import { createNativeRunStore } from "@/lib/server/engine/runStore";
import { createPrismaRunRepository } from "@/lib/server/runs/prismaRepository";

const config = getWorkspaceConfig({
  AIQSA_TEST_MODE: "1",
  AIQSA_WORKSPACE_DETERMINISTIC_RUNTIME: "1",
  NODE_ENV: "test"
});

const TEST_USER_PREFIX = "workspace-export-lease-test-";

async function cleanupFixtures(): Promise<void> {
  const users = await prisma.user.findMany({
    select: { id: true },
    where: { id: { startsWith: TEST_USER_PREFIX } }
  });
  const userIds = users.map(({ id }) => id);
  if (userIds.length === 0) return;
  const chats = await prisma.chat.findMany({
    select: { id: true },
    where: { userId: { in: userIds } }
  });
  const chatIds = chats.map(({ id }) => id);
  // Produced outputs restrict run deletion; the output rows cascade from the attachments.
  await prisma.attachment.deleteMany({
    where: { origin: "WORKSPACE_OUTPUT", producerModelRun: { userId: { in: userIds } } }
  });
  await prisma.attachmentDeletionJob.deleteMany({ where: { OR: userIds.map((id) => ({ storageKey: { startsWith: `${id}/workspace-outputs/` } })) } });
  await prisma.modelRun.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.chat.updateMany({
    data: { activeLeafMessageId: null },
    where: { id: { in: chatIds } }
  });
  await prisma.message.deleteMany({ where: { chatId: { in: chatIds } } });
  await prisma.workspaceSession.deleteMany({ where: { chatId: { in: chatIds } } });
  await prisma.chat.deleteMany({ where: { id: { in: chatIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

type Fixture = Readonly<{
  chatId: string;
  generation: number;
  runId: string;
  runtimeSandboxId: string | null;
  sessionId: string;
  toolCallId: string;
  userId: string;
}>;

// A binding is only loadable with the full allowlisted catalog and its hash.
const FIXTURE_TOOL_DEFINITIONS = WORKSPACE_MCP_TOOL_ALLOWLIST.map((originalName) => ({
  description: `Fixture ${originalName}`,
  inputSchema: { type: "object" },
  namespacedName: namespacedWorkspaceToolName(originalName),
  originalName
}));

async function createFixture(input: Readonly<{
  exportState?: "EXPORTING" | "FAILED" | "PENDING";
  lastExportErrorCode?: string;
}> = {}): Promise<Fixture> {
  const userId = `${TEST_USER_PREFIX}${randomUUID()}`;
  const user = await prisma.user.create({
    data: { displayName: "Workspace Export Lease Test", id: userId, status: "active" }
  });
  const chat = await prisma.chat.create({
    data: {
      title: "Export lease",
      userId: user.id,
      workspaceEnabled: true
    }
  });
  const userMessage = await prisma.message.create({
    data: {
      chatId: chat.id,
      content: textMessageContent("Export something"),
      modelId: "fake-qsa",
      provider: "fake",
      role: "user",
      status: "complete"
    }
  });
  const assistantMessage = await prisma.message.create({
    data: {
      chatId: chat.id,
      content: textMessageContent("Done"),
      modelId: "fake-qsa",
      parentMessageId: userMessage.id,
      provider: "fake",
      role: "assistant",
      status: "complete"
    }
  });
  const run = await prisma.modelRun.create({
    data: {
      assistantMessageId: assistantMessage.id,
      chatId: chat.id,
      modelId: "fake-qsa",
      normalizedRequest: {},
      provider: "fake",
      status: "complete",
      userId,
      userMessageId: userMessage.id
    }
  });
  const session = await prisma.workspaceSession.create({
    data: {
      chatId: chat.id,
      expiresAt: new Date(Date.now() + config.retentionSeconds * 1_000),
      imageRef: config.imageRef,
      internetEnabled: true,
      policyRevision: 1,
      runtimeSandboxId: `runtime-${randomUUID()}`,
      sandboxName: `aiqsa-ws-${randomUUID()}`,
      state: "RUNNING"
    }
  });
  await prisma.workspaceRunBinding.create({
    data: {
      exportState: input.exportState ?? "PENDING",
      imageRef: config.imageRef,
      internetEnabled: true,
      lastExportErrorCode: input.lastExportErrorCode ?? null,
      mcpVersion: "0.6.16",
      modelRunId: run.id,
      outputDirectory: workspaceRunOutputDirectory(run.id),
      policyRevision: 1,
      runtimeVersion: "0.6.16",
      toolCatalogHash: hashCanonicalMcpValue(FIXTURE_TOOL_DEFINITIONS),
      toolDefinitions: FIXTURE_TOOL_DEFINITIONS,
      workspaceSessionId: session.id
    }
  });
  const toolCall = await prisma.modelRunToolCall.create({
    data: {
      arguments: {},
      modelRunId: run.id,
      ordinal: 0,
      providerCallId: `call_${randomUUID()}`,
      roundIndex: 1,
      state: "complete",
      toolName: "mcp_workspace_sandbox_exec_start_fixture",
      workspaceRunBindingId: run.id
    }
  });
  return { chatId: chat.id, generation: session.version, runId: run.id,
    runtimeSandboxId: session.runtimeSandboxId, sessionId: session.id, toolCallId: toolCall.id, userId };
}

async function bindingState(runId: string) {
  return prisma.workspaceRunBinding.findUniqueOrThrow({
    select: {
      exportAttemptCount: true,
      exportCompletedAt: true,
      exportLeaseExpiresAt: true,
      exportLeaseToken: true,
      exportState: true,
      lastExportErrorCode: true
    },
    where: { modelRunId: runId }
  });
}

async function captureOutputs(lease: WorkspaceExportLease, outputs: readonly WorkspaceOutputIdentity[] = []) {
  const repository = createPrismaWorkspaceCoordinatorRepository(prisma);
  const capture = await repository.reserveOutputCapture(lease);
  if (!capture) throw new Error("fixture_capture_failed");
  expect(await repository.sealOutputCapture({ ...lease, capture: { id: capture.id, outputs } })).toBe(true);
  return capture;
}

describe("Prisma Workspace export lease", () => {
  const repository = createPrismaWorkspaceCoordinatorRepository(prisma);

  beforeAll(cleanupFixtures);

  afterAll(async () => {
    await cleanupFixtures();
    await prisma.$disconnect();
  });

  it.each(["STOPPED", "READY"] as const)("recovers an untouched run without changing its %s guest or activity window", async state => {
    const f = await createFixture();
    await prisma.modelRunToolCall.delete({ where: { id: f.toolCallId } });
    await prisma.workspaceRunBinding.update({ where: { modelRunId: f.runId }, data: { guestUsedAt: null } });
    const before = await prisma.workspaceSession.update({ where: { id: f.sessionId },
      data: { state, stoppedAt: state === "STOPPED" ? new Date() : null, operationOwner: null } });
    const runtime = fenceDeterministicWorkspaceRuntime(new DeterministicWorkspaceRuntime(config));
    const ensure = vi.spyOn(runtime, "ensureSession");
    const retire = vi.spyOn(runtime, "retireSessionOperation");
    const collect = vi.spyOn(runtime, "collectOutputs");
    const stage = vi.spyOn(runtime, "stageAttachments");
    const onActivity = vi.fn();
    const restarted = createWorkspaceCoordinator({ config, repository: createPrismaWorkspaceCoordinatorRepository(prisma),
      registry: createPrismaWorkspaceExecutionRegistry(prisma), runtime, storage: createMemoryStorageAdapter() });
    await expect(restarted.finalize({ recovery: true, runId: f.runId, userId: f.userId, onActivity }))
      .resolves.toEqual({ status: "complete", files: [] });
    expect(ensure).not.toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    expect(onActivity).not.toHaveBeenCalled();
    expect(await prisma.workspaceSession.findUniqueOrThrow({ where: { id: f.sessionId } })).toMatchObject({
      state, runtimeSandboxId: before.runtimeSandboxId, lastActiveAt: before.lastActiveAt,
      expiresAt: before.expiresAt, stoppedAt: before.stoppedAt, operationOwner: null
    });
    expect(await bindingState(f.runId)).toMatchObject({ exportState: "COMPLETE" });
    expect(await createPrismaWorkspaceCoordinatorRepository(prisma).outputHandoffReady({ runId: f.runId, sessionId: f.sessionId })).toBe(true);
  });

  it("persists guest use before dispatch and refuses stale or unused retirement", async () => {
    const f = await createFixture();
    await prisma.modelRunToolCall.delete({ where: { id: f.toolCallId } });
    await prisma.workspaceRunBinding.update({ where: { modelRunId: f.runId }, data: { guestUsedAt: null } });
    await prisma.workspaceSession.update({ where: { id: f.sessionId }, data: { operationOwner: `run:${f.runId}` } });
    const binding = (await repository.binding({ runId: f.runId, userId: f.userId }))!;
    expect(binding.guestUsed).toBe(false);
    expect(await repository.markGuestUsed({ ...binding, operationGeneration: binding.operationGeneration - 1 })).toBe(false);
    expect(await repository.markGuestUsed(binding)).toBe(true);
    const restarted = createPrismaWorkspaceCoordinatorRepository(prisma);
    expect((await restarted.binding({ runId: f.runId, userId: f.userId }))!.guestUsed).toBe(true);
    expect(await restarted.retireUnusedRun(binding)).toBe(false);
    expect((await prisma.workspaceSession.findUniqueOrThrow({ where: { id: f.sessionId } })).operationOwner).toBe(binding.operationOwner);
  });

  it("retires an untouched export after a crash between empty capture publication and retirement", async () => {
    const f = await createFixture();
    await prisma.modelRunToolCall.delete({ where: { id: f.toolCallId } });
    await prisma.workspaceRunBinding.update({ where: { modelRunId: f.runId }, data: { guestUsedAt: null } });
    await prisma.workspaceSession.update({ where: { id: f.sessionId }, data: { state: "STOPPED", operationOwner: `run:${f.runId}` } });
    const claim = await repository.claimExport({ ...f, leaseMs: 60_000,
      operation: { generation: f.generation, owner: `run:${f.runId}` } });
    if (claim.status !== "claimed") throw new Error("fixture_export_claim_failed");
    const lease = { ...f, operation: claim.operation, token: claim.token };
    await captureOutputs(lease);
    expect(await repository.markExportComplete(lease)).toBe(true);
    expect(await repository.outputHandoffReady({ runId: f.runId, sessionId: f.sessionId })).toBe(false);
    const runtime = fenceDeterministicWorkspaceRuntime(new DeterministicWorkspaceRuntime(config));
    const retire = vi.spyOn(runtime, "retireSessionOperation");
    const restarted = createWorkspaceCoordinator({ config, repository: createPrismaWorkspaceCoordinatorRepository(prisma),
      registry: createPrismaWorkspaceExecutionRegistry(prisma), runtime, storage: createMemoryStorageAdapter() });
    await expect(restarted.finalize({ recovery: true, runId: f.runId, userId: f.userId }))
      .resolves.toEqual({ status: "complete", files: [] });
    expect(retire).not.toHaveBeenCalled();
    expect(await repository.outputHandoffReady({ runId: f.runId, sessionId: f.sessionId })).toBe(true);
  });

  it.each(["pending", "running", "error"] as const)("treats persisted %s tool calls as guest use without an initialization receipt", async state => {
    const f = await createFixture();
    await prisma.workspaceRunBinding.update({ where: { modelRunId: f.runId }, data: { guestUsedAt: null } });
    await prisma.modelRunToolCall.update({ where: { id: f.toolCallId }, data: { state } });
    expect((await createPrismaWorkspaceCoordinatorRepository(prisma).binding({ runId: f.runId, userId: f.userId }))!.guestUsed).toBe(true);
  });

  it("reports a failed handoff after its capture owner has retired", async () => {
    const fixture = await createFixture({ exportState: "FAILED", lastExportErrorCode: "workspace_output_export_failed" });
    await prisma.workspaceSession.update({ where: { id: fixture.sessionId },
      data: { operationOwner: null, operationExpiresAt: null, state: "STOPPED" } });
    await expect(repository.claimExport({ ...fixture, handoff: true, leaseMs: 60_000,
      operation: { generation: fixture.generation, owner: `run:${fixture.runId}` } }))
      .rejects.toMatchObject({ code: "workspace_output_export_failed" });
    expect((await bindingState(fixture.runId)).exportState).toBe("FAILED");
  });

  it("keeps a handoff discoverable across answer completion and a fresh repository without spending an export attempt", async () => {
    const fixture = await createFixture();
    const operation = { generation: fixture.generation, owner: `run:${fixture.runId}` };
    await prisma.modelRun.update({ data: { status: "streaming" }, where: { id: fixture.runId } });
    await prisma.workspaceSession.update({ data: { operationOwner: operation.owner }, where: { id: fixture.sessionId } });
    const claim = await repository.claimExport({ ...fixture, operation, handoff: true, leaseMs: 60_000 });
    if (claim.status !== "claimed") throw new Error("fixture_handoff_claim_failed");
    const lease = { ...fixture, operation: claim.operation, token: claim.token };
    expect(await repository.markExportPending(lease)).toBe(false);
    const output = { byteSize: 6, checksum: createHash("sha256").update("report").digest("hex"), mimeType: "text/plain", relativePath: "report.txt" };
    const capture = await captureOutputs(lease, [output]);
    expect(await repository.markExportPending(lease)).toBe(true);
    expect(await repository.outputHandoffReady(fixture)).toBe(false);
    expect(await repository.renewExportLease({ ...lease, leaseMs: 60_000 })).toBe(false);
    expect(await repository.markExportFailed({ ...lease, code: "workspace_output_export_failed" })).toBe(false);
    expect(await repository.settleSession({ ...fixture, operation: claim.operation, outcome: "stopped" })).toBe(true);
    const fresh = createPrismaWorkspaceCoordinatorRepository(prisma);
    expect(await fresh.outputHandoffReady(fixture)).toBe(true);
    expect(await bindingState(fixture.runId)).toMatchObject({ exportState: "PENDING", exportAttemptCount: 0, exportLeaseToken: null });
    expect(await fresh.exportRecoveryCandidates({ limit: 100, staleBefore: new Date() })).not.toContainEqual(expect.objectContaining({ runId: fixture.runId }));
    // Crash after handoff, before completion: the answer still owns its ordinary
    // active-run fence. Once the terminal winner commits, no scheduling record
    // from the vanished process is needed for discovery.
    await prisma.modelRun.update({ data: { status: "complete" }, where: { id: fixture.runId } });
    expect(await fresh.exportRecoveryCandidates({ limit: 100, staleBefore: new Date() })).toContainEqual(expect.objectContaining({ runId: fixture.runId }));
    const exportClaim = await fresh.claimExportForRecovery({ ...fixture, generation: claim.operation.generation, leaseMs: 60_000 });
    if (exportClaim.status !== "claimed") throw new Error("fixture_export_claim_failed");
    const exportLease = { ...fixture, operation: exportClaim.operation, token: exportClaim.token };
    expect(await fresh.reserveOutputCapture(exportLease)).toEqual({ id: capture.id, outputs: [output], create: false });
    const binding = (await fresh.binding(fixture))!;
    const storageKey = `${fixture.userId}/workspace-outputs/${fixture.runId}/${exportClaim.token}/report`;
    expect(await fresh.prepareOutput({ ...exportLease, storageKey })).toBe(true);
    const file = await fresh.settleOutput({ binding, output, storageKey, token: exportClaim.token });
    expect(await fresh.markExportComplete(exportLease)).toBe(true);
    expect(await fresh.generatedFiles(fixture)).toEqual([file]);
    expect((await prisma.modelRun.findUniqueOrThrow({ where: { id: fixture.runId } })).status).toBe("complete");
  });

  it("resumes only the same expired foreground handoff after a crash before retirement", async () => {
    const fixture = await createFixture();
    const operation = { generation: fixture.generation, owner: `run:${fixture.runId}` };
    await prisma.modelRun.update({ data: { status: "streaming" }, where: { id: fixture.runId } });
    await prisma.workspaceSession.update({ data: { operationOwner: operation.owner }, where: { id: fixture.sessionId } });
    const first = await repository.claimExport({ ...fixture, operation, handoff: true, leaseMs: 60_000 });
    if (first.status !== "claimed") throw new Error("fixture_handoff_claim_failed");
    const firstLease = { ...fixture, operation: first.operation, token: first.token };
    const capture = await captureOutputs(firstLease);
    const request = { ...fixture, handoff: true, operation: first.operation, leaseMs: 60_000 };
    expect(await repository.claimExport(request)).toEqual({ status: "busy" });
    const expired = new Date(Date.now() - 1);
    await prisma.workspaceRunBinding.update({ data: { exportLeaseExpiresAt: expired }, where: { modelRunId: fixture.runId } });
    expect(await repository.claimExport(request)).toEqual({ status: "busy" });
    await prisma.workspaceSession.update({ data: { operationExpiresAt: expired }, where: { id: fixture.sessionId } });
    expect(await repository.claimExport({ ...request, operation: { ...first.operation, owner: `export:another:token` } })).toEqual({ status: "busy" });
    const fresh = createPrismaWorkspaceCoordinatorRepository(prisma);
    const claims = await Promise.all([fresh.claimExport(request), fresh.claimExport(request)]);
    expect(claims.filter((claim) => claim.status === "busy")).toHaveLength(1);
    const winner = claims.find((claim) => claim.status === "claimed");
    if (winner?.status !== "claimed") throw new Error("fixture_resume_claim_failed");
    const lease = { ...fixture, operation: winner.operation, token: winner.token };
    expect(await fresh.reserveOutputCapture(lease)).toEqual({ id: capture.id, outputs: [], create: false });
    expect(await fresh.markExportPending(firstLease)).toBe(false);
    expect(await fresh.markExportPending(lease)).toBe(true);
    expect(await fresh.settleSession({ ...fixture, operation: first.operation, outcome: "stopped" })).toBe(false);
    expect(await fresh.settleSession({ ...fixture, operation: winner.operation, outcome: "stopped" })).toBe(true);
    expect(await fresh.outputHandoffReady(fixture)).toBe(true);
  });

  it("keeps one closed output obligation across competing reservations, partial publication and takeover", async () => {
    const fixture = await createFixture();
    const claim = await repository.claimExportForRecovery({ ...fixture, leaseMs: 60_000 });
    if (claim.status !== "claimed") throw new Error("fixture_export_claim_failed");
    const lease = { ...fixture, operation: claim.operation, token: claim.token };
    expect(await repository.markExportComplete(lease)).toBe(false);
    const reservations = await Promise.all([1, 2, 3].map(() => repository.reserveOutputCapture(lease)));
    expect(reservations.filter((capture) => capture?.create)).toHaveLength(1);
    expect(new Set(reservations.map((capture) => capture?.id)).size).toBe(1);
    const id = reservations[0]!.id;
    const outputs = ["one", "two"].map((name) => ({ byteSize: 3, checksum: createHash("sha256").update(name).digest("hex"), mimeType: "text/plain", relativePath: `${name}.txt` }));
    expect(await repository.sealOutputCapture({ ...lease, capture: { id, outputs } })).toBe(true);
    expect(await repository.sealOutputCapture({ ...lease, capture: { id, outputs: [] } })).toBe(false);
    const binding = (await repository.binding(fixture))!;
    const firstKey = `workspace-lease-fixture/${randomUUID()}`;
    expect(await repository.prepareOutput({ ...lease, storageKey: firstKey })).toBe(true);
    const ready = await repository.settleOutput({ binding, output: outputs[0]!, storageKey: firstKey, token: claim.token });
    expect(await repository.markExportComplete(lease)).toBe(false);
    const expired = new Date(Date.now() - 1);
    await prisma.workspaceRunBinding.update({ data: { exportLeaseExpiresAt: expired }, where: { modelRunId: fixture.runId } });
    await prisma.workspaceSession.update({ data: { operationExpiresAt: expired }, where: { id: fixture.sessionId } });
    const restarted = createPrismaWorkspaceCoordinatorRepository(prisma);
    const next = await restarted.claimExportForRecovery({ ...fixture, generation: claim.operation.generation, leaseMs: 60_000 });
    if (next.status !== "claimed") throw new Error("fixture_export_claim_failed");
    const nextLease = { ...fixture, operation: next.operation, token: next.token };
    expect(await restarted.reserveOutputCapture(nextLease)).toEqual({ id, outputs, create: false });
    expect(await repository.reserveOutputCapture(lease)).toBeNull();
    expect(await repository.sealOutputCapture({ ...lease, capture: { id, outputs } })).toBe(false);
    expect(await restarted.sealOutputCapture({ ...nextLease, capture: { id, outputs: [{ ...outputs[0]!, checksum: "e".repeat(64) }, outputs[1]!] } })).toBe(false);
    expect(await restarted.generatedFiles(fixture)).toEqual([ready]);
    const nextBinding = (await restarted.binding(fixture))!;
    await expect(restarted.settleOutput({ binding: nextBinding, output: { ...outputs[1]!, relativePath: "extra.txt" }, storageKey: "unused", token: next.token }))
      .rejects.toMatchObject({ code: "workspace_output_export_failed" });
    const secondKey = `workspace-lease-fixture/${randomUUID()}`;
    expect(await restarted.prepareOutput({ ...nextLease, storageKey: secondKey })).toBe(true);
    await restarted.settleOutput({ binding: nextBinding, output: outputs[1]!, storageKey: secondKey, token: next.token });
    expect(await restarted.markExportComplete(nextLease)).toBe(true);
    expect((await restarted.generatedFiles(fixture)).map((file) => file.relativePath).sort()).toEqual(["one.txt", "two.txt"]);
    expect((await restarted.generatedFiles(fixture)).find((file) => file.relativePath === "one.txt")?.attachmentId).toBe(ready.attachmentId);
  });

  it("requires a captured empty set before certifying an answer with no outputs", async () => {
    const fixture = await createFixture();
    const claim = await repository.claimExportForRecovery({ ...fixture, leaseMs: 60_000 });
    if (claim.status !== "claimed") throw new Error("fixture_export_claim_failed");
    const lease = { ...fixture, operation: claim.operation, token: claim.token };
    expect(await repository.markExportComplete(lease)).toBe(false);
    const capture = await repository.reserveOutputCapture(lease);
    expect(await repository.markExportComplete(lease)).toBe(false);
    expect(await repository.sealOutputCapture({ ...lease, capture: { id: capture!.id, outputs: [] } })).toBe(true);
    expect(await repository.markExportComplete(lease)).toBe(true);
  });

  it.each(["owner", "runtime", "deleting"] as const)("rejects old export publication after the session %s changes", async (change) => {
    const fixture = await createFixture();
    const claim = await repository.claimExportForRecovery({ ...fixture, leaseMs: 60_000, runId: fixture.runId, sessionId: fixture.sessionId });
    expect(claim.status).toBe("claimed");
    if (claim.status !== "claimed") throw new Error("fixture_export_claim_failed");
    const binding = (await repository.binding(fixture))!;
    const lease = { operation: claim.operation!, runId: fixture.runId, runtimeSandboxId: binding.runtimeSandboxId,
      sessionId: fixture.sessionId, token: claim.token };
    await prisma.workspaceSession.update({ data: change === "owner"
      ? { operationOwner: "reset:replacement", version: { increment: 1 } }
      : change === "runtime" ? { runtimeSandboxId: "replacement_runtime" } : { state: "DELETING" }, where: { id: fixture.sessionId } });
    const changed = await prisma.workspaceSession.findUniqueOrThrow({ where: { id: fixture.sessionId } });
    const publication = {
      binding, token: claim.token, storageKey: `workspace-lease-fixture/${randomUUID()}`,
      output: { byteSize: 6, checksum: createHash("sha256").update("report").digest("hex"), mimeType: "text/plain", relativePath: "report.txt" }
    };
    await expect(repository.settleOutput(publication)).rejects.toMatchObject({ code: "workspace_operation_stale" });
    await expect(repository.markExportComplete(lease)).resolves.toBe(false);
    await expect(repository.markExportFailed({ ...lease, code: "workspace_output_export_failed" })).resolves.toBe(false);
    await expect(repository.renewExportLease({ ...lease, leaseMs: 60_000 })).resolves.toBe(false);
    expect(await prisma.workspaceRunOutput.count({ where: { workspaceRunBindingId: fixture.runId } })).toBe(0);
    expect(await prisma.workspaceSession.findUniqueOrThrow({ where: { id: fixture.sessionId } })).toEqual(changed);
    expect((await bindingState(fixture.runId)).exportState).toBe("EXPORTING");
  });

  it("does not renew or complete an expired export even before another worker claims it", async () => {
    const fixture = await createFixture();
    const claim = await repository.claimExportForRecovery({ ...fixture, leaseMs: 60_000, runId: fixture.runId, sessionId: fixture.sessionId });
    if (claim.status !== "claimed") throw new Error("fixture_export_claim_failed");
    const binding = (await repository.binding(fixture))!;
    const lease = { operation: claim.operation!, runId: fixture.runId, runtimeSandboxId: binding.runtimeSandboxId,
      sessionId: fixture.sessionId, token: claim.token };
    await prisma.workspaceRunBinding.update({ data: { exportLeaseExpiresAt: new Date(Date.now() - 1) }, where: { modelRunId: fixture.runId } });
    await expect(repository.renewExportLease({ ...lease, leaseMs: 60_000 })).resolves.toBe(false);
    await expect(repository.markExportComplete(lease)).resolves.toBe(false);
    expect((await bindingState(fixture.runId)).exportState).toBe("EXPORTING");
  });

  it.each(["reset", "retention", "restore", "confirmed loss"] as const)("classifies owed exports as lost when %s removes their disk", async (kind) => {
    const fixture = await createFixture();
    const answer = await prisma.message.findFirstOrThrow({ where: { chatId: fixture.chatId, role: "assistant" } });
    const local = new DeterministicWorkspaceRuntime(config);
    const runtime = fenceDeterministicWorkspaceRuntime(local);
    const now = new Date();
    await prisma.workspaceSession.update({ data: { state: "STOPPED", expiresAt: new Date(now.getTime() - 1) }, where: { id: fixture.sessionId } });
    if (kind === "reset") {
      const policy = { async read() { return { enabled: true, internetEnabled: true, version: 1 }; }, async update() { throw new Error("unused"); } };
      const lifecycle = createWorkspaceLifecycleService({ config, prisma, runtime, storage: createMemoryStorageAdapter(), policy,
        availability: createWorkspaceAvailabilityService({ policy, health: { invalidate() {}, async read() { return { state: "ready" }; } } }) });
      await lifecycle.reset(fixture);
    } else if (kind === "retention") {
      expect(await runWorkspaceMaintenance({ config, now, prisma, runtime })).toMatchObject({ cleanupCompleted: 1 });
    } else if (kind === "restore") {
      await reconcileWorkspaceAfterRestore(prisma, now);
    } else {
      // A later run discovers that the old disk disappeared before dispatch.
      const operation = { generation: fixture.generation, owner: "run:replacement" };
      await prisma.workspaceSession.update({ data: { operationOwner: operation.owner }, where: { id: fixture.sessionId } });
      expect(await repository.markSessionLost({ operation, runtimeSandboxId: fixture.runtimeSandboxId!, sessionId: fixture.sessionId }))
        .toEqual({ generation: operation.generation + 1, owner: operation.owner });
    }
    expect(await bindingState(fixture.runId)).toMatchObject({ exportState: "FAILED", lastExportErrorCode: "workspace_session_lost",
      exportCompletedAt: null, exportLeaseToken: null, exportLeaseExpiresAt: null });
    expect(await prisma.message.findUniqueOrThrow({ where: { id: answer.id } })).toEqual(answer);
    expect((await prisma.modelRun.findUniqueOrThrow({ where: { id: fixture.runId } })).status).toBe("complete");
  });

  it.each(["initialize", "resume"] as const)("hands off outputs after the guest is briefly missing at %s, within one lease", async (step) => {
    const userId = `${TEST_USER_PREFIX}${randomUUID()}`;
    await prisma.user.create({ data: { displayName: "Workspace Export Lease Test", id: userId, status: "active" } });
    const chat = await prisma.chat.create({ data: { title: "Export retry", userId, workspaceEnabled: true } });
    const question = await prisma.message.create({ data: { chatId: chat.id, content: textMessageContent("Export a report"),
      role: "user", status: "complete" } });
    const answer = await prisma.message.create({ data: { chatId: chat.id, content: textMessageContent("Done"),
      parentMessageId: question.id, role: "assistant", status: "complete" } });
    const run = await prisma.modelRun.create({ data: { assistantMessageId: answer.id, chatId: chat.id, modelId: "fake-qsa",
      normalizedRequest: {}, provider: "fake", status: "streaming", userId, userMessageId: question.id } });
    const operation = { generation: 1, owner: `run:${run.id}` };
    const session = await prisma.workspaceSession.create({ data: { chatId: chat.id, expiresAt: new Date(Date.now() + config.retentionSeconds * 1_000),
      imageRef: config.imageRef, internetEnabled: false, operationOwner: operation.owner, policyRevision: 1,
      sandboxName: `aiqsa-ws-${randomUUID()}`, state: "RUNNING", version: operation.generation } });
    const raw = new DeterministicWorkspaceRuntime(config);
    const runtime = fenceDeterministicWorkspaceRuntime(raw);
    const live = await runtime.ensureSession({ cpus: 1, diskMiB: config.diskMiB, imageRef: config.imageRef, internetEnabled: false,
      memoryMiB: 1024, operation, runtimeSandboxId: null, sandboxName: session.sandboxName, sessionId: session.id });
    const guest = { operation, runtimeSandboxId: live.runtimeSandboxId, sessionId: session.id };
    try {
      await prisma.workspaceSession.update({ data: { runtimeSandboxId: live.runtimeSandboxId }, where: { id: session.id } });
      const catalog = await runtime.loadBoundTools(guest);
      await prisma.workspaceRunBinding.create({ data: { guestUsedAt: new Date(), imageRef: config.imageRef, internetEnabled: false,
        mcpVersion: catalog.mcpVersion, modelRunId: run.id, outputDirectory: workspaceRunOutputDirectory(run.id), policyRevision: 1,
        runtimeVersion: catalog.runtimeVersion, toolCatalogHash: catalog.hash, toolDefinitions: JSON.parse(JSON.stringify(catalog.tools)),
        workspaceSessionId: session.id } });
      await runtime.callBoundTool({ ...guest, arguments: { content: "report", path: `${workspaceRunOutputDirectory(run.id)}/report.txt` },
        modelRunId: run.id, modelRunToolCallId: randomUUID(), originalName: "sandbox_fs_write" });
      // A returned shell command keeps its cleanup obligation, so quiescence stops the VM.
      const shell = await prisma.modelRunToolCall.create({ data: { arguments: {}, modelRunId: run.id, ordinal: 0,
        providerCallId: `call_${randomUUID()}`, roundIndex: 1, state: "complete", toolName: namespacedWorkspaceToolName("sandbox_shell"),
        workspaceRunBindingId: run.id } });
      const registry = createPrismaWorkspaceExecutionRegistry(prisma);
      expect(await registry.register({ modelRunId: run.id, modelRunToolCallId: shell.id, operation,
        runtimeExecSessionId: workspaceSyncCleanupId(shell.id), sessionId: session.id })).toBe("registered");
      const stop = vi.spyOn(raw, "stopSession");
      const collect = vi.spyOn(raw, "collectOutputs");
      const ensure = raw.ensureSession.bind(raw);
      let missing = 0;
      vi.spyOn(raw, "ensureSession").mockImplementation(async (input) => {
        // Unknown once: at the export's first lookup, or right after its own stop.
        if (missing === 0 && (step === "initialize" || stop.mock.calls.length > 0)) {
          missing += 1;
          throw new WorkspaceRuntimeError("workspace_session_lost");
        }
        return ensure(input);
      });
      const coordinator = createWorkspaceCoordinator({ config, registry, repository, runtime, storage: createMemoryStorageAdapter() });
      await expect(coordinator.finalize({ handoff: true, runId: run.id, userId })).resolves.toEqual({ status: "pending" });
      expect(missing).toBe(1);
      // The claim continued the run's idle operation without a stop; quiescence stopped the VM once before the capture.
      const captured = collect.mock.invocationCallOrder.at(-1)!;
      expect(stop.mock.invocationCallOrder.filter((order) => order < captured)).toHaveLength(1);
      expect(await bindingState(run.id)).toMatchObject({ exportAttemptCount: 0, exportLeaseToken: null, exportState: "PENDING",
        lastExportErrorCode: null });
      expect(await prisma.workspaceSession.findUniqueOrThrow({ where: { id: session.id } })).toMatchObject({
        lastErrorCode: null, operationOwner: null, runtimeSandboxId: live.runtimeSandboxId, state: "STOPPED", version: 2 });
      expect(await prisma.workspaceExecution.findMany({ select: { lastErrorCode: true, state: true }, where: { modelRunId: run.id } }))
        .toEqual([{ lastErrorCode: "workspace_execution_stopped", state: "LOST" }]);
      expect(await repository.outputHandoffReady({ runId: run.id, sessionId: session.id })).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await raw.removeSession({ runtimeSandboxId: live.runtimeSandboxId, sessionId: session.id });
    }
  });

  it.each(["reset", "archive"] as const)("rejects a delayed live-export claim while %s owns the session", async (kind) => {
    const fixture = await createFixture();
    const before = await prisma.workspaceSession.update({ data: { operationOwner: `run:${fixture.runId}` }, where: { id: fixture.sessionId } });
    const captured = { leaseMs: 60_000, operation: { generation: before.version, owner: before.operationOwner! },
      runId: fixture.runId, runtimeSandboxId: before.runtimeSandboxId, sessionId: fixture.sessionId };
    await repository.settleSession({ ...captured, outcome: "stopped" });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const local = new DeterministicWorkspaceRuntime(config);
    const bytes = Buffer.from("synthetic archive");
    vi.spyOn(local, "ensureSession").mockImplementation(async (input) => {
      if (kind === "archive") { entered(); await held; }
      return { runtimeSandboxId: before.runtimeSandboxId!, sandboxName: input.sandboxName, state: "ready" };
    });
    vi.spyOn(local, "removeSession").mockImplementation(async () => { if (kind === "reset") { entered(); await held; } });
    vi.spyOn(local, "createProjectArchive").mockImplementation(async () => ({
      body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
      byteSize: bytes.length, checksum: createHash("sha256").update(bytes).digest("hex"),
      mimeType: "application/gzip", opaqueFileId: "a".repeat(64), relativePath: "workspace.tar.gz"
    }));
    const policy = { async read() { return { enabled: true, internetEnabled: true, version: 1 }; }, async update() { throw new Error("unused"); } };
    const lifecycle = createWorkspaceLifecycleService({ config, prisma, runtime: fenceDeterministicWorkspaceRuntime(local),
      storage: createMemoryStorageAdapter(),
      availability: createWorkspaceAvailabilityService({ policy, health: { invalidate() {}, async read() { return { state: "ready" }; } } }),
      policy
    });
    const pending = lifecycle[kind]({ chatId: fixture.chatId, userId: fixture.userId });
    try {
      await started;
      await expect(repository.claimExport(captured)).resolves.toEqual({ status: "busy" });
      expect((await bindingState(fixture.runId)).exportAttemptCount).toBe(0);
    } finally { release(); await pending; }
  });

  it("keeps a live exporter ahead of reset, workspace archive, chat archival and retention", async () => {
    const fixture = await createFixture();
    const claim = await repository.claimExportForRecovery({ ...fixture, leaseMs: 60_000 });
    if (claim.status !== "claimed") throw new Error("fixture_export_claim_failed");
    const local = new DeterministicWorkspaceRuntime(config);
    const stop = vi.spyOn(local, "stopSession");
    const remove = vi.spyOn(local, "removeSession");
    const ensure = vi.spyOn(local, "ensureSession");
    const archive = vi.spyOn(local, "createProjectArchive");
    const runtime = fenceDeterministicWorkspaceRuntime(local);
    const policy = { async read() { return { enabled: true, internetEnabled: true, version: 1 }; }, async update() { throw new Error("unused"); } };
    const lifecycle = createWorkspaceLifecycleService({ config, prisma, runtime, policy, storage: createMemoryStorageAdapter(),
      availability: createWorkspaceAvailabilityService({ policy, health: { invalidate() {}, async read() { return { state: "ready" }; } } }) });
    await expect(lifecycle.reset({ chatId: fixture.chatId, userId: fixture.userId })).rejects.toMatchObject({ code: "workspace_reset_conflict" });
    await expect(lifecycle.archive({ chatId: fixture.chatId, userId: fixture.userId })).rejects.toMatchObject({ code: "workspace_busy" });
    expect(await createPrismaChatRepository(prisma).archiveChat({ chatId: fixture.chatId, userId: fixture.userId })).toBe(true);
    const now = new Date();
    await prisma.workspaceSession.update({ data: { expiresAt: new Date(now.getTime() - 1), lastActiveAt: new Date(now.getTime() - 3_600_000) }, where: { id: fixture.sessionId } });
    const before = await prisma.workspaceSession.findUniqueOrThrow({ where: { id: fixture.sessionId } });
    await runWorkspaceMaintenance({ config, now, prisma, runtime });
    expect(await prisma.workspaceSession.findUniqueOrThrow({ where: { id: fixture.sessionId } })).toEqual(before);
    expect(await prisma.workspaceCleanupJob.count({ where: { workspaceSessionId: fixture.sessionId } })).toBe(0);
    for (const operation of [stop, remove, ensure, archive]) {
      expect(operation.mock.calls.filter(([input]) => input.sessionId === fixture.sessionId)).toHaveLength(0);
    }
    expect((await prisma.modelRun.findUniqueOrThrow({ where: { id: fixture.runId } })).status).toBe("complete");
    expect((await bindingState(fixture.runId)).exportState).toBe("EXPORTING");
  });

  it.each(["idle", "chat archive", "retention"] as const)("defers export while an earlier %s cleanup owns the receiver", async (kind) => {
    const fixture = await createFixture();
    const before = await prisma.workspaceSession.update({ data: { operationOwner: `run:${fixture.runId}` }, where: { id: fixture.sessionId } });
    const captured = { leaseMs: 60_000, operation: { generation: before.version, owner: before.operationOwner! },
      runId: fixture.runId, runtimeSandboxId: before.runtimeSandboxId, sessionId: fixture.sessionId };
    await repository.settleSession({ ...captured, outcome: "ready" });
    const now = new Date();
    await prisma.workspaceSession.update({ data: {
      expiresAt: new Date(now.getTime() + (kind === "retention" ? -1 : 3_600_000)),
      lastActiveAt: new Date(now.getTime() - (kind === "chat archive" ? 0 : (config.idleTtlSeconds + 1) * 1_000))
    }, where: { id: fixture.sessionId } });
    if (kind === "chat archive") expect(await createPrismaChatRepository(prisma).archiveChat(fixture)).toBe(true);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const local = new DeterministicWorkspaceRuntime(config);
    vi.spyOn(local, kind === "retention" ? "removeSession" : "stopSession").mockImplementation(async ({ sessionId }) => {
      if (sessionId === fixture.sessionId) { entered(); await held; }
    });
    const pending = runWorkspaceMaintenance({ config, now, prisma, runtime: fenceDeterministicWorkspaceRuntime(local) });
    try {
      await started;
      await expect(repository.claimExport(captured)).resolves.toEqual({ status: "busy" });
      await expect(repository.claimExportForRecovery({ ...fixture, leaseMs: 60_000 })).resolves.toEqual({ status: "busy" });
      expect((await bindingState(fixture.runId)).exportAttemptCount).toBe(0);
    } finally { release(); await pending; }
    expect((await bindingState(fixture.runId)).exportState).toBe(kind === "retention" ? "FAILED" : "PENDING");
  });

  it("pages past earlier candidates and a busy chat to reach later eligible work", async () => {
    const earlier: Fixture[] = [];
    for (let index = 0; index < 10; index += 1) earlier.push(await createFixture());
    const busy = await createFixture();
    const healthy = await createFixture();
    const headTime = new Date("2001-01-01T00:00:00.000Z");
    await prisma.workspaceRunBinding.updateMany({ data: { updatedAt: headTime }, where: { modelRunId: { in: earlier.map((row) => row.runId) } } });
    await prisma.workspaceRunBinding.updateMany({ data: { updatedAt: new Date(headTime.getTime() + 1) }, where: { modelRunId: { in: [busy.runId, healthy.runId] } } });
    const parent = await prisma.modelRun.findUniqueOrThrow({ where: { id: busy.runId } });
    const active = await prisma.modelRun.create({ data: {
      chatId: busy.chatId, modelId: "fake-qsa", normalizedRequest: {}, provider: "fake", status: "streaming", userId: busy.userId, userMessageId: parent.userMessageId
    } });
    const first = await repository.exportRecoveryCandidates({ limit: 10, staleBefore: new Date(headTime.getTime() + 2) });
    expect(new Set(first.map((row) => row.runId))).toEqual(new Set(earlier.map((row) => row.runId)));
    const cursor = first.at(-1)!;
    const second = await repository.exportRecoveryCandidates({ cursor, limit: 10, staleBefore: new Date(headTime.getTime() + 2) });
    expect(new Set(second.map((row) => row.runId))).toEqual(new Set([busy.runId, healthy.runId]));
    expect(await repository.claimExportForRecovery({ ...busy, leaseMs: 10_000, runId: busy.runId, sessionId: busy.sessionId })).toEqual({ status: "busy" });
    expect((await bindingState(busy.runId)).exportAttemptCount).toBe(0);
    expect(await repository.claimExportForRecovery({ ...healthy, leaseMs: 10_000, runId: healthy.runId, sessionId: healthy.sessionId })).toMatchObject({ status: "claimed" });
    await prisma.modelRun.update({ data: { status: "complete" }, where: { id: active.id } });
  });

  it("enforces the attempt cap even if a selected candidate becomes exhausted before claim", async () => {
    const fixture = await createFixture();
    await prisma.workspaceRunBinding.update({ data: { exportAttemptCount: WORKSPACE_EXPORT_MAX_ATTEMPTS }, where: { modelRunId: fixture.runId } });
    await expect(repository.claimExportForRecovery({ ...fixture, leaseMs: 10_000, runId: fixture.runId, sessionId: fixture.sessionId })).resolves.toEqual({ status: "exhausted" });
    expect((await bindingState(fixture.runId)).exportAttemptCount).toBe(WORKSPACE_EXPORT_MAX_ATTEMPTS);
  });

  it("grants one owner per binding across simultaneous claims", async () => {
    const fixture = await createFixture();
    const claims = await Promise.all(Array.from({ length: 4 }, () => repository.claimExportForRecovery({ ...fixture,
      leaseMs: 60_000,
      runId: fixture.runId,
      sessionId: fixture.sessionId
    })));
    const claimed = claims.filter((claim) => claim.status === "claimed");
    expect(claimed).toHaveLength(1);
    expect(claims.filter((claim) => claim.status === "busy")).toHaveLength(3);
    await expect(bindingState(fixture.runId)).resolves.toMatchObject({
      exportAttemptCount: 1,
      exportLeaseToken: claimed[0]!.status === "claimed" ? claimed[0]!.token : null,
      exportState: "EXPORTING"
    });
  });

  it("reclaims an expired or lease-less EXPORTING binding and fences the old owner", async () => {
    const stale = await createFixture({ exportState: "EXPORTING" });
    // A binding migrated while EXPORTING carries no lease and is claimable.
    const first = await repository.claimExportForRecovery({ ...stale,
      leaseMs: 60_000,
      runId: stale.runId,
      sessionId: stale.sessionId
    });
    expect(first.status).toBe("claimed");
    if (first.status !== "claimed") return;
    const expired = new Date(Date.now() - 1);
    await prisma.workspaceRunBinding.update({ data: { exportLeaseExpiresAt: expired }, where: { modelRunId: stale.runId } });
    await prisma.workspaceSession.update({ data: { operationExpiresAt: expired }, where: { id: stale.sessionId } });
    const second = await repository.claimExportForRecovery({ ...stale, generation: first.operation.generation,
      leaseMs: 60_000,
      runId: stale.runId,
      sessionId: stale.sessionId
    });
    expect(second.status).toBe("claimed");
    if (second.status !== "claimed") return;
    expect(second.token).not.toBe(first.token);

    const lease = { ...stale, operation: first.operation, leaseMs: 60_000 };
    await expect(repository.renewExportLease({ ...lease, token: first.token })).resolves.toBe(false);
    await expect(repository.markExportComplete({ ...lease, token: first.token })).resolves.toBe(false);
    await expect(repository.markExportFailed({
      ...lease,
      code: "workspace_output_export_failed",
      token: first.token
    })).resolves.toBe(false);
    await expect(bindingState(stale.runId)).resolves.toMatchObject({
      exportAttemptCount: 2,
      exportLeaseToken: second.token,
      exportState: "EXPORTING"
    });
    await expect(repository.renewExportLease({ ...lease, operation: second.operation, token: second.token })).resolves.toBe(true);
    await captureOutputs({ ...lease, operation: second.operation, token: second.token });
    await expect(repository.markExportComplete({ ...lease, operation: second.operation, token: second.token })).resolves.toBe(true);
  });

  it("never downgrades COMPLETE and reports permanent failures without reclaiming them", async () => {
    const fixture = await createFixture();
    const claim = await repository.claimExportForRecovery({ ...fixture,
      leaseMs: 60_000,
      runId: fixture.runId,
      sessionId: fixture.sessionId
    });
    expect(claim.status).toBe("claimed");
    if (claim.status !== "claimed") return;
    const lease = { ...fixture, operation: claim.operation, token: claim.token };
    await captureOutputs(lease);
    await expect(repository.markExportComplete(lease)).resolves.toBe(true);
    await expect(repository.markExportFailed({ ...lease, code: "workspace_output_export_failed" }))
      .resolves.toBe(false);
    await expect(repository.claimExportForRecovery({ ...fixture,
      leaseMs: 60_000,
      runId: fixture.runId,
      sessionId: fixture.sessionId
    })).resolves.toEqual({ status: "complete" });
    const settled = await bindingState(fixture.runId);
    expect(settled).toMatchObject({
      exportLeaseExpiresAt: null,
      exportLeaseToken: null,
      exportState: "COMPLETE",
      lastExportErrorCode: null
    });
    expect(settled.exportCompletedAt).toBeInstanceOf(Date);
    // What a restarted process's recovery reads back of a hand-off (`recoverHandoff`): only a failed export has a code, and
    // a completed one sealed its capture.
    await expect(repository.storedExport!({ runId: fixture.runId, sessionId: fixture.sessionId }))
      .resolves.toEqual({ captured: true, failureCode: null });

    const retryable = await createFixture({
      exportState: "FAILED",
      lastExportErrorCode: "workspace_output_export_failed"
    });
    await expect(repository.storedExport!({ runId: retryable.runId, sessionId: retryable.sessionId }))
      .resolves.toEqual({ captured: false, failureCode: "workspace_output_export_failed" });
    await expect(repository.claimExportForRecovery({ ...retryable,
      leaseMs: 60_000,
      runId: retryable.runId,
      sessionId: retryable.sessionId
    })).resolves.toMatchObject({ status: "claimed" });

    const permanent = await createFixture({
      exportState: "FAILED",
      lastExportErrorCode: "workspace_output_limit_exceeded"
    });
    await expect(repository.storedExport!({ runId: permanent.runId, sessionId: permanent.sessionId }))
      .resolves.toEqual({ captured: false, failureCode: "workspace_output_limit_exceeded" });
    await expect(repository.claimExportForRecovery({ ...permanent,
      leaseMs: 60_000,
      runId: permanent.runId,
      sessionId: permanent.sessionId
    })).resolves.toEqual({ code: "workspace_output_limit_exceeded", status: "failed" });

    await expect(repository.claimExportForRecovery({ ...permanent,
      leaseMs: 60_000,
      runId: permanent.runId,
      sessionId: fixture.sessionId
    })).rejects.toThrow("workspace_output_export_failed");
  });
});

describe("Prisma Workspace execution registry", () => {
  beforeAll(cleanupFixtures);

  afterAll(async () => {
    await cleanupFixtures();
    await prisma.$disconnect();
  });

  it("registers idempotently, rejects foreign owners, and survives repository reconstruction", async () => {
    const fixture = await createFixture();
    const registry = createPrismaWorkspaceExecutionRegistry(prisma);
    const registration = {
      modelRunId: fixture.runId,
      modelRunToolCallId: fixture.toolCallId,
      runtimeExecSessionId: `exec-${randomUUID()}`,
      sessionId: fixture.sessionId
    };
    await expect(registry.register(registration)).resolves.toBe("registered");
    await expect(registry.register(registration)).resolves.toBe("registered");
    await expect(registry.register({
      ...registration,
      runtimeExecSessionId: `exec-${randomUUID()}`
    })).resolves.toBe("conflict");
    await expect(registry.register({ ...registration, runtimeExecSessionId: "" }))
      .rejects.toThrow("workspace_runtime_incompatible");

    const other = await createFixture();
    await expect(registry.register({
      modelRunId: other.runId,
      modelRunToolCallId: other.toolCallId,
      runtimeExecSessionId: registration.runtimeExecSessionId,
      sessionId: fixture.sessionId
    })).resolves.toBe("conflict");

    const reconstructed = createPrismaWorkspaceExecutionRegistry(prisma);
    const open = await reconstructed.listOpen({ sessionId: fixture.sessionId });
    expect(open).toEqual([expect.objectContaining({
      modelRunId: fixture.runId,
      modelRunToolCallId: fixture.toolCallId,
      runtimeExecSessionId: registration.runtimeExecSessionId,
      sessionId: fixture.sessionId,
      state: "ACTIVE"
    })]);
    await expect(reconstructed.listOpen({ modelRunId: other.runId, sessionId: fixture.sessionId }))
      .resolves.toEqual([]);
    const found = await reconstructed.find({
      runtimeExecSessionId: registration.runtimeExecSessionId,
      sessionId: fixture.sessionId
    });
    expect(found?.id).toBe(open[0]!.id);

    const id = open[0]!.id;
    await expect(reconstructed.transition({ from: ["CLOSED"], id, to: "ACTIVE" })).resolves.toBe(false);
    await expect(reconstructed.transition({ from: ["ACTIVE"], id, to: "TERMINATING" })).resolves.toBe(true);
    await expect(reconstructed.listOpen({ sessionId: fixture.sessionId })).resolves.toHaveLength(1);
    await expect(reconstructed.transition({
      errorCode: "workspace_execution_cleanup_failed",
      from: ["ACTIVE", "TERMINATING"],
      id,
      to: "CLOSED"
    })).resolves.toBe(true);
    await expect(reconstructed.listOpen({ sessionId: fixture.sessionId })).resolves.toEqual([]);
    await expect(prisma.workspaceExecution.findUniqueOrThrow({
      select: { completedAt: true, lastErrorCode: true, state: true },
      where: { id }
    })).resolves.toMatchObject({
      completedAt: expect.any(Date),
      lastErrorCode: "workspace_execution_cleanup_failed",
      state: "CLOSED"
    });
  });
});

describe("Prisma Workspace export concurrency", () => {
  const repository = createPrismaWorkspaceCoordinatorRepository(prisma);

  afterAll(async () => {
    await cleanupFixtures();
    await prisma.$disconnect();
  });

  it("reclaims abandoned and redundant attempt objects while preserving the published object", async () => {
    const fixture = await createFixture();
    const storage = createMemoryStorageAdapter();
    const bytes = Buffer.from("report");
    const output = { byteSize: bytes.length, checksum: createHash("sha256").update(bytes).digest("hex"), mimeType: "text/plain", relativePath: "report.txt" };
    const first = await repository.claimExportForRecovery({ ...fixture, leaseMs: 60_000 });
    if (first.status !== "claimed") throw new Error("fixture_export_claim_failed");
    const firstLease = { ...fixture, operation: first.operation, token: first.token };
    await captureOutputs(firstLease, [output]);
    const firstBinding = (await repository.binding(fixture))!;
    const publishedKey = `${fixture.userId}/workspace-outputs/${fixture.runId}/${first.token}/published`;
    const abandonedKey = `${fixture.userId}/workspace-outputs/${fixture.runId}/${first.token}/abandoned`;
    for (const storageKey of [publishedKey, abandonedKey]) {
      expect(await repository.prepareOutput({ ...firstLease, storageKey })).toBe(true);
      await storage.putObject({ body: bytes, contentType: output.mimeType, storageKey });
    }
    const published = await repository.settleOutput({ binding: firstBinding, output, storageKey: publishedKey, token: first.token });
    // A long upload keeps its crash-cleanup reservation alive as well as the
    // export lease; retention must not claim an object still being written.
    const oldClaim = new Date(Date.now() - 16 * 60_000);
    await prisma.attachmentDeletionJob.update({ data: { claimedAt: oldClaim }, where: { storageKey: abandonedKey } });
    expect(await repository.renewExportLease({ ...firstLease, leaseMs: 60_000 })).toBe(true);
    expect((await prisma.attachmentDeletionJob.findUniqueOrThrow({ where: { storageKey: abandonedKey } })).claimedAt!.getTime())
      .toBeGreaterThan(oldClaim.getTime());
    expect(await createPrismaRetentionRepository(prisma).claimAttachmentDeletionJobs({ claimableBefore: new Date(Date.now() - 15 * 60_000), limit: 20, now: new Date() }))
      .toEqual([]);
    const expired = new Date(Date.now() - 1);
    await prisma.workspaceRunBinding.update({ data: { exportLeaseExpiresAt: expired }, where: { modelRunId: fixture.runId } });
    await prisma.workspaceSession.update({ data: { operationExpiresAt: expired }, where: { id: fixture.sessionId } });
    const second = await repository.claimExportForRecovery({ ...fixture, generation: first.operation.generation, leaseMs: 60_000 });
    if (second.status !== "claimed") throw new Error("fixture_export_claim_failed");
    const secondLease = { ...fixture, operation: second.operation, token: second.token };
    const secondBinding = (await repository.binding(fixture))!;
    const duplicateKey = `${fixture.userId}/workspace-outputs/${fixture.runId}/${second.token}/duplicate`;
    expect(await repository.prepareOutput({ ...secondLease, storageKey: duplicateKey })).toBe(true);
    await storage.putObject({ body: bytes, contentType: output.mimeType, storageKey: duplicateKey });
    expect(await repository.settleOutput({ binding: secondBinding, output, storageKey: duplicateKey, token: second.token })).toEqual(published);
    expect(await repository.prepareOutput({ ...firstLease, storageKey: abandonedKey })).toBe(false);
    await expect(repository.settleOutput({ binding: firstBinding, output: { ...output, relativePath: "abandoned.txt" }, storageKey: abandonedKey, token: first.token }))
      .rejects.toMatchObject({ code: "workspace_operation_stale" });
    const retention = createPrismaRetentionRepository(prisma);
    expect(await retention.claimAttachmentDeletionJobs({ claimableBefore: new Date(Date.now() - 15 * 60_000), limit: 20, now: new Date() })).toEqual([]);
    const future = new Date(Date.now() + 16 * 60_000);
    const claims = await retention.claimAttachmentDeletionJobs({ claimableBefore: new Date(future.getTime() - 15 * 60_000), limit: 20, now: future });
    expect(claims.map(({ storageKey }) => storageKey).sort()).toEqual([abandonedKey, duplicateKey].sort());
    for (const claim of claims) {
      await storage.deleteObject(claim.storageKey);
      expect(await retention.completeAttachmentDeletionJob(claim)).toBe(true);
    }
    expect([...storage.objects.keys()]).toEqual([publishedKey]);
    expect((await storage.getObject(publishedKey)).body.equals(bytes)).toBe(true);
    expect((await repository.generatedFiles(fixture))[0]?.attachmentId).toBe(published.attachmentId);
  });

  it("settles one output row per path when two workers race on the same file", async () => {
    const fixture = await createFixture();
    const claim = await repository.claimExportForRecovery({ ...fixture, leaseMs: 60_000 });
    if (claim.status !== "claimed") throw new Error("fixture_export_claim_failed");
    const binding = await repository.binding({ runId: fixture.runId, userId: fixture.userId });
    expect(binding).not.toBeNull();
    const output = {
      byteSize: 12,
      checksum: "c".repeat(64),
      mimeType: "text/plain",
      relativePath: "nested/report.txt"
    };
    const storageKey = `${fixture.userId}/workspace-outputs/${fixture.runId}/race`;
    const lease = { ...fixture, operation: claim.operation, token: claim.token };
    await captureOutputs(lease, [output]);
    await expect(repository.prepareOutput({ ...lease, storageKey })).resolves.toBe(true);
    const settled = await Promise.all([1, 2, 3].map(() => repository.settleOutput({
      binding: binding!, token: claim.token,
      output,
      storageKey
    })));
    expect(new Set(settled.map((file) => file.attachmentId)).size).toBe(1);
    await expect(prisma.workspaceRunOutput.count({
      where: { workspaceRunBindingId: fixture.runId }
    })).resolves.toBe(1);
    expect(await prisma.attachmentDeletionJob.count({ where: { storageKey } })).toBe(0);
    await expect(prisma.attachment.count({
      where: { origin: "WORKSPACE_OUTPUT", producerModelRunId: fixture.runId }
    })).resolves.toBe(1);
    // The same path with different bytes is a changed output and fails closed.
    await expect(repository.settleOutput({
      binding: binding!, token: claim.token,
      output: { ...output, checksum: "d".repeat(64) },
      storageKey: `${fixture.userId}/workspace-outputs/${fixture.runId}/changed`
    })).rejects.toThrow("workspace_output_export_failed");
  });

  it("fences background export recovery against an active run on the same chat", async () => {
    const fixture = await createFixture();
    const userMessage = await prisma.message.create({
      data: {
        chatId: fixture.chatId,
        content: textMessageContent("Another turn"),
        modelId: "fake-qsa",
        provider: "fake",
        role: "user",
        status: "complete"
      }
    });
    const assistantMessage = await prisma.message.create({
      data: {
        chatId: fixture.chatId,
        content: textMessageContent(""),
        modelId: "fake-qsa",
        parentMessageId: userMessage.id,
        provider: "fake",
        role: "assistant",
        status: "streaming"
      }
    });
    const activeRun = await prisma.modelRun.create({
      data: {
        assistantMessageId: assistantMessage.id,
        chatId: fixture.chatId,
        modelId: "fake-qsa",
        normalizedRequest: {},
        provider: "fake",
        status: "streaming",
        userId: fixture.userId,
        userMessageId: userMessage.id
      }
    });
    await expect(repository.claimExportForRecovery({ ...fixture,
      leaseMs: 60_000,
      runId: fixture.runId,
      sessionId: fixture.sessionId
    })).resolves.toEqual({ status: "busy" });
    await expect(bindingState(fixture.runId)).resolves.toMatchObject({ exportState: "PENDING" });

    // The one-active-run invariant lives in the database, not in memory.
    await expect(prisma.modelRun.create({
      data: {
        assistantMessageId: assistantMessage.id,
        chatId: fixture.chatId,
        modelId: "fake-qsa",
        normalizedRequest: {},
        provider: "fake",
        status: "streaming",
        userId: fixture.userId,
        userMessageId: userMessage.id
      }
    })).rejects.toThrow();

    await prisma.modelRun.update({ data: { status: "complete" }, where: { id: activeRun.id } });
    await expect(repository.claimExportForRecovery({ ...fixture,
      leaseMs: 60_000,
      runId: fixture.runId,
      sessionId: fixture.sessionId
    })).resolves.toMatchObject({ status: "claimed" });
    await expect(repository.exportRecoveryCandidates({
      limit: 10,
      staleBefore: new Date(Date.now() + 1_000)
    })).resolves.not.toContainEqual(expect.objectContaining({ runId: fixture.runId, userId: fixture.userId }));
  });
});

/** A streaming answer whose live deterministic guest holds `report.txt` in the run's output directory. */
async function liveRunWithReport() {
  const userId = `${TEST_USER_PREFIX}${randomUUID()}`;
  await prisma.user.create({ data: { displayName: "Workspace Export Lease Test", id: userId, status: "active" } });
  const chat = await prisma.chat.create({ data: { title: "Export contention", userId, workspaceEnabled: true } });
  const question = await prisma.message.create({ data: { chatId: chat.id, content: textMessageContent("Export a report"),
    role: "user", status: "complete" } });
  const answer = await prisma.message.create({ data: { chatId: chat.id, content: textMessageContent("Done"),
    parentMessageId: question.id, role: "assistant", status: "complete" } });
  const run = await prisma.modelRun.create({ data: { assistantMessageId: answer.id, chatId: chat.id, modelId: "fake-qsa",
    normalizedRequest: {}, provider: "fake", status: "streaming", userId, userMessageId: question.id } });
  const operation = { generation: 1, owner: `run:${run.id}` };
  const session = await prisma.workspaceSession.create({ data: { chatId: chat.id, expiresAt: new Date(Date.now() + config.retentionSeconds * 1_000),
    imageRef: config.imageRef, internetEnabled: false, operationOwner: operation.owner, policyRevision: 1,
    sandboxName: `aiqsa-ws-${randomUUID()}`, state: "RUNNING", version: operation.generation } });
  const raw = new DeterministicWorkspaceRuntime(config);
  const runtime = fenceDeterministicWorkspaceRuntime(raw);
  const live = await runtime.ensureSession({ cpus: 1, diskMiB: config.diskMiB, imageRef: config.imageRef, internetEnabled: false,
    memoryMiB: 1024, operation, runtimeSandboxId: null, sandboxName: session.sandboxName, sessionId: session.id });
  const guest = { operation, runtimeSandboxId: live.runtimeSandboxId, sessionId: session.id };
  await prisma.workspaceSession.update({ data: { runtimeSandboxId: live.runtimeSandboxId }, where: { id: session.id } });
  const catalog = await runtime.loadBoundTools(guest);
  const outputDirectory = workspaceRunOutputDirectory(run.id);
  await prisma.workspaceRunBinding.create({ data: { guestUsedAt: new Date(), imageRef: config.imageRef, internetEnabled: false,
    mcpVersion: catalog.mcpVersion, modelRunId: run.id, outputDirectory, policyRevision: 1,
    runtimeVersion: catalog.runtimeVersion, toolCatalogHash: catalog.hash, toolDefinitions: JSON.parse(JSON.stringify(catalog.tools)),
    workspaceSessionId: session.id } });
  await runtime.callBoundTool({ ...guest, arguments: { content: "report", path: `${outputDirectory}/report.txt` },
    modelRunId: run.id, modelRunToolCallId: randomUUID(), originalName: "sandbox_fs_write" });
  const workspace: NormalizedRunWorkspace = {
    enabled: true, imageRef: config.imageRef, inboxIndexPath: "/workspace/inbox/index.json", internetEnabled: false,
    maxToolCalls: config.maxToolCalls, maxToolRounds: config.maxToolRounds, mcpVersion: catalog.mcpVersion,
    messageManifestPath: workspaceMessageManifestPath(question.id), outputDirectory, projectDirectory: "/workspace/project",
    runtimeVersion: catalog.runtimeVersion, sessionId: session.id, syncToolTimeoutSeconds: config.syncToolTimeoutSeconds,
    toolCatalogHash: catalog.hash, turnTimeoutSeconds: config.turnTimeoutSeconds
  };
  return { chatId: chat.id, runId: run.id, runtime, sessionId: session.id, userId, workspace,
    dispose: () => raw.removeSession({ runtimeSandboxId: live.runtimeSandboxId, sessionId: session.id }) };
}

describe("Prisma Workspace export behind a held chat row", () => {
  afterAll(async () => {
    await cleanupFixtures();
    await prisma.$disconnect();
  });

  /** Holds the chat row FOR SHARE in another transaction, as a long reader of the chat's source snapshot would. */
  async function lockChatRowForShare(tx: Prisma.TransactionClient, chat: Readonly<{ chatId: string; userId: string }>) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Chat" WHERE "id" = ${chat.chatId} AND "userId" = ${chat.userId} FOR SHARE`;
    return rows.length === 1;
  }

  function holdChatRow(chat: Readonly<{ chatId: string; userId: string }>, milliseconds: number) {
    let acquired!: () => void;
    const locked = new Promise<void>((resolve) => { acquired = resolve; });
    const released = prisma.$transaction(async (tx) => {
      if (!await lockChatRowForShare(tx, chat)) throw new Error("fixture_chat_missing");
      acquired();
      await new Promise((resolve) => setTimeout(resolve, milliseconds));
    }, { maxWait: 2_000, timeout: milliseconds + 10_000 });
    return { held: Promise.race([locked, released.then(() => { throw new Error("fixture_hold_not_acquired"); })]), released };
  }

  /** A step whose first call waits until another transaction holds the chat row for `milliseconds`. */
  function heldBefore<Input>(original: (input: Input) => Promise<boolean>, chat: Readonly<{ chatId: string; userId: string }>,
    milliseconds: number) {
    const holds: Array<Promise<void>> = [];
    const step = async (input: Input) => {
      if (holds.length === 0) {
        const hold = holdChatRow(chat, milliseconds);
        holds.push(hold.released);
        await hold.held;
      }
      return original(input);
    };
    return { holds, step };
  }

  async function exportRecords<T>(action: () => Promise<T>): Promise<Readonly<{ records: Record<string, unknown>[]; result: T }>> {
    const writer = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const result = await action();
      const records = writer.mock.calls.flatMap(([chunk]) => {
        try { return [JSON.parse(String(chunk)) as Record<string, unknown>]; } catch { return []; }
      }).filter((record) => record.event === "runtime_lifecycle" && record.stage === "export");
      return { records, result };
    } finally { writer.mockRestore(); }
  }

  // Production (2026-10-09): a finished answer's export sealed its capture while
  // another transaction of the same chat held the chat row FOR SHARE for about
  // 6 s; the seal's default 5 s transaction expired waiting for the chat lock
  // and the run ended with its files lost.
  it("hands off while another transaction holds the chat row through seal and the handoff record, then publishes once", async () => {
    const live = await liveRunWithReport();
    try {
      const base = createPrismaWorkspaceCoordinatorRepository(prisma);
      const seal = vi.spyOn(base, "sealOutputCapture");
      const pending = vi.spyOn(base, "markExportPending");
      const heldSeal = heldBefore(base.sealOutputCapture, live, 7_000);
      const heldPending = heldBefore(base.markExportPending, live, 7_000);
      const registry = createPrismaWorkspaceExecutionRegistry(prisma);
      const coordinator = createWorkspaceCoordinator({ config, registry, runtime: live.runtime, storage: createMemoryStorageAdapter(),
        repository: { ...base, markExportPending: heldPending.step, sealOutputCapture: heldSeal.step } });
      const handoff = await exportRecords(() => coordinator.handoff({ runId: live.runId, userId: live.userId, workspace: live.workspace }));
      await Promise.all([...heldSeal.holds, ...heldPending.holds]);
      expect(handoff.result).toEqual({ status: "ready" });
      expect(heldSeal.holds).toHaveLength(1);
      expect(heldPending.holds).toHaveLength(1);
      // Each step waited out its bounded lock wait at least once, then ran again in the same claim.
      expect(seal.mock.calls.length).toBeGreaterThan(1);
      expect(pending.mock.calls.length).toBeGreaterThan(1);
      expect(handoff.records.filter((record) => record.outcome !== "degraded")).toEqual([]);
      expect(handoff.records).toContainEqual(expect.objectContaining({ work_stage: "seal", outcome: "degraded", action: "retry",
        code: "workspace_output_export_failed", prisma_code: "P2010", db_failure: "lock_timeout", run_id: live.runId }));
      expect(await bindingState(live.runId)).toMatchObject({ exportAttemptCount: 0, exportLeaseToken: null, exportState: "PENDING",
        lastExportErrorCode: null });
      expect(await base.outputHandoffReady({ runId: live.runId, sessionId: live.sessionId })).toBe(true);

      // The completed answer's owed file is published from that capture, again behind a held chat row.
      await prisma.modelRun.update({ data: { status: "complete" }, where: { id: live.runId } });
      const storage = createMemoryStorageAdapter();
      const complete = vi.spyOn(base, "markExportComplete");
      const heldComplete = heldBefore(base.markExportComplete, live, 7_000);
      const recovery = createWorkspaceCoordinator({ config, registry, runtime: live.runtime, storage,
        repository: { ...base, markExportComplete: heldComplete.step } });
      const recovered = await exportRecords(() => recovery.finalize({ recovery: true, runId: live.runId, userId: live.userId }));
      await Promise.all(heldComplete.holds);
      expect(recovered.result).toMatchObject({ status: "complete", files: [{ relativePath: "report.txt" }] });
      expect(complete.mock.calls.length).toBeGreaterThan(1);
      expect(recovered.records).toContainEqual(expect.objectContaining({ work_stage: "publish", outcome: "degraded",
        db_failure: "lock_timeout" }));
      expect(recovered.records.filter((record) => record.outcome !== "degraded")).toEqual([]);
      expect(await bindingState(live.runId)).toMatchObject({ exportAttemptCount: 1, exportState: "COMPLETE", lastExportErrorCode: null });
      const files = await base.generatedFiles({ runId: live.runId, userId: live.userId });
      expect(files).toEqual([expect.objectContaining({ byteSize: 6, relativePath: "report.txt" })]);
      expect([...storage.objects.keys()]).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      await live.dispose();
    }
  }, 90_000);

  it("hands off after another transaction holds the chat row through the export's initialization", async () => {
    const live = await liveRunWithReport();
    try {
      const base = createPrismaWorkspaceCoordinatorRepository(prisma);
      const marker = vi.spyOn(base, "markGuestUsed");
      const heldMarker = heldBefore(base.markGuestUsed, live, 7_000);
      const coordinator = createWorkspaceCoordinator({ config, registry: createPrismaWorkspaceExecutionRegistry(prisma),
        runtime: live.runtime, storage: createMemoryStorageAdapter(), repository: { ...base, markGuestUsed: heldMarker.step } });
      const handoff = await exportRecords(() => coordinator.handoff({ runId: live.runId, userId: live.userId, workspace: live.workspace }));
      await Promise.all(heldMarker.holds);
      expect(handoff.result).toEqual({ status: "ready" });
      expect(heldMarker.holds).toHaveLength(1);
      expect(marker.mock.calls.length).toBeGreaterThan(1);
      expect(handoff.records.filter((record) => record.outcome !== "degraded")).toEqual([]);
      expect(handoff.records).toContainEqual(expect.objectContaining({ work_stage: "initialize", outcome: "degraded", action: "retry",
        prisma_code: "P2028", db_failure: "transaction_expired", run_id: live.runId }));
      expect(await bindingState(live.runId)).toMatchObject({ exportAttemptCount: 0, exportLeaseToken: null, exportState: "PENDING",
        lastExportErrorCode: null });
      expect(await prisma.workspaceSession.findUniqueOrThrow({ where: { id: live.sessionId } }))
        .toMatchObject({ lastErrorCode: null, operationOwner: null, state: "STOPPED" });
      expect(await base.outputHandoffReady({ runId: live.runId, sessionId: live.sessionId })).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await live.dispose();
    }
  }, 90_000);

  it("leaves to export recovery a handoff whose chat row stays held past its lease, with the lock timeout as cause, sealing nothing", async () => {
    const live = await liveRunWithReport();
    try {
      const base = createPrismaWorkspaceCoordinatorRepository(prisma);
      const seal = vi.spyOn(base, "sealOutputCapture");
      const heldSeal = heldBefore(base.sealOutputCapture, live, 12_000);
      const coordinator = createWorkspaceCoordinator({ config, exportLeaseMs: 4_000, registry: createPrismaWorkspaceExecutionRegistry(prisma),
        runtime: live.runtime, storage: createMemoryStorageAdapter(), repository: { ...base, sealOutputCapture: heldSeal.step } });
      // The answer completes (an export failure keeps it): the failure rides on the result for its record.
      const handoff = await exportRecords(() => coordinator.handoff({ runId: live.runId, userId: live.userId, workspace: live.workspace })
        .then((result) => result.status === "export_retrying" ? result.failure : result, (error: unknown) => error));
      try {
        // Still held: the failure never waited for the holder.
        expect(heldSeal.holds).toHaveLength(1);
        const failure = handoff.result;
        expect(failure).toBeInstanceOf(WorkspaceRuntimeError);
        expect(failure).toMatchObject({ code: "workspace_output_export_failed" });
        expect([databaseFailureCode(failure), databaseFailureKind(failure)]).toEqual(["P2010", "lock_timeout"]);
        expect(seal.mock.calls.length).toBeGreaterThan(0);
        expect(handoff.records.filter((record) => record.outcome === "failed")).toEqual([expect.objectContaining({
          work_stage: "seal", code: "workspace_output_export_failed", prisma_code: "P2010", db_failure: "lock_timeout",
          action: "fail", run_id: live.runId })]);
        const binding = await prisma.workspaceRunBinding.findUniqueOrThrow({ where: { modelRunId: live.runId } });
        expect(binding).toMatchObject({ exportAttemptCount: 1, exportState: "EXPORTING", exportCompletedAt: null });
        expect(parseOutputCapture(binding.outputCapture).outputs).toBeNull();
        expect(await prisma.workspaceRunOutput.count({ where: { workspaceRunBindingId: live.runId } })).toBe(0);
        expect(await prisma.attachment.count({ where: { producerModelRunId: live.runId } })).toBe(0);
      } finally {
        await Promise.all(heldSeal.holds);
      }
      // The failed attempt still retired its operation: a later turn is not blocked by it.
      expect(await prisma.workspaceSession.findUniqueOrThrow({ where: { id: live.sessionId } }))
        .toMatchObject({ operationOwner: null, state: "STOPPED" });
      expect(await base.outputHandoffReady({ runId: live.runId, sessionId: live.sessionId })).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await live.dispose();
    }
  }, 90_000);

  // Production (2026-10-09): proving how long the export's seal waited for a
  // held chat row took PostgreSQL logs. Its telemetry now names the lock wait.
  it("reports the export seal's lock wait behind a chat row held for 6 s", async () => {
    const live = await liveRunWithReport();
    const writer = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const base = createPrismaWorkspaceCoordinatorRepository(prisma);
      const holds: Array<Promise<void>> = [];
      const sealOutputCapture: typeof base.sealOutputCapture = async (input) => {
        if (holds.length === 0) {
          const hold = holdChatRow(live, 6_000);
          holds.push(hold.released);
          await hold.held;
        }
        return base.sealOutputCapture(input);
      };
      const coordinator = createWorkspaceCoordinator({ config, registry: createPrismaWorkspaceExecutionRegistry(prisma),
        runtime: live.runtime, storage: createMemoryStorageAdapter(), repository: { ...base, sealOutputCapture } });
      await expect(coordinator.handoff({ runId: live.runId, userId: live.userId, workspace: live.workspace }))
        .resolves.toEqual({ status: "ready" });
      await Promise.all(holds);
      const records = writer.mock.calls.flatMap(([chunk]) => String(chunk).split("\n").flatMap((line) => {
        try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; }
      }));


      // The waiter: the seal waited out its 2 s lock bound behind that row, and its record says how long.
      const waits = records.filter((record) => record.event === "runtime_lifecycle" && record.stage === "export" &&
        record.work_stage === "seal" && record.db_failure === "lock_timeout");
      expect(waits.length).toBeGreaterThan(0);
      for (const wait of waits) {
        expect(wait).toMatchObject({ outcome: "degraded", action: "retry", run_id: live.runId });
        expect(wait.lock_wait_ms).toBeGreaterThanOrEqual(1_900);
        expect(wait.duration_ms).toBeGreaterThanOrEqual(wait.lock_wait_ms as number);
      }
      expect(records.filter((record) => record.event === "db_transaction" && record.subsystem === "workspace"))
        .toEqual(expect.arrayContaining([expect.objectContaining({ operation: "export_seal", outcome: "rolled_back",
          db_failure: "lock_timeout" })]));
      // Content-free: no record names the chat, the run's rows or a statement.
      expect(JSON.stringify(waits)).not.toMatch(new RegExp(`${live.chatId}|SELECT|FOR SHARE`, "u"));
      expect(await base.outputHandoffReady({ runId: live.runId, sessionId: live.sessionId })).toBe(true);
    } finally {
      writer.mockRestore();
      vi.restoreAllMocks();
      await live.dispose();
    }
  }, 90_000);
});

describe("a restarted process ends a published answer as its hand-off would have, on PostgreSQL (verifier 2026-12-09)", () => {
  afterAll(async () => {
    await cleanupFixtures();
    await prisma.$disconnect();
  });

  const LIMIT = failurePayload(new WorkspaceRuntimeError("workspace_output_limit_exceeded"), true, true);

  /** `liveRunWithReport` whose engine published the answer, as a restarted process's recovery finds it. */
  async function publishedRun() {
    const live = await liveRunWithReport();
    await prisma.modelRun.update({ data: { answerCompletedAt: new Date(), engine: "native",
      normalizedRequest: JSON.parse(JSON.stringify({ workspace: live.workspace })) }, where: { id: live.runId } });
    return live;
  }

  /** A coordinator over `live`'s runner; `overLimit`: a download limit of no files, so the run's one report is over it. */
  function coordinatorFor(live: Awaited<ReturnType<typeof liveRunWithReport>>, options: Readonly<{
    overLimit?: boolean; repository?: ReturnType<typeof createPrismaWorkspaceCoordinatorRepository>;
  }> = {}) {
    return createWorkspaceCoordinator({ config: options.overLimit === false ? config : { ...config, outputMaxFiles: 0 },
      registry: createPrismaWorkspaceExecutionRegistry(prisma), repository: options.repository ?? createPrismaWorkspaceCoordinatorRepository(prisma),
      runtime: live.runtime, storage: createMemoryStorageAdapter() });
  }

  /** The restarted process's recovery pass over the run's owner, its terminal writes on the database. */
  function recover(live: Awaited<ReturnType<typeof liveRunWithReport>>, workspace = coordinatorFor(live)) {
    return reconcileNativeRuns({ bootedAt: new Date(), findOrphans: createNativeOrphanFinder(prisma), liveRunIds: () => [],
      repository: createPrismaRunRepository(prisma), runs: createNativeRunStore(prisma), workspace }, { userId: live.userId });
  }

  function runState(runId: string) {
    return prisma.modelRun.findUniqueOrThrow({ select: { errorPayload: true, status: true }, where: { id: runId } });
  }

  /** The live hand-off, uninterrupted, of the same report under the same limit: the engine fails the answer with its error. */
  async function liveOutcome() {
    const control = await publishedRun();
    try {
      const failure = await coordinatorFor(control).handoff({ runId: control.runId, userId: control.userId, workspace: control.workspace })
        .then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(WorkspaceRuntimeError);
      return failurePayload(failure, true, true);
    } finally {
      await control.dispose();
    }
  }

  it("fails a run whose process stopped before its hand-off began, as its live hand-off fails it", async () => {
    expect(await liveOutcome()).toEqual(LIMIT);
    const live = await publishedRun();
    try {
      const collect = vi.spyOn(live.runtime, "collectOutputs");
      await expect(recover(live)).resolves.toBe(1);
      expect(collect).toHaveBeenCalled();
      expect(await runState(live.runId)).toMatchObject({ errorPayload: expect.objectContaining(LIMIT), status: "error" });
      expect(await bindingState(live.runId)).toMatchObject({ exportState: "FAILED", lastExportErrorCode: "workspace_output_limit_exceeded" });
      expect(await prisma.workspaceSession.findUniqueOrThrow({ where: { id: live.sessionId } })).toMatchObject({ operationOwner: null });
    } finally {
      vi.restoreAllMocks();
      await live.dispose();
    }
  }, 90_000);

  it("waits out the lease of an export stopped after it found the report over the limit, then fails the run as its live hand-off does", async () => {
    expect(await liveOutcome()).toEqual(LIMIT);
    const live = await publishedRun();
    const base = createPrismaWorkspaceCoordinatorRepository(prisma);
    let found!: () => void;
    const reached = new Promise<void>((resolve) => { found = resolve; });
    let resume!: () => void;
    const held = new Promise<void>((resolve) => { resume = resolve; });
    let stopped = false;
    // The stopped process: its export read the report and found it over the limit; its failure record never commits.
    const stoppedHandoff = coordinatorFor(live, { repository: { ...base,
      markExportFailed: async (lease) => { stopped = true; found(); await held; return base.markExportFailed(lease); },
      renewExportLease: async (lease) => { if (stopped) await held; return base.renewExportLease(lease); }
    } }).handoff({ runId: live.runId, userId: live.userId, workspace: live.workspace }).then(() => null, (error: unknown) => error);
    try {
      await reached;
      expect(await base.storedExport!({ runId: live.runId, sessionId: live.sessionId })).toEqual({ captured: false, failureCode: null });
      expect((await prisma.workspaceSession.findUniqueOrThrow({ where: { id: live.sessionId } })).operationOwner)
        .toMatch(new RegExp(`^export:${live.runId}:`));
      // Its lease runs on: recovery writes nothing.
      await expect(recover(live)).resolves.toBe(0);
      expect(await runState(live.runId)).toMatchObject({ errorPayload: null, status: "streaming" });
      // The lease ran out.
      const expired = new Date(Date.now() - 1);
      await prisma.workspaceRunBinding.update({ data: { exportLeaseExpiresAt: expired }, where: { modelRunId: live.runId } });
      await prisma.workspaceSession.update({ data: { operationExpiresAt: expired }, where: { id: live.sessionId } });
      await expect(recover(live)).resolves.toBe(1);
      expect(await runState(live.runId)).toMatchObject({ errorPayload: expect.objectContaining(LIMIT), status: "error" });
      expect(await bindingState(live.runId)).toMatchObject({ exportState: "FAILED", lastExportErrorCode: "workspace_output_limit_exceeded" });
    } finally {
      resume();
      // The stopped process's late writes are fenced: the run keeps its one terminal state.
      expect(await stoppedHandoff).toMatchObject({ code: "workspace_output_limit_exceeded" });
      expect(await runState(live.runId)).toMatchObject({ errorPayload: expect.objectContaining(LIMIT), status: "error" });
      expect(await bindingState(live.runId)).toMatchObject({ exportState: "FAILED", lastExportErrorCode: "workspace_output_limit_exceeded" });
      await live.dispose();
    }
  }, 90_000);

  it("fails a run whose process stopped after its hand-off recorded the failure, without reading the files again", async () => {
    const live = await publishedRun();
    try {
      await expect(coordinatorFor(live).handoff({ runId: live.runId, userId: live.userId, workspace: live.workspace }))
        .rejects.toMatchObject({ code: "workspace_output_limit_exceeded" });
      const collect = vi.spyOn(live.runtime, "collectOutputs");
      await expect(recover(live)).resolves.toBe(1);
      expect(collect).not.toHaveBeenCalled();
      expect(await runState(live.runId)).toMatchObject({ errorPayload: expect.objectContaining(LIMIT), status: "error" });
    } finally {
      vi.restoreAllMocks();
      await live.dispose();
    }
  }, 90_000);

  it("completes a run whose process stopped before its hand-off began, its report sealed and owed to export recovery", async () => {
    const live = await publishedRun();
    try {
      await expect(recover(live, coordinatorFor(live, { overLimit: false }))).resolves.toBe(1);
      expect(await runState(live.runId)).toMatchObject({ errorPayload: null, status: "complete" });
      expect(await bindingState(live.runId)).toMatchObject({ exportState: "PENDING", lastExportErrorCode: null });
      const binding = await prisma.workspaceRunBinding.findUniqueOrThrow({ where: { modelRunId: live.runId } });
      expect(parseOutputCapture(binding.outputCapture).outputs).toEqual([expect.objectContaining({ relativePath: "report.txt" })]);
      expect(await createPrismaWorkspaceCoordinatorRepository(prisma).outputHandoffReady({ runId: live.runId, sessionId: live.sessionId }))
        .toBe(true);
    } finally {
      await live.dispose();
    }
  }, 90_000);
});

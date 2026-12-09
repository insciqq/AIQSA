import { Prisma, type PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { repeatableReadTransaction, RunTransactionDeadlineError } from "./prismaRepositoryBindings";

function clientWithFailures(...failures: unknown[]): Readonly<{
  client: PrismaClient;
  transaction: ReturnType<typeof vi.fn>;
}> {
  const queued = [...failures];
  const transaction = vi.fn(async (operation: (tx: unknown) => Promise<unknown>) => {
    const failure = queued.shift();
    if (failure) throw failure;
    return operation({});
  });
  return { client: { $transaction: transaction } as unknown as PrismaClient, transaction };
}

function unknownPostgres(code: string): Prisma.PrismaClientUnknownRequestError {
  return new Prisma.PrismaClientUnknownRequestError(
    `ConnectorError(QueryError(PostgresError { code: "${code}", message: "safe" }))`,
    { clientVersion: "6.19.3" }
  );
}

describe("run preparation transaction retries", () => {
  it("retries a Prisma unknown-request PostgreSQL deadlock with bounded delay", async () => {
    const { client, transaction } = clientWithFailures(unknownPostgres("40P01"));
    const delay = vi.fn(async () => undefined);
    const operation = vi.fn(async () => "complete");

    await expect(repeatableReadTransaction(client, operation, {
      serializationRetryDelay: delay
    })).resolves.toBe("complete");
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(delay).toHaveBeenCalledWith(1);
  });

  it("does not retry an unrelated Prisma unknown request", async () => {
    const failure = unknownPostgres("23503");
    const { client, transaction } = clientWithFailures(failure);
    const delay = vi.fn(async () => undefined);

    await expect(repeatableReadTransaction(client, async () => "unexpected", {
      serializationRetryDelay: delay
    })).rejects.toBe(failure);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });
});

describe("a run preparation transaction with a deadline", () => {
  /** A client whose connection takes `connectMs` of the fake clock before the transaction's callback runs. */
  function slowPool(clock: { now: number }, connectMs: number) {
    const timeouts: string[] = [];
    const tx = { $queryRaw: vi.fn(async (query: Prisma.Sql) => { timeouts.push(String(query.values[0])); return []; }) };
    const transaction = vi.fn(async (operation: (tx: unknown) => Promise<unknown>) => {
      clock.now += connectMs;
      return operation(tx);
    });
    return { client: { $transaction: transaction } as unknown as PrismaClient, timeouts, transaction };
  }

  it("gives the statements only the time left once the connection is there", async () => {
    const clock = { now: 1_000 };
    const { client, timeouts, transaction } = slowPool(clock, 80);
    await expect(repeatableReadTransaction(client, async () => "admitted", { clock: () => clock.now, deadlineAtMs: 1_100 }))
      .resolves.toBe("admitted");
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ maxWait: 100, timeout: 100 }));
    expect(timeouts).toEqual(["20ms"]);
  });

  it("commits nothing when the work ends past the deadline, however the time was split (review 2026-12-09)", async () => {
    const clock = { now: 1_000 };
    const { client } = slowPool(clock, 80);
    const operation = vi.fn(async () => { clock.now += 70; return "admitted"; });
    await expect(repeatableReadTransaction(client, operation, { clock: () => clock.now, deadlineAtMs: 1_100 }))
      .rejects.toBeInstanceOf(RunTransactionDeadlineError);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("starts no work when the connection arrives after the deadline", async () => {
    const clock = { now: 1_000 };
    const { client } = slowPool(clock, 120);
    const operation = vi.fn(async () => "admitted");
    await expect(repeatableReadTransaction(client, operation, { clock: () => clock.now, deadlineAtMs: 1_100 }))
      .rejects.toBeInstanceOf(RunTransactionDeadlineError);
    expect(operation).not.toHaveBeenCalled();
  });
});

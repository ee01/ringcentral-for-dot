import pg from "pg";

type TrackedPool = {
  pool: pg.Pool;
  clients: Map<pg.PoolClient, Promise<void>>;
  close?: Promise<void>;
};

// pg-pool can resolve end() before its clients finish disconnecting. Track
// client end events from creation, not after shutdown (when an event may be lost).
export class TestPools {
  private pools: TrackedPool[] = [];
  private errors = new Set<Error>();
  private liveClients = new Set<pg.PoolClient>();

  recordError = (error: unknown): void => {
    this.errors.add(error instanceof Error ? error : new Error(String(error)));
  };

  create(options: pg.PoolConfig): pg.Pool {
    const pool = new pg.Pool(options);
    const state: TrackedPool = { pool, clients: new Map() };
    this.pools.push(state);
    pool.on("error", this.recordError);
    pool.on("connect", (client) => {
      this.liveClients.add(client);
      client.on("error", this.recordError);
      state.clients.set(
        client,
        new Promise<void>((resolve) => {
          client.once("end", () => {
            this.liveClients.delete(client);
            resolve();
          });
        }),
      );
    });
    return pool;
  }

  get openClientCount(): number {
    return this.liveClients.size;
  }

  async close(pool: pg.Pool): Promise<void> {
    const state = this.pools.find((entry) => entry.pool === pool);
    if (!state) throw new Error("Untracked test PostgreSQL pool");
    state.close ??= (async () => {
      await pool.end();
      // Snapshot after pool.end(): in-progress connects are registered by now.
      await Promise.all(state.clients.values());
    })();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        state.close,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("Test PostgreSQL client drain timed out")),
            5000,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async closeAll(): Promise<void> {
    const results = await Promise.allSettled(
      this.pools.map(({ pool }) => this.close(pool)),
    );
    const failures = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    if (failures.length)
      throw new AggregateError(
        failures.map((r) => r.reason),
        "Test PostgreSQL pool cleanup failed",
      );
  }

  assertHealthy(): void {
    const errors = [...this.errors];
    this.errors.clear();
    // No shutdown-code allowlist and no Vitest unhandled-error suppression:
    // even 57P01 is a failure if a client was not drained before stopping PG.
    if (errors.length)
      throw new AggregateError(errors, "Unexpected test PostgreSQL errors");
  }
}

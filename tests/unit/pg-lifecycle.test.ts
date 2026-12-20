import { it, expect } from "vitest";
import { TestPools } from "../helpers/pg-lifecycle.js";

it.each(["57P01", "08006"])(
  "pool errors %s stay visible before and after close",
  async (code) => {
    const pools = new TestPools();
    const pool = pools.create({}); // No connect/query: never contacts PostgreSQL.
    const error = Object.assign(
      new Error("synthetic unexpected connection error"),
      { code },
    );
    try {
      pool.emit("error", error);
      expect(() => pools.assertHealthy()).toThrow(AggregateError);
      await pools.close(pool);
      pool.emit("error", error);
      try {
        pools.assertHealthy();
        throw new Error("Expected the recorded pool error to fail validation");
      } catch (caught) {
        expect(caught).toBeInstanceOf(AggregateError);
        expect((caught as AggregateError).errors).toEqual([error]);
      }
    } finally {
      await pools.closeAll();
    }
  },
);

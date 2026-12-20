import { runtime } from "./runtime.js";
import { buildServer } from "./server.js";
const r = runtime();
const app = buildServer(r.bridge);
let stopped = false;
const stop = () => {
  stopped = true;
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
try {
  await r.db.pool.query("SELECT version FROM schema_migrations");
  await app.listen({ host: "0.0.0.0", port: r.config.PORT });
  console.info(
    "Bridge 0.1.0 listening; real Phase 0 remains operator-verified.",
  );
  let ticks = 0;
  while (!stopped) {
    try {
      await r.worker.tick();
      if (ticks++ % 3600 === 0) await r.worker.cleanup();
    } catch {
      console.error("worker_tick_failed");
    }
    if (!stopped)
      await new Promise<void>((resolve) =>
        setTimeout(resolve, r.config.WORKER_INTERVAL_MS),
      );
  }
} catch {
  console.error("bridge_startup_failed");
  process.exitCode = 1;
} finally {
  await app.close();
  await r.db.close();
}

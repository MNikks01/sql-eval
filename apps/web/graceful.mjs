// Next's standalone server has no drain hook. On SIGTERM: fail /api/healthz so traffic moves away,
// keep serving in-flight requests for a grace window, then exit 0.
const graceMs = Number(process.env.SHUTDOWN_GRACE_MS ?? 5000);
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    globalThis.__webShuttingDown = true;
    setTimeout(() => process.exit(0), graceMs).unref();
  });
}
await import("./server.js");

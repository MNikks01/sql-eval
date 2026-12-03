export const dynamic = "force-dynamic";

declare global {
  var __webShuttingDown: boolean | undefined;
}

/** Fails while graceful.mjs drains the process on SIGTERM. */
export function GET() {
  return globalThis.__webShuttingDown ? Response.json({ status: "shutting_down" }, { status: 503 }) : Response.json({ status: "ok" });
}

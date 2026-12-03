import { afterEach, describe, expect, it } from "vitest";
import { apiGet, DatasetId, PublicDatasetsSchema } from "@/lib/api";

const reply = (status: number, body: unknown) =>
  (() => Promise.resolve(new Response(JSON.stringify(body), { status }))) as unknown as typeof fetch;

describe("apiGet", () => {
  afterEach(() => {
    delete process.env.API_URL;
  });

  it("validates the response against the contract", async () => {
    expect(await apiGet("/public/datasets", PublicDatasetsSchema, reply(200, { datasets: [] }))).toEqual({ datasets: [] });
    await expect(apiGet("/public/datasets", PublicDatasetsSchema, reply(200, { datasets: [{ id: "x" }] }))).rejects.toThrow();
  });

  it("maps 404 to null and other failures to errors", async () => {
    expect(await apiGet("/x", PublicDatasetsSchema, reply(404, {}))).toBeNull();
    await expect(apiGet("/x", PublicDatasetsSchema, reply(503, {}))).rejects.toThrow(/API 503/);
  });

  it("rejects a malformed API_URL", async () => {
    process.env.API_URL = "not a url";
    await expect(apiGet("/x", PublicDatasetsSchema, reply(200, {}))).rejects.toThrow();
  });

  it("accepts only positive integer dataset ids", () => {
    expect(DatasetId.safeParse("12").success).toBe(true);
    for (const bad of ["0", "-1", "1.5", "abc", "../x"]) expect(DatasetId.safeParse(bad).success).toBe(false);
  });
});

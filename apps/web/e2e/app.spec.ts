import { expect, test } from "@playwright/test";

const API = process.env.API_URL ?? "http://localhost:3000";
const KEY = process.env.E2E_API_KEY;
let datasetId = 0;

// Seeds one public dataset with two pairs and two submitted evals, and waits for the worker to score them.
test.beforeAll(async ({ request }) => {
  test.skip(!KEY, "E2E_API_KEY not set");
  const headers = { authorization: `Bearer ${KEY}` };
  const ds = await request.post(`${API}/v1/datasets`, {
    headers,
    data: {
      name: "e2e shop",
      public: true,
      ddl: "CREATE TABLE orders (id INTEGER, total DECIMAL(10,2));",
      seed: "INSERT INTO orders VALUES (1, 10.50), (2, 20.00), (3, 5.25);",
    },
  });
  datasetId = ((await ds.json()) as { id: number }).id;
  await request.post(`${API}/v1/datasets/${datasetId}/pairs`, {
    headers,
    data: {
      pairs: [
        { question: "How many orders are there?", sql: "SELECT count(*) FROM orders" },
        { question: "What is the largest order total?", sql: "SELECT max(total) FROM orders" },
      ],
    },
  });
  const pairs = ((await (await request.get(`${API}/v1/datasets/${datasetId}/pairs`, { headers })).json()) as { pairs: { id: number }[] })
    .pairs;
  const evalIds: number[] = [];
  for (const [model, sql] of [
    ["e2e-good", ["SELECT count(*) FROM orders", "SELECT max(total) FROM orders"]],
    ["e2e-bad", ["SELECT 1", "SELECT * FROM missing"]],
  ] as const) {
    const res = await request.post(`${API}/v1/datasets/${datasetId}/evals`, {
      headers,
      data: { model, predictions: pairs.map((p, i) => ({ pairId: p.id, sql: sql[i] })) },
    });
    evalIds.push(((await res.json()) as { id: number }).id);
  }
  for (const id of evalIds)
    await expect
      .poll(async () => ((await (await request.get(`${API}/v1/evals/${id}`, { headers })).json()) as { status: string }).status, {
        timeout: 60_000,
      })
      .toBe("done");
});

test("lists public datasets and ranks models by execution accuracy", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Text-to-SQL leaderboards" })).toBeVisible();
  await page.getByRole("link", { name: "e2e shop" }).first().click();
  await expect(page.getByRole("heading", { name: "e2e shop" })).toBeVisible();
  const rows = page.getByRole("row");
  await expect(rows.nth(1)).toContainText("e2e-good");
  await expect(rows.nth(1)).toContainText("100.0%");
  await expect(rows.nth(2)).toContainText("e2e-bad");
  await expect(rows.nth(2)).toContainText("1 wrong result · 1 failed to run");
  await expect(page.getByText("orders(id INTEGER, total DECIMAL(10,2))")).toBeVisible();
  await expect(page.getByText("SELECT max(total)")).toHaveCount(0); // gold SQL stays private
});

test("unknown datasets show not found and pages send security headers", async ({ page, request }) => {
  await page.goto("/datasets/999999999");
  await expect(page.getByRole("heading", { name: /not found/i })).toBeVisible();
  await page.goto("/datasets/abc");
  await expect(page.getByRole("heading", { name: /not found/i })).toBeVisible();
  const res = await request.get("/");
  expect(res.headers()["x-frame-options"]).toBe("DENY");
  expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
});

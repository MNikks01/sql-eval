import { describe, expect, it } from "vitest";
import { isOrdered, normalizeCell, sameResult } from "../../src/modules/sandbox/compare.js";
import { Sandbox, SandboxError, defaultLimits, withSandbox } from "../../src/modules/sandbox/sandbox.js";

const shop = {
  ddl: `CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR, country VARCHAR);
        CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, total DECIMAL(10,2), placed DATE);`,
  seed: `INSERT INTO customers VALUES (1, 'Ana', 'PT'), (2, 'Bo', 'SE'), (3, 'Chen', 'PT');
         INSERT INTO orders VALUES (1, 1, 10.50, '2026-01-02'), (2, 1, 4.50, '2026-01-03'), (3, 2, 7.00, '2026-02-01');`,
};

describe("sandbox", () => {
  it("loads the schema and runs a query", async () => {
    await withSandbox(shop, defaultLimits, async (s) => {
      expect(await s.schemaSummary()).toBe(
        "customers(id INTEGER, name VARCHAR, country VARCHAR)\norders(id INTEGER, customer_id INTEGER, total DECIMAL(10,2), placed DATE)",
      );
      const r = await s.query("SELECT country, count(*) AS n FROM customers GROUP BY country ORDER BY country");
      expect(r.columns).toEqual(["country", "n"]);
      expect(r.rows.map(([c, n]) => [c, Number(n)])).toEqual([
        ["PT", 2],
        ["SE", 1],
      ]);
    });
  });

  it("rejects anything but a single SELECT", async () => {
    await withSandbox(shop, defaultLimits, async (s) => {
      await expect(s.query("DELETE FROM orders")).rejects.toThrow("only SELECT");
      await expect(s.query("SELECT 1; SELECT 2")).rejects.toThrow("exactly one");
      await expect(s.query("SELEC 1")).rejects.toBeInstanceOf(SandboxError);
      await expect(s.query("SELECT * FROM nope")).rejects.toThrow(/nope/);
    });
  });

  it("blocks file and network access and settings changes", async () => {
    await withSandbox(shop, defaultLimits, async (s) => {
      await expect(s.query("SELECT * FROM read_csv('/etc/passwd')")).rejects.toBeInstanceOf(SandboxError);
      await expect(s.query("SELECT * FROM 'https://example.com/x.parquet'")).rejects.toBeInstanceOf(SandboxError);
    });
    await expect(Sandbox.open({ ddl: "SET enable_external_access = true", seed: "" })).rejects.toThrow(/CREATE and INSERT/);
    await expect(Sandbox.open({ ddl: "ATTACH '/tmp/x.db'", seed: "" })).rejects.toThrow(/CREATE and INSERT/);
    await expect(Sandbox.open({ ddl: "COPY (SELECT 1) TO '/tmp/x.csv'", seed: "" })).rejects.toThrow(
      /CREATE and INSERT|disabled by configuration/,
    );
  });

  it("enforces the time and row limits", async () => {
    await withSandbox(shop, { ...defaultLimits, timeoutMs: 200, maxRows: 5 }, async (s) => {
      await expect(s.query("SELECT * FROM range(10)")).rejects.toThrow("more than 5 rows");
      await expect(s.query("SELECT count(*) FROM range(100000000) a, range(100000000) b")).rejects.toThrow("longer than 200 ms");
    });
  });

  it("gives each sandbox its own data", async () => {
    await withSandbox(shop, defaultLimits, async (s) => {
      await expect(s.query("SELECT count(*) AS n FROM orders")).resolves.toMatchObject({ rows: [["3"]] });
    });
  });
});

describe("compare", () => {
  const r = (rows: unknown[][], columns = rows[0]?.map((_, i) => `c${i}`) ?? ["c0"]) => ({ columns, rows: rows as never });

  it("treats equal numbers of different types as equal", () => {
    expect(normalizeCell("3")).toBe(normalizeCell(3));
    expect(normalizeCell("10.50")).toBe(normalizeCell(10.5));
    expect(normalizeCell(0.1 + 0.2)).toBe(normalizeCell(0.3));
    expect(normalizeCell("PT")).not.toBe(normalizeCell(null));
  });

  it("ignores row order and column names unless the gold query orders", () => {
    const gold = r(
      [
        ["PT", 2],
        ["SE", 1],
      ],
      ["country", "n"],
    );
    const flipped = r(
      [
        ["SE", "1"],
        ["PT", "2"],
      ],
      ["c", "count"],
    );
    expect(sameResult(gold, flipped, false)).toBe(true);
    expect(sameResult(gold, flipped, true)).toBe(false);
  });

  it("fails on different rows, row counts or column counts", () => {
    expect(sameResult(r([[1]]), r([[2]]), false)).toBe(false);
    expect(sameResult(r([[1]]), r([[1], [1]]), false)).toBe(false);
    expect(sameResult(r([[1, 2]]), r([[1]]), false)).toBe(false);
  });

  it("finds a top-level ORDER BY only", () => {
    expect(isOrdered("SELECT * FROM t ORDER BY x")).toBe(true);
    expect(isOrdered("select *\nfrom t\norder   by x desc")).toBe(true);
    expect(isOrdered("SELECT * FROM (SELECT * FROM t ORDER BY x LIMIT 3)")).toBe(false);
    expect(isOrdered("SELECT 'order by' FROM t -- order by x")).toBe(false);
    expect(isOrdered("SELECT row_number() OVER (ORDER BY x) FROM t")).toBe(false);
    expect(isOrdered("SELECT reorder by FROM t")).toBe(false);
  });
});

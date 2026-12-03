import type { Json } from "@duckdb/node-api";
import type { QueryResult } from "./sandbox.js";

const NUMERIC = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;

/**
 * Canonical form of one cell. DuckDB returns BIGINT and DECIMAL as strings and DOUBLE as numbers, so equal values can
 * differ in type between two queries; numbers are compared rounded to 6 decimal places.
 */
export function normalizeCell(v: Json): string {
  if (v === null) return "null";
  if (typeof v === "number" || (typeof v === "string" && NUMERIC.test(v))) {
    const n = Number(v);
    return Number.isFinite(n) ? `n:${Number(n.toFixed(6))}` : `s:${String(v)}`;
  }
  if (typeof v === "string") return `s:${v}`;
  return `j:${JSON.stringify(v)}`;
}

const rowKey = (row: Json[]) => JSON.stringify(row.map(normalizeCell));

/** Strips comments and string literals, so keywords inside them do not count. */
function stripLiterals(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""');
}

/** True when the outermost query has an ORDER BY, so row order is part of the expected answer. */
export function isOrdered(sql: string): boolean {
  const s = stripLiterals(sql);
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && /^order\s+by\b/i.test(s.slice(i, i + 16)) && (i === 0 || /\W/.test(s[i - 1]!))) return true;
  }
  return false;
}

/**
 * Execution accuracy, as in Spider and BIRD: the predicted query is right when it returns the same rows as the gold
 * query. Column names are ignored, column count must match, and row order matters only if the gold query orders.
 */
export function sameResult(gold: QueryResult, predicted: QueryResult, ordered: boolean): boolean {
  if (gold.columns.length !== predicted.columns.length || gold.rows.length !== predicted.rows.length) return false;
  const a = gold.rows.map(rowKey);
  const b = predicted.rows.map(rowKey);
  if (!ordered) {
    a.sort();
    b.sort();
  }
  return a.every((k, i) => k === b[i]);
}

// k6 run -e BASE_URL=http://localhost:3000 -e API_KEY=sqe_... load/k6.js
// Exercises the API itself: public leaderboard reads (the published page) and submitted-prediction evals.
import http from "k6/http";
import { check, sleep } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const JSON_AUTH = { headers: { authorization: `Bearer ${__ENV.API_KEY}`, "content-type": "application/json" } };

export const options = {
  scenarios: {
    readers: {
      executor: "ramping-vus",
      exec: "read",
      stages: [
        { duration: "10s", target: 50 },
        { duration: "30s", target: 50 },
        { duration: "5s", target: 0 },
      ],
    },
    evals: { executor: "constant-arrival-rate", exec: "submitEval", rate: 5, timeUnit: "1s", duration: "40s", preAllocatedVUs: 10 },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{scenario:readers}": ["p(95)<300"],
    "http_req_duration{scenario:evals}": ["p(95)<500"],
  },
};

export function setup() {
  const ds = http.post(
    `${BASE}/v1/datasets`,
    JSON.stringify({
      name: "k6",
      public: true,
      ddl: "CREATE TABLE t (id INTEGER, v INTEGER);",
      seed: "INSERT INTO t SELECT i, i * 10 FROM range(100) r(i);",
    }),
    JSON_AUTH,
  );
  const datasetId = ds.json("id");
  const pairs = Array.from({ length: 5 }, (_, i) => ({
    question: `How many rows have v above ${i * 100}?`,
    sql: `SELECT count(*) FROM t WHERE v > ${i * 100}`,
  }));
  http.post(`${BASE}/v1/datasets/${datasetId}/pairs`, JSON.stringify({ pairs }), JSON_AUTH);
  const ids = http
    .get(`${BASE}/v1/datasets/${datasetId}/pairs`, JSON_AUTH)
    .json("pairs")
    .map((p) => p.id);
  return { datasetId, predictions: ids.map((pairId) => ({ pairId, sql: "SELECT count(*) FROM t" })) };
}

export function read(data) {
  const res = http.batch([`${BASE}/public/datasets`, `${BASE}/public/datasets/${data.datasetId}`]);
  check(res[0], { "list 200": (r) => r.status === 200 });
  check(res[1], { "leaderboard 200": (r) => r.status === 200 });
  sleep(0.5); // think time
}

export function submitEval(data) {
  const body = JSON.stringify({ model: "k6-model", predictions: data.predictions });
  check(http.post(`${BASE}/v1/datasets/${data.datasetId}/evals`, body, JSON_AUTH), { "eval 202": (r) => r.status === 202 });
}

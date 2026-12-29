import { describe, expect, it } from "vitest";
import type { CellValue, ColumnMeta } from "../bindings";
import {
  buildExplainSql,
  parseExplainResult,
  parsePostgresPlan,
  parseSqlitePlan,
} from "./explain";

const column = (name: string): ColumnMeta => ({
  name,
  typeName: "text",
  typeOid: null,
  nullable: null,
  primaryKey: false,
});

const i64 = (value: string): CellValue => ({ type: "i64", value });
const text = (value: string): CellValue => ({ type: "text", value });
const json = (value: string): CellValue => ({ type: "json", value });

const pgPlan = [
  {
    Plan: {
      "Node Type": "Hash Join",
      "Startup Cost": 10,
      "Total Cost": 100,
      "Plan Rows": 100,
      "Actual Rows": 100,
      "Actual Total Time": 10,
      "Actual Loops": 1,
      "Shared Hit Blocks": 10,
      "Shared Read Blocks": 4,
      "Hash Cond": "(u.id = o.user_id)",
      Plans: [
        {
          "Node Type": "Seq Scan",
          "Relation Name": "users",
          Alias: "u",
          "Startup Cost": 0,
          "Total Cost": 20,
          "Plan Rows": 10,
          "Actual Rows": 200,
          "Actual Total Time": 3,
          "Actual Loops": 1,
          "Shared Hit Blocks": 7,
          "Shared Read Blocks": 2,
          Filter: "(u.active = true)",
          Plans: [],
        },
        {
          "Node Type": "Index Scan",
          "Relation Name": "orders",
          Alias: "o",
          "Index Name": "orders_user_id_idx",
          "Startup Cost": 0,
          "Total Cost": 50,
          "Plan Rows": 1000,
          "Actual Rows": 900,
          "Actual Total Time": 2,
          "Actual Loops": 2,
          "Shared Hit Blocks": 3,
          "Shared Read Blocks": 2,
          Plans: [],
        },
      ],
    },
    "Planning Time": 0.4,
    "Execution Time": 10.5,
  },
];

describe("buildExplainSql", () => {
  it("wraps PostgreSQL statements with ANALYZE/BUFFERS or plan-only JSON", () => {
    expect(buildExplainSql("postgres", "  SELECT 1;\n", true)).toBe(
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT 1;",
    );
    expect(buildExplainSql("postgres", "UPDATE t SET x = 1", false)).toBe(
      "EXPLAIN (FORMAT JSON) UPDATE t SET x = 1",
    );
  });

  it("wraps SQLite statements with EXPLAIN QUERY PLAN and ignores the analyze flag", () => {
    expect(buildExplainSql("sqlite", "SELECT * FROM t;", true)).toBe(
      "EXPLAIN QUERY PLAN SELECT * FROM t;",
    );
    expect(buildExplainSql("sqlite", "SELECT * FROM t;", false)).toBe(
      "EXPLAIN QUERY PLAN SELECT * FROM t;",
    );
  });
});

describe("parsePostgresPlan", () => {
  it("normalizes the JSON plan tree with self-time, percentages, and mismatch flags", () => {
    const result = parsePostgresPlan(JSON.stringify(pgPlan));

    expect(result.parsed).toBe(true);
    expect(result.parseError).toBeNull();
    expect(result.planningTimeMs).toBe(0.4);
    expect(result.executionTimeMs).toBe(10.5);
    expect(result.roots).toHaveLength(1);

    const root = result.roots[0];
    expect(root.nodeType).toBe("Hash Join");
    expect(root.startupCost).toBe(10);
    expect(root.totalCost).toBe(100);
    expect(root.planRows).toBe(100);
    expect(root.actualRows).toBe(100);
    expect(root.actualTotalTime).toBe(10);
    expect(root.loops).toBe(1);
    expect(root.sharedHitBlocks).toBe(10);
    expect(root.sharedReadBlocks).toBe(4);
    expect(root.totalTimeMs).toBe(10);
    expect(root.selfTimeMs).toBe(3);
    expect(root.selfTimePct).toBeCloseTo(30);
    expect(root.totalTimePct).toBeCloseTo(100);
    expect(root.selfCostPct).toBeCloseTo(30);
    expect(root.rowEstimateRatio).toBe(1);
    expect(root.rowMismatch).toBe(false);
    expect(root.highCost).toBe(false);
    expect(root.raw["Hash Cond"]).toBe("(u.id = o.user_id)");

    expect(root.children).toHaveLength(2);
    const seq = root.children[0];
    expect(seq.nodeType).toBe("Seq Scan");
    expect(seq.relationName).toBe("users");
    expect(seq.alias).toBe("u");
    expect(seq.scanKind).toBe("seq");
    expect(seq.filter).toBe("(u.active = true)");
    expect(seq.indexName).toBeNull();
    expect(seq.sharedHitBlocks).toBe(7);
    expect(seq.sharedReadBlocks).toBe(2);
    expect(seq.totalTimeMs).toBe(3);
    expect(seq.selfTimeMs).toBe(3);
    expect(seq.selfTimePct).toBeCloseTo(30);
    expect(seq.totalTimePct).toBeCloseTo(30);
    expect(seq.selfCostPct).toBeCloseTo(20);
    expect(seq.rowEstimateRatio).toBeCloseTo(20);
    expect(seq.rowMismatch).toBe(true);
    expect(seq.highCost).toBe(false);

    const idx = root.children[1];
    expect(idx.nodeType).toBe("Index Scan");
    expect(idx.relationName).toBe("orders");
    expect(idx.alias).toBe("o");
    expect(idx.indexName).toBe("orders_user_id_idx");
    expect(idx.scanKind).toBe("index");
    expect(idx.actualTotalTime).toBe(2);
    expect(idx.loops).toBe(2);
    expect(idx.totalTimeMs).toBe(4);
    expect(idx.selfTimeMs).toBe(4);
    expect(idx.selfTimePct).toBeCloseTo(40);
    expect(idx.totalTimePct).toBeCloseTo(40);
    expect(idx.selfCostPct).toBeCloseTo(50);
    expect(idx.rowEstimateRatio).toBeCloseTo(1.111, 3);
    expect(idx.rowMismatch).toBe(false);
    expect(idx.highCost).toBe(true);
  });

  it("does not flag sub-millisecond nodes as slow even when they dominate a tiny plan", () => {
    const result = parsePostgresPlan(
      JSON.stringify([
        {
          Plan: {
            "Node Type": "Hash Join",
            "Startup Cost": 0.01,
            "Total Cost": 1.1,
            "Plan Rows": 1,
            "Actual Rows": 1,
            "Actual Total Time": 0.015,
            "Actual Loops": 1,
            Plans: [
              {
                "Node Type": "Seq Scan",
                "Relation Name": "users",
                "Startup Cost": 0,
                "Total Cost": 1,
                "Plan Rows": 1,
                "Actual Rows": 1,
                "Actual Total Time": 0.006,
                "Actual Loops": 1,
                Plans: [],
              },
            ],
          },
          "Planning Time": 0.004,
          "Execution Time": 0.02,
        },
      ]),
    );

    expect(result.parsed).toBe(true);
    const [root] = result.roots;
    const child = root.children[0];
    expect(root.selfTimeMs).toBeCloseTo(0.009);
    expect(root.selfTimePct).toBeCloseTo(60);
    expect(root.slow).toBe(false);
    expect(root.highCost).toBe(false);
    expect(child.selfTimePct).toBeCloseTo(40);
    expect(child.slow).toBe(false);
    expect(child.highCost).toBe(false);
  });

  it("handles plan-only output without actual runtime fields", () => {
    const result = parsePostgresPlan(
      JSON.stringify([
        {
          Plan: {
            "Node Type": "Seq Scan",
            "Relation Name": "events",
            "Startup Cost": 0,
            "Total Cost": 34.5,
            "Plan Rows": 1000,
            Plans: [],
          },
        },
      ]),
    );

    expect(result.parsed).toBe(true);
    const root = result.roots[0];
    expect(root.actualTotalTime).toBeNull();
    expect(root.actualRows).toBeNull();
    expect(root.loops).toBeNull();
    expect(root.totalTimeMs).toBeNull();
    expect(root.selfTimeMs).toBeNull();
    expect(root.selfTimePct).toBeNull();
    expect(root.totalTimePct).toBeNull();
    expect(root.selfCostPct).toBeCloseTo(100);
    expect(root.rowMismatch).toBe(false);
    expect(root.scanKind).toBe("seq");
    expect(root.highCost).toBe(true);
  });

  it("only flags row estimates when actual rows are more than 10x off", () => {
    const result = parsePostgresPlan(
      JSON.stringify({
        Plan: {
          "Node Type": "Seq Scan",
          "Plan Rows": 10,
          "Actual Rows": 100,
          "Actual Total Time": 1,
          "Actual Loops": 1,
          Plans: [],
        },
      }),
    );
    const boundary = result.roots[0];
    expect(boundary.rowEstimateRatio).toBe(10);
    expect(boundary.rowMismatch).toBe(false);

    const zeroActual = parsePostgresPlan(
      JSON.stringify({
        Plan: {
          "Node Type": "Seq Scan",
          "Plan Rows": 10,
          "Actual Rows": 0,
          "Actual Total Time": 1,
          "Actual Loops": 1,
          Plans: [],
        },
      }),
    ).roots[0];
    expect(zeroActual.rowEstimateRatio).toBe(Infinity);
    expect(zeroActual.rowMismatch).toBe(true);
  });

  it("falls back to raw text on invalid or unexpected plan shapes", () => {
    const invalid = parsePostgresPlan("{not json");
    expect(invalid.parsed).toBe(false);
    expect(invalid.roots).toEqual([]);
    expect(invalid.rawText).toBe("{not json");
    expect(invalid.parseError).toBeTruthy();

    const unexpected = parsePostgresPlan(JSON.stringify({ hello: "world" }));
    expect(unexpected.parsed).toBe(false);
    expect(unexpected.roots).toEqual([]);
    expect(unexpected.parseError).toContain("Plan");

    const badChildren = parsePostgresPlan(
      JSON.stringify({
        Plan: { "Node Type": "Hash Join", Plans: {} },
      }),
    );
    expect(badChildren.parsed).toBe(false);
    expect(badChildren.parseError).toContain("Plans");
  });
});

describe("parseSqlitePlan", () => {
  const rows = [
    { id: 2, parent: 0, detail: "SCAN TABLE users AS u" },
    {
      id: 5,
      parent: 2,
      detail: "SEARCH TABLE orders USING INDEX idx_orders_user (user_id=?)",
    },
    { id: 7, parent: 5, detail: "USE TEMP B-TREE FOR ORDER BY" },
    { id: 9, parent: 0, detail: "SCAN TABLE logs" },
  ];

  it("reconstructs the tree from id/parent links and classifies scan types", () => {
    const result = parseSqlitePlan(rows);

    expect(result.parsed).toBe(true);
    expect(result.parseError).toBeNull();
    expect(result.roots).toHaveLength(2);

    const [scan, logs] = result.roots;
    expect(scan.nodeType).toBe("SCAN TABLE");
    expect(scan.relationName).toBe("users");
    expect(scan.alias).toBe("u");
    expect(scan.scanKind).toBe("seq");
    expect(scan.detail).toBe("SCAN TABLE users AS u");
    expect(scan.raw).toEqual({ id: 2, parent: 0, detail: "SCAN TABLE users AS u" });
    expect(scan.selfTimeMs).toBeNull();
    expect(scan.selfTimePct).toBeNull();
    expect(scan.children).toHaveLength(1);

    const search = scan.children[0];
    expect(search.nodeType).toBe("SEARCH");
    expect(search.relationName).toBe("orders");
    expect(search.indexName).toBe("idx_orders_user");
    expect(search.scanKind).toBe("index");
    expect(search.children).toHaveLength(1);

    const tempTree = search.children[0];
    expect(tempTree.nodeType).toBe("USE TEMP B-TREE");
    expect(tempTree.detail).toBe("USE TEMP B-TREE FOR ORDER BY");
    expect(tempTree.scanKind).toBe("other");

    expect(logs.nodeType).toBe("SCAN TABLE");
    expect(logs.relationName).toBe("logs");
    expect(logs.scanKind).toBe("seq");
    expect(logs.children).toEqual([]);
  });

  it("falls back to raw text on unexpected SQLite row shapes", () => {
    const empty = parseSqlitePlan([]);
    expect(empty.parsed).toBe(false);
    expect(empty.roots).toEqual([]);
    expect(empty.parseError).toContain("no rows");

    const invalid = parseSqlitePlan([
      { id: 1, parent: 0, detail: 42 as unknown as string },
    ]);
    expect(invalid.parsed).toBe(false);
    expect(invalid.roots).toEqual([]);
    expect(invalid.parseError).toBeTruthy();
  });
});

describe("parseExplainResult", () => {
  it("parses PostgreSQL query results from text or json cells", () => {
    const columns = [column("QUERY PLAN")];
    const fromText = parseExplainResult({
      driver: "postgres",
      sourceSql: "SELECT * FROM users",
      explainSql: "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT * FROM users",
      analyze: true,
      columns,
      rows: [[text(JSON.stringify(pgPlan))]],
      durationMs: 12,
      canceled: false,
    });

    expect(fromText.parsed).toBe(true);
    expect(fromText.analyzed).toBe(true);
    expect(fromText.driver).toBe("postgres");
    expect(fromText.sourceSql).toBe("SELECT * FROM users");
    expect(fromText.durationMs).toBe(12);
    expect(fromText.roots[0].nodeType).toBe("Hash Join");

    const fromJson = parseExplainResult({
      driver: "postgres",
      sourceSql: "SELECT 1",
      explainSql: "EXPLAIN (FORMAT JSON) SELECT 1",
      analyze: false,
      columns,
      rows: [[json(JSON.stringify(pgPlan))]],
    });
    expect(fromJson.parsed).toBe(true);
    expect(fromJson.analyzed).toBe(false);
  });

  it("keeps raw PostgreSQL text when parsing fails", () => {
    const plan = parseExplainResult({
      driver: "postgres",
      sourceSql: "SELECT 1",
      explainSql: "EXPLAIN (FORMAT JSON) SELECT 1",
      analyze: false,
      columns: [column("QUERY PLAN")],
      rows: [[text("not json at all")]],
    });
    expect(plan.parsed).toBe(false);
    expect(plan.roots).toEqual([]);
    expect(plan.rawText).toBe("not json at all");
    expect(plan.parseError).toBeTruthy();
  });

  it("parses SQLite EXPLAIN QUERY PLAN rows by column name", () => {
    const columns = [
      column("id"),
      column("parent"),
      column("notused"),
      column("detail"),
    ];
    const plan = parseExplainResult({
      driver: "sqlite",
      sourceSql: "SELECT * FROM users",
      explainSql: "EXPLAIN QUERY PLAN SELECT * FROM users",
      analyze: true,
      columns,
      rows: [
        [i64("2"), i64("0"), i64("0"), text("SCAN TABLE users")],
        [
          i64("4"),
          i64("2"),
          i64("0"),
          text("SEARCH TABLE orders USING INDEX idx_u (user_id=?)"),
        ],
      ],
      durationMs: 2,
    });

    expect(plan.parsed).toBe(true);
    expect(plan.analyzed).toBe(false);
    expect(plan.roots).toHaveLength(1);
    expect(plan.roots[0].nodeType).toBe("SCAN TABLE");
    expect(plan.roots[0].children).toHaveLength(1);
    expect(plan.roots[0].children[0].indexName).toBe("idx_u");
    expect(plan.durationMs).toBe(2);
  });

  it("falls back to raw SQLite output when detail is NULL", () => {
    const plan = parseExplainResult({
      driver: "sqlite",
      sourceSql: "SELECT 1",
      explainSql: "EXPLAIN QUERY PLAN SELECT 1",
      analyze: false,
      columns: [
        column("id"),
        column("parent"),
        column("notused"),
        column("detail"),
      ],
      rows: [[i64("2"), i64("0"), i64("0"), { type: "null" }]],
    });
    expect(plan.parsed).toBe(false);
    expect(plan.parseError).toBeTruthy();
    expect(plan.rawText).toContain("2");
  });
});

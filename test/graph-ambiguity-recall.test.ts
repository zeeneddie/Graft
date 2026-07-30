/**
 * Recall under name ambiguity, and node-id uniqueness within a file.
 *
 * Both guard defects found by measuring rather than reading, on a real
 * devEngine-generated project:
 *
 *  1. A bare-name call whose name is defined in more than one file used to be
 *     dropped. Adding one unused duplicate of `is_valid_placement` to a 13-file
 *     Python project removed 10 of that symbol's 11 call edges, and `callers`
 *     then said "no indexed callers" — a maximal claim from no evidence.
 *  2. Nine sibling `const handlePlayAgain = …` helpers in one test file all
 *     produced the id `path#handlePlayAgain`, so the graph reported one node
 *     and eight functions were unreachable by id.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveEdges } from "../src/graph/resolve.js";
import { extractFile } from "../src/graph/extract.js";
import type { NodeV1 } from "../src/graph/types.js";

function n(id: string, kind: NodeV1["kind"]): NodeV1 {
  const name = id.includes("#") ? id.split("#")[1].split(".").pop()! : id;
  return {
    id, name, kind, path: id.split("#")[0], span: "L1-L1", signature: null,
    exported: true, origin: "ast", body_hash: "h", summary_state: "pending",
    summary: null, crux: null,
  } as NodeV1;
}

test("a duplicate function name elsewhere does not erase a call edge", () => {
  const nodes = [
    n("validator.py", "file"), n("validator.py#is_valid", "function"),
    n("caller.py", "file"), n("caller.py#run", "function"),
  ];
  const raw = [{ source: "caller.py#run", relation: "calls" as const, name: "is_valid", file: "caller.py" }];

  const before = resolveEdges(nodes, raw).filter((e) => e.relation === "calls");
  assert.equal(before.length, 1);
  assert.equal(before[0].confidence, "inferred", "unique name repo-wide");

  // The only change: an unrelated, uncalled second definition of the name.
  const withDuplicate = [...nodes, n("legacy.py", "file"), n("legacy.py#is_valid", "function")];
  const after = resolveEdges(withDuplicate, raw).filter((e) => e.relation === "calls");

  assert.equal(after.length, 2, "the caller must not lose its edge to a duplicate name");
  assert.deepEqual(
    after.map((e) => e.target).sort(),
    ["legacy.py#is_valid", "validator.py#is_valid"],
  );
  assert.ok(after.every((e) => e.confidence === "ambiguous"));
});

test("a same-file definition still wins outright over a duplicate elsewhere", () => {
  const nodes = [
    n("a.py", "file"), n("a.py#helper", "function"), n("a.py#run", "function"),
    n("b.py", "file"), n("b.py#helper", "function"),
  ];
  const calls = resolveEdges(nodes, [
    { source: "a.py#run", relation: "calls", name: "helper", file: "a.py" },
  ]).filter((e) => e.relation === "calls");

  assert.equal(calls.length, 1, "a local match is certain — no candidate list");
  assert.equal(calls[0].target, "a.py#helper");
  assert.equal(calls[0].confidence, "extracted");
});

test("a name matching nothing in the repo is still dropped, not invented", () => {
  const nodes = [n("a.py", "file"), n("a.py#run", "function")];
  const calls = resolveEdges(nodes, [
    { source: "a.py#run", relation: "calls", name: "json_loads_from_stdlib", file: "a.py" },
  ]).filter((e) => e.relation === "calls");
  assert.equal(calls.length, 0);
});

test("sibling definitions sharing a name get distinct node ids", () => {
  // The shape that produced nine collisions: a local helper per test block.
  const src = `
describe('x', () => {
  it('a', () => { const handlePlayAgain = () => 1; handlePlayAgain() })
  it('b', () => { const handlePlayAgain = () => 2; handlePlayAgain() })
  it('c', () => { const handlePlayAgain = () => 3; handlePlayAgain() })
})
`;
  const { nodes } = extractFile("t.test.ts", src, "typescript");
  const ids = nodes.filter((x) => x.name === "handlePlayAgain").map((x) => x.id);

  assert.equal(ids.length, 3, "all three declarations are extracted");
  assert.equal(new Set(ids).size, 3, "and each gets its own id");
  assert.ok(ids.includes("t.test.ts#handlePlayAgain"), "the first keeps the plain id");
  assert.deepEqual(
    ids.slice(1).sort(),
    ["t.test.ts#handlePlayAgain~2", "t.test.ts#handlePlayAgain~3"],
    "only collisions carry a discriminator",
  );
});

test("a file with no name collisions keeps its ids unchanged", () => {
  const { nodes } = extractFile("plain.ts", "export function alpha() {}\nexport function beta() {}\n", "typescript");
  const ids = nodes.filter((x) => x.kind !== "file").map((x) => x.id).sort();
  assert.deepEqual(ids, ["plain.ts#alpha", "plain.ts#beta"]);
});

/**
 * An untyped member call — `x.foo()` where `x`'s type is unknown — names a
 * method and nothing else. Before this guard, matching that name against the
 * repo produced a confident `inferred` edge, and the mistake was systematic:
 * measured on a 229-file repo, 21% of all call edges (907 of 4339) pointed at a
 * method whose name collides with a container or stdlib method. One class's
 * `append` collected 133 callers.
 */
test("an untyped member call is a guess, not an inference", () => {
  const nodes = [
    n("writer.py", "file"), n("writer.py#Batch", "class"), n("writer.py#Batch.append", "method"),
    n("resolver.py", "file"), n("resolver.py#compute", "function"),
  ];
  // `rows.append(x)` on a plain list: viaMember, and no receiver type.
  const calls = resolveEdges(nodes, [
    { source: "resolver.py#compute", relation: "calls", name: "append", viaMember: true, file: "resolver.py" },
  ]).filter((e) => e.relation === "calls");

  assert.equal(calls.length, 1, "the edge is kept — it might really be that method");
  assert.equal(calls[0].confidence, "ambiguous", "but it must not be stated as an inference");
});

test("a same-file untyped member call is a guess too", () => {
  const nodes = [
    n("a.py", "file"), n("a.py#Batch", "class"), n("a.py#Batch.append", "method"), n("a.py#run", "function"),
  ];
  const calls = resolveEdges(nodes, [
    { source: "a.py#run", relation: "calls", name: "append", viaMember: true, file: "a.py" },
  ]).filter((e) => e.relation === "calls");
  assert.equal(calls[0].confidence, "ambiguous", "same file is not a receiver type");
});

test("a plain function call is unaffected", () => {
  const nodes = [
    n("util.py", "file"), n("util.py#helper", "function"),
    n("main.py", "file"), n("main.py#run", "function"),
  ];
  const calls = resolveEdges(nodes, [
    { source: "main.py#run", relation: "calls", name: "helper", file: "main.py" },
  ]).filter((e) => e.relation === "calls");
  assert.equal(calls[0].confidence, "inferred", "a bare call names its target");
});

test("a typed member call keeps its confidence", () => {
  const nodes = [
    n("app.py", "file"), n("app.py#Server", "class"), n("app.py#Server.close", "method"),
    n("main.py", "file"), n("main.py#run", "function"),
  ];
  const calls = resolveEdges(nodes, [
    { source: "main.py#run", relation: "calls", name: "close", viaMember: true, recvType: "Server", file: "main.py" },
  ]).filter((e) => e.relation === "calls");
  assert.equal(calls[0].confidence, "inferred", "knowing the receiver is what makes it evidence");
});

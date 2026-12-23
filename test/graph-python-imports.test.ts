/**
 * Python import resolution.
 *
 * Python names a module, not a path, so neither shape reached the relative-path
 * resolver: `solver.main` does not start with a dot, and `.grid` is dot-prefixed
 * rather than a `./` path. Both were kept as raw module strings — measured on a
 * 13-file project, 14 of 21 import edges pointed at names like `solver.main`
 * while the node was `solver/main.py`, leaving the file-level import graph
 * disconnected for every Python project.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveEdges } from "../src/graph/resolve.js";
import type { NodeV1 } from "../src/graph/types.js";

function f(path: string): NodeV1 {
  return {
    id: path, name: path.split("/").pop()!, kind: "file", path, span: "L1-L1",
    signature: null, exported: true, origin: "ast", body_hash: "h",
    summary_state: "pending", summary: null, crux: null,
  } as NodeV1;
}

const imp = (file: string, specifier: string) =>
  ({ source: file, relation: "imports" as const, specifier, file });

function targetOf(nodes: NodeV1[], file: string, specifier: string): string | undefined {
  return resolveEdges(nodes, [imp(file, specifier)]).find((e) => e.relation === "imports")?.target;
}

const PKG = [f("solver/__init__.py"), f("solver/__main__.py"), f("solver/main.py"), f("solver/grid.py")];

test("absolute dotted module resolves to its file node", () => {
  assert.equal(targetOf(PKG, "solver/__main__.py", "solver.main"), "solver/main.py");
});

test("single-dot relative import resolves to a sibling module", () => {
  assert.equal(targetOf(PKG, "solver/main.py", ".grid"), "solver/grid.py");
});

test("extra dots climb packages rather than becoming path segments", () => {
  const nodes = [...PKG, f("solver/sub/__init__.py"), f("solver/sub/deep.py")];
  assert.equal(targetOf(nodes, "solver/sub/deep.py", "..grid"), "solver/grid.py");
});

test("a package resolves to its __init__.py", () => {
  assert.equal(targetOf(PKG, "solver/main.py", "."), "solver/__init__.py");
  assert.equal(targetOf(PKG, "app.py", "solver"), "solver/__init__.py");
});

test("a src-style layout resolves by unique path suffix", () => {
  const nodes = [f("src/solver/__init__.py"), f("src/solver/main.py"), f("src/app.py")];
  assert.equal(targetOf(nodes, "src/app.py", "solver.main"), "src/solver/main.py");
});

test("an ambiguous suffix keeps the module string instead of picking one", () => {
  const nodes = [f("a/solver/main.py"), f("b/solver/main.py"), f("app.py")];
  assert.equal(targetOf(nodes, "app.py", "solver.main"), "solver.main");
});

test("stdlib and third-party imports stay module strings", () => {
  assert.equal(targetOf(PKG, "solver/main.py", "os.path"), "os.path");
  assert.equal(targetOf(PKG, "solver/main.py", "numpy"), "numpy");
});

test("TypeScript import resolution is untouched", () => {
  const nodes = [f("src/app.ts"), f("src/util.ts")];
  assert.equal(targetOf(nodes, "src/app.ts", "./util"), "src/util.ts");
  assert.equal(targetOf(nodes, "src/app.ts", "react"), "react");
});

test("a stdlib module name never resolves to a repo file", () => {
  // `import logging` inside a package means the standard library (Python 3 has no
  // implicit relative imports). A unique suffix match on `pkg/logging.py` would
  // turn every such import into a confident edge to the wrong file.
  const nodes = [f("pkg/__init__.py"), f("pkg/core.py"), f("pkg/logging.py"), f("types.py")];
  assert.equal(targetOf(nodes, "pkg/core.py", "logging"), "logging");
  assert.equal(targetOf(nodes, "pkg/core.py", "logging.handlers"), "logging.handlers");
  assert.equal(targetOf(nodes, "pkg/core.py", "types"), "types");
  // A relative import of the same name is ours and still resolves.
  assert.equal(targetOf(nodes, "pkg/core.py", ".logging"), "pkg/logging.py");
});

test("a third-party name never resolves to a same-named repo file outside src/", () => {
  // Django's `proj/celery.py` imports the real `celery`; a vendored copy is not ours.
  const nodes = [f("proj/__init__.py"), f("proj/tasks.py"), f("proj/celery.py"),
    f("vendor/x/requests/__init__.py"), f("tests/fixtures/proj/utils.py")];
  assert.equal(targetOf(nodes, "proj/tasks.py", "celery"), "celery");
  assert.equal(targetOf(nodes, "proj/celery.py", "celery"), "celery");
  assert.equal(targetOf(nodes, "proj/tasks.py", "requests"), "requests");
  assert.equal(targetOf(nodes, "proj/tasks.py", "utils"), "utils");
});

test("a relative import resolves only where it points, never by suffix", () => {
  const nodes = [f("pkg/__init__.py"), f("pkg/a.py"), f("vendor/pkg/grid.py"), f("deep/x/grid.py"),
    f("main.py")];
  assert.equal(targetOf(nodes, "pkg/a.py", ".grid"), ".grid");
  assert.equal(targetOf(nodes, "main.py", ".grid"), ".grid");
});

test("a src/ layout below a subfolder still resolves", () => {
  const nodes = [f("backend/src/solver/__init__.py"), f("backend/src/solver/main.py"), f("backend/src/app.py")];
  assert.equal(targetOf(nodes, "backend/src/app.py", "solver.main"), "backend/src/solver/main.py");
});

test("modules removed before 3.12, and `test`, count as stdlib", () => {
  const nodes = [f("tools/parser.py"), f("x/test/__init__.py"), f("x/symbol.py"), f("app.py")];
  for (const name of ["parser", "test", "symbol", "formatter", "binhex"]) {
    assert.equal(targetOf(nodes, "app.py", name), name);
  }
});

test("a project in a subfolder (monorepo, fixture) resolves its own package", () => {
  const nodes = [f("services/api/app/__init__.py"), f("services/api/app/models.py"),
    f("services/api/app/main.py"), f("services/api/tests/test_main.py"),
    f("services/web/app/__init__.py"), f("services/web/app/models.py")];
  assert.equal(targetOf(nodes, "services/api/app/main.py", "app.models"), "services/api/app/models.py");
  assert.equal(targetOf(nodes, "services/api/tests/test_main.py", "app.models"), "services/api/app/models.py");
});

test("a package folder is not a root: its children are not top-level modules", () => {
  // proj/ has __init__.py, so `celery` inside it is the top-level package, not proj/celery.py.
  const nodes = [f("svc/proj/__init__.py"), f("svc/proj/tasks.py"), f("svc/proj/celery.py")];
  assert.equal(targetOf(nodes, "svc/proj/tasks.py", "celery"), "celery");
});

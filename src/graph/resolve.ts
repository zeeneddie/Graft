/**
 * Resolve {@link RawEdge} intents into concrete {@link EdgeV1} edges by matching
 * names/specifiers against the whole-repo node index.
 *
 * Confidence mirrors the SCIP/Graphify model:
 *   - `extracted`: the target is certain — a match within the same file, an
 *     import specifier, or a structural containment.
 *   - `inferred`: the target was resolved by a unique name match across files,
 *     which name-shadowing could in principle fool.
 *   - `ambiguous`: the name is defined in several files and none is same-file.
 *     Every candidate is emitted under this label.
 *
 * We never *guess* which candidate is right — that rule is unchanged. What
 * changed is that we no longer stay silent about the choice: ambiguous matches
 * used to be dropped, which is precision-preserving but indistinguishable from
 * "this symbol has no callers". Measured on a 13-file Python project, adding a
 * single unused duplicate of one function name removed 10 of that symbol's 11
 * call edges, and `callers` then reported "no indexed callers" — the strongest
 * possible statement, from the least possible evidence. Emitting the candidates
 * under `ambiguous` lets a consumer widen (treat them as a blast radius) or
 * narrow (filter to extracted/inferred); a dropped edge allows neither.
 */
import { posix } from "node:path";
import { sep } from "node:path";
import type { EdgeV1, Kind, NodeV1, Relation } from "./types.js";
import type { RawEdge } from "./extract.js";

const IMPORT_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py"];

// Builtin container/value types whose methods are never user-defined symbols in the
// repo. A typed member call on one of these receivers (`deg.set(...)` where
// `recvType` is `Map`) must never fall back to the untyped unique-bare-name path —
// doing so wires it to whatever repo symbol happens to share the method's name
// (e.g. a class's own `.set` method), which is always wrong. RawEdge carries no
// language tag, so this is the union of the TS/TSX and Python builtin lists rather
// than a per-language check; a repo class legitimately named e.g. `dict` colliding
// with the Python builtin is vanishingly rare, and the failure mode in that case is
// just a dropped edge (safe), not a wrong one.
const BUILTIN_CONTAINER_TYPES = new Set([
  // TS/TSX
  "Map", "Set", "WeakMap", "WeakSet", "Array", "Promise", "Object", "Date", "RegExp", "Error",
  // Python
  "dict", "list", "set", "tuple", "str", "frozenset", "bytes",
]);

/** A Go module discovered in the repo: its `module` path from `go.mod` and the repo
 * directory that `go.mod` lives in (posix, `.` for the repo root). A monorepo may hold
 * several — e.g. `backend/go.mod`, `tools/go.mod`. */
export interface GoModule {
  module: string;
  dir: string;
}

export interface ResolveOptions {
  /** The Go modules found in the repo. Enables mapping Go import package paths
   * (`example.com/app/pkg/util`) to the in-repo directory they name, relative to the
   * owning module's `go.mod` location. Empty/absent → Go imports stay external strings. */
  goModules?: GoModule[];
}

export function resolveEdges(
  nodes: NodeV1[],
  rawEdges: RawEdge[],
  opts: ResolveOptions = {},
): EdgeV1[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const globalName = new Map<string, NodeV1[]>();
  const perFileName = new Map<string, Map<string, NodeV1[]>>();
  // Owner-qualified method index: "Owner.method" → candidate method nodes, for
  // typed member-call resolution (recvType + name → a specific class's method).
  const ownerMethod = new Map<string, NodeV1[]>();
  // Go package resolution: dir (posix) → its `.go` file node ids, for import mapping.
  const goFilesByDir = new Map<string, string[]>();
  // Python file node ids, for resolving dotted module names under a src-style layout.
  const pyFileIds: string[] = [];
  const hasGoModules = !!opts.goModules?.length;
  for (const n of nodes) {
    if (n.kind === "file") {
      if (hasGoModules && n.path.endsWith(".go")) {
        const dir = posix.dirname(n.path.split(sep).join("/"));
        push(goFilesByDir, dir, n.id);
      }
      if (n.path.endsWith(".py")) pyFileIds.push(n.id);
      continue;
    }
    push(globalName, n.name, n);
    let fileMap = perFileName.get(n.path);
    if (!fileMap) perFileName.set(n.path, (fileMap = new Map()));
    push(fileMap, n.name, n);
    if (n.kind === "method") {
      const post = n.id.slice(n.id.indexOf("#") + 1);
      const segs = post.split(".");
      if (segs.length >= 2) push(ownerMethod, `${segs[segs.length - 2]}.${segs[segs.length - 1]}`, n);
    }
  }

  // classParents: class/interface name → its declared base-class names, from raw
  // `extends` edges (source id's own name → the base name). Used to walk up an
  // inheritance chain when a receiver's own type has no matching method.
  const classParents = new Map<string, string[]>();
  for (const e of rawEdges) {
    if (e.relation !== "extends" || !e.name) continue;
    const post = e.source.slice(e.source.indexOf("#") + 1);
    const ownName = post.split(".").pop()!;
    push(classParents, ownName, e.name);
  }

  const out: EdgeV1[] = [];
  const seen = new Set<string>();
  const add = (source: string, target: string, relation: Relation, confidence: EdgeV1["confidence"]) => {
    const key = `${source}\0${relation}\0${target}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ source, target, relation, confidence });
  };

  for (const e of rawEdges) {
    if (e.relation === "contains" && e.targetId) {
      add(e.source, e.targetId, "contains", "extracted");
    } else if (e.relation === "imports" && e.specifier) {
      const target =
        hasGoModules && e.file.endsWith(".go")
          ? resolveGoImport(e.specifier, opts.goModules!, goFilesByDir)
          : e.file.endsWith(".py")
            ? resolvePythonImport(e.specifier, e.file, byId, pyFileIds)
            : resolveImport(e.specifier, e.file, byId);
      add(e.source, target, "imports", "extracted");
    } else if (e.relation === "extends" || e.relation === "implements") {
      const kinds: Kind[] = e.relation === "implements" ? ["interface"] : ["class", "interface"];
      const hit = resolveName(e.name!, e.file, kinds, perFileName, globalName);
      // an unresolved base is usually an external/imported type — keep the name.
      if (hit) for (const id of hit.ids) add(e.source, id, e.relation, hit.confidence);
      else add(e.source, e.name!, e.relation, "inferred");
    } else if (e.relation === "calls") {
      if (e.viaMember && e.recvType) {
        const hit = resolveTypedMember(e.recvType, e.name!, e.file, ownerMethod, classParents);
        // Several owners match and none is same-file: still no guess, but the
        // candidates are recorded as `ambiguous` instead of vanishing.
        if (hit) for (const id of hit.ids) add(e.source, id, "calls", hit.confidence);
        else if (hit === null && !BUILTIN_CONTAINER_TYPES.has(e.recvType)) {
          // chain exhausted with zero candidates at every level → fall back to
          // the untyped bare-name path, with the same downgrade: the receiver's
          // type did not lead anywhere, so a name match is a guess.
          const fallback = untypedMemberGuess(
            resolveName(e.name!, e.file, ["method"], perFileName, globalName),
          );
          if (fallback) for (const id of fallback.ids) add(e.source, id, "calls", fallback.confidence);
        }
        // else: recvType is a known builtin container (Map/dict/etc) — its methods
        // are never user-defined repo symbols, so drop rather than wire a bare-name
        // fallback to an unrelated same-named method.
        continue;
      }
      const kinds: Kind[] = e.viaMember ? ["method"] : ["function"];
      const raw = resolveName(e.name!, e.file, kinds, perFileName, globalName);
      // A bare function call names its target. A member call on a receiver we
      // could not type does not — see {@link untypedMemberGuess}.
      const hit = e.viaMember ? untypedMemberGuess(raw) : raw;
      // Still dropped: a name that matches nothing in the repo (an external or
      // builtin call) — that is noise, not a lost dependency.
      if (hit) for (const id of hit.ids) add(e.source, id, "calls", hit.confidence);
    }
  }
  return out;
}

function push<T>(map: Map<string, T[]>, key: string, val: T): void {
  const arr = map.get(key);
  if (arr) arr.push(val);
  else map.set(key, [val]);
}

/**
 * Resolve a bare symbol name: same-file match first (certain → `extracted`),
 * else a unique cross-file match (→ `inferred`), else every cross-file
 * candidate (→ `ambiguous`), else null (unknown).
 *
 * Returning all candidates rather than null is what keeps an ambiguous name
 * from silently erasing a symbol's callers. We are still not guessing — the
 * edges carry `ambiguous`, so a consumer can weigh them or filter them out,
 * which it cannot do with an edge that was never emitted.
 */
function resolveName(
  name: string,
  file: string,
  kinds: Kind[],
  perFileName: Map<string, Map<string, NodeV1[]>>,
  globalName: Map<string, NodeV1[]>,
): { ids: string[]; confidence: EdgeV1["confidence"] } | null {
  const local = (perFileName.get(file)?.get(name) ?? []).filter((n) => kinds.includes(n.kind));
  if (local.length) return { ids: [local[0].id], confidence: "extracted" };
  const global = (globalName.get(name) ?? []).filter((n) => kinds.includes(n.kind));
  if (global.length === 1) return { ids: [global[0].id], confidence: "inferred" };
  if (global.length > 1) return { ids: global.map((n) => n.id), confidence: "ambiguous" };
  return null;
}

/**
 * Downgrade a member call whose receiver we could not type.
 *
 * `x.foo()` where `x`'s type is unknown tells us the *method name* and nothing
 * about the owner. Matching that name against the repo and calling the result
 * `inferred` states a fact the evidence does not support, and the mistake is
 * systematic rather than occasional: every `list.append(...)`,
 * `file.close(...)` and `thread.start(...)` lands on whichever repo class
 * happens to define a method of that name.
 *
 * Measured on a 229-file Python/TS repo before this change: **21% of all call
 * edges** (907 of 4339) pointed at a method whose name collides with a
 * container or stdlib method. One class's `append` collected 133 callers, four
 * unrelated `close` methods collected ~115 each, and 88 distinct files gained a
 * dependent they do not have. Downstream that inflated the measured blast
 * radius of a change by roughly 2x (median 11 -> 5 once the class is removed).
 *
 * The guard graft already has — {@link BUILTIN_CONTAINER_TYPES} — only fires
 * when the receiver's type IS known, which is exactly not this case.
 *
 * The edge is kept, not dropped: the call might really be that method, and
 * dropping it would repeat the silent-recall-loss mistake. It is labelled a
 * guess so a consumer can weigh it. Same-file matches are downgraded too;
 * `self.foo()` and `this.foo()` do not come through here, because the walk
 * resolves those to a receiver type.
 */
function untypedMemberGuess(
  hit: { ids: string[]; confidence: EdgeV1["confidence"] } | null,
): { ids: string[]; confidence: EdgeV1["confidence"] } | null {
  return hit ? { ids: hit.ids, confidence: "ambiguous" } : null;
}

/**
 * Resolve a typed member call (`recvType.name`) against the owner-qualified method
 * index, walking the receiver's extends chain when its own type has no match.
 *
 * Returns:
 *   - `{ ids: [one], confidence }` — resolved: a single candidate at some owner level
 *     (or the same-file one among several).
 *   - `{ ids: [all], confidence: "ambiguous" }` — several candidates at some owner
 *     level and none is same-file. We still refuse to guess *which* one, and we do
 *     NOT continue up the chain past this level; but the candidates are returned so
 *     the edge exists and is labelled, rather than disappearing without trace.
 *   - `null` — the whole chain (recvType + ancestors, breadth-first, depth ≤ 3,
 *     cycle-guarded) had zero candidates at every level; caller may fall back to
 *     the untyped bare-name path.
 */
function resolveTypedMember(
  recvType: string,
  name: string,
  file: string,
  ownerMethod: Map<string, NodeV1[]>,
  classParents: Map<string, string[]>,
): { ids: string[]; confidence: EdgeV1["confidence"] } | null {
  const MAX_DEPTH = 3;
  const visited = new Set<string>([recvType]);
  let frontier = [recvType];
  for (let depth = 0; depth <= MAX_DEPTH && frontier.length; depth++) {
    for (const type of frontier) {
      const candidates = ownerMethod.get(`${type}.${name}`);
      if (!candidates || candidates.length === 0) continue; // try next ancestor
      if (candidates.length === 1) {
        const c = candidates[0];
        return { ids: [c.id], confidence: c.path === file ? "extracted" : "inferred" };
      }
      const sameFile = candidates.find((c) => c.path === file);
      if (sameFile) return { ids: [sameFile.id], confidence: "extracted" };
      // several, none same-file — record them all, labelled; still no guess, and
      // still no walk further up the chain.
      return { ids: candidates.map((c) => c.id), confidence: "ambiguous" };
    }
    const next: string[] = [];
    for (const type of frontier) {
      for (const parent of classParents.get(type) ?? []) {
        if (visited.has(parent)) continue;
        visited.add(parent);
        next.push(parent);
      }
    }
    frontier = next;
  }
  return null; // chain exhausted, no candidate anywhere
}

/**
 * Resolve a module specifier to a file node id when it points inside the repo;
 * otherwise return the raw specifier (external package or unresolved path).
 */
/**
 * Resolve a Python import to an in-repo file node.
 *
 * Python names a *module*, not a path: `from solver.main import x` yields the
 * specifier `solver.main`, and `from .grid import y` yields `.grid`. Neither
 * shape reaches {@link resolveImport}'s relative-path logic — the first does not
 * start with a dot, and the second is dot-*prefixed* rather than a `./` path, so
 * joining it as a path produces `solver/.grid`. Both therefore fell through and
 * were kept as raw module strings: measured on a 13-file project, 14 of 21
 * import edges pointed at `solver.main` while the node was `solver/main.py`, so
 * the file-level import graph was disconnected for every Python project.
 *
 * Leading dots are levels, not path segments: one dot is the current package,
 * each further dot climbs one more. A package resolves to its `__init__.py`.
 * Repo-root layouts match by exact id; a `src/`-style layout falls back to a
 * *unique* path-suffix match — non-unique keeps the module string rather than
 * picking one, and the import edge is emitted either way, so nothing is lost by
 * declining to guess.
 */
function resolvePythonImport(
  spec: string,
  file: string,
  byId: Map<string, NodeV1>,
  pyFileIds: string[],
): string {
  const fileDir = posix.dirname(file.split(sep).join("/"));
  const relative = spec.match(/^(\.+)([\w.]*)$/);

  let modulePath: string;
  if (relative) {
    let dir = fileDir;
    for (let i = 1; i < relative[1].length; i++) dir = posix.dirname(dir);
    const tail = relative[2].split(".").filter(Boolean).join("/");
    modulePath = tail ? posix.normalize(posix.join(dir, tail)) : dir;
  } else {
    modulePath = spec.split(".").join("/");
  }

  const candidates = [`${modulePath}.py`, `${modulePath}/__init__.py`];
  for (const c of candidates) if (byId.has(c)) return c;

  const suffixHits = pyFileIds.filter((id) => candidates.some((c) => id.endsWith("/" + c)));
  if (suffixHits.length === 1) return suffixHits[0];

  return spec; // stdlib / third-party, or ambiguous — keep the module string
}

function resolveImport(spec: string, file: string, byId: Map<string, NodeV1>): string {
  if (!spec.startsWith(".")) return spec;
  const dir = posix.dirname(file.split(sep).join("/"));
  const base = posix.normalize(posix.join(dir, spec));
  const noExt = base.replace(/\.(js|jsx|mjs|cjs|ts|tsx|py)$/, "");
  const candidates = [
    base,
    ...IMPORT_EXTS.map((e) => noExt + e),
    ...IMPORT_EXTS.map((e) => `${noExt}/index${e}`),
  ];
  for (const c of candidates) if (byId.has(c)) return c;
  return spec;
}

/**
 * Resolve a Go import package path to an in-repo file node when it points inside one of
 * the repo's modules; otherwise return the raw specifier (stdlib or third-party package).
 *
 * Go imports name a *package* (a directory), not a file. The package path is relative to
 * the owning module's path, so the in-repo directory is `<module go.mod dir>/<subpath>`.
 * This handles a `go.mod` anywhere in the tree — repo root or a subdirectory (monorepo).
 * When several modules' paths prefix the spec, the longest (most specific) wins. A package
 * dir may hold several `.go` files; we pick a deterministic representative (lowest id).
 */
function resolveGoImport(spec: string, modules: GoModule[], filesByDir: Map<string, string[]>): string {
  let best: { mod: GoModule; subpath: string } | null = null;
  for (const mod of modules) {
    let subpath: string | null = null;
    if (spec === mod.module) subpath = "";
    else if (spec.startsWith(mod.module + "/")) subpath = spec.slice(mod.module.length + 1);
    if (subpath === null) continue;
    if (!best || mod.module.length > best.mod.module.length) best = { mod, subpath };
  }
  if (!best) return spec; // stdlib / third-party — keep the package path

  const dir = posix.normalize(posix.join(best.mod.dir, best.subpath));
  const files = filesByDir.get(dir);
  if (!files || files.length === 0) return spec;
  return [...files].sort()[0];
}

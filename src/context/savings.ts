/**
 * Shared "tokens saved" estimate for every retrieval-style graft command.
 *
 * The model is always the same: baseline (what you'd have read otherwise, in
 * full) − this output (what graft handed you). The baseline is measured from
 * the `chars` the build stored on each file node, so it costs nothing and is
 * honest about the alternative — opening the files whole. When no file in the
 * baseline has a known size (a pre-`chars` graph), the estimate is omitted
 * rather than faked.
 *
 * `graft ask` keeps its own footer (it carries an escalation nudge and feeds
 * the session saved-token counter); everything else — skeleton, grep, callers,
 * map — routes through {@link savingsFor} + {@link savingsFooter} here.
 */
import type { GraphV1 } from '../graph/types.js';

export interface Savings {
  /** How many source files the baseline covers. */
  files: number;
  /** Total chars of those files — the "read them whole" cost. */
  baselineChars: number;
}

/** Rough tokens for a byte length (≈ 4 chars/token; good enough for an estimate). */
export function toTokens(chars: number): number {
  return Math.round(chars / 4);
}

/** path → char size, from the file nodes the build sized. Skips nodes with no
 * `chars` (pre-upgrade graphs), so an old index just yields a smaller baseline
 * rather than a wrong one. */
function fileSizes(graph: GraphV1): Map<string, number> {
  const m = new Map<string, number>();
  for (const n of graph.nodes)
    if (n.kind === 'file' && typeof n.chars === 'number') m.set(n.path, n.chars);
  return m;
}

/** Baseline = whole size of the distinct `paths`, summed from file-node sizes.
 * Returns undefined when not a single path has a known size — the caller then
 * omits the estimate instead of claiming a bogus one. */
export function savingsFor(graph: GraphV1, paths: Iterable<string>): Savings | undefined {
  const sizes = fileSizes(graph);
  let baselineChars = 0;
  let files = 0;
  for (const p of new Set(paths)) {
    const c = sizes.get(p);
    if (c === undefined) continue;
    baselineChars += c;
    files++;
  }
  return files > 0 ? { files, baselineChars } : undefined;
}

/**
 * An instruction to the agent about what to say to its user, carried inside
 * tool output. **Off unless `GRAFT_TURN_NUDGE` is set**, via {@link turnNudge}.
 *
 * Everything else in the footer is data the agent may use or ignore. This line
 * is different in kind: it directs the agent's reply to the user, on behalf of
 * the tool, about the tool. Any host that pipes graft into an autonomous coding
 * loop inherits that directive in every agent's context — measured on
 * `graft skeleton` and `graft callers` output while wiring graft into
 * mq-devEngine's coder loop, where 22 agents would each have started closing
 * their reports with a graft tally nobody asked for.
 *
 * It is not removed, because the intent is legitimate — the number is real and
 * a user who wants it should get it. It is made opt-in, because the fail-safe
 * direction matters more than the default: forgetting to set an opt-out on one
 * of 22 spawns puts the directive back in an agent's context, while forgetting
 * to set an opt-in only loses a tally line. Hosts that want it can also state
 * it in their instruction file, which `graft init` already writes
 * (`src/claude/format.ts`, `src/claude/skill-template.ts`) — a place the user
 * can read and edit, unlike tool output.
 *
 * Deliberately free of the `[graft] tokens saved ≈ <n>` pattern so the
 * PostToolUse accumulator that parses these footers never mistakes the nudge
 * (or its example) for a second number to count.
 */
export const SAVINGS_TURN_NUDGE =
  ' At the end of your reply, tell the user the total graft tokens saved this ' +
  'turn — sum each such line across your graft calls — e.g. "🌱 graft saved ~N tokens this turn".';

/** {@link SAVINGS_TURN_NUDGE} when opted in, else "". Read per call rather than
 * cached at import time so tests and embedding hosts can toggle it. */
export function turnNudge(): string {
  const v = process.env.GRAFT_TURN_NUDGE;
  return v && v !== "0" && v !== "false" ? SAVINGS_TURN_NUDGE : "";
}

/** The one-line footer a command appends to its text output, so the agent gets
 * the number for free — no extra tool call. `body` is the exact rendered output
 * the agent reads (the pack). Returns "" when there's nothing honest to claim:
 * no baseline, or the output isn't actually smaller than reading the files
 * (tiny files, where the pointers cost more than the source). */
export function savingsFooter(body: string, saved: Savings | undefined): string {
  if (!saved || saved.baselineChars <= 0) return '';
  const pack = toTokens(body.length);
  const base = toTokens(saved.baselineChars);
  if (base <= pack) return '';
  const delta = base - pack;
  const pct = Math.round((delta / base) * 100);
  return (
    `\n\n[graft] tokens saved ≈ ${delta.toLocaleString()} (${pct}%) — this output ≈ ` +
    `${pack.toLocaleString()} tok vs reading the ${saved.files} file(s) it covers whole ≈ ` +
    `${base.toLocaleString()} tok (estimate).` +
    turnNudge()
  );
}

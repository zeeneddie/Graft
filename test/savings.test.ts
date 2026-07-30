/**
 * Tests for the shared "tokens saved" estimate ({@link savingsFor} +
 * {@link savingsFooter}) that every retrieval-style command routes through.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { savingsFor, savingsFooter, toTokens } from '../src/context/savings.js';
import type { GraphV1, NodeV1 } from '../src/graph/types.js';

function fileNode(path: string, chars?: number): NodeV1 {
  return {
    id: path,
    name: path,
    kind: 'file',
    path,
    span: 'L1-L1',
    signature: null,
    exported: true,
    origin: 'ast',
    body_hash: '',
    summary_state: 'pending',
    summary: null,
    crux: null,
    chars,
  };
}

function graphOf(nodes: NodeV1[]): GraphV1 {
  return { meta: { version: 1, nodeCount: nodes.length, edgeCount: 0, languages: [] }, nodes, edges: [] };
}

test('savingsFor: sums the sizes of the distinct baseline files', () => {
  const g = graphOf([fileNode('a.ts', 400), fileNode('b.ts', 600)]);
  const s = savingsFor(g, ['a.ts', 'b.ts', 'a.ts']); // duplicate a.ts counted once
  assert.deepEqual(s, { files: 2, baselineChars: 1000 });
});

test('savingsFor: skips files with no known size, returns undefined when none are sized', () => {
  const g = graphOf([fileNode('a.ts'), fileNode('b.ts', 800)]);
  assert.deepEqual(savingsFor(g, ['a.ts', 'b.ts']), { files: 1, baselineChars: 800 });
  assert.equal(savingsFor(graphOf([fileNode('a.ts')]), ['a.ts']), undefined);
  assert.equal(savingsFor(g, ['missing.ts']), undefined);
});

test('savingsFooter: reports saved tokens and percent when the output is smaller', () => {
  const body = 'x'.repeat(40); // ≈ 10 tok
  const footer = savingsFooter(body, { files: 2, baselineChars: 8000 }); // baseline ≈ 2000 tok
  assert.match(footer, /tokens saved ≈ [\d,]+ \(\d+%\)/);
  assert.match(footer, /2 file\(s\)/);
  const base = toTokens(8000);
  assert.ok(footer.includes((base - toTokens(body.length)).toLocaleString()));
  // The measurement is data; it always ships. The instruction telling the agent
  // what to say to its user does not — see the opt-in tests below.
  assert.doesNotMatch(footer, /end of your reply/i);
  // Exactly one "[graft] tokens saved ≈ <n>" token — the PostToolUse
  // accumulator sums every such match, so a stray one double-counts.
  assert.equal((footer.match(/\[graft\] tokens saved ≈ [\d,]+/g) ?? []).length, 1);
});

/**
 * The footer used to end with an instruction addressed to the agent about what
 * to say to its user. Wiring graft into an autonomous coding loop inherits that
 * directive in every agent's context, so it is opt-in via `GRAFT_TURN_NUDGE`.
 */
test('savingsFooter: the turn nudge is off by default and opt-in via env', () => {
  const body = 'x'.repeat(40);
  const saved = { files: 2, baselineChars: 8000 };
  const previous = process.env.GRAFT_TURN_NUDGE;
  try {
    delete process.env.GRAFT_TURN_NUDGE;
    assert.doesNotMatch(savingsFooter(body, saved), /end of your reply/i);

    for (const off of ['0', 'false', '']) {
      process.env.GRAFT_TURN_NUDGE = off;
      assert.doesNotMatch(savingsFooter(body, saved), /end of your reply/i, `"${off}" must not enable it`);
    }

    process.env.GRAFT_TURN_NUDGE = '1';
    const on = savingsFooter(body, saved);
    assert.match(on, /end of your reply/i);
    assert.match(on, /graft saved ~N tokens this turn/);
    // Opting in still must not create a second countable number.
    assert.equal((on.match(/\[graft\] tokens saved ≈ [\d,]+/g) ?? []).length, 1);
  } finally {
    if (previous === undefined) delete process.env.GRAFT_TURN_NUDGE;
    else process.env.GRAFT_TURN_NUDGE = previous;
  }
});

test('savingsFooter: stays silent when there is nothing honest to claim', () => {
  assert.equal(savingsFooter('anything', undefined), '');
  assert.equal(savingsFooter('anything', { files: 1, baselineChars: 0 }), '');
  // Baseline no bigger than the output itself (tiny file) → no claim.
  assert.equal(savingsFooter('x'.repeat(1000), { files: 1, baselineChars: 40 }), '');
});

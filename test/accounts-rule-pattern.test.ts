import assert from "node:assert/strict";
import { test } from "node:test";
import { compileRulePattern, maxRulePattern, regexBudget } from "../src/apps/accounts/rule-pattern.ts";

const match = (pattern: string, text: string) => compileRulePattern(pattern)(text, regexBudget());

test("Accounts regex syntax searches original details; anchors, escapes and ASCII case behave as documented", () => {
  const pattern = "^AMAZON MKTPLACE EXAMPLE[0-9]+$";
  assert.equal(match(pattern, "amazon mktplace example456"), true);
  for (const text of [" AMAZON MKTPLACE EXAMPLE456", "AMAZON  MKTPLACE EXAMPLE456", "AMAZON MKTPLACE EXAMPLE456\n", "AMAZON MKTPLACE EXAMPLE４５６"]) {
    assert.equal(match(pattern, text), false, JSON.stringify(text));
  }
  assert.equal(match("MKTPLACE EXAMPLE\\d+", "posted: AMAZON MKTPLACE EXAMPLE456 pending"), true);
  assert.equal(match("^a.+z$", "a\nz"), false);
  assert.equal(match("^a\\s+z$", "a\r\n\tz"), true);
  assert.equal(match("^a\\n\\t\\.\\[\\*\\]\\\\z$", "a\n\t.[*]\\z"), true);
  assert.equal(match("^CAFé$", "café"), true);
  assert.equal(match("^CAFé$", "cafe\u0301"), false, "no Unicode normalization");
  assert.equal(match("^CAFé$", "CAFÉ"), false, "case folding only covers ASCII letters");
  assert.equal(match("^X.Y$", "x🧪y"), true, "dot consumes one code point");
  assert.equal(match("^[🧪\\-]$", "🧪"), true);
});

test("Accounts flat regex matcher agrees with the corresponding native syntax on a synthetic corpus", () => {
  // V8 is only a test oracle for this small fixed ASCII grammar and input set.
  // Check concatenation and interactions between all allowed quantifiers and anchors.
  const atoms = ["A", "b", "[a-b0-9]", "[^b]", ".", "\\d", "\\s", "\\w"];
  const texts = ["", "A", "Ab", "aa", "AAb", " 0a", "B\t", "bba", "a\r\n", "99bbBAX", "a.a", "A\nb", "_", "baaa", "xxx", "9"];
  for (const a of atoms) for (const b of atoms) for (const quantifier of ["", "?", "*", "+"]) {
    for (const [start, end] of [["", ""], ["^", ""], ["", "$"], ["^", "$"]]) {
      for (const source of [start + a + quantifier + b + end, start + a + b + quantifier + end]) {
        const matcher = compileRulePattern(source), expected = new RegExp(source, "i");
        for (const text of texts) assert.equal(matcher(text, regexBudget()), expected.test(text), `${source} on ${JSON.stringify(text)}`);
      }
    }
  }
});

test("Accounts rejects unsupported or malformed regex syntax and non-consuming patterns", () => {
  for (const [pattern, error] of [
    [null, /single-line regex/], ["    ", /single-line regex/], ["a\nb", /single-line regex/],
    ["\uD800", /single-line regex/], ["x".repeat(maxRulePattern + 1), /single-line regex/],
    ["(a+)+$", /Groups/], ["(?<=a)b", /Groups/], ["a|b", /alternatives/], ["x{99999999}", /repeats/],
    ["[0-9", /closed/], ["[]", /non-empty/], ["[z-a]", /ascending/], ["[a-9]", /ASCII/],
    ["a++", /once/], ["a+?", /once/], ["a^b", /start/], ["a$b", /end/], ["\\1", /Backreferences/],
    ["a\\", /escapes/], ["[\\d]", /inside brackets/], ["^.*$", /empty text/], ["a?b*", /empty text/],
  ] as const) assert.throws(() => compileRulePattern(pattern), error, String(pattern));
});

test("Accounts regex bounds matching work even for many repeats or large classes", () => {
  // These flat repeat chains cause an exponential number of paths with backtracking.
  // The Accounts matcher only reads neighboring DP states and charges the full cost up front.
  const source = "a*".repeat(70) + "[bc]$";
  const negative = "a".repeat(1_000);
  const testPattern = compileRulePattern(source);
  const charges: number[] = [];
  assert.equal(testPattern(negative, work => charges.push(work)), false);
  assert.deepEqual(charges, [1_001, 1_001 * (source.length + 2)]);
  assert.equal(testPattern(negative.slice(1) + "b", regexBudget()), true);
  const spend = regexBudget();
  assert.throws(() => { for (let i = 0; i < 100; i++) testPattern(negative, spend); }, /work limit.*literal prefix/);
  const withPrefix = compileRulePattern("^FIXTURE [0-9]+$");
  const rejectBudget = regexBudget();
  assert.equal(withPrefix(negative, work => assert.equal(work, "FIXTURE ".length + 1)), false);
  for (let i = 0; i < 50_000; i++) assert.equal(withPrefix(negative, rejectBudget), false,
    "an anchored literal prefix can cheaply discard even a full ledger of long unrelated descriptions");
});

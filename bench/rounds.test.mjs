import { test } from "node:test";
import assert from "node:assert/strict";
import { controlRef, runReviewTask, startReviewCase, summarizeReviews } from "./rounds.mjs";

test("review refs reject deleted, ambiguous and detached labels", () => {
  const content = '- button "Save note" [ref=15]\n+ button "Save note" [ref=9]\n';
  assert.equal(controlRef(content, "Save note"), "@9");
  assert.equal(controlRef('  textbox [ref=4]\n    text "Note"', "Note"), "@4");
  assert.equal(controlRef('container\n  text "Note"\n  textbox [ref=7]', "Note"), "@7");
  assert.throws(() => controlRef('text "Note"\ntextbox [ref=7]', "Note"));
  assert.throws(() => controlRef('container\n  text "Note"\n  textbox [ref=7]\n  textbox [ref=8]', "Note"));
  assert.throws(() => controlRef(content + 'button "Save note" [ref=10]', "Save note"));
  assert.throws(() => controlRef('button [ref=3]\ntext "Save note"', "Save note"));
});

test("review requires exactly one write, matching key and server-generated receipt", async () => {
  const q = await startReviewCase(73);
  try {
    const visit = async () => fetch(q.url, {method:"POST", body: JSON.stringify({id:q.selected, note:q.note})});
    assert.equal(new URL(q.url).hostname, "127.0.0.1");
    assert.throws(() => q.verify("ACK-000"));
    const receipt = await (await visit()).text();
    assert.equal(q.verify(receipt), 1);
    assert.throws(() => q.verify("another record"));
    assert.equal((await visit()).status, 409);
    assert.throws(() => q.verify(receipt));
  } finally { await q.close(); }
});

test("review halts immediately on takeover, without cleanup or another command", async () => {
  let calls = 0;
  await assert.rejects(runReviewTask({
    seed: 1, delta: false,
    async execute() {
      calls++;
      return {exitCode:1, stdout:"", stderr:"EGO_TASK_SPACE_USER_IN_CONTROL"};
    },
  }), /User intervention/);
  assert.equal(calls,1);
});

test("review report keeps estimation explicit and counts observations without cleanup", () => {
  const report = summarizeReviews([{ writes:1, cleanupMs:9000, observations:[
    {action:"open",text:"One",ms:10}, {action:"confirm",text:"Two",ms:42},
  ]}], "builtin");
  assert.equal(report.isEstimate, true);
  assert.equal(report.latencyMs.totalMs,52);
  assert.equal(report.turns, 2);
  assert.equal(report.tokens, report.byTurn.open.tokens + report.byTurn.confirm.tokens);
});

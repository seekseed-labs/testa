import assert from "node:assert/strict";
import {test} from "node:test";
import {pageFind} from "./page-find.mjs";
import {installRoundHelpersOn} from "./ego-shim.mjs";

const content = [
  '[p1 "Tasks"]', 'root "Tasks"', '  main',
  '    table "Open tickets" rows=3 cols=2',
  '      rowGroup', '        row', '          columnHeader "Code"', '          columnHeader "Action"',
  '      row', '        cell "青-27"', '        cell "Open 青-27"', '          button "Open 青-27" [ref=2]',
  '      row', '        cell "青-270"', '        cell "Open"', '          button "Open" [ref=3]',
  '    table "Completed"', '      row', '        columnHeader "Archive"',
  '      row', '        cell "青-27"', '        cell "Closed"', '          button "Delete" disabled [ref=4]',
  '    link "Directory" url="/url-only"',
  '    paragraph', '      text "Unbound"', '    button "Neighbor" [ref=5]',
  '    list', '      listItem', '        strong', String.raw`          text "Résumé \"east\" C:\\tickets [ref=77]"`,
  '        button "编辑" [ref=6]', '      listItem', '        button "Remove" [ref=7]',
  '    textField "Email" placeholder="Work email" value="Jane" desc="Required for review" [ref=8]',
].join("\n");
const page = { snapshot: async opts => {
  assert.deepEqual(opts, {scope:"full_page",includeStableLocator:false});
  return content;
}};

test("pageFind: one ordinary snapshot, distinct contextual rows, no unrelated refs", async () => {
  const host = {};
  installRoundHelpersOn(host, {});
  let calls = 0;
  const res = await host.pageFind({ snapshot(opts) { calls++; return page.snapshot(opts); } }, "青-27", {exact:true});
  assert.equal(calls, 1);
  assert.equal(res.groups, 2);
  assert.equal(res.sourceTruncated, false);
  assert.equal(res.nextOffset, null);
  assert.equal(res.oversized, 0);
  assert.equal(res.excerpts.length, 2);
  assert.match(res.excerpts[0], /Open tickets[\s\S]+columnHeader "Code"[\s\S]+columnHeader "Action"[\s\S]+button "Open 青-27" \[ref=2\]/);
  assert.doesNotMatch(res.excerpts[0], /青-270|Archive|Delete|ref=3/);
  assert.match(res.excerpts[1], /Completed[\s\S]+Archive[\s\S]+disabled \[ref=4\]/);
  assert.doesNotMatch(res.excerpts[1], /Code|Open tickets/);
  const first = await pageFind(page, "青-27", {limit:1});
  assert.equal(first.groups, 3);
  assert.equal(first.nextOffset, 1);
  const next = await pageFind(page, "青-27", {offset:first.nextOffset});
  assert.equal(next.nextOffset, null);
  assert.match(next.excerpts[0], /青-270[\s\S]+\[ref=3\]/);
});

test("pageFind: quoted fields, literal punctuation, surrounding actions and protected boundaries", async () => {
  const items = await pageFind(page,'Résumé "east" C:\\tickets');
  assert.equal(items.groups, 1);
  assert.match(items.excerpts[0], /编辑.+\[ref=6\]/);
  assert.doesNotMatch(items.excerpts[0], /Remove|Neighbor/);
  for (const text of ["url-only", "ref=8", "button", "disabled", "[.*]", "jane"]) {
    assert.equal((await pageFind(page, text)).groups, 0);
  }
  for (const text of ["Work email", "Jane", "Required for review"]) {
    assert.equal((await pageFind(page, text, {exact:true})).groups, 1);
  }
  const plain = await pageFind(page, "Unbound");
  assert.doesNotMatch(plain.excerpts[0], /Neighbor|ref=/);
});

test("pageFind: bounds and partial coverage are explicit, complete lines only", async () => {
  const clipped = { snapshot: async opts => {
    assert.equal(opts.scope, "only_within_viewport");
    return 'root\n  row\n    cell "A' + 'B'.repeat(400) + '"\n    button "Open" [ref=1]\n  row\n    cell "A"\n    button "Close" [ref=2]\n[truncated]';
  }};
  const res = await pageFind(clipped, "A", {maxChars:128,scope:"only_within_viewport"});
  assert.equal(res.scope, "only_within_viewport");
  assert.equal(res.sourceTruncated, true);
  assert.equal(res.oversized, 1);
  assert.equal(res.groups, 2);
  assert.equal(res.excerpts.length, 1);
  assert.match(res.excerpts[0], /Close.+\[ref=2\]/);
  assert.doesNotMatch(res.excerpts[0], /Open/);
  const small = await pageFind(page, "青-27", {maxChars:300});
  assert.equal(small.nextOffset, 1);
  assert.equal(small.excerpts.length, 1);
  assert.ok(small.excerpts[0].length <= 300);
});

test("pageFind: reject invalid inputs before any page access and surface navigation errors", async () => {
  const dummy = { snapshot() { throw Error("should not read"); } };
  for (const bad of ["", "   ", null, /unsafe/, "a\nb", "a".repeat(1025)]) {
    await assert.rejects(pageFind(dummy, bad), TypeError);
  }
  for (const opts of [{limit:0},{offset:-1},{limit:1.2},{maxChars:10},{maxChars:70000}]) {
    await assert.rejects(pageFind(dummy, "A", opts), RangeError);
  }
  for (const opts of [null, [], {match:"A"}, {exact:1}, {scope:"subtree"}]) {
    await assert.rejects(pageFind(dummy, "A", opts), TypeError);
  }
  await assert.rejects(pageFind({snapshot(){throw Error("paused");}}, "A"), /paused/);
});

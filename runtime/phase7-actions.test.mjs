import test from "node:test";
import assert from "node:assert/strict";
import { createRoundHelpers } from "./ego-shim.mjs";
import { createFramePointerGuard, prepareFramePointer } from "./frame-pointer.mjs";

const { smartSubmit } = createRoundHelpers({});

test("submit dispatch, explicit confirmation, negative result and lost verification stay distinct", async () => {
  const events = [];
  const page = {
    async cdp(name) { return name.includes("Receipt") ? { domMutations: 1 } : {}; },
    async click(sel) { events.push(sel); },
    async fill(sel) { events.push(sel); },
    async press(sel, key) { events.push([sel, key]); },
  };
  const opts = { submitSelector: "#save", settleMs: 0 };
  await assert.rejects(smartSubmit(page), /explicit submitSelector/);
  await assert.rejects(smartSubmit(page, {fields: {"#field": "x"}, verify: "bad"}), /verify/);
  await assert.rejects(smartSubmit(page, {fields: {"#field": "x"}, submitSelector: "  "}), /selector/);
  assert.deepEqual(events, []);
  for (const [verify, outcome, verified, ok] of [
    [undefined, "dispatched", null, true],
    [async (p, receipt) => p === page && receipt.domMutations === 1, "confirmed", true, true],
    [async () => false, "not_confirmed", false, false],
    [async () => "true", "not_confirmed", false, false],
    [async () => { throw Error("observation timed out"); }, "verification_failed", null, false],
  ]) {
    const result = await smartSubmit(page, { ...opts, verify });
    assert.deepEqual([result.outcome, result.verified, result.ok, result.via], [outcome, verified, ok, "click"]);
  }
  assert.deepEqual(events, Array(5).fill("#save"));
  const viaKey = await smartSubmit(page, { fields: { "#query": "q" }, settleMs: 0 });
  assert.equal(viaKey.via, "press");
  assert.deepEqual(events.slice(5), ["#query", ["#query", "Enter"]]);
});

test("submit helper never retries an ambiguous action or masks takeover", async () => {
  const actions = [];
  const opts = { fields: { "#name": "A" }, submitSelector: "#save", settleMs: 0 };
  const page = {
    async cdp() { return {}; },
    async click(sel) { actions.push(sel); },
    async fill(sel) { actions.push(sel); throw Error("disconnected"); },
    async selectOption() { actions.push("select"); },
  };
  await assert.rejects(smartSubmit(page, opts), /disconnected/);
  assert.deepEqual(actions, ["#name"]);
  page.fill = async () => {};
  const cancel = Object.assign(Error("takeover"), { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" });
  await assert.rejects(smartSubmit(page, { ...opts, verify() { throw cancel; } }), e => e === cancel);
  assert.deepEqual(actions, ["#name", "#save"]);
  page.cdp = async () => { throw Error("EGO_AGENT_PAUSED"); };
  await assert.rejects(smartSubmit(page, opts), /EGO_AGENT_PAUSED/);
  assert.equal(actions.length, 2);
});

test("frame checks bind to the resolved owner, proper space, matching session and fresh gesture", async () => {
  const guard = createFramePointerGuard();
  const call = (method, params, sessionId = "top", space = 7) => guard.request({ id: 1, sessionId, method, params }, space);
  const lookup = () => {
    call("DOM.getFrameOwner", { frameId: "fi" });
    guard.reply({ id: 1, sessionId: "other", result: { backendNodeId: 5 } });
    assert.equal(guard.pending, true);
    guard.reply({ id: 1, sessionId: "top", result: { backendNodeId: 6 } });
    assert.equal(guard.pending, false);
  };
  const resolve = { backendNodeId: 6, objectGroup: "ego-browser" };
  const move = { type: "mouseMoved", x: 51, y: 15 };
  const press = { type: "mousePressed", x: 51, y: 15 };
  lookup();
  assert.equal(call("DOM.getBoxModel", { backendNodeId: 6 }), undefined);
  call("Input.dispatchMouseEvent", move);
  assert.equal(call("Input.dispatchMouseEvent", press), undefined);
  assert.equal(call("DOM.resolveNode", { ...resolve, objectGroup: "reader" }), undefined);
  lookup();
  assert.equal(call("DOM.resolveNode", resolve, "top", 8), undefined);
  lookup();
  assert.equal(call("DOM.resolveNode", resolve, "child"), undefined);
  assert.equal(call("DOM.resolveNode", resolve), undefined);
  assert.equal(call("Input.dispatchMouseEvent", {type: "mouseWheel", deltaY: 400}), undefined);
  lookup();
  assert.equal(call("DOM.getBoxModel", { backendNodeId: 6 }).type, "reveal");
  lookup();
  assert.equal(call("DOM.getBoxModel", { backendNodeId: 6 }), undefined);
  call("Input.dispatchMouseEvent", move);
  const step = call("Input.dispatchMouseEvent", press);
  assert.equal(step.type, "check");
  const calls = [];
  const cdp = async (session, method, params) => {
    calls.push({session, method, params});
    if (method === "Page.getLayoutMetrics") return {result:{cssVisualViewport:{clientWidth:100,clientHeight:200,pageX:10,pageY:230}}};
    return {result:{frameId:"fi"}};
  };
  assert.equal(await prepareFramePointer(step, "top", cdp), undefined);
  assert.deepEqual(calls.at(-1).params, {x:61,y:245});
  assert.match(await prepareFramePointer({...step,y:201}, "top", cdp), /outside/);
  assert.match(await prepareFramePointer({...step,frameId:"other"}, "top", cdp), /covers/);
  call("Runtime.releaseObject", {});
  assert.equal(call("Input.dispatchMouseEvent", press), undefined);
  guard.clear();
  assert.equal(guard.active, false);
});

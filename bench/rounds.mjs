// Five actual agent turns. Each action must use a Page ref from the preceding
// turn, and the final report is checked against the local HTTP server.
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { createTokenizer, summarizeLatency } from "./efficiency.mjs";

const MARK = "REVIEW_RESULT=";
const OPERATIONS = ["open", "select", "write", "review", "confirm"];
const random = () => randomBytes(8).toString("hex");

export function controlRef(snapshot, label) {
  const lines = snapshot.split(/\r?\n/).filter(line => !line.startsWith("- "));
  const refs = [];
  for (let i = 0; i < lines.length; ++i) {
    const line = lines[i].replace(/^\+ /, "");
    const match = /^(\s*)(?:button|textbox|textField)\b.*?\[ref=(\d+)[,\]]/i.exec(line);
    if (!match) continue;
    let region = line;
    for (let j = i + 1; j < lines.length; j++) {
      const child = lines[j].replace(/^\+ /, "");
      if (child.length - child.trimStart().length <= match[1].length) break;
      region += "\n" + child;
    }
    // Some AX serializers represent <label>Note<input></label> as two
    // siblings. Accept that shape only in a dedicated label container with
    // one bare textbox, never by borrowing arbitrary nearby text.
    const prev = lines[i - 1]?.replace(/^\+ /, "");
    const parent = lines[i - 2]?.replace(/^\+ /, "");
    const next = lines[i + 1]?.replace(/^\+ /, "");
    const adjacent = /^\s*(?:textbox|textField)\s+\[ref=/i.test(line) &&
      prev === match[1] + "text " + JSON.stringify(label) &&
      /^(?:container|label|labelText)$/i.test(parent?.trim() || "") &&
      parent.length - parent.trimStart().length < match[1].length &&
      (!next?.trim() || next.length - next.trimStart().length < match[1].length);
    if (adjacent || region.includes(JSON.stringify(label))) refs.push("@" + match[2]);
  }
  assert.equal(refs.length, 1, "Expected one actionable control with label " + label);
  return refs[0];
}

export async function startReviewCase(seed) {
  if (!Number.isSafeInteger(seed) || seed < 0) throw TypeError("Expected non-negative seed");
  const key = "/" + random();
  const codes = Array.from({ length: 32 }, (_, i) => "C" + (3000 + i));
  const selected = codes[seed % codes.length];
  const note = "复核完成 " + selected;
  const receipt = "ACK-" + random();
  const attempts = [];
  const rows = codes.map((code, i) =>
    '<tr><td>' + code + '</td><td>工作区 ' + (i % 4 + 1) +
    '</td><td>待核对</td><td><button data-case="' + code + '">Open ' +
    code + '</button></td></tr>').join("");
  const page = '<!doctype html><meta charset="utf-8"><title>队列</title>' +
    '<main><h1>工单复核</h1><table><tr><th>工单</th><th>组</th><th>状态</th><th>操作</th></tr>' +
    rows + '</table><section id="panel" hidden><h2></h2><label>Note<input id="draft"></label>' +
    '<button id="review" hidden>Review note</button><button id="save" hidden>Save note</button>' +
    '<output id="ack" hidden></output></section></main><script>' +
    'const find=id=>document.getElementById(id);let id;' +
    'document.querySelector("table").onclick=e=>{if(!e.target.dataset.case)return;' +
    'id=e.target.dataset.case;find("panel").hidden=false;document.querySelector("h2").textContent="处理 "+id};' +
    'find("draft").oninput=()=>{find("review").hidden=!find("draft").value;find("save").hidden=true};' +
    'find("review").onclick=()=>{find("save").hidden=false};' +
    'find("save").onclick=async()=>{const out=await fetch(location.pathname,{method:"POST",' +
    'body:JSON.stringify({id,note:find("draft").value})});find("ack").textContent=await out.text();' +
    'find("ack").hidden=false};</script>';
  const server = http.createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (req.url !== key) { res.writeHead(404).end(); return; }
    if (req.method === "GET") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(page);
    } else if (req.method === "POST") {
      let data = "";
      try {
        for await (const chunk of req) {
          data += chunk;
          if (data.length > 1024) throw Error("oversized request");
        }
        const item = JSON.parse(data);
        attempts.push(item);
        if (item.id === selected && item.note === note && attempts.length === 1) res.end(receipt);
        else res.writeHead(409).end("Rejected");
      } catch {
        attempts.push(null);
        res.writeHead(400).end();
      }
    } else res.writeHead(405).end();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: "http://127.0.0.1:" + server.address().port + key, selected, note,
    verify(observation) {
      assert.deepEqual(attempts, [{ id: selected, note }], "Expected exactly one matching write");
      assert.ok(observation.includes(receipt), "Server receipt missing from final observation");
      return attempts.length;
    },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

export async function runReviewTask({ execute, seed, delta, findFirst = false }) {
  const fixture = await startReviewCase(seed);
  const prefix = 'const t=await taskSpace("review-' + random() + '"),p=t.page("p1");\n';
  const observations = [];
  let interrupted = false, cleaned = false;
  const run = async (id, body) => {
    const start = performance.now();
    const result = await execute({id, code: prefix + body, timeoutMs: 30000});
    const elapsed = performance.now() - start;
    const log = result.stdout + "\n" + result.stderr;
    interrupted = /EGO_(?:AGENT_PAUSED|TASK_SPACE_USER_IN_CONTROL|TASK_SPACE_CANCELLED)/.test(log);
    if (interrupted) throw Error("User intervention. Stop the benchmark.");
    if (result.exitCode !== 0) throw Error("Review round failed: " + id);
    return {elapsed, log};
  };
  try {
    let ref;
    const labels = ["Open " + fixture.selected, "Note", "Review note", "Save note"];
    for (let i = 0; i < OPERATIONS.length; i++) {
      const action = [
        "await p.goto(" + JSON.stringify(fixture.url) + ");",
        "await p.click(" + JSON.stringify(ref) + ");",
        "await p.fill(" + JSON.stringify(ref) + "," + JSON.stringify(fixture.note) + ");",
        "await p.click(" + JSON.stringify(ref) + ");",
        "await p.click(" + JSON.stringify(ref) + ");await p.waitForSelector('#ack',{state:'visible',timeout:5000});",
      ][i];
      // Optional first-turn test. Only the caller-supplied ticket ID is known.
      // Opt into a baseline, then read only changes from the same scope.
      const targeted = findFirst && i === 0;
      const read = targeted ? "pageFind(p," + JSON.stringify(fixture.selected) + ",{exact:true,startDelta:true})" :
        (delta ? "pageDelta(p," : "p.snapshot(") + "{scope:'full_page',includeStableLocator:false})";
      const {elapsed, log} = await run(OPERATIONS[i], action + "cliLog('" + MARK + "'+JSON.stringify([await " + read + "]));");
      const line = log.split(/\r?\n/).find(l => l.includes(MARK));
      if (!line) throw Error("Missing observation after " + OPERATIONS[i]);
      const [value] = JSON.parse(line.slice(line.indexOf(MARK) + MARK.length));
      const text = targeted ? JSON.stringify(value) : value;
      if (targeted) {
        assert.equal(value.startDelta, true);
        assert.equal(value.sourceTruncated, false);
        assert.equal(value.groups, 1);
        assert.equal(value.oversized, 0);
        assert.equal(value.nextOffset, null);
        assert.equal(value.excerpts.length, 1);
        assert.match(value.excerpts[0], /columnHeader "工单"/);
        assert.ok(value.excerpts[0].includes('cell "' + fixture.selected + '"'));
      }
      observations.push({ action: OPERATIONS[i], ms: +elapsed.toFixed(2), text });
      if (i < labels.length) ref = controlRef(targeted ? value.excerpts[0] : text, labels[i]);
    }
    cleaned = true;
    const cleanup = await run("close", 'await t.finish({keep:[]});cliLog("REVIEW_CLOSED");');
    assert.ok(cleanup.log.includes("REVIEW_CLOSED"));
    const writes = fixture.verify(observations.at(-1).text);
    return {seed, delta, ...(findFirst ? {findFirst} : {}), writes, cleanupMs: +cleanup.elapsed.toFixed(2), observations};
  } finally {
    try {
      if (!interrupted && !cleaned) {
        await run("close", "await t.finish({keep:[]});");
      }
    } finally {
      await fixture.close();
    }
  }
}

export function summarizeReviews(runs, mode = "auto") {
  const turns = runs.flatMap(run => run.observations);
  const tokens = createTokenizer({mode, encoding:"o200k_base"}).countBatch(turns.map(o => o.text));
  if (mode === "tiktoken" && tokens.isEstimate) throw Error("Exact tokenizer unavailable");
  const indexed = new Map(turns.map((t,i) => [t,tokens.counts[i]]));
  const metrics = items => ({
    tokens: items.reduce((n, row) => n + indexed.get(row), 0),
    latencyMs: summarizeLatency(items.map(row=>row.ms)),
  });
  return {
    tokenizer: tokens.tokenizer, isEstimate: tokens.isEstimate,
    measurement: "Observed Page text only. CLI latency excludes setup, final cleanup and model reasoning.",
    completed: runs.length, writes: runs.reduce((n,r) => n+r.writes,0),
    turns: turns.length, ...metrics(turns),
    byTurn: Object.fromEntries(OPERATIONS.map(op => [op, metrics(turns.filter(t=>t.action===op))])),
  };
}

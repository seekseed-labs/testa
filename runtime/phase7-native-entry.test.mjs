// Test the packaged CLI boundary without launching a browser or touching OS settings.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { encodeFrame, FrameDecoder } from "./protocol.mjs";

const client = path.join(import.meta.dirname, "../out/my-ego.exe");
test("portable native client routes cold requests once, preserves quoted Unicode arguments and uses the matching warm agent", {
  timeout: 45000, skip: process.platform !== "win32" || !fs.existsSync(client),
}, async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego 中文 & CLI "));
  const pipe = "\\\\.\\pipe\\my-ego-command-" + randomUUID();
  const exe = path.join(root, "my-ego.exe");
  const env = { ...process.env, MY_EGO_RUNNER_PIPE: pipe, MY_EGO_AGENT_ID: "env-agent", MY_EGO_AGENT_LABEL: "环境" };
  delete env.MY_EGO_SDK_PATH;
  const run = (args, input = "") => new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env, cwd: root, windowsHide: true, timeout: 10000 });
    let stdout = "", stderr = "";
    child.on("error", reject);
    child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
    child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
  const requests = [];
  const runner = net.createServer((socket) => {
    const decoder = new FrameDecoder();
    socket.on("data", (chunk) => {
      for (const payload of decoder.pushRaw(chunk)) {
        const req = JSON.parse(payload.toString("utf8"));
        requests.push(req);
        if (req.code === "disconnect") socket.end();
        else socket.end(encodeFrame({ exitCode: 0, stdout: "已处理\n", stderr: "" }));
      }
    });
  });
  try {
    await fsp.mkdir(path.join(root, "node"));
    await fsp.mkdir(path.join(root, "runtime"));
    await fsp.copyFile(client, exe);
    await fsp.copyFile(process.execPath, path.join(root, "node", "node.exe"));
    await fsp.writeFile(path.join(root, "runtime", "my-ego-cli.mjs"),
      'let input="";for await (const buf of process.stdin.setEncoding("utf8")) input+=buf;' +
      'console.log(JSON.stringify({args:process.argv.slice(2),input}));process.exitCode=7;');
    const args = ["--agent-id", "qa-1", "--agent-label", '中文 "quoted" \\', "nodejs", "-"];
    const cold = await run(args, "收件箱 & %TEMP% > 😀\n");
    assert.equal(cold.code, 7, cold.stderr);
    assert.deepEqual(JSON.parse(cold.stdout), { args, input: "收件箱 & %TEMP% > 😀\n" });
    const off = await run(["--no-auto-launch", "-e", "skip"]);
    assert.equal(off.code, 1);
    assert.equal(off.stdout, "");

    await new Promise((ok, fail) => runner.once("error", fail).listen(pipe, ok));
    const admin = ["policy", "isolation", "ephemeral", "--json", "", 'a\\"b', "trailing\\\\"];
    assert.deepEqual(JSON.parse((await run(admin)).stdout).args, admin);
    const warm = await run(args, "payload");
    assert.equal(warm.code, 0, warm.stderr);
    assert.equal(warm.stdout.trim(), "已处理");
    assert.deepEqual(requests[0], { agentId: "qa-1", agentLabel: args[3], code: "payload" });
    await run(["--agent-id=alpha", "--agent-label=测试", "-e", "second"]);
    assert.deepEqual(requests[1], { agentId: "alpha", agentLabel: "测试", code: "second" });
    const closed = await run(["-e", "disconnect"]);
    assert.equal(closed.code, 1);
    assert.equal(closed.stdout, "");
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2], { agentId: "env-agent", agentLabel: "环境", code: "disconnect" });
  } finally {
    if (runner.listening) await new Promise((resolve) => runner.close(resolve));
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
});

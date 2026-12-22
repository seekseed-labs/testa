/**
 * CLI runner that connects `ego-shim` to the `my-ego` browser IPC pipe,
 * installs the unmodified `ego-browser` SDK onto `globalThis.ego`, and executes
 * user automation scripts (`-e "<code>"`, script path, or stdin).
 *
 * Usage:
 *   node runtime/cli.mjs -e "const ts = await taskSpace('demo'); ..."
 *   node runtime/cli.mjs path/to/script.js
 */

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { resolveDefaultSdkPath } from "./daemon.mjs";
import { resolveSdkStateDir } from "./local-paths.mjs";
import {
  createEgoShim,
  installRoundHelpersOn,
  resolveDefaultEndpoint,
} from "./ego-shim.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseCliArgs(argv) {
  let endpoint = resolveDefaultEndpoint();
  let sdkPath = resolveDefaultSdkPath();
  let agentId = process.env.MY_EGO_AGENT_ID || "default";
  let agentLabel = process.env.MY_EGO_AGENT_LABEL || "";
  let evalCode = null;
  let scriptFile = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--pipe" || arg === "-p") {
      endpoint = argv[++i];
    } else if (arg === "--sdk") {
      sdkPath = argv[++i];
    } else if (arg === "--agent-id") {
      agentId = argv[++i] || "default";
    } else if (arg.startsWith("--agent-id=")) {
      agentId = arg.slice("--agent-id=".length) || "default";
    } else if (arg === "--agent-label") {
      agentLabel = argv[++i] || "";
    } else if (arg.startsWith("--agent-label=")) {
      agentLabel = arg.slice("--agent-label=".length);
    } else if (arg === "--eval" || arg === "-e") {
      evalCode = argv[++i];
    } else if (!arg.startsWith("-")) {
      scriptFile = arg;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return { endpoint, sdkPath, agentId, agentLabel, evalCode, scriptFile };
}

export async function runCli(argv = process.argv.slice(2)) {
  const { endpoint, sdkPath, agentId, agentLabel, evalCode, scriptFile } =
    parseCliArgs(argv);

  let code = evalCode;
  if (code === null) {
    if (scriptFile) {
      code = await fs.readFile(path.resolve(scriptFile), "utf8");
    } else if (!process.stdin.isTTY) {
      code = await readStdin();
    } else {
      throw new Error("Provide -e <code>, a script file path, or stdin");
    }
  }

  const shim = await createEgoShim(endpoint);
  if (typeof shim.ego.hello === "function") {
    await shim.ego
      .hello({
        agentId: agentId || "default",
        ...(agentLabel ? { agentLabel } : {}),
        role: "agent",
      })
      .catch(() => {});
  }
  globalThis.ego = shim.ego;

  const sdkUrl = pathToFileURL(path.resolve(sdkPath)).href;
  const savedState = process.env.EGO_BROWSER_STATE_DIR;
  const savedToken = process.env.MY_EGO_HUMAN_TOKEN;
  let sdk;
  try {
    process.env.EGO_BROWSER_STATE_DIR = resolveSdkStateDir();
    delete process.env.MY_EGO_HUMAN_TOKEN;
    sdk = await import(sdkUrl);
    installRoundHelpersOn(globalThis, shim);
    const fn = new Function(
      "ego",
      "sdk",
      `return (async () => {\n${code}\n})();`,
    );
    return await fn(globalThis.ego, sdk);
  } finally {
    try {
      await sdk?.disposeEgoSdk?.(globalThis);
    } finally {
      if (savedState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
      else process.env.EGO_BROWSER_STATE_DIR = savedState;
      if (savedToken === undefined) delete process.env.MY_EGO_HUMAN_TOKEN;
      else process.env.MY_EGO_HUMAN_TOKEN = savedToken;
      await shim.close();
    }
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isEntrypoint) {
  runCli().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}

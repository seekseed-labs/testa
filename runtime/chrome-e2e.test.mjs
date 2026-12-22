import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startFixtureServer } from "../bench/fixture-server.mjs";
import { createEgoShim } from "./ego-shim.mjs";
import { launchMyEgo } from "./launch-my-ego.mjs";
import { resolveTestChromeExe } from "./local-paths.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CHROME_PERF_EXE = resolveTestChromeExe({ preferRelease: false });
const MY_EGO_CLI = path.join(REPO_ROOT, "out", "my-ego.exe");
const SDK_DIST_PATH = path.resolve(
  REPO_ROOT,
  "..",
  "ego-lite",
  "package",
  "ego-browser",
  "dist",
  "out",
  "index.js",
);

function runCliAsync(args, { input = null, env = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(MY_EGO_CLI, args, {
      env: env ? { ...process.env, ...env } : process.env,
      stdio: [input !== null ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
    if (input !== null) {
      child.stdin.end(input);
    }
  });
}

test(
  "chrome-e2e: full chrome.exe human properties, multi-tab, handOff, screenshot, and profile persistence",
  { timeout: 120000 },
  async () => {
    assert.ok(fs.existsSync(CHROME_PERF_EXE), `Missing ${CHROME_PERF_EXE}`);
    assert.ok(fs.existsSync(MY_EGO_CLI), `Missing ${MY_EGO_CLI}`);
    assert.ok(fs.existsSync(SDK_DIST_PATH), `Missing ${SDK_DIST_PATH}`);

    const rand = crypto.randomBytes(4).toString("hex");
    const userDataDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "my-ego-chrome-profile-"),
    );
    const shotPath = path.join(userDataDir, "chrome-shot.png");
    const stateDir = path.join(userDataDir, "sdk-state");
    const fixture = await startFixtureServer();

    const browserPipe1 = `\\\\.\\pipe\\my-ego-chrome-b1-${process.pid}-${rand}`;
    const runnerPipe1 = `\\\\.\\pipe\\my-ego-chrome-r1-${process.pid}-${rand}`;

    let session1 = null;
    try {
      try {
        session1 = await launchMyEgo({
        browserExe: CHROME_PERF_EXE,
        userDataDir,
        browserPipe: browserPipe1,
        runnerPipe: runnerPipe1,
        sdkPath: SDK_DIST_PATH,
        extraBrowserArgs: [
          "--no-startup-window",
        ],
      });

      const phase1Script = `
        process.env.EGO_BROWSER_STATE_DIR = ${JSON.stringify(stateDir)};
        const profs = await profiles();
        const task = await taskSpace("chrome-human-e2e");
        const p1 = task.page("p1");
        await p1.goto(${JSON.stringify(fixture.baseUrl + "/simple")});

        const fp = await p1.evaluate(() => {
          localStorage.setItem("my_ego_persist", "human-ok-42");
          document.cookie = "my_ego_cookie=alive; path=/; max-age=3600";
          return {
            webdriver: navigator.webdriver,
            userAgent: navigator.userAgent,
            stored: localStorage.getItem("my_ego_persist"),
            cookie: document.cookie,
          };
        });

        const snap = await p1.snapshot();
        await p1.click("#btn-primary");
        const clickedText = await p1.evaluate(() => document.querySelector("#status")?.textContent || "");

        // M2/M3: setAgentTaskState + highlightMouse + invisible/ignored ref exclusion + imeType + getActionReceipt
        const stateRes = await ego.setAgentTaskState("Running M3 Regression");
        const hlRes = await ego.animationHighlightMouseToPosition(120, 240);
        await p1.evaluate(() => {
          const hidden = document.createElement("button");
          hidden.id = "hidden-btn";
          hidden.style.display = "none";
          hidden.textContent = "Hidden Ghost";
          const ariaHidden = document.createElement("button");
          ariaHidden.id = "aria-hidden-btn";
          ariaHidden.setAttribute("aria-hidden", "true");
          ariaHidden.textContent = "Aria Ghost";
          const inp = document.createElement("input");
          inp.id = "ime-target";
          inp.type = "text";
          window.__imeEvents = [];
          inp.addEventListener("compositionstart", () => window.__imeEvents.push("start"));
          inp.addEventListener("compositionupdate", (e) => window.__imeEvents.push("update:" + e.data));
          inp.addEventListener("compositionend", (e) => window.__imeEvents.push("end:" + e.data));
          document.body.append(hidden, ariaHidden, inp);
        });
        const snapFiltered = await p1.snapshot({ scope: "full_page" });
        const hiddenExcluded =
          !snapFiltered.includes("Hidden Ghost") &&
          !snapFiltered.includes("Aria Ghost");

        await p1.focus("#ime-target");
        await imeType(p1, "你好世界");
        const imeResult = await p1.evaluate(() => ({
          value: document.querySelector("#ime-target")?.value || "",
          events: window.__imeEvents || [],
        }));
        const actionReceipt = await getActionReceipt(p1);

        // Test newPage() + window.open() popup discovery in real Chrome TabStripModel
        const p2 = await task.newPage();
        await p2.goto(${JSON.stringify(fixture.baseUrl + "/simple")});
        await p1.evaluate((u) => { window.open(u, "_blank"); }, ${JSON.stringify(fixture.baseUrl + "/iframe")});
        await new Promise((r) => setTimeout(r, 350));
        const allPages = await task.pages();

        // Real Viz compositor PNG screenshot
        await p1.screenshot({ path: ${JSON.stringify(shotPath)} });

        // Test handOff -> EGO_TASK_SPACE_USER_IN_CONTROL -> takeOver / claim recovery
        await task.handOff();
        ego.useTaskSpace(task.spaceId);
        const blockedList = await ego.listTabs();
        let blockedSnapErr = null;
        try {
          await ego.snapshot();
        } catch (err) {
          blockedSnapErr = err?.error_code || err?.message || String(err);
        }

        const reclaimed = await claimTaskSpace("chrome-human-e2e");
        const afterReclaimSnap = await reclaimed.page("p1").snapshot();

        // P0-4 & P1-1: scrolled only_within_viewport + [truncated] + strict ref accounting + empty targetId guard
        const pLarge = await reclaimed.newPage();
        await pLarge.goto(${JSON.stringify(fixture.baseUrl + "/large")});
        await pLarge.mouse.wheel(0, 1800);
        await new Promise((r) => setTimeout(r, 150));
        const scrolledViewportSnap = await pLarge.snapshot({ scope: "only_within_viewport" });
        const scrolledHasControls =
          scrolledViewportSnap.includes("Control ") &&
          /\\[ref=\\d+/.test(scrolledViewportSnap);

        ego.useTaskSpace(reclaimed.spaceId);
        const truncSnap = await ego.snapshot({ scope: "full_page", maxChars: 800 });
        const truncBytes = Buffer.byteLength(truncSnap.content || "", "utf8");
        const truncRefsMatch = Array.isArray(truncSnap.refs) &&
          truncSnap.refs.every((r) => (truncSnap.content || "").includes("[ref=" + r.refId));
        let emptyTargetErr = null;
        try {
          await ego.snapshot({ targetId: "" });
        } catch (err) {
          emptyTargetErr = err?.error_code || err?.message || String(err);
        }

        await reclaimed.finish({ keep: [] });

        console.log("PHASE1_JSON=" + JSON.stringify({
          profilesCount: profs.length,
          defaultProfileId: profs[0]?.id || null,
          fp,
          snapHasBtn: snap.includes("Primary Action"),
          clickedText,
          pageCount: allPages.length,
          blockedListErr: blockedList?.error_code || null,
          blockedSnapErr,
          afterReclaimHasBtn: afterReclaimSnap.includes("Primary Action"),
          stateOk: !stateRes?.error,
          hlOk: !hlRes?.error,
          hiddenExcluded,
          imeResult,
          receiptValid: Boolean(actionReceipt && typeof actionReceipt.seq === "number" && actionReceipt.navCommitted === true),
          scrolledHasControls,
          truncHasMarker: (truncSnap.content || "").includes("[truncated]"),
          truncBytes,
          truncRefsMatch,
          emptyTargetErr,
        }));
      `;

      const res1 = await runCliAsync(["nodejs", "--sdk-path", SDK_DIST_PATH], {
        input: phase1Script,
        env: { MY_EGO_RUNNER_PIPE: runnerPipe1 },
      });
      assert.equal(res1.status, 0, res1.stderr || res1.stdout);

      const match1 = res1.stdout.match(/PHASE1_JSON=(\{.*\})/);
      assert.ok(match1, `Missing PHASE1_JSON in stdout: ${res1.stdout}`);
      const p1Data = JSON.parse(match1[1]);

      assert.ok(p1Data.profilesCount >= 1);
      assert.equal(p1Data.defaultProfileId, "Default");
      assert.equal(p1Data.fp.webdriver, false);
      assert.match(p1Data.fp.userAgent, /Chrome\//);
      assert.doesNotMatch(p1Data.fp.userAgent, /HeadlessChrome|ContentShell/);
      assert.equal(p1Data.fp.stored, "human-ok-42");
      assert.match(p1Data.fp.cookie, /my_ego_cookie=alive/);
      assert.equal(p1Data.snapHasBtn, true);
      assert.ok(p1Data.clickedText.length > 0);
      assert.ok(p1Data.pageCount >= 3, `Expected >= 3 pages (p1 + p2 + window.open), got ${p1Data.pageCount}`);
      assert.equal(p1Data.blockedListErr, "EGO_TASK_SPACE_USER_IN_CONTROL");
      assert.equal(p1Data.blockedSnapErr, "EGO_TASK_SPACE_USER_IN_CONTROL");
      assert.equal(p1Data.afterReclaimHasBtn, true);
      assert.equal(p1Data.stateOk, true, "setAgentTaskState must succeed");
      assert.equal(p1Data.hlOk, true, "animationHighlightMouseToPosition must succeed");
      assert.equal(p1Data.hiddenExcluded, true, "Invisible/aria-hidden nodes must be excluded from refs");
      assert.equal(p1Data.imeResult.value, "你好世界", "imeType must commit UTF-8 Chinese text");
      assert.ok(p1Data.imeResult.events.includes("start"), "imeType must fire compositionstart");
      assert.ok(p1Data.imeResult.events.some((e) => e.startsWith("end:")), "imeType must fire compositionend");
      assert.equal(p1Data.receiptValid, true, "getActionReceipt must report navCommitted and numeric seq");
      assert.equal(p1Data.scrolledHasControls, true, "Scrolled only_within_viewport must still capture visible controls");
      assert.equal(p1Data.truncHasMarker, true, "Truncated snapshot must include [truncated] marker");
      assert.ok(p1Data.truncBytes <= 800, `Expected <= 800 bytes, got ${p1Data.truncBytes}`);
      assert.equal(p1Data.truncRefsMatch, true, "Snapshot refs must match emitted [ref=id] markers");
      assert.equal(p1Data.emptyTargetErr, "EGO_INVALID_ARGUMENT");

      const pngBytes = await fsp.readFile(shotPath);
      assert.ok(pngBytes.length > 1000);
      assert.deepEqual(
        [...pngBytes.subarray(0, 4)],
        [0x89, 0x50, 0x4e, 0x47],
        "Screenshot must be valid PNG",
      );

      // Closing Chrome inside a running worker correctly trips the policy
      // monitor. Have the owning supervisor stop it after the round commits.
      await session1.close();
      assert.equal(session1.child.exitCode, 0, "First browser must flush the profile and exit cleanly");
      session1 = null;
      } finally {
        if (session1) {
          await session1.close().catch(() => {});
        }
      }

      // Brief settle so Chromium flushes Profile storage locks before restart
      await new Promise((r) => setTimeout(r, 400));

      // Restart chrome.exe on the exact same --user-data-dir (without --no-startup-window so a human
      // TYPE_NORMAL startup window is registered with createdBy: "user") and verify storage + M1/M3 isolation
      const browserPipe2 = `\\\\.\\pipe\\my-ego-chrome-b2-${process.pid}-${rand}`;
      const runnerPipe2 = `\\\\.\\pipe\\my-ego-chrome-r2-${process.pid}-${rand}`;
      let session2 = null;
      try {
        session2 = await launchMyEgo({
          browserExe: CHROME_PERF_EXE,
          userDataDir,
          browserPipe: browserPipe2,
          runnerPipe: runnerPipe2,
          sdkPath: SDK_DIST_PATH,
          gracefulCloseTimeoutMs: 15000,
        });

        const phase2Script = `
          process.env.EGO_BROWSER_STATE_DIR = ${JSON.stringify(stateDir)};
          const listedBefore = await ego.listTaskSpaces();
          const userWindow = (listedBefore?.taskSpaces || []).find((s) => s.createdBy === "user");
          const task = await taskSpace("chrome-persist-check");
          const p1 = task.page("p1");
          await p1.goto(${JSON.stringify(fixture.baseUrl + "/simple")});
          const persisted = await p1.evaluate(() => ({
            stored: localStorage.getItem("my_ego_persist"),
            cookie: document.cookie,
          }));
          await task.finish({ keep: [] });
          console.log("PHASE2_JSON=" + JSON.stringify({
            ...persisted,
            hasUserWindow: Boolean(userWindow),
            userWindowOwnership: userWindow?.ownership || null,
            userWindowProfileName: userWindow?.profileName || null,
            userWindowTabs: Array.isArray(userWindow?.recentTabTitles),
          }));
        `;
        const res2 = await runCliAsync(["nodejs", "--sdk-path", SDK_DIST_PATH], {
          input: phase2Script,
          env: { MY_EGO_RUNNER_PIPE: runnerPipe2 },
        });
        assert.equal(res2.status, 0, res2.stderr || res2.stdout);

        const match2 = res2.stdout.match(/PHASE2_JSON=(\{.*\})/);
        assert.ok(match2, `Missing PHASE2_JSON in stdout: ${res2.stdout}`);
        const p2Data = JSON.parse(match2[1]);
        assert.equal(p2Data.stored, "human-ok-42");
        assert.match(p2Data.cookie, /my_ego_cookie=alive/);
        assert.equal(p2Data.hasUserWindow, true, "Human startup browser must be listed with createdBy='user'");
        assert.equal(p2Data.userWindowOwnership, "user");
        assert.ok(typeof p2Data.userWindowProfileName === "string" && p2Data.userWindowProfileName.length > 0);
        assert.equal(p2Data.userWindowTabs, true);

        // Cross-worker persistent JS Dialog re-emission test:
        // Round A schedules alert() and terminates via SIGKILL so daemon respawns a fresh worker;
        // Round B (brand-new worker + pipe ClientId) must still detect & accept the open alert().
        const dlgTriggerRes = await runCliAsync(["nodejs", "--sdk-path", SDK_DIST_PATH], {
          input: `
            process.env.EGO_BROWSER_STATE_DIR = ${JSON.stringify(stateDir)};
            const dtask = await taskSpace("persist-dialog-space");
            const dp = dtask.page("p1");
            await dp.goto(${JSON.stringify(fixture.baseUrl + "/simple")});
            await dp.evaluate(() => {
              window.__dlgAccepted = false;
              setTimeout(() => {
                window.__dlgAccepted = confirm("PERSIST_CROSS_WORKER_DIALOG");
              }, 40);
            });
            await new Promise((r) => setTimeout(r, 250));
            process.kill(process.pid, "SIGKILL");
          `,
          env: { MY_EGO_RUNNER_PIPE: runnerPipe2 },
        });
        assert.notEqual(dlgTriggerRes.status, 0, "SIGKILL round must exit non-zero");

        const dlgResumeRes = await runCliAsync(["nodejs", "--sdk-path", SDK_DIST_PATH], {
          input: `
            process.env.EGO_BROWSER_STATE_DIR = ${JSON.stringify(stateDir)};
            const dtask = await claimTaskSpace("persist-dialog-space");
            const dp = dtask.page("p1");
            const accepted = await dp.acceptDialog();
            const confirmVal = await dp.evaluate(() => window.__dlgAccepted);
            await dtask.finish({ keep: [] });
            console.log("DLG_JSON=" + JSON.stringify({ accepted, confirmVal }));
          `,
          env: { MY_EGO_RUNNER_PIPE: runnerPipe2 },
        });
        assert.equal(dlgResumeRes.status, 0, dlgResumeRes.stderr || dlgResumeRes.stdout);
        const dlgMatch = dlgResumeRes.stdout.match(/DLG_JSON=(\{.*\})/);
        assert.ok(dlgMatch, `Missing DLG_JSON in stdout: ${dlgResumeRes.stdout}`);
        const dlgData = JSON.parse(dlgMatch[1]);
        assert.equal(dlgData.accepted, true, "Fresh worker must observe & accept open dialog from dead worker");
        assert.equal(dlgData.confirmVal, true);

        // P0-1 & M1: 2-client concurrent CDP id=1 isolation + per-client disconnect cleanup +
        // unowned/human target rejection + async snapshot generation cancellation
        const c1 = await createEgoShim(browserPipe2);
        const c2 = await createEgoShim(browserPipe2);
        const cTemp = await createEgoShim(browserPipe2);
        const cBad = await createEgoShim(browserPipe2);
        try {
          const c1Msgs = [];
          const c2Msgs = [];
          const c1Errors = [];
          const cBadErrors = [];
          const cBadMsgs = [];
          c1.ego.onCDPMessage = (raw) => c1Msgs.push(JSON.parse(raw));
          c2.ego.onCDPMessage = (raw) => c2Msgs.push(JSON.parse(raw));
          c1.ego.onSendCDPMessageError = (msg, code) =>
            c1Errors.push({ msg, code });
          cBad.ego.onSendCDPMessageError = (msg, code) =>
            cBadErrors.push({ msg, code });
          cBad.ego.onCDPMessage = (raw) => cBadMsgs.push(JSON.parse(raw));

          const s1 = await c1.ego.createTaskSpace("iso-c1");
          const s2 = await c2.ego.createTaskSpace("iso-c2");
          c1.ego.useTaskSpace(s1.id);
          c2.ego.useTaskSpace(s2.id);

          const t1 = (await c1.ego.listTabs()).tabs[0].targetId;
          const t2 = (await c2.ego.listTabs()).tabs[0].targetId;

          const waitReply = (list, id, sessionId) =>
            new Promise((resolve, reject) => {
              const deadline = Date.now() + 5000;
              const check = () => {
                const hit = list.find(
                  (m) =>
                    m.id === id &&
                    (sessionId === undefined || m.sessionId === sessionId),
                );
                if (hit) return resolve(hit);
                if (Date.now() > deadline) {
                  return reject(new Error(`Timed out waiting for CDP id=${id}`));
                }
                setTimeout(check, 20);
              };
              check();
            });

          // Both clients send id=1 Target.attachToTarget simultaneously
          c1.ego.sendCDPMessage(
            JSON.stringify({
              id: 1,
              method: "Target.attachToTarget",
              params: { targetId: t1, flatten: true },
            }),
          );
          c2.ego.sendCDPMessage(
            JSON.stringify({
              id: 1,
              method: "Target.attachToTarget",
              params: { targetId: t2, flatten: true },
            }),
          );

          const a1 = await waitReply(c1Msgs, 1);
          const a2 = await waitReply(c2Msgs, 1);
          const sess1 = a1.result?.sessionId;
          const sess2 = a2.result?.sessionId;
          assert.ok(sess1 && sess2 && sess1 !== sess2);

          // Both clients send id=1 Runtime.evaluate on their own sessionId simultaneously
          c1.ego.sendCDPMessage(
            JSON.stringify({
              id: 1,
              sessionId: sess1,
              method: "Runtime.evaluate",
              params: { expression: '"CLIENT_ONE_VAL"', returnByValue: true },
            }),
          );
          c2.ego.sendCDPMessage(
            JSON.stringify({
              id: 1,
              sessionId: sess2,
              method: "Runtime.evaluate",
              params: { expression: '"CLIENT_TWO_VAL"', returnByValue: true },
            }),
          );

          const e1 = await waitReply(c1Msgs, 1, sess1);
          const e2 = await waitReply(c2Msgs, 1, sess2);
          assert.equal(e1.result?.result?.value, "CLIENT_ONE_VAL");
          assert.equal(e2.result?.result?.value, "CLIENT_TWO_VAL");
          assert.equal(
            c1Msgs.some((m) => JSON.stringify(m).includes("CLIENT_TWO_VAL")),
            false,
            "Client 1 must never receive Client 2 CDP replies",
          );
          assert.equal(
            c2Msgs.some((m) => JSON.stringify(m).includes("CLIENT_ONE_VAL")),
            false,
            "Client 2 must never receive Client 1 CDP replies",
          );

          // Per-client bridge disconnect cleanup: cTemp attaches to s1, starts pending eval, and closes;
          // c1 and c2 must stay completely unaffected.
          cTemp.ego.useTaskSpace(s1.id);
          cTemp.ego.sendCDPMessage(
            JSON.stringify({
              id: 1,
              method: "Target.attachToTarget",
              params: { targetId: t1, flatten: true },
            }),
          );
          await new Promise((r) => setTimeout(r, 80));
          await cTemp.close();

          // Unowned / user-controlled target rejection + cross-space targetId rejection:
          // 1) Create a space, complete it to user ownership, then attempt attach from cBad -> rejected.
          // 2) Select s1 on cBad and attempt attach to s2's targetId -> rejected.
          const sUserOwned = await cBad.ego.createTaskSpace("user-owned-target-test");
          cBad.ego.useTaskSpace(sUserOwned.id);
          const tUserOwned = (await cBad.ego.listTabs()).tabs[0].targetId;
          await cBad.ego.completeTaskSpace();

          const cBadProbe = await createEgoShim(browserPipe2);
          try {
            const cBadProbeErrors = [];
            const cBadProbeMsgs = [];
            cBadProbe.ego.onSendCDPMessageError = (msg, code) =>
              cBadProbeErrors.push({ msg, code });
            cBadProbe.ego.onCDPMessage = (raw) => cBadProbeMsgs.push(JSON.parse(raw));

            cBadProbe.ego.sendCDPMessage(
              JSON.stringify({
                id: 1,
                method: "Target.attachToTarget",
                params: { targetId: tUserOwned, flatten: true },
              }),
            );
            cBadProbe.ego.useTaskSpace(s1.id);
            cBadProbe.ego.sendCDPMessage(
              JSON.stringify({
                id: 2,
                method: "Target.attachToTarget",
                params: { targetId: t2, flatten: true },
              }),
            );
            await new Promise((r) => setTimeout(r, 150));
            assert.ok(
              cBadProbeErrors.length >= 2,
              `Expected >=2 rejections for user-owned & cross-space target attach, got ${JSON.stringify({ cBadProbeErrors, cBadProbeMsgs })}`,
            );
            assert.equal(
              cBadProbeMsgs.some((m) => m.result?.sessionId),
              false,
              "cBadProbe must never obtain a CDP session for unowned/cross-space targets",
            );
          } finally {
            await cBadProbe.close().catch(() => {});
            const cClean = await createEgoShim(browserPipe2);
            try {
              await cClean.ego.claimTaskSpace(sUserOwned.id);
              cClean.ego.useTaskSpace(sUserOwned.id);
              await cClean.ego.closeTaskSpace();
            } finally {
              await cClean.close().catch(() => {});
            }
          }

          // Async snapshot generation cancellation on handoff
          c1.ego.useTaskSpace(s1.id);
          const snapRacePromise = c1.ego.snapshot().then(
            () => ({ ok: true }),
            (err) => ({ ok: false, code: err?.error_code || err?.message }),
          );

          // Hand off c1's space -> fast-path CDP on c1 must reject while c2 stays active
          await c1.ego.handOffTaskSpace();
          const snapRace = await snapRacePromise;
          assert.ok(
            snapRace.ok || snapRace.code === "EGO_TASK_SPACE_USER_IN_CONTROL" || snapRace.code === "EGO_SNAPSHOT_FAILED",
            `Unexpected snapshot handoff race outcome: ${JSON.stringify(snapRace)}`,
          );
          c1.ego.sendCDPMessage(
            JSON.stringify({
              id: 2,
              sessionId: sess1,
              method: "Runtime.evaluate",
              params: { expression: "1+1", returnByValue: true },
            }),
          );
          c2.ego.sendCDPMessage(
            JSON.stringify({
              id: 2,
              sessionId: sess2,
              method: "Runtime.evaluate",
              params: { expression: '"C2_STILL_OK"', returnByValue: true },
            }),
          );
          const e2b = await waitReply(c2Msgs, 2, sess2);
          assert.equal(e2b.result?.result?.value, "C2_STILL_OK");
          await new Promise((r) => setTimeout(r, 200));
          assert.ok(
            c1Errors.some((e) => e.code === "EGO_TASK_SPACE_USER_IN_CONTROL"),
            "User-controlled space must reject fast-path CDP with EGO_TASK_SPACE_USER_IN_CONTROL",
          );

          await c1.ego.takeOverTaskSpace();

          // P1-3: beforeunload close cancel must preserve TaskSpace & tab alive
          // Phase 6 detaches agent CDP sessions on handoff, so re-attach cleanly after takeOver.
          c1.ego.useTaskSpace(s1.id);
          c1.ego.sendCDPMessage(
            JSON.stringify({
              id: 9,
              method: "Target.attachToTarget",
              params: { targetId: t1, flatten: true },
            }),
          );
          const a1b = await waitReply(c1Msgs, 9);
          const sess1b = a1b.result?.sessionId;
          assert.ok(sess1b && sess1b !== sess1, "Expected fresh sessionId after handoff/takeOver");
          const waitEvent = (list, method, sessionId) =>
            new Promise((resolve, reject) => {
              const deadline = Date.now() + 5000;
              const check = () => {
                const hit = list.find(
                  (m) =>
                    m.method === method &&
                    (sessionId === undefined || m.sessionId === sessionId),
                );
                if (hit) return resolve(hit);
                if (Date.now() > deadline) {
                  return reject(new Error(`Timed out waiting for CDP event ${method}`));
                }
                setTimeout(check, 20);
              };
              check();
            });

          c1.ego.sendCDPMessage(
            JSON.stringify({ id: 10, sessionId: sess1b, method: "Page.enable", params: {} }),
          );
          await waitReply(c1Msgs, 10, sess1b);

          c1.ego.sendCDPMessage(
            JSON.stringify({
              id: 11,
              sessionId: sess1b,
              method: "Page.navigate",
              params: { url: fixture.baseUrl + "/simple" },
            }),
          );
          await waitReply(c1Msgs, 11, sess1b);
          await waitEvent(c1Msgs, "Page.loadEventFired", sess1b);

          c1.ego.sendCDPMessage(
            JSON.stringify({
              id: 12,
              sessionId: sess1b,
              method: "Runtime.evaluate",
              params: {
                expression: `(() => {
                  window.__bu = (e) => { e.preventDefault(); e.returnValue = ""; };
                  window.addEventListener("beforeunload", window.__bu);
                  document.getElementById("btn-primary")?.click();
                  return navigator.userActivation?.hasBeenActive ?? true;
                })()`,
                userGesture: true,
                returnByValue: true,
              },
            }),
          );
          const buSetup = await waitReply(c1Msgs, 12, sess1b);
          assert.equal(buSetup.result?.result?.value, true);

          await c1.ego.closeTaskSpace();
          const dialogEvt = await waitEvent(c1Msgs, "Page.javascriptDialogOpening", sess1b);
          assert.equal(dialogEvt.params?.type, "beforeunload");

          c1.ego.sendCDPMessage(
            JSON.stringify({
              id: 13,
              sessionId: sess1b,
              method: "Page.handleJavaScriptDialog",
              params: { accept: false },
            }),
          );
          const cancellation = await waitReply(c1Msgs, 13, sess1b);
          assert.equal(cancellation.error, undefined);
          const dismissed = await waitEvent(c1Msgs, "Page.javascriptDialogClosed", sess1b);
          assert.equal(dismissed.params?.result, false);
          // Allow the posted window-modal notifications to run. A previously
          // closed JS dialog must never turn into a new permission prompt.
          await new Promise((r) => setTimeout(r, 150));

          const afterCancelList = await c1.ego.listTaskSpaces();
          const retained = afterCancelList.taskSpaces.find((s) => s.id === s1.id);
          assert.equal(
            retained?.ownership,
            "agent",
            "Canceling beforeunload must preserve ownership and keep TaskSpace alive",
          );

          c1.ego.sendCDPMessage(
            JSON.stringify({
              id: 14,
              sessionId: sess1b,
              method: "Runtime.evaluate",
              params: {
                expression: `(() => {
                  window.removeEventListener("beforeunload", window.__bu);
                  return document.title;
                })()`,
                returnByValue: true,
              },
            }),
          );
          const buTitle = await waitReply(c1Msgs, 14, sess1b);
          assert.equal(buTitle.result?.result?.value, "Simple Fixture");

          await c1.ego.closeTaskSpace();
          await new Promise((r) => setTimeout(r, 150));
          const afterConfirmList = await c1.ego.listTaskSpaces();
          assert.equal(
            afterConfirmList.taskSpaces.some((s) => s.id === s1.id),
            false,
            "TaskSpace must be removed once window actually closes",
          );

          c2.ego.useTaskSpace(s2.id);
          await c2.ego.closeTaskSpace();
        } finally {
          await c1.close().catch(() => {});
          await c2.close().catch(() => {});
          await cTemp.close().catch(() => {});
          await cBad.close().catch(() => {});
        }

        // Verify session2.close() tears down chrome.exe gracefully via Browser.close (exitCode=0 without taskkill)
        await session2.close();
        assert.equal(
          session2.child.exitCode,
          0,
          `Expected graceful Browser.close exitCode=0, got ${session2.child.exitCode}`,
        );
      } finally {
        if (session2) {
          await session2.close().catch(() => {});
        }
      }
    } finally {
      await fixture.close().catch(() => {});
      await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "chrome-e2e: Phase 1-3 viewport >=779, snapshotDiff, smartSubmit, networkCapture ring/isolation, and guarded policy",
  { timeout: 120000 },
  async () => {
    assert.ok(fs.existsSync(CHROME_PERF_EXE), `Missing ${CHROME_PERF_EXE}`);
    assert.ok(fs.existsSync(MY_EGO_CLI), `Missing ${MY_EGO_CLI}`);
    assert.ok(fs.existsSync(SDK_DIST_PATH), `Missing ${SDK_DIST_PATH}`);

    const rand = crypto.randomBytes(4).toString("hex");
    const userDataDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "my-ego-p3-chrome-"),
    );
    const stateDir = path.join(userDataDir, "sdk-state");
    await fsp.mkdir(stateDir, { recursive: true });

    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/diff") {
        const items = Array.from({ length: 120 }, (_, i) => `<button id="b${i}">Item ${i}</button>`).join("");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><h1 id="hdr">Initial</h1><button id="toggle" onclick="document.getElementById('hdr').textContent='Updated'">Toggle</button><div>${items}</div></body></html>`);
        return;
      }
      if (u.pathname === "/form") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><form action="/form-done" method="get"><input id="f-title" name="title" /><textarea id="f-notes" name="notes"></textarea><select id="f-cat" name="category"><option value="alpha">alpha</option><option value="beta">beta</option></select><button id="f-submit" type="submit">Submit</button></form></body></html>`);
        return;
      }
      if (u.pathname === "/form-done") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><pre id="qs">${u.search}</pre></body></html>`);
        return;
      }
      if (u.pathname === "/bing-search") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><form id="sb_form" action="/search" method="get"><input id="sb_form_q" name="q" type="search" /><button type="submit">Go</button></form></body></html>`);
        return;
      }
      if (u.pathname === "/bing-textarea") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><form id="sb_form" action="/search" method="get"><textarea id="sb_form_q" name="q" enterkeyhint="search"></textarea><button type="submit">Go</button></form></body></html>`);
        return;
      }
      if (u.pathname === "/search") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><pre id="search-qs">${u.search}</pre></body></html>`);
        return;
      }
      if (u.pathname === "/net") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><pre id="net-out">ready</pre><script>window.runFetch = async (ep) => { const r = await fetch(ep); const t = await r.text(); document.getElementById('net-out').textContent = t; return t; }; window.runBurst = async (n) => { for (let i = 0; i < n; i++) { await fetch('/api/burst?i=' + i); } document.getElementById('net-out').textContent = 'burst-done'; return n; };</script></body></html>`);
        return;
      }
      if (u.pathname.startsWith("/api/")) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ path: u.pathname, q: u.search }));
        return;
      }
      if (u.pathname === "/spa-enter") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <form id="spa-form" action="/search" method="get">
            <input id="spa-q" name="q" type="text" />
          </form>
          <script>
            window.__spaKeyCount = 0;
            window.__spaSubmitCount = 0;
            document.getElementById("spa-form").addEventListener("submit", (e) => {
              e.preventDefault();
              window.__spaSubmitCount += 1;
            });
            window.addEventListener("keydown", (e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                window.__spaKeyCount += 1;
                fetch("/api/spa?q=" + encodeURIComponent(document.getElementById("spa-q").value));
              }
            }, { capture: true });
          </script>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const browserPipe = `\\\\.\\pipe\\my-ego-p3-b-${process.pid}-${rand}`;
    const runnerPipe = `\\\\.\\pipe\\my-ego-p3-r-${process.pid}-${rand}`;

    let session = null;
    try {
      session = await launchMyEgo({
        browserMode: "chrome",
        browserExe: CHROME_PERF_EXE,
        userDataDir,
        browserPipe,
        runnerPipe,
        sdkPath: SDK_DIST_PATH,
        gracefulCloseTimeoutMs: 15000,
      });

      const script = `
        process.env.EGO_BROWSER_STATE_DIR = ${JSON.stringify(stateDir)};
        const out = {};
        const t1 = await taskSpace("p3-main");
        const t2 = await taskSpace("p3-other");
        const p1 = t1.page("p1");
        const p2 = t2.page("p1");

        try {
          await p1.goto(${JSON.stringify(baseUrl + "/diff")});
          out.innerHeight = await p1.evaluate(() => window.innerHeight);

          const diffBase = await snapshotDiff(p1, { scope: "full_page" });
          const fullSnap = await p1.snapshot({ scope: "full_page" });
          const diffRepeat = await snapshotDiff(p1, { scope: "full_page" });
          await p1.click("#toggle");
          await p1.waitForTimeout(100);
          const diffMut = await snapshotDiff(p1, { scope: "full_page" });
          const diffWithRefs = await snapshotDiff(p1, {
            scope: "full_page",
            includeRefs: true,
          });
          const baseJsonLen = JSON.stringify(diffBase).length;
          const repeatJsonLen = JSON.stringify(diffRepeat).length;
          const mutJsonLen = JSON.stringify(diffMut).length;
          out.fullLen = fullSnap.length;
          out.diffBaseJsonLen = baseJsonLen;
          out.diffRepeatJsonLen = repeatJsonLen;
          out.diffMutJsonLen = mutJsonLen;
          out.diffUnchanged =
            diffRepeat?.unchanged === true &&
            diffRepeat?.refsOmitted === true &&
            Array.isArray(diffRepeat?.refs) &&
            diffRepeat.refs.length === 0 &&
            repeatJsonLen < baseJsonLen * 0.01;
          out.diffMutChanged =
            diffMut?.unchanged === false &&
            diffMut?.refsFiltered === true &&
            mutJsonLen < baseJsonLen * 0.05;
          out.diffIncludeRefsOk =
            diffWithRefs?.unchanged === true &&
            Array.isArray(diffWithRefs?.refs) &&
            diffWithRefs.refs.length >= 120 &&
            !diffWithRefs.refsOmitted &&
            !diffWithRefs.refsFiltered;

          await p1.goto(${JSON.stringify(baseUrl + "/bing-search")});
          await p1.fill("#sb_form_q", "chromium web browser");
          await p1.press("#sb_form_q", "Enter");
          await p1.waitForURL(/\\/search\\?/, { timeout: 10000 });
          const bingInputUrl = await p1.url();

          await p1.goto(${JSON.stringify(baseUrl + "/bing-textarea")});
          await p1.fill("#sb_form_q", "chromium web browser");
          await p1.press("#sb_form_q", "Enter");
          await p1.waitForURL(/\\/search\\?/, { timeout: 10000 });
          const bingTextareaUrl = await p1.url();
          out.bingEnterClean =
            bingInputUrl.includes("q=chromium+web+browser") &&
            !bingInputUrl.includes("%0D%0A") &&
            !bingInputUrl.includes("%0A") &&
            bingTextareaUrl.includes("q=chromium+web+browser") &&
            !bingTextareaUrl.includes("%0D%0A") &&
            !bingTextareaUrl.includes("%0A");

          await p1.goto(${JSON.stringify(baseUrl + "/form")});
          const subRes = await smartSubmit(p1, {
            fields: {
              "#f-title": "Phase 3 Title",
              "#f-notes": "Notes 123",
              "#f-cat": "beta",
            },
            submitSelector: "#f-submit",
            verify: async (page) => {
              await page.waitForURL(/\\/form-done/, { timeout: 10000 });
              return (await page.url()).includes("title=Phase+3+Title");
            },
          });
          await p1.waitForURL(/\\/form-done/, { timeout: 10000 });
          out.formQs = await p1.evaluate(() => document.querySelector("#qs")?.textContent || "");
          out.smartSubmitted = subRes?.submitted === true && subRes.verified === true && subRes.outcome === "confirmed";

          await enableNetworkCapture(t1, { includeBody: true });
          await enableNetworkCapture(t2, { includeBody: true });
          await p1.goto(${JSON.stringify(baseUrl + "/net")});
          await p2.goto(${JSON.stringify(baseUrl + "/net")});
          await p1.evaluate(() => window.runFetch("/api/alpha"));
          await p2.evaluate(() => window.runFetch("/api/beta"));
          await p1.waitForTimeout(100);
          const cap1 = await getNetworkCaptures(t1);
          const cap2 = await getNetworkCaptures(t2);
          const u1 = (cap1?.entries || []).map((e) => e.url || "");
          const u2 = (cap2?.entries || []).map((e) => e.url || "");
          out.netIsolationOk =
            u1.some((u) => u.includes("/api/alpha")) &&
            !u1.some((u) => u.includes("/api/beta")) &&
            u2.some((u) => u.includes("/api/beta")) &&
            !u2.some((u) => u.includes("/api/alpha"));

          await clearNetworkCaptures(t1);
          await p1.evaluate(async () => {
            const batch = 25;
            for (let i = 0; i < 110; i += batch) {
              await Promise.all(
                Array.from({ length: Math.min(batch, 110 - i) }, (_, j) =>
                  fetch("/api/burst?i=" + (i + j)),
                ),
              );
            }
          });
          await p1.waitForTimeout(250);
          const burstCaps = await getNetworkCaptures(t1);
          out.burstBoundOk =
            burstCaps.entries.length <= 100 &&
            burstCaps.totalBytes <= 4 * 1024 * 1024 &&
            burstCaps.evictedCount >= 10;

          await clearNetworkCaptures(t1);
          const cleared = await getNetworkCaptures(t1);
          out.clearedZero = cleared.entries.length === 0;

          await setSpacePolicy(t1, "guarded");
          let evalBlocked = false;
          try {
            await p1.evaluate(() => 1 + 1);
          } catch {
            evalBlocked = true;
          }
          let settingsBlocked = false;
          try {
            await p1.goto("chrome://settings", { timeout: 5000 });
          } catch {
            settingsBlocked = true;
          }
          await setSpacePolicy(t1, "full").catch(() => {});
          let agentRelaxBlocked = false;
          try {
            const relaxRes = await setSpacePolicy(t1, "full");
            agentRelaxBlocked = relaxRes?.error_code === "EGO_POLICY_BLOCKED";
          } catch (e) {
            agentRelaxBlocked = e?.error_code === "EGO_POLICY_BLOCKED";
          }
          out.policyOk = evalBlocked && settingsBlocked && agentRelaxBlocked;
          out.t1SpaceId = t1.spaceId;
        } finally {
          await t2.finish({ keep: [] }).catch(() => {});
        }
        cliLog("__P3_E2E__=" + JSON.stringify(out));
      `;

      const res = await runCliAsync(["--runner-pipe", runnerPipe, "-e", script]);
      assert.equal(res.status, 0, res.stderr);
      const match = res.stdout.match(/__P3_E2E__=(\{[^\n]+\})/);
      assert.ok(match, `Missing __P3_E2E__ output:\n${res.stdout}\n${res.stderr}`);
      const out = JSON.parse(match[1]);
      assert.ok(out.innerHeight >= 779, `Expected innerHeight >= 779, got ${out.innerHeight}`);
      assert.equal(out.diffUnchanged, true, `diffUnchanged (>99% shrink) failed: ${JSON.stringify(out)}`);
      assert.equal(out.diffMutChanged, true, `diffMutChanged (>95% shrink) failed: ${JSON.stringify(out)}`);
      assert.equal(out.diffIncludeRefsOk, true, `diffIncludeRefsOk failed: ${JSON.stringify(out)}`);
      assert.equal(out.bingEnterClean, true, `bingEnterClean failed: ${JSON.stringify(out)}`);
      assert.equal(out.smartSubmitted, true);
      assert.match(out.formQs, /category=beta/);
      assert.equal(out.netIsolationOk, true, `netIsolation failed: ${JSON.stringify(out)}`);
      assert.equal(out.burstBoundOk, true, `burstBound failed: ${JSON.stringify(out)}`);
      assert.equal(out.clearedZero, true);
      assert.equal(out.policyOk, true, `policy failed: ${JSON.stringify(out)}`);

      // Human-authenticated relaxation back to "full" + post-relax eval check
      const humanRelaxShim = await createEgoShim(browserPipe);
      try {
        await humanRelaxShim.ego.hello({
          role: "human",
          agentLabel: "p3-human-relax",
          humanToken: session.humanToken,
        });
        const relaxOk = await humanRelaxShim.ego.setSpacePolicy({
          taskSpaceId: out.t1SpaceId,
          policyMode: "full",
        });
        assert.equal(relaxOk?.policyMode, "full");
      } finally {
        await humanRelaxShim.close().catch(() => {});
      }
      const postRelaxRes = await runCliAsync([
        "--runner-pipe",
        runnerPipe,
        "-e",
        `process.env.EGO_BROWSER_STATE_DIR = ${JSON.stringify(stateDir)}; const t1 = await taskSpace("p3-main"); const val = await t1.page("p1").evaluate(() => 21 * 2); await t1.finish({ keep: [] }); cliLog("__RELAX_VAL__=" + val);`,
      ]);
      assert.equal(postRelaxRes.status, 0, postRelaxRes.stderr);
      assert.match(postRelaxRes.stdout, /__RELAX_VAL__=42/);

      // Claim-approval InfoBar check against initial user-owned Chrome Browser window:
      // 1st claim opens InfoBar (pending); 2nd concurrent claim hits EGO_OPERATION_FAILED ("already pending");
      // Browser.close tears down InfoBar and resolves 1st claim with EGO_TASK_SPACE_USER_IN_CONTROL.
      const probe1 = await createEgoShim(browserPipe);
      const probe2 = await createEgoShim(browserPipe);
      let pendingClaim = null;
      try {
        const spacesRes = await probe1.ego.listTaskSpaces();
        const userSpace = (spacesRes.taskSpaces || []).find(
          (s) => s.createdBy === "user" && s.ownership === "user",
        );
        assert.ok(userSpace, `Expected initial user-owned Chrome window space, got: ${JSON.stringify(spacesRes)}`);
        pendingClaim = probe1.ego.claimTaskSpace(userSpace.id, "infobar-claim-test");
        await new Promise((r) => setTimeout(r, 250));
        const dupRes = await probe2.ego.claimTaskSpace(userSpace.id);
        assert.equal(dupRes?.error_code, "EGO_OPERATION_FAILED");
        assert.match(dupRes?.error || "", /already pending/i);
      } finally {
        await probe2.close().catch(() => {});
        await session.close();
        session = null;
        if (pendingClaim) {
          const claimOutcome = await Promise.race([
            pendingClaim.catch((e) => ({ error_code: e?.error_code || e?.message })),
            new Promise((r) => setTimeout(() => r({ error_code: "TIMEOUT" }), 5000)),
          ]);
          assert.ok(
            claimOutcome?.error_code === "EGO_TASK_SPACE_USER_IN_CONTROL" ||
              claimOutcome?.error_code === "EGO_BROWSER_UNAVAILABLE",
            `Expected claim rejection on InfoBar teardown, got: ${JSON.stringify(claimOutcome)}`,
          );
        }
        await probe1.close().catch(() => {});
      }
    } finally {
      if (session) {
        await session.close().catch(() => {});
      }
      await new Promise((resolve) => srv.close(resolve));
      await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "chrome-e2e: Phase 6 multi-agent isolation, ephemeral OTR, human revocation, >=10 guarded vectors, and SPA Enter single submit",
  { timeout: 120000 },
  async () => {
    assert.ok(fs.existsSync(CHROME_PERF_EXE), `Missing ${CHROME_PERF_EXE}`);
    assert.ok(fs.existsSync(SDK_DIST_PATH), `Missing ${SDK_DIST_PATH}`);

    const rand = crypto.randomBytes(4).toString("hex");
    const userDataDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "my-ego-p6-e2e-"),
    );
    const stateDir = path.join(userDataDir, "state");
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/page") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <form id="spa-form" action="/done" method="get">
            <input id="spa-q" name="q" type="text" />
          </form>
          <input id="file-in" type="file" />
          <script>
            window.__spaKeyCount = 0;
            window.__spaSubmitCount = 0;
            document.getElementById("spa-form").addEventListener("submit", (e) => {
              e.preventDefault();
              window.__spaSubmitCount += 1;
            });
            window.addEventListener("keydown", (e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                window.__spaKeyCount += 1;
                fetch("/api/spa?q=" + encodeURIComponent(document.getElementById("spa-q").value));
              }
            }, { capture: true });
          </script>
        </body></html>`);
        return;
      }
      if (u.pathname.startsWith("/api/")) {
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "set-cookie": "srv_tok=secret; Path=/",
        });
        res.end(JSON.stringify({ ok: true, path: u.pathname }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body>done</body></html>");
    });

    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const browserPipe = `\\\\.\\pipe\\my-ego-p6-b-${process.pid}-${rand}`;
    const runnerPipe = `\\\\.\\pipe\\my-ego-p6-r-${process.pid}-${rand}`;

    let session = null;
    try {
      session = await launchMyEgo({
        browserMode: "chrome",
        browserExe: CHROME_PERF_EXE,
        userDataDir,
        stateDir,
        browserPipe,
        runnerPipe,
        sdkPath: SDK_DIST_PATH,
        maxWorkers: 4,
        extraBrowserArgs: ["--no-startup-window"],
      });

      const myEgoCliMjs = path.join(REPO_ROOT, "runtime", "my-ego-cli.mjs");
      const runAgent = (agentId, code) =>
        new Promise((resolve, reject) => {
          const c = spawn(
            process.execPath,
            [
              myEgoCliMjs,
              "--runner-pipe",
              runnerPipe,
              "--browser-pipe",
              browserPipe,
              "--state-dir",
              stateDir,
              "--agent-id",
              agentId,
              "-e",
              code,
            ],
            { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
          );
          let stdout = "";
          let stderr = "";
          c.stdout.on("data", (d) => (stdout += d));
          c.stderr.on("data", (d) => (stderr += d));
          c.on("error", reject);
          c.on("close", (status) => resolve({ status, stdout, stderr }));
        });

      // 1. 4-agent parallel execution + cross-agent isolation
      const agentResults = await Promise.all(
        ["ag-1", "ag-2", "ag-3", "ag-4"].map((id) =>
          runAgent(
            id,
            `
            const task = await taskSpace("space-" + ${JSON.stringify(id)});
            const p1 = task.page("p1");
            await enableNetworkCapture(task, { includeBody: true });
            await p1.goto(${JSON.stringify(baseUrl + "/page")});
            await p1.evaluate((u) => fetch(u), "/api/" + ${JSON.stringify(id)});
            await p1.waitForTimeout(100);
            const caps = await getNetworkCaptures(task);
            cliLog("__P6_OUT__=" + JSON.stringify({ spaceId: task.spaceId, pid: process.pid, urls: (caps.entries || []).map(e => e.url) }));
          `,
          ),
        ),
      );
      const parsedAgents = agentResults.map((r, i) => {
        assert.equal(r.status, 0, `Agent ${i} failed: ${r.stderr}`);
        const m = r.stdout.match(/__P6_OUT__=(\{[^\n]+\})/);
        assert.ok(m, `Missing __P6_OUT__ for agent ${i}: ${r.stdout}`);
        return JSON.parse(m[1]);
      });
      assert.equal(new Set(parsedAgents.map((a) => a.pid)).size, 4);

      // Verify cross-agent access rejection (ag-1 cannot use/snapshot/capture/close ag-2's space)
      const ag2Id = parsedAgents[1].spaceId;
      const crossRes = await runAgent(
        "ag-1",
        `
        const list = await listTaskSpaces();
        const other = list.find(s => s.id === ${ag2Id});
        let snapErr = null;
        try {
          ego.useTaskSpace(${ag2Id});
          await ego.snapshot();
        } catch (e) { snapErr = e?.error_code || e?.message; }
        const capErr = await ego.getNetworkCaptures({ taskSpaceId: ${ag2Id} });
        ego.useTaskSpace(${ag2Id});
        const closeErr = await ego.closeTaskSpace();
        cliLog("__P6_OUT__=" + JSON.stringify({ otherOwn: other?.isOwnSpace, otherUrl: other?.url, snapErr, capErr: capErr?.error_code, closeErr: closeErr?.error_code }));
      `,
      );
      assert.equal(crossRes.status, 0, crossRes.stderr);
      const crossJson = JSON.parse(crossRes.stdout.match(/__P6_OUT__=(\{[^\n]+\})/)[1]);
      assert.equal(crossJson.otherOwn, false);
      assert.equal(crossJson.snapErr, "EGO_TASK_SPACE_UNAVAILABLE");
      assert.equal(crossJson.capErr, "EGO_TASK_SPACE_UNAVAILABLE");
      assert.equal(crossJson.closeErr, "EGO_TASK_SPACE_UNAVAILABLE");

      // 2. Ephemeral OTR cookie & storage isolation
      const ephRes = await runAgent(
        "ag-1",
        `
        const eph = await ego.createTaskSpace("eph-otr", { isolation: "ephemeral" });
        if (eph.error) throw new Error(eph.error);
        const task = await taskSpace(eph.id);
        const p1 = (await task.pages())[0] || (await task.newPage());
        await p1.goto(${JSON.stringify(baseUrl + "/page")});
        await p1.evaluate(() => {
          document.cookie = "eph_secret=only_otr; path=/; max-age=3600";
          localStorage.setItem("eph_ls", "secret_val");
        });
        await task.finish({ keep: [] });

        const shared = await taskSpace("shared-check");
        const sp1 = shared.page("p1");
        await sp1.goto(${JSON.stringify(baseUrl + "/page")});
        const leaked = await sp1.evaluate(() => ({
          cookie: document.cookie,
          ls: localStorage.getItem("eph_ls"),
        }));
        await shared.finish({ keep: [] });
        cliLog("__P6_OUT__=" + JSON.stringify({ ephId: eph.id, leaked }));
      `,
      );
      assert.equal(ephRes.status, 0, ephRes.stderr);
      const ephJson = JSON.parse(ephRes.stdout.match(/__P6_OUT__=(\{[^\n]+\})/)[1]);
      assert.equal(ephJson.leaked.ls, null);
      assert.equal(ephJson.leaked.cookie.includes("eph_secret"), false);

      // 3. >= 10 guarded bypass vectors returning EGO_POLICY_BLOCKED + SPA Enter single submit
      const guardRes = await runAgent(
        "ag-1",
        `
        const task = await taskSpace("space-ag-1");
        const p1 = task.page("p1");
        await p1.goto(${JSON.stringify(baseUrl + "/page")});

        // SPA Enter single submit (preventDefault + fetch on window capture listener)
        await p1.fill("#spa-q", "spa query");
        await p1.press("#spa-q", "Enter");
        await p1.waitForTimeout(150);
        const spaCounts = await p1.evaluate(() => ({
          keyCount: window.__spaKeyCount,
          submitCount: window.__spaSubmitCount,
        }));

        await enableNetworkCapture(task, { includeBody: true });
        await setSpacePolicy(task, "guarded");
        const vectors = {};
        const expectBlocked = async (name, fn) => {
          try {
            await fn();
            vectors[name] = "ALLOWED";
          } catch (e) {
            vectors[name] = e?.error_code || (String(e).includes("EGO_POLICY_BLOCKED") ? "EGO_POLICY_BLOCKED" : String(e));
          }
        };
        await expectBlocked("Runtime.evaluate", () => p1.cdp("Runtime.evaluate", { expression: "1+1" }));
        await expectBlocked("Runtime.callFunctionOn", () => p1.cdp("Runtime.callFunctionOn", { functionDeclaration: "()=>1", executionContextId: 1 }));
        await expectBlocked("Runtime.compileScript", () => p1.cdp("Runtime.compileScript", { expression: "1", sourceURL: "x", persistScript: false }));
        await expectBlocked("Fetch.enable", () => p1.cdp("Fetch.enable", {}));
        await expectBlocked("Network.getCookies", () => p1.cdp("Network.getCookies", {}));
        await expectBlocked("Storage.getCookies", () => p1.cdp("Storage.getCookies", {}));
        await expectBlocked("Storage.setCookies", () => p1.cdp("Storage.setCookies", { cookies: [] }));
        await expectBlocked("DOM.setFileInputFiles", () => p1.cdp("DOM.setFileInputFiles", { files: [], nodeId: 1 }));
        await expectBlocked("Debugger.enable", () => p1.cdp("Debugger.enable", {}));
        await expectBlocked("Target.exposeDevToolsProtocol", () => p1.cdp("Target.exposeDevToolsProtocol", { targetId: p1.targetId }));
        await expectBlocked("Page.navigate_file", () => p1.cdp("Page.navigate", { url: "file:///C:/Windows/win.ini" }));
        await expectBlocked("Browser.setDownloadBehavior", () => p1.cdp("Browser.setDownloadBehavior", { behavior: "allow" }));

        const fullAttempt = await setSpacePolicy(task, "full");
        cliLog("__P6_OUT__=" + JSON.stringify({ spaCounts, vectors, fullAttemptCode: fullAttempt?.error_code }));
      `,
      );
      assert.equal(guardRes.status, 0, guardRes.stderr);
      const guardJson = JSON.parse(guardRes.stdout.match(/__P6_OUT__=(\{[^\n]+\})/)[1]);
      assert.equal(guardJson.spaCounts.keyCount, 1);
      assert.equal(guardJson.spaCounts.submitCount, 0);
      for (const [k, v] of Object.entries(guardJson.vectors)) {
        assert.equal(v, "EGO_POLICY_BLOCKED", `Expected ${k} -> EGO_POLICY_BLOCKED, got ${v}`);
      }
      assert.equal(guardJson.fullAttemptCode, "EGO_POLICY_BLOCKED");

      // 4. Human revokeSpace + openUserWindow + Browser.close protection
      const humanShim = await createEgoShim(browserPipe);
      try {
        const hHello = await humanShim.ego.hello({
          role: "human",
          agentLabel: "p6-e2e-human",
          humanToken: session.humanToken,
        });
        assert.equal(hHello.role, "human");
        const winRes = await humanShim.ego.openUserWindow({ url: baseUrl + "/page" });
        assert.equal(winRes.ok, true);

        const ag1SpaceId = parsedAgents[0].spaceId;
        const revRes = await humanShim.ego.revokeSpace({
          taskSpaceId: ag1SpaceId,
          reason: "human_paused",
        });
        assert.equal(revRes.ok, true);
        assert.ok(revRes.revokedIds.includes(ag1SpaceId));

        const postRevoke = await runAgent(
          "ag-1",
          `
          ego.useTaskSpace(${ag1SpaceId});
          const tabsAfterRevoke = await ego.listTabs();
          let snapErrCode = null;
          try {
            await ego.snapshot();
          } catch (e) {
            snapErrCode = e?.error_code || e?.message || null;
          }
          const policyErr = await ego.setSpacePolicy({ taskSpaceId: ${ag1SpaceId}, policyMode: "full" });
          const takeOutcome = await Promise.race([
            ego.takeOverTaskSpace(),
            new Promise((r) => setTimeout(() => r({ pendingApproval: true }), 350)),
          ]);
          const dupTake = await ego.takeOverTaskSpace().catch((e) => ({ error_code: e?.error_code }));
          let closeErr = null;
          await new Promise((resolve) => {
            ego.onSendCDPMessageError = (msg, code) => resolve({ msg, code });
            ego.onCDPMessage = (raw) => {
              const m = JSON.parse(raw);
              if (m.id === 991) resolve(m.error || m.result);
            };
            ego.sendCDPMessage(JSON.stringify({ id: 991, method: "Browser.close", params: {} }));
            setTimeout(() => resolve({ timeout: true }), 1000);
          }).then((r) => { closeErr = r; });
          cliLog("__P6_OUT__=" + JSON.stringify({
            tabsErrCode: tabsAfterRevoke?.error_code,
            snapErrCode,
            policyErrCode: policyErr?.error_code,
            takeOutcome,
            dupTakeCode: dupTake?.error_code,
            closeErr,
          }));
        `,
        );
        assert.equal(postRevoke.status, 0, postRevoke.stderr);
        const postRevJson = JSON.parse(postRevoke.stdout.match(/__P6_OUT__=(\{[^\n]+\})/)[1]);
        assert.equal(postRevJson.tabsErrCode, "EGO_TASK_SPACE_USER_IN_CONTROL");
        assert.equal(postRevJson.snapErrCode, "EGO_TASK_SPACE_USER_IN_CONTROL");
        assert.ok(
          postRevJson.policyErrCode === "EGO_TASK_SPACE_USER_IN_CONTROL" ||
            postRevJson.policyErrCode === "EGO_POLICY_BLOCKED",
          `Unexpected setSpacePolicy after revoke: ${JSON.stringify(postRevJson)}`,
        );
        assert.equal(
          postRevJson.takeOutcome?.pendingApproval,
          true,
          `takeOver after human_paused must wait for InfoBar approval, got: ${JSON.stringify(postRevJson.takeOutcome)}`,
        );
        assert.equal(postRevJson.dupTakeCode, "EGO_OPERATION_FAILED");
        assert.ok(
          JSON.stringify(postRevJson.closeErr).includes("EGO_POLICY_BLOCKED"),
          `Expected Browser.close EGO_POLICY_BLOCKED when user window exists: ${JSON.stringify(postRevJson)}`,
        );
      } finally {
        await humanShim.close().catch(() => {});
      }
    } finally {
      if (session) {
        await session.close().catch(() => {});
      }
      await new Promise((resolve) => srv.close(resolve));
      await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  },
);

import { createServer } from "node:http";

function renderSimpleHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Simple Fixture</title>
  <style>
    body { font-family: sans-serif; margin: 24px; }
    button { padding: 8px 14px; margin-right: 8px; }
  </style>
</head>
<body>
  <h1 id="title">Simple Benchmark Page</h1>
  <p>Deterministic local fixture for my-ego kernel benchmarks.</p>
  <button id="btn-primary" type="button" onclick="window.__clicks = (window.__clicks || 0) + 1; document.getElementById('count').textContent = String(window.__clicks);">Primary Action</button>
  <button id="btn-secondary" type="button" onclick="document.getElementById('status').textContent = 'secondary';">Secondary Action</button>
  <span id="count">0</span>
  <span id="status">idle</span>
</body>
</html>`;
}

function renderLargeHtml() {
  const groups = [];
  let index = 0;
  for (let g = 0; g < 50; g += 1) {
    const controls = [];
    for (let i = 0; i < 10; i += 1) {
      const id = `ctrl-${index}`;
      if (i % 5 === 4) {
        controls.push(
          `<input id="${id}" type="text" aria-label="Field ${index}" value="val-${index}" />`,
        );
      } else {
        controls.push(
          `<button id="${id}" type="button" onclick="window.__largeClicks = (window.__largeClicks || 0) + 1; document.getElementById('large-count').textContent = String(window.__largeClicks);">Control ${index}</button>`,
        );
      }
      index += 1;
    }
    groups.push(
      `<section class="group" data-group="${g}"><h2>Group ${g}</h2><div class="row">${controls.join("")}</div></section>`,
    );
  }
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Large Fixture (500 Controls)</title>
  <style>
    body { font-family: sans-serif; margin: 16px; }
    .group { margin-bottom: 12px; padding: 8px; border: 1px solid #ccc; }
    .row { display: flex; flex-wrap: wrap; gap: 6px; }
    button, input { font-size: 13px; padding: 4px 8px; }
  </style>
</head>
<body>
  <h1>Large Benchmark Page</h1>
  <div>Clicks: <span id="large-count">0</span></div>
  <main id="controls">${groups.join("\n")}</main>
</body>
</html>`;
}

function renderIframeParentHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Iframe Fixture</title>
  <style>
    body { font-family: sans-serif; margin: 20px; }
    iframe { width: 640px; height: 260px; border: 1px solid #888; display: block; margin-top: 12px; }
  </style>
</head>
<body>
  <h1>Iframe Parent Page</h1>
  <button id="outer-btn" type="button">Outer Button</button>
  <iframe id="child-frame" title="Child Frame" src="/iframe-child"></iframe>
</body>
</html>`;
}

function renderIframeChildHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Iframe Child</title>
  <style>
    body { font-family: sans-serif; margin: 12px; }
    button { padding: 6px 10px; margin-right: 8px; }
  </style>
</head>
<body>
  <h2>Child Frame Content</h2>
  <button id="inner-btn-1" type="button">Inner Action One</button>
  <button id="inner-btn-2" type="button">Inner Action Two</button>
  <input id="inner-input" type="text" aria-label="Inner Input" value="child-ready" />
</body>
</html>`;
}

function renderVisualHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Visual Screenshot Fixture</title>
  <style>
    body {
      margin: 0;
      padding: 24px;
      font-family: sans-serif;
      background: linear-gradient(135deg, #0f172a, #1e293b);
      color: #f8fafc;
    }
    .card {
      padding: 16px;
      border-radius: 12px;
      background: #334155;
      border: 2px solid #38bdf8;
      width: 660px;
    }
    canvas {
      display: block;
      margin-top: 12px;
      border: 1px solid #94a3b8;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Visual Fixture</h1>
    <p>Canvas + CSS gradient for screenshot latency benchmarking.</p>
    <canvas id="scene" width="640" height="320"></canvas>
  </div>
  <script>
    const canvas = document.getElementById("scene");
    const ctx = canvas.getContext("2d");
    const grad = ctx.createLinearGradient(0, 0, 640, 320);
    grad.addColorStop(0, "#ef4444");
    grad.addColorStop(0.5, "#10b981");
    grad.addColorStop(1, "#3b82f6");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 640, 320);
    ctx.fillStyle = "#fde047";
    ctx.fillRect(40, 40, 160, 120);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 24px sans-serif";
    ctx.fillText("MY-EGO BENCHMARK", 230, 110);
    document.body.dataset.visualReady = "true";
  </script>
</body>
</html>`;
}

const ROUTES = {
  "/simple": renderSimpleHtml,
  "/large": renderLargeHtml,
  "/iframe": renderIframeParentHtml,
  "/iframe-child": renderIframeChildHtml,
  "/visual": renderVisualHtml,
};

export async function startFixtureServer({ port = 0, host = "127.0.0.1" } = {}) {
  const server = createServer((req, res) => {
    const path = new URL(req.url || "/", `http://${host}`).pathname;
    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const renderer = ROUTES[path];
    if (!renderer) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(renderer());
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const baseUrl = `http://${host}:${address.port}`;
  return {
    baseUrl,
    server,
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      });
    },
  };
}

if (import.meta.url === `file:///${process.argv[1]?.replaceAll("\\", "/")}`) {
  const fixture = await startFixtureServer();
  console.log(`Fixture server listening at ${fixture.baseUrl}`);
}

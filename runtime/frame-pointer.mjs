// The SDK scrolls an iframe until *some* of its owner is visible. A point
// inside its document can still land outside the parent viewport. Keep this
// compatibility adapter per connection, detached from read-only snapshots,
// raw coordinate clicks and keyboard input. Never retry a dispatched press.
const MAX_PENDING = 64;
const MAX_AGE_MS = 5000;

function remember(map, key, value) {
  map.delete(key);
  if (map.size >= MAX_PENDING) map.delete(map.keys().next().value);
  map.set(key, value);
}

export function createFramePointerGuard() {
  const pending = new Map();
  const frames = new Map();
  // OOPIF input is local to a child CDP session. The parent itself may be
  // covered by another element even when the child sees an unobstructed hit.
  const children = new Map();
  const key = (session, id) => session + ":" + id;

  function reply(message) {
    const child = message?.params?.sessionId;
    if (child && message.method === "Target.attachedToTarget") {
      const info = message.params.targetInfo;
      if (info?.type === "iframe" && info.targetId) remember(children, child, info.targetId);
      return;
    }
    if (child && message.method === "Target.detachedFromTarget") {
      children.delete(child);
      frames.delete(child);
      return;
    }
    if (!message?.sessionId || !Number.isInteger(message.id)) return;
    const id = key(message.sessionId, message.id);
    const rec = pending.get(id);
    if (!rec) return;
    pending.delete(id);
    const backendNodeId = message.result?.backendNodeId;
    if (!Number.isSafeInteger(backendNodeId) || backendNodeId <= 0) return;
    const previous = frames.get(message.sessionId);
    const prepared = previous?.prepared && previous.frameId === rec.frameId &&
      previous.backendNodeId === backendNodeId && previous.space === rec.space &&
      performance.now() - previous.start <= MAX_AGE_MS;
    const revealed = prepared && previous.revealed;
    remember(frames, message.sessionId, { ...rec, backendNodeId, prepared, revealed });
  }

  function request(msg, space) {
    const session = msg?.sessionId;
    if (!session) return;
    const {method, params} = msg;
    if (method === "DOM.getFrameOwner" && Number.isInteger(msg.id) &&
        typeof params?.frameId === "string" && params.frameId) {
      remember(pending, key(session, msg.id), {
        frameId: params.frameId, start: performance.now(), space,
      });
      return;
    }
    let parent = session;
    const childFrame = children.get(session);
    if (childFrame && (method === "Input.dispatchMouseEvent" || method === "Runtime.releaseObject")) {
      for (const [owner, f] of frames) {
        if (f.frameId === childFrame && f.translated && f.space === space) {
          parent = owner;
          break;
        }
      }
    }
    const rec = frames.get(parent);
    if (!rec) return;
    if (rec.space !== space || performance.now() - rec.start > MAX_AGE_MS ||
        method === "Page.navigate" || method === "Page.reload") {
      frames.delete(parent);
      return;
    }
    // Only the SDK's ensureFrameOwnerInView resolves the frame owner itself
    // in this object group. A box read or a raw frame lookup must not scroll.
    if (method === "DOM.resolveNode") {
      if (params?.objectGroup !== "ego-browser" || params.backendNodeId !== rec.backendNodeId) {
        frames.delete(session);
        return;
      }
      rec.prepared = true;
      rec.revealed = false;
      return;
    }
    if (!rec.prepared) return;
    if (method === "DOM.getBoxModel") {
      rec.translated = params?.backendNodeId === rec.backendNodeId;
      // Wait for the SDK to deliver its trusted wheel input. Only then make
      // sure a partially visible frame fits before translating the point.
      if (rec.translated && !rec.revealed) {
        rec.revealed = true;
        return { type: "reveal", backendNodeId: rec.backendNodeId };
      }
      return;
    }
    if (method === "Runtime.releaseObject" && rec.translated) {
      frames.delete(parent);
      return;
    }
    if (method !== "Input.dispatchMouseEvent" || !rec.translated) return;
    if (params?.type === "mouseMoved") {
      rec.moved = { x: params.x, y: params.y, session };
    } else if (params?.type === "mousePressed" && rec.moved &&
               rec.moved.session === session && rec.moved.x === params.x && rec.moved.y === params.y) {
      return { type: "check", parent, frameId: rec.frameId, backendNodeId: rec.backendNodeId, ...rec.moved };
    } else if (params?.type !== "mouseReleased") {
      frames.delete(parent);
    }
  }

  return {
    reply, request,
    get pending() { return pending.size > 0; },
    get active() { return frames.size > 0; },
    clear() { pending.clear(); frames.clear(); },
  };
}

export async function prepareFramePointer(step, session, call) {
  if (step.type === "reveal") {
    // Reuse Chromium's scroll primitive before the SDK computes coordinates.
    // No script evaluation or simulated click. The SDK still checks the node.
    const reply = await call(session, "DOM.scrollIntoViewIfNeeded", {backendNodeId: step.backendNodeId}, 1000);
    if (!reply?.result) return "could not bring the frame into view";
    return;
  }
  // DOM.getNodeForLocation takes document CSS pixels. Input coordinates are
  // viewport-relative. Keep the two separate on a scrolled parent page.
  let {x, y} = step;
  const remote = step.parent !== session;
  if (remote) {
    const box = await call(step.parent, "DOM.getBoxModel", { backendNodeId: step.backendNodeId }, 1000);
    const quad = box?.result?.model?.content;
    if (!Array.isArray(quad) || quad.length !== 8 ||
        !quad.every(Number.isFinite) || quad[0] !== quad[6] || quad[1] !== quad[3] ||
        quad[2] !== quad[4] || quad[5] !== quad[7] || x < 0 || y < 0 ||
        x >= quad[2] - quad[0] || y >= quad[7] - quad[1]) {
      return "could not verify the embedded frame coordinates";
    }
    x += quad[0];
    y += quad[1];
  }
  const metrics = await call(step.parent, "Page.getLayoutMetrics", {}, 1000);
  const view = metrics?.result?.cssVisualViewport || metrics?.result?.cssLayoutViewport;
  if (!view || !Number.isFinite(view.pageX) || !Number.isFinite(view.pageY) ||
      !(x >= 0 && x < view.clientWidth && y >= 0 && y < view.clientHeight)) {
    return "the frame target is outside the visible viewport";
  }
  const hit = await call(step.parent, "DOM.getNodeForLocation", {
    x: Math.floor(x + view.pageX), y: Math.floor(y + view.pageY),
  }, 1000);
  const matched = remote ? hit?.result?.backendNodeId === step.backendNodeId : hit?.result?.frameId === step.frameId;
  if (!matched) return "another element covers the frame or its position changed";
}

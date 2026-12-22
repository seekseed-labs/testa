/**
 * Read only. Filter one Page snapshot locally. A caller can explicitly
 * start a delta series. Ordinary lookups leave the other baseline alone.
 * Never synthesize action refs or send page text back into code.
 */
const ROWS = new Set(["row", "table_row"]);
const ITEMS = new Set(["listItem", "list_item", "treeItem"]);
const TABLES = new Set(["table", "grid", "treeGrid"]);
const CONTAINERS = new Set(["link", "button", "menuItem", "labelText", "option"]);
const OPTIONS = new Set(["exact", "offset", "limit", "maxChars", "scope", "startDelta"]);

function integer(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError("pageFind: invalid " + name);
  }
}

// Native AX names are quoted, with backslash and double quote escaped.
// Do not match role names, URLs, ref numbers, flags or locator metadata.
function matches(line, text, exact) {
  const fields = /(?:^|\s)(?:([a-zA-Z]+)=)?"((?:[^"\\]|\\.)*)"/g;
  for (const [, attr, raw] of line.matchAll(fields)) {
    if (attr && !["value", "placeholder", "desc"].includes(attr)) continue;
    const field = raw.replace(/\\(["\\])/g, "$1");
    if (exact ? field === text : field.includes(text)) return true;
  }
  return false;
}

function indexSnapshot(lines, text, exact) {
  const stack = [];
  const groups = new Set();
  for (const [i, line] of lines.entries()) {
    const parsed = /^( *)([a-zA-Z][\w-]*)\b/.exec(line);
    if (!parsed) continue;
    const indent = parsed[1].length, role = parsed[2];
    while (stack.length && stack.at(-1).indent >= indent) stack.pop().end = i;
    const parent = stack.at(-1);
    const node = { i, indent, parent, end: lines.length };
    node.table = TABLES.has(role) ? { headers: new Set() } : parent?.table;
    node.row = ROWS.has(role) ? node : TABLES.has(role) ? undefined : parent?.row;
    node.item = ITEMS.has(role) ? node : TABLES.has(role) ? undefined : parent?.item;
    node.control = CONTAINERS.has(role) ? node : TABLES.has(role) ? undefined : parent?.control;
    if (role === "columnHeader" && node.table && node.row) node.table.headers.add(node.row);
    stack.push(node);
    if (matches(line, text, exact)) {
      const unit = (node.row?.i ?? -1) > (node.item?.i ?? -1) ? node.row : node.item;
      const group = unit || node.control || node;
      groups.add(group);
    }
  }
  return Array.from(groups);
}

// Each excerpt is independent. Only include ancestors, headers of this table
// and the matched unit. A plain ungrouped line never borrows a nearby button.
function excerpt(group, lines, budget) {
  const context = [];
  for (let n = group.parent; n; n = n.parent) context.push(lines[n.i]);
  context.reverse();
  let size = 0;
  const output = [];
  function append(line) {
    size += line.length + (output.length ? 1 : 0);
    if (size > budget) return false;
    output.push(line);
    return true;
  }
  for (const line of context) if (!append(line)) return null;
  if (group.row && group.table && !group.table.headers.has(group)) {
    for (const header of group.table.headers) {
      for (let i = header.i; i < header.end; i++) if (!append(lines[i])) return null;
    }
  }
  const end = group.row || group.item || group.control ? group.end : group.i + 1;
  for (let i = group.i; i < end; i++) if (!append(lines[i])) return null;
  return output.join("\n");
}

export async function pageFind(page, text, options = {}, pageDelta) {
  if (!page || typeof page.snapshot !== "function") throw new TypeError("pageFind requires a Page");
  if (typeof text !== "string" || !text.trim() || text.length > 1024 || /[\r\n]/.test(text)) {
    throw new TypeError("pageFind requires nonempty single-line text up to 1024 characters");
  }
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some(key => !OPTIONS.has(key))) throw new TypeError("pageFind: invalid options");
  const { scope = "full_page", exact = false, startDelta = false, offset = 0, limit = 4, maxChars = 8192 } = options;
  if (!["full_page", "only_within_viewport"].includes(scope) || typeof exact !== "boolean") {
    throw new TypeError("pageFind: invalid scope or exact");
  }
  integer(offset, 0, Number.MAX_SAFE_INTEGER, "offset");
  integer(limit, 1, 20, "limit");
  integer(maxChars, 128, 65536, "maxChars");
  if (typeof startDelta !== "boolean" || (startDelta && typeof pageDelta !== "function")) {
    throw new TypeError("pageFind: startDelta requires a boolean and the Page delta helper");
  }
  const snapshot = {scope, includeStableLocator: false};
  const content = startDelta ? await pageDelta(page, { ...snapshot, reset: true }) : await page.snapshot(snapshot);
  if (typeof content !== "string") throw new TypeError("pageFind expected a Page snapshot string");
  const lines = content.split(/\r?\n/);
  const sourceTruncated = lines.includes("[truncated]");
  const groups = indexSnapshot(lines, text, exact);
  const excerpts = [];
  let i = offset, oversized = 0, budget = maxChars;
  for (; i < groups.length && i - offset < limit; i++) {
    const value = excerpt(groups[i], lines, budget);
    if (value === null) {
      if (excerpts.length) break;
      oversized++;
      continue;
    }
    excerpts.push(value);
    budget -= value.length;
  }
  return {
    scope, ...(startDelta ? {startDelta: true} : {}), groups: groups.length, sourceTruncated, oversized,
    nextOffset: i < groups.length ? i : null, excerpts,
  };
}

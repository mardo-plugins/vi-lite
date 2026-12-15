// Vi-Lite: lightweight Vi modal editing for Mardo. Zero WebKit (native status text + native caret-shape).
// Insert mode stays on native AppKit text input; Cmd shortcuts and explicit Cmd-S save stay Mac-native.
// Module-level registers share yanks across editors in the same Mardo session.

const REACH = 20000;
const MAX_COUNT = 10000;
const MAX_PUT_BYTES = 1000000;
const MAX_KEYS = 32;
const OPERATORS = "dcy><";
const PAIRS = {"(": ")", "[": "]", "{": "}", "<": ">"};
const OPEN = {")": "(", "]": "[", "}": "{", ">": "<", b: "(", B: "{"};
const INSERT_TAKE = ["escape", "ctrl-[", "ctrl-c", "ctrl-\x1b", "ctrl-\x03"];
const registers = Object.create(null);

function normalizeKey(key) {
  if (typeof key !== "string") return "";
  if (key.startsWith("ctrl-") && key.length === 6) {
    const code = key.charCodeAt(5);
    if (code >= 1 && code <= 26) return "ctrl-" + String.fromCharCode(code + 96);
    if (code === 27) return "ctrl-[";
    if (code === 28) return "ctrl-\\";
    if (code === 29) return "ctrl-]";
    if (code === 30) return "ctrl-^";
    if (code === 31) return "ctrl-_";
  }
  return key;
}

const isCancel = (k) => k === "escape" || k === "ctrl-[" || k === "ctrl-c";
const isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;

function writeRegister(name, entry, isYank) {
  if (name === "_") return;
  registers['"'] = entry;
  if (isYank) registers["0"] = entry;
  if (!name || name === '"' || name === "0") return;
  if (/^[a-z]$/.test(name)) {
    registers[name] = entry;
  } else if (/^[A-Z]$/.test(name)) {
    const k = name.toLowerCase();
    const prev = registers[k];
    if (!prev) registers[k] = entry;
    else {
      const line = prev.line || entry.line;
      const sep = line && prev.text && !prev.text.endsWith("\n") ? "\n" : "";
      registers[k] = {text: prev.text + sep + entry.text, line};
    }
  }
}

function readRegister(name) {
  if (name === "_") return null;
  if (!name || name === '"') return registers['"'] ?? null;
  if (name === "0") return registers["0"] ?? null;
  if (/^[a-zA-Z]$/.test(name)) return registers[name.toLowerCase()] ?? null;
  return null;
}

function view(doc, at, until = at) {
  const len = doc.length;
  const lo = Math.max(0, Math.min(at, until, len));
  const hi = Math.min(len, Math.max(at, until, 0));
  const from = Math.max(0, lo - REACH);
  const toLimit = Math.min(len, hi + REACH);
  const text = doc.readText({range: [from, toLimit]});
  const to = from + text.length;
  const code = (p) => (p >= from && p < to ? text.charCodeAt(p - from) : 0);
  const v = {
    from, to, text,
    code,
    snap: (p) => (p > from && p < to && isLow(code(p)) && isHigh(code(p - 1)) ? p - 1 : p),
    width: (p) => (p >= from && p + 1 < to && isHigh(code(p)) && isLow(code(p + 1)) ? 2 : 1),
    nextChar: (p) => Math.min(to, p + (p >= from && p + 1 < to && isHigh(code(p)) && isLow(code(p + 1)) ? 2 : 1)),
    prevChar: (p) => {
      if (p <= from) return from;
      const q = p - 1;
      return q > from && isLow(code(q)) && isHigh(code(q - 1)) ? q - 1 : q;
    },
    ch: (p) => {
      if (p < from || p >= to) return "";
      const w = p + 1 < to && isHigh(code(p)) && isLow(code(p + 1)) ? 2 : 1;
      return text.slice(p - from, p - from + w);
    },
    get: (a, b) => text.slice(Math.max(a, from) - from, Math.min(b, to) - from),
    lineStart: (p) => (p <= from ? from : from + text.lastIndexOf("\n", Math.min(p, to) - from - 1) + 1),
    lineEnd: (p) => {
      const i = text.indexOf("\n", Math.max(0, Math.min(p, to) - from));
      return i < 0 ? to : from + i;
    },
  };
  v.lastChar = (p) => {
    const s = v.lineStart(p), e = v.lineEnd(p);
    return e <= s ? s : v.prevChar(e);
  };
  v.firstNonBlank = (p) => {
    let q = v.lineStart(p);
    const e = v.lineEnd(p);
    while (q < e && /[ \t]/.test(v.ch(q))) q++;
    return q < e ? q : v.lastChar(p);
  };
  v.lastNonBlank = (p) => {
    const s = v.lineStart(p);
    let q = v.lastChar(p);
    while (q > s && /[ \t]/.test(v.ch(q))) q = v.prevChar(q);
    return q;
  };
  v.column = (p, col) => {
    const s = v.lineStart(p), last = v.lastChar(p);
    if (col === Infinity) return last;
    return v.snap(Math.min(s + col, last));
  };
  return v;
}

const kind = (c, big) => (!c || /\s/.test(c) ? 0 : big || /^[\w]$/.test(c) ? 1 : 2);

function wordForward(v, p, big) {
  const k = kind(v.ch(p), big);
  if (k) while (p < v.to && kind(v.ch(p), big) === k) p = v.nextChar(p);
  while (p < v.to && kind(v.ch(p), big) === 0) {
    if (v.ch(p) === "\n" && v.ch(p + 1) === "\n") return p + 1;
    p = v.nextChar(p);
  }
  return p;
}

function wordEnd(v, p, big) {
  p = v.nextChar(p);
  while (p < v.to && kind(v.ch(p), big) === 0) p = v.nextChar(p);
  const k = kind(v.ch(p), big);
  if (!k) return v.lastChar(Math.min(p, Math.max(v.from, v.to - 1)));
  while (v.nextChar(p) < v.to && kind(v.ch(v.nextChar(p)), big) === k) p = v.nextChar(p);
  return Math.min(p, Math.max(v.from, v.to - 1));
}

function wordBack(v, p, big) {
  p = v.prevChar(p);
  while (p > v.from && kind(v.ch(p), big) === 0) {
    if (v.ch(p) === "\n" && v.ch(p - 1) === "\n") return p;
    p = v.prevChar(p);
  }
  const k = kind(v.ch(p), big);
  if (k) while (p > v.from && kind(v.ch(v.prevChar(p)), big) === k) p = v.prevChar(p);
  return Math.max(p, v.from);
}

function wordEndBack(v, p, big) {
  const k0 = kind(v.ch(p), big);
  if (k0) {
    while (p > v.from && kind(v.ch(p), big) === k0) p = v.prevChar(p);
    if (p === v.from && kind(v.ch(p), big) === k0) return v.from;
  } else {
    p = v.prevChar(p);
  }
  while (p > v.from && kind(v.ch(p), big) === 0) p = v.prevChar(p);
  return Math.max(p, v.from);
}

function matchBracket(v, p) {
  let q = p;
  const end = v.lineEnd(p);
  while (q < end && !"()[]{}".includes(v.ch(q))) q = v.nextChar(q);
  const c = v.ch(q);
  if (!c || !"()[]{}".includes(c)) return null;
  const open = PAIRS[c] ? c : OPEN[c], close = PAIRS[open], step = PAIRS[c] ? 1 : -1;
  for (let depth = 0; q >= v.from && q < v.to; q += step) {
    const ch = v.ch(q);
    if (ch === open) depth += step;
    if (ch === close) depth -= step;
    if (depth === 0) return q;
  }
  return null;
}

function around(v, p, open) {
  const close = PAIRS[open];
  let a = p, depth = 0;
  if (v.ch(p) === close) a = p - 1;
  for (; a >= v.from; a--) {
    if (v.ch(a) === close && a !== p) depth++;
    if (v.ch(a) === open) { if (depth === 0) break; depth--; }
  }
  if (a < v.from) {
    // Seek forward on the current line when not already enclosed (matches Vim ci( / ci[ / ci{)
    const end = v.lineEnd(p);
    a = p;
    while (a < end && v.ch(a) !== open) a = v.nextChar(a);
    if (a >= end) return null;
  }
  let b = a + 1;
  for (depth = 0; b < v.to; b++) {
    if (v.ch(b) === open) depth++;
    if (v.ch(b) === close) { if (depth === 0) break; depth--; }
  }
  return b < v.to ? [a, b] : null;
}

function paragraph(v, p, dir) {
  const blank = (q) => v.lineStart(q) === v.lineEnd(q);
  const step = (q) => (dir > 0 ? v.lineEnd(q) + 1 : v.lineStart(q) - 1);
  let q = v.lineStart(p);
  while (blank(q)) {
    const n = step(q);
    if (n < v.from || n >= v.to) return dir > 0 ? v.lastChar(Math.max(v.from, v.to - 1)) : v.from;
    q = v.lineStart(n);
  }
  for (;;) {
    const n = step(q);
    if (n < v.from || n >= v.to) return dir > 0 ? v.lastChar(Math.max(v.from, v.to - 1)) : v.from;
    q = v.lineStart(n);
    if (blank(q)) return q;
  }
}

function textObject(v, p, which, obj) {
  const inner = which === "i";
  if (obj === "w" || obj === "W") {
    const big = obj === "W", k = kind(v.ch(p), big);
    let a = p, b = p;
    while (a > v.lineStart(p) && kind(v.ch(v.prevChar(a)), big) === k) a = v.prevChar(a);
    while (b < v.lineEnd(p) && kind(v.ch(b), big) === k) b = v.nextChar(b);
    if (!inner) {
      const b0 = b;
      while (b < v.lineEnd(p) && /[ \t]/.test(v.ch(b))) b++;
      if (b === b0) while (a > v.lineStart(p) && /[ \t]/.test(v.ch(a - 1))) a--;
    }
    return {a, b};
  }
  if (obj === '"' || obj === "'" || obj === "`") {
    const s = v.lineStart(p), line = v.get(s, v.lineEnd(p)), col = p - s;
    const quotes = [];
    for (let i = 0; i < line.length; i++) if (line[i] === obj) quotes.push(i);
    for (let i = 0; i + 1 < quotes.length; i += 2) {
      if (col >= quotes[i] && col <= quotes[i + 1]) {
        return inner ? {a: s + quotes[i] + 1, b: s + quotes[i + 1]} : {a: s + quotes[i], b: s + quotes[i + 1] + 1};
      }
    }
    // Seek forward to the next quote pair on the same line (standard Vim behavior)
    for (let i = 0; i + 1 < quotes.length; i += 2) {
      if (quotes[i] >= col) {
        return inner ? {a: s + quotes[i] + 1, b: s + quotes[i + 1]} : {a: s + quotes[i], b: s + quotes[i + 1] + 1};
      }
    }
    return null;
  }
  const open = PAIRS[obj] ? obj : OPEN[obj];
  if (open) {
    const pair = around(v, p, open);
    return pair && (inner ? {a: pair[0] + 1, b: pair[1]} : {a: pair[0], b: pair[1] + 1});
  }
  if (obj === "p") {
    let a = v.lineStart(p), b = v.lineEnd(p);
    const blank = a === b;
    while (a > v.from && (v.lineStart(a - 1) === a - 1) === blank) a = v.lineStart(a - 1);
    while (b + 1 < v.to && (v.lineEnd(b + 1) === b + 1) === blank) b = v.lineEnd(b + 1);
    if (!inner) {
      const b0 = b;
      while (b + 1 < v.to && v.lineEnd(b + 1) === b + 1) b = v.lineEnd(b + 1);
      if (b === b0) while (a > v.from && v.lineStart(a - 1) === a - 1) a = v.lineStart(a - 1);
    }
    return {a, b: Math.min(b + 1, v.to), line: true};
  }
  return null;
}

const char = (key) => (key === "space" ? " " : key === "enter" ? "\n" : key === "tab" ? "\t" : key);
const clampCount = (n) => Math.max(1, Math.min(MAX_COUNT, n));

function readMotion(keys, i) {
  const k = keys[i];
  if (k === undefined) return "more";
  if ("fFtT".includes(k) && k.length === 1) {
    if (keys[i + 1] === undefined) return "more";
    const c = char(keys[i + 1]);
    return [...c].length === 1 ? {m: k, arg: c, next: i + 2} : null;
  }
  if (k === "g") {
    if (keys[i + 1] === undefined) return "more";
    const g = keys[i + 1];
    if (["g", "e", "E", "_", "j", "k", "0", "$", "^", "down", "up", "home", "end"].includes(g)) {
      return {m: "g" + g, next: i + 2};
    }
    return null;
  }
  const MOTIONS = [
    "h", "j", "k", "l", "w", "b", "e", "W", "B", "E", "0", "^", "$", "G", "H", "M", "L",
    "{", "}", ";", ",", "%", "n", "N", "*", "#", "+", "-",
    "ctrl-d", "ctrl-u", "ctrl-f", "ctrl-b",
    "left", "right", "up", "down", "space", "backspace", "enter", "home", "end",
  ];
  return MOTIONS.includes(k) ? {m: k, next: i + 1} : null;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function onLoad({mardo, doc, settings}) {
  const editorMode = () => mardo.editorInfo({editor: doc.id})?.mode ?? "renderedEdit";
  const isViewMode = () => editorMode() === "view";
  const isSourceMode = () => editorMode() === "sourceCode";
  const hasVisualOffset = typeof doc.visualOffset === "function";
  const useVisualLines = () => hasVisualOffset && settings?.visualLines !== false;
  const initialMode = () => (!isViewMode() && settings?.startInInsertMode ? "insert" : "normal");
  // Mardo 1.2.0–1.2.1 rendered `caret-shape: block` as an opaque capsule pill;
  // fall back to `underline` on those releases so glyphs stay 100% legible, and
  // use the translucent single-glyph `block` caret on Mardo 1.2.2+ and dev builds.
  const appVersion = mardo.appInfo?.()?.appVersion ?? "";
  const normalCaretShape = /^1\.2\.[01]($|-)/.test(appVersion) ? "underline" : "block";

  const state = {
    mode: initialMode(),
    disabled: false,
    keys: [],
    wantCol: null,
    visualGoal: null,
    expectedSelection: null,
    expectedVersion: doc.version,
    insert: null,
    lastVisual: null,
    last: null,
    find: null,
    search: null,
    prompt: null,
    line: "",
    message: null,
    anchor: null,
    head: null,
    repeating: false,
  };

  const bound = (p) => Math.max(0, Math.min(p, doc.length));
  const safeRange = (a, b) => { const s = bound(a); return [s, Math.max(s, bound(b))]; };

  function lastContentLineIndex() {
    const len = doc.length;
    if (len === 0) return 0;
    const endsWithNL = doc.readText({range: [len - 1, len]}) === "\n";
    return doc.lineAt({offset: endsWithNL ? len - 1 : len}).line;
  }

  function lineInfoByZeroIndex(lineIdx) {
    const maxLine = lastContentLineIndex();
    const clamped = Math.max(0, Math.min(maxLine, lineIdx));
    return doc.lineAt({line: clamped});
  }

  function lineOffset(oneBasedLine) {
    return lineInfoByZeroIndex(Math.max(0, oneBasedLine - 1)).range[0];
  }

  function applyEdit(opts) {
    const ok = doc.edit(opts);
    if (!ok) {
      state.message = isViewMode() ? "Read-only (View mode — Cmd-E to edit)" : "Cannot edit document";
      return false;
    }
    state.expectedVersion = doc.version;
    return true;
  }

  function refuseReadOnly() {
    if (!isViewMode()) return false;
    state.message = "Read-only (View mode — Cmd-E to edit)";
    return true;
  }

  function search(from, back) {
    const s = state.search;
    if (!s) return null;
    let re;
    try {
      re = new RegExp(s.pattern, s.caseSensitive || /[A-Z]/.test(s.pattern) ? "" : "i");
    } catch {
      state.message = `Bad pattern: ${s.pattern}`;
      return null;
    }
    let found;
    try {
      found = doc.match({pattern: re, range: "all"}).map((m) => m.at[0]);
    } catch {
      const v = view(doc, from);
      found = [...v.text.matchAll(new RegExp(re.source, re.flags + "g"))].map((m) => v.from + m.index);
    }
    if (!found.length) {
      state.message = `Pattern not found: ${s.display ?? s.pattern}`;
      return null;
    }
    const forward = s.back ? back : !back;
    if (forward) {
      const next = found.find((p) => p > from);
      if (next !== undefined) return next;
      state.message = "search hit BOTTOM, continuing at TOP";
      return found[0];
    }
    const prev = [...found].reverse().find((p) => p < from);
    if (prev !== undefined) return prev;
    state.message = "search hit TOP, continuing at BOTTOM";
    return found[found.length - 1];
  }

  function searchWordUnderCursor(v, p, back) {
    let q = p;
    const end = v.lineEnd(p);
    while (q < end && !/\w/.test(v.ch(q))) q = v.nextChar(q);
    if (q >= end) return null;
    let a = q, b = q;
    while (a > v.lineStart(p) && /\w/.test(v.ch(v.prevChar(a)))) a = v.prevChar(a);
    while (b < end && /\w/.test(v.ch(b))) b = v.nextChar(b);
    const word = v.get(a, b);
    if (!word) return null;
    state.search = {pattern: `\\b${escapeRegex(word)}\\b`, display: word, back, caseSensitive: true};
    return search(back ? a : b - 1, false);
  }

  function indentRange(a, b, outdent) {
    const startLine = doc.lineAt({offset: bound(a)}).line;
    const endOff = Math.max(bound(a), bound(b) - 1);
    const endLine = doc.lineAt({offset: endOff}).line;
    const first = doc.lineAt({line: startLine}).range[0];
    const last = doc.lineAt({line: endLine}).range[1];
    const text = doc.readText({range: [first, last]});
    const replaced = text.split("\n").map((l) => (
      outdent ? l.replace(/^ {1,2}|^\t/, "") : (l.length ? "  " + l : l)
    )).join("\n");
    if (!applyEdit({range: [first, last], text: replaced})) return bound(a);
    return view(doc, first).firstNonBlank(first);
  }

  function visualVertical(v, p, down, count, op) {
    if (!hasVisualOffset) return null;
    const dir = down ? "down" : "up";
    let cur = bound(p);
    let goal = state.visualGoal ?? undefined;
    let stepped = 0;
    for (let n = 0; n < count; n++) {
      const res = doc.visualOffset({from: cur, to: dir, goal});
      if (!res) break;
      goal = res.goal;
      if (res.offset === cur) {
        stepped = count;
        break;
      }
      cur = res.offset;
      stepped++;
    }
    if (stepped === 0) return null;
    const colFallback = state.wantCol ?? (p - v.lineStart(p));
    if (stepped < count) {
      const curLine = doc.lineAt({offset: bound(cur)});
      const target = lineInfoByZeroIndex(curLine.line + (down ? (count - stepped) : -(count - stepped)));
      const w = view(doc, target.range[0], target.range[1]);
      return {
        to: w.column(target.range[0], colFallback),
        far: true,
        vertical: true,
        keepCol: colFallback,
        keepVisualGoal: goal ?? null,
      };
    }
    let to = cur;
    if (!op && state.mode === "normal") {
      const line = doc.lineAt({offset: bound(to)});
      if (to === line.range[1] && to > line.range[0]) {
        const left = doc.visualOffset({from: to, to: "left"});
        if (left && left.offset >= line.range[0] && left.offset < to) to = left.offset;
        else to = view(doc, line.range[0], line.range[1]).prevChar(to);
      } else if (!isSourceMode()) {
        const rowStart = doc.visualOffset({from: to, to: "lineStart"});
        const rowEnd = doc.visualOffset({from: to, to: "lineEnd"});
        if (rowStart && rowEnd && rowEnd.offset > rowStart.offset && to === rowEnd.offset) {
          const left = doc.visualOffset({from: to, to: "left"});
          if (left && left.offset >= rowStart.offset && left.offset < to) to = left.offset;
        }
      }
    }
    return {
      to,
      far: true,
      vertical: true,
      keepCol: colFallback,
      keepVisualGoal: goal ?? null,
    };
  }

  function move(v, p, {m, arg}, count, op, counted = false) {
    const col = p - v.lineStart(p);
    const repeat = (fn) => { let q = p; for (let n = 0; n < count; n++) q = fn(q); return q; };
    switch (m) {
      case "h": case "left": case "backspace": {
        if (!op && hasVisualOffset && !isSourceMode()) {
          let q = bound(p);
          const s = v.lineStart(p);
          const allowWrap = m === "backspace";
          for (let n = 0; n < count; n++) {
            const step = doc.visualOffset({from: q, to: "left"});
            if (!step || step.offset >= q) break;
            if (!allowWrap && step.offset < s) break;
            q = step.offset;
          }
          return {to: q};
        }
        let q = p;
        const s = v.lineStart(p);
        for (let n = 0; n < count && q > s; n++) q = v.prevChar(q);
        return {to: q};
      }
      case "l": case "right": case "space": {
        if (!op && hasVisualOffset && !isSourceMode()) {
          let q = bound(p);
          const lineEnd = v.lineEnd(p);
          const allowWrap = m === "space";
          const normal = state.mode === "normal";
          for (let n = 0; n < count; n++) {
            const step = doc.visualOffset({from: q, to: "right"});
            if (!step || step.offset <= q) break;
            if (!allowWrap && (step.offset > lineEnd || (normal && step.offset === lineEnd))) break;
            q = step.offset;
          }
          return {to: q};
        }
        let q = p;
        const limit = op ? v.lineEnd(p) : v.lastChar(p);
        for (let n = 0; n < count && q < limit; n++) q = v.nextChar(q);
        return {to: Math.min(q, limit)};
      }
      case "gj": case "gdown": case "gk": case "gup": {
        const down = m === "gj" || m === "gdown";
        const vis = visualVertical(v, p, down, count, op);
        if (vis) return vis;
        const cur = doc.lineAt({offset: bound(p)});
        const target = lineInfoByZeroIndex(cur.line + (down ? count : -count));
        const w = view(doc, target.range[0], target.range[1]);
        const desiredCol = state.wantCol ?? col;
        return {
          to: w.column(target.range[0], desiredCol),
          far: true,
          vertical: true,
          keepCol: desiredCol,
        };
      }
      case "j": case "down": case "k": case "up": case "enter": case "+": case "-": {
        const down = m === "j" || m === "down" || m === "enter" || m === "+";
        const firstNB = m === "enter" || m === "+" || m === "-";
        if (!op && !firstNB && useVisualLines()) {
          const vis = visualVertical(v, p, down, count, null);
          if (vis) return vis;
        }
        const cur = doc.lineAt({offset: bound(p)});
        const target = lineInfoByZeroIndex(cur.line + (down ? count : -count));
        const w = view(doc, target.range[0], target.range[1]);
        const desiredCol = state.wantCol ?? col;
        return {
          to: firstNB ? w.firstNonBlank(target.range[0]) : w.column(target.range[0], desiredCol),
          line: true,
          far: true,
          vertical: !firstNB,
          keepCol: desiredCol,
        };
      }
      case "0": case "home": return {to: v.lineStart(p)};
      case "g0": case "ghome": {
        const res = hasVisualOffset ? doc.visualOffset({from: bound(p), to: "lineStart"}) : null;
        return {to: res ? res.offset : v.lineStart(p)};
      }
      case "^": return {to: v.firstNonBlank(p)};
      case "g^": {
        const startRes = hasVisualOffset ? doc.visualOffset({from: bound(p), to: "lineStart"}) : null;
        const endRes = hasVisualOffset ? doc.visualOffset({from: bound(p), to: "lineEnd"}) : null;
        if (!startRes || !endRes) return {to: v.firstNonBlank(p)};
        const w = view(doc, startRes.offset, endRes.offset);
        let q = startRes.offset;
        while (q < endRes.offset && /[ \t]/.test(w.ch(q))) q++;
        if (q < endRes.offset) return {to: q};
        if (endRes.offset > startRes.offset) {
          const left = doc.visualOffset({from: endRes.offset, to: "left"});
          return {to: left && left.offset >= startRes.offset ? left.offset : w.prevChar(endRes.offset)};
        }
        return {to: startRes.offset};
      }
      case "g_": {
        let target = doc.lineAt({offset: bound(p)});
        if (count > 1) target = lineInfoByZeroIndex(target.line + count - 1);
        const w = view(doc, target.range[0], target.range[1]);
        return {to: w.lastNonBlank(target.range[0]), inclusive: true, far: count > 1};
      }
      case "g$": case "gend": {
        let anchor = bound(p);
        if (count > 1 && hasVisualOffset) {
          const down = visualVertical(v, anchor, true, count - 1, op);
          if (down) anchor = bound(down.to);
        }
        const startRes = hasVisualOffset ? doc.visualOffset({from: anchor, to: "lineStart"}) : null;
        const endRes = hasVisualOffset ? doc.visualOffset({from: anchor, to: "lineEnd"}) : null;
        if (!startRes || !endRes) {
          const cur = doc.lineAt({offset: anchor});
          const w = view(doc, cur.range[0], cur.range[1]);
          return {
            to: op ? cur.range[1] : w.lastChar(cur.range[0]),
            far: count > 1,
            setWantCol: Infinity,
            setVisualGoal: 1e6,
          };
        }
        if (op) return {to: endRes.offset, far: count > 1};
        let to = endRes.offset;
        if (to > startRes.offset) {
          const left = doc.visualOffset({from: to, to: "left"});
          if (left && left.offset >= startRes.offset && left.offset < to) to = left.offset;
          else to = view(doc, startRes.offset, endRes.offset).prevChar(to);
        }
        return {
          to,
          far: count > 1,
          setWantCol: Infinity,
          setVisualGoal: 1e6,
        };
      }
      case "$": case "end": {
        const cur = doc.lineAt({offset: bound(p)});
        const target = count > 1 ? lineInfoByZeroIndex(cur.line + count - 1) : cur;
        const w = view(doc, target.range[0], target.range[1]);
        if (!op && hasVisualOffset && !isSourceMode() && target.range[1] > target.range[0]) {
          let to = target.range[1];
          const left = doc.visualOffset({from: to, to: "left"});
          if (left && left.offset >= target.range[0] && left.offset < to) {
            to = left.offset;
            // If trailing concealed syntax (e.g. table ` |`) left us at or past
            // the last display line's end, step onto its last visible character.
            const rowEnd = doc.visualOffset({from: to, to: "lineEnd"});
            if (rowEnd && rowEnd.offset >= target.range[0] && to >= rowEnd.offset) {
              const inner = doc.visualOffset({from: rowEnd.offset, to: "left"});
              if (inner && inner.offset >= target.range[0]) to = inner.offset;
            }
          } else {
            to = w.lastChar(target.range[0]);
          }
          return {
            to,
            far: count > 1,
            setWantCol: Infinity,
            setVisualGoal: 1e6,
          };
        }
        return {
          to: op ? target.range[1] : w.lastChar(target.range[0]),
          far: count > 1,
          setWantCol: Infinity,
          setVisualGoal: 1e6,
        };
      }
      case "w": case "W": {
        const big = m === "W";
        if (op === "c" && kind(v.ch(p), big) !== 0) {
          let q = p;
          const k0 = kind(v.ch(p), big);
          while (v.nextChar(q) < v.lineEnd(p) && kind(v.ch(v.nextChar(q)), big) === k0) q = v.nextChar(q);
          for (let n = 1; n < count; n++) q = wordEnd(v, q, big);
          return {to: q, inclusive: true};
        }
        let q = p;
        for (let n = 0; n < count; n++) {
          const prevLineEnd = v.lineEnd(q);
          const next = wordForward(v, q, big);
          // For `dw` / `2dw` ending at the end of a line, stop before the newline instead of joining lines
          if (op && n === count - 1 && next > prevLineEnd && q < prevLineEnd) {
            q = prevLineEnd;
          } else {
            q = next;
          }
        }
        return {to: q};
      }
      case "e": case "E": return {to: repeat((q) => wordEnd(v, q, m === "E")), inclusive: true};
      case "b": case "B": return {to: repeat((q) => wordBack(v, q, m === "B"))};
      case "ge": case "gE": return {to: repeat((q) => wordEndBack(v, q, m === "gE")), inclusive: true};
      case "gg": case "G": {
        let to = 0;
        if (counted) to = lineOffset(count);
        else if (m === "G") to = lineInfoByZeroIndex(lastContentLineIndex()).range[0];
        return {to: view(doc, to).firstNonBlank(to), line: true, far: true};
      }
      case "H": case "M": case "L": {
        const vis = doc.visible();
        const top = doc.lineAt({offset: bound(vis[0])}).line;
        const bot = Math.min(lastContentLineIndex(), doc.lineAt({offset: bound(vis[1])}).line);
        let line = top;
        if (m === "H") line = Math.min(bot, top + count - 1);
        else if (m === "M") line = Math.floor((top + bot) / 2);
        else line = Math.max(top, bot - (count - 1));
        const off = lineInfoByZeroIndex(line).range[0];
        return {to: view(doc, off).firstNonBlank(off), line: true, far: true};
      }
      case "ctrl-d": case "ctrl-u": case "ctrl-f": case "ctrl-b": {
        const vis = doc.visible();
        const top = doc.lineAt({offset: bound(vis[0])}).line;
        const bot = Math.min(lastContentLineIndex(), doc.lineAt({offset: bound(vis[1])}).line);
        const page = Math.max(1, bot - top + 1);
        const step = (m === "ctrl-d" || m === "ctrl-u") ? Math.max(1, Math.floor(page / 2)) : Math.max(1, page - 2);
        const down = m === "ctrl-d" || m === "ctrl-f";
        const cur = doc.lineAt({offset: bound(p)}).line;
        const target = lineInfoByZeroIndex(cur + (down ? step * count : -step * count));
        return {to: view(doc, target.range[0]).firstNonBlank(target.range[0]), line: true, far: true};
      }
      case "f": case "t": case "F": case "T": case ";": case ",": {
        let f = {m, arg};
        if (m === ";" || m === ",") {
          if (!state.find) return null;
          f = m === ";" ? state.find : {m: {f: "F", F: "f", t: "T", T: "t"}[state.find.m], arg: state.find.arg};
        } else {
          state.find = f;
        }
        const fwd = f.m === "f" || f.m === "t";
        const s = v.lineStart(p), e = v.lineEnd(p);
        let q = p;
        for (let n = 0; n < count; n++) {
          let r = fwd ? v.nextChar(q) : v.prevChar(q);
          if ((f.m === "t" || f.m === "T") && r >= s && r < e && v.ch(r) === f.arg && n === 0) {
            r = fwd ? v.nextChar(r) : v.prevChar(r);
          }
          let hit = -1;
          while (r >= s && r < e) {
            if (v.ch(r) === f.arg) { hit = r; break; }
            const next = fwd ? v.nextChar(r) : v.prevChar(r);
            if (next === r) break;
            r = next;
          }
          if (hit < 0) return null;
          q = hit;
        }
        if (f.m === "t") q = v.prevChar(q);
        if (f.m === "T") q = v.nextChar(q);
        return {to: q, inclusive: fwd};
      }
      case "%": { const q = matchBracket(v, p); return q === null ? null : {to: q, inclusive: true}; }
      case "}": return {to: repeat((q) => paragraph(v, q, 1))};
      case "{": return {to: repeat((q) => paragraph(v, q, -1))};
      case "n": case "N": { const q = search(p, m === "N"); return q === null ? null : {to: q, far: true}; }
      case "*": case "#": { const q = searchWordUnderCursor(v, p, m === "#"); return q === null ? null : {to: q, far: true}; }
    }
    return null;
  }

  function parse(keys, visual) {
    if (keys.length > MAX_KEYS) return null;
    let i = 0, reg = null, count = "";
    const readReg = () => {
      if (keys[i] !== '"') return "none";
      if (keys[i + 1] === undefined) return "more";
      if (!/^["0_a-zA-Z]$/.test(keys[i + 1])) return "bad";
      reg = keys[i + 1];
      i += 2;
      return "ok";
    };
    const r1 = readReg();
    if (r1 === "more") return "more";
    if (r1 === "bad") return null;

    while (/^[1-9]$/.test(keys[i]) || (count && keys[i] === "0")) count += keys[i++];
    if (!reg) {
      const r2 = readReg();
      if (r2 === "more") return "more";
      if (r2 === "bad") return null;
    }

    const n = count ? clampCount(Number(count)) : 1;
    const k = keys[i];
    if (k === undefined) return "more";
    const cmd = {count: n, counted: Boolean(count), reg};

    if (visual) {
      if ((k === "i" || k === "a") && k.length === 1) {
        return keys[i + 1] === undefined ? "more" : {...cmd, object: [k, keys[i + 1]]};
      }
      if (["d", "x", "c", "s", "y", "~", "J", "o", ">", "<", "v", "V", "p", "P", "u", "U"].includes(k)) {
        return {...cmd, visualOp: k};
      }
      const motion = readMotion(keys, i);
      if (motion === "more") return "more";
      return motion ? {...cmd, motion} : null;
    }

    if (OPERATORS.includes(k) && k.length === 1) {
      let j = i + 1, count2 = "";
      while (/^[1-9]$/.test(keys[j]) || (count2 && keys[j] === "0")) count2 += keys[j++];
      const total = clampCount(n * (count2 ? clampCount(Number(count2)) : 1));
      if (keys[j] === undefined) return "more";
      if (keys[j] === k) return {...cmd, op: k, count: total, counted: Boolean(count || count2), lines: true};
      if (keys[j] === "i" || keys[j] === "a") {
        return keys[j + 1] === undefined ? "more" : {...cmd, op: k, count: total, object: [keys[j], keys[j + 1]]};
      }
      const motion = readMotion(keys, j);
      return motion === "more" ? "more" : motion && {...cmd, op: k, count: total, counted: Boolean(count || count2), motion};
    }

    if (k === "r") {
      if (keys[i + 1] === undefined) return "more";
      const c = char(keys[i + 1]);
      return [...c].length === 1 ? {...cmd, simple: "r", arg: c} : null;
    }
    if (k === "z") {
      if (keys[i + 1] === undefined) return "more";
      const z = keys[i + 1];
      return z === "z" || z === "t" || z === "b" ? {...cmd, simple: "z" + z} : null;
    }
    if (k === "g" && keys[i + 1] === "v") return {...cmd, simple: "gv"};

    const motion = readMotion(keys, i);
    if (motion === "more") return "more";
    if (motion) return {...cmd, motion};

    const SIMPLE = [
      "i", "a", "I", "A", "o", "O", "x", "X", "D", "C", "Y", "s", "S",
      "p", "P", "u", "ctrl-r", ".", "v", "V", "J", "~", "/", "?", ":",
    ];
    return SIMPLE.includes(k) ? {...cmd, simple: k} : null;
  }

  function enterInsert(at, meta = {}) {
    const pos = bound(at);
    state.mode = "insert";
    state.wantCol = null;
    state.visualGoal = null;
    state.insert = {
      start: pos,
      end: pos,
      text: "",
      moved: false,
      count: meta.count ?? 1,
      indent: meta.indent ?? "",
      isOpenLine: Boolean(meta.isOpenLine),
    };
    return pos;
  }

  function operate(v, op, a, b, line, reg) {
    if (op === ">" || op === "<") {
      if (refuseReadOnly()) return bound(a);
      return indentRange(a, b, op === "<");
    }
    if (op !== "y" && refuseReadOnly()) return bound(a);

    if (line) {
      const startInfo = doc.lineAt({offset: bound(a)});
      const endInfo = doc.lineAt({offset: Math.max(bound(a), bound(b) - 1)});
      let sa = startInfo.range[0], sb = endInfo.range[1];
      const text = doc.readText({range: [sa, sb]}) + "\n";
      if (op === "c") {
        const lineText = doc.readText({range: [sa, sb]});
        const indent = /^[ \t]*/.exec(lineText)[0];
        if (lineText.length > 0) writeRegister(reg, {text, line: true}, false);
        if (!applyEdit({range: [sa, sb], text: indent})) return sa;
        return enterInsert(sa + indent.length);
      }
      writeRegister(reg, {text, line: true}, op === "y");
      if (op === "y") return view(doc, sa).firstNonBlank(sa);
      if (sb < doc.length) sb++;
      else if (sa > 0) sa--;
      if (!applyEdit({range: [sa, sb], text: ""})) return bound(a);
      const nextA = bound(sa);
      const lastLine = lineInfoByZeroIndex(lastContentLineIndex());
      const clamped = Math.min(nextA, lastLine.range[1]);
      return view(doc, clamped).firstNonBlank(clamped);
    }

    const [sa, sb] = safeRange(a, b);
    const slice = doc.readText({range: [sa, sb]});
    if (sa < sb) writeRegister(reg, {text: slice, line: false}, op === "y");
    if (op === "y") return sa;
    if (sa < sb && !applyEdit({range: [sa, sb], text: ""})) return sa;
    if (op === "c") return enterInsert(sa);
    return sa;
  }

  function put(v, p, count, before, reg) {
    if (refuseReadOnly()) return p;
    const entry = readRegister(reg);
    if (!entry) return p;
    if (entry.text.length * count > MAX_PUT_BYTES) {
      state.message = "Repeat exceeds size limit";
      return p;
    }
    const text = entry.text.repeat(count);
    if (entry.line) {
      if (before) {
        const at = bound(v.lineStart(p));
        if (!applyEdit({range: [at, at], text})) return p;
        return view(doc, at).firstNonBlank(at);
      }
      const at = bound(v.lineEnd(p));
      if (!applyEdit({range: [at, at], text: "\n" + text.replace(/\n$/, "")})) return p;
      return view(doc, at + 1).firstNonBlank(at + 1);
    }
    const at = bound(before || v.lineStart(p) === v.lineEnd(p) ? p : v.nextChar(p));
    if (!applyEdit({range: [at, at], text})) return p;
    const endPos = bound(at + text.length);
    return endPos > at ? view(doc, endPos).prevChar(endPos) : at;
  }

  function advanceByScalars(v, start, count, limit) {
    let q = start;
    for (let n = 0; n < count && q < limit; n++) q = v.nextChar(q);
    return Math.min(q, limit);
  }

  function retreatByScalars(v, start, count, limit) {
    let q = start;
    for (let n = 0; n < count && q > limit; n++) q = v.prevChar(q);
    return Math.max(q, limit);
  }

  function run(cmd, p) {
    const v = view(doc, p);
    const {count, reg} = cmd;

    if (cmd.op) {
      if (cmd.lines) {
        const cur = doc.lineAt({offset: bound(p)});
        const end = lineInfoByZeroIndex(cur.line + count - 1);
        return {to: operate(v, cmd.op, cur.range[0], end.range[1] + 1, true, reg)};
      }
      if (cmd.object) {
        const o = textObject(v, p, ...cmd.object);
        return {to: o ? operate(v, cmd.op, o.a, o.b, o.line, reg) : p};
      }
      const to = move(v, p, cmd.motion, count, cmd.op, cmd.counted);
      if (!to) return {to: p};
      const a = Math.min(p, to.to), b = Math.max(p, to.to);
      const w = to.far ? view(doc, a, b) : v;
      if (to.line) return {to: operate(w, cmd.op, a, b + 1, true, reg)};
      const end = to.inclusive ? w.nextChar(b) : b;
      return {to: operate(w, cmd.op, a, end, false, reg)};
    }

    if (cmd.motion) {
      const to = move(v, p, cmd.motion, count, null, cmd.counted);
      if (!to) return {to: p};
      if (to.vertical) {
        state.wantCol = to.keepCol;
        state.visualGoal = to.keepVisualGoal ?? null;
      } else if (to.setWantCol !== undefined) {
        state.wantCol = to.setWantCol;
        state.visualGoal = to.setVisualGoal ?? null;
      } else {
        state.wantCol = null;
        state.visualGoal = null;
      }
      return {to: to.to};
    }

    const lineStart = v.lineStart(p), lineEnd = v.lineEnd(p);
    switch (cmd.simple) {
      case "i": return refuseReadOnly() ? {to: p} : {to: enterInsert(p, {count})};
      case "a": {
        if (refuseReadOnly()) return {to: p};
        let at = p < lineEnd ? v.nextChar(p) : lineEnd;
        if (hasVisualOffset && !isSourceMode() && p < lineEnd) {
          const step = doc.visualOffset({from: bound(p), to: "right"});
          if (step && step.offset > p && step.offset <= lineEnd) at = step.offset;
        }
        return {to: enterInsert(at, {count})};
      }
      case "I": return refuseReadOnly() ? {to: p} : {to: enterInsert(v.firstNonBlank(p), {count})};
      case "A": return refuseReadOnly() ? {to: p} : {to: enterInsert(lineEnd, {count})};
      case "o": {
        if (refuseReadOnly()) return {to: p};
        const indent = /^[ \t]*/.exec(v.get(lineStart, lineEnd))[0];
        if (!applyEdit({range: [lineEnd, lineEnd], text: "\n" + indent})) return {to: p};
        return {to: enterInsert(lineEnd + 1 + indent.length, {count, indent, isOpenLine: true})};
      }
      case "O": {
        if (refuseReadOnly()) return {to: p};
        const indent = /^[ \t]*/.exec(v.get(lineStart, lineEnd))[0];
        if (!applyEdit({range: [lineStart, lineStart], text: indent + "\n"})) return {to: p};
        return {to: enterInsert(lineStart + indent.length, {count, indent, isOpenLine: true})};
      }
      case "x": {
        if (lineEnd <= p) return {to: p};
        const b = advanceByScalars(v, p, count, lineEnd);
        return {to: operate(v, "d", p, b, false, reg)};
      }
      case "X": {
        if (p <= lineStart) return {to: p};
        const a = retreatByScalars(v, p, count, lineStart);
        return {to: operate(v, "d", a, p, false, reg)};
      }
      case "D": {
        if (lineEnd <= p) return {to: p};
        const res = operate(v, "d", p, lineEnd, false, reg);
        return {to: Math.max(lineStart, view(doc, res).prevChar(res))};
      }
      case "C": return {to: operate(v, "c", p, lineEnd, false, reg)};
      case "s": {
        const b = advanceByScalars(v, p, count, lineEnd);
        return {to: operate(v, "c", p, b, false, reg)};
      }
      case "S": return {to: operate(v, "c", p, p + 1, true, reg)};
      case "Y": {
        const cur = doc.lineAt({offset: bound(p)});
        const end = lineInfoByZeroIndex(cur.line + count - 1);
        const text = doc.readText({range: [cur.range[0], end.range[1]]}) + "\n";
        writeRegister(reg, {text, line: true}, true);
        return {to: p};
      }
      case "p": case "P": return {to: put(v, p, count, cmd.simple === "P", reg)};
      case "r": {
        if (refuseReadOnly()) return {to: p};
        let end = p, got = 0;
        while (got < count && end < lineEnd) { end = v.nextChar(end); got++; }
        if (got < count) return {to: p};
        const text = cmd.arg === "\n" ? "\n" : cmd.arg.repeat(count);
        if (!applyEdit({range: safeRange(p, end), text})) return {to: p};
        if (cmd.arg === "\n") return {to: view(doc, p + 1).firstNonBlank(p + 1)};
        const endAfter = bound(p + text.length);
        return {to: view(doc, endAfter).prevChar(endAfter)};
      }
      case "~": {
        if (refuseReadOnly()) return {to: p};
        const b = advanceByScalars(v, p, count, lineEnd);
        if (b <= p) return {to: p};
        const s = v.get(p, b);
        const toggled = [...s].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
        if (!applyEdit({range: safeRange(p, b), text: toggled})) return {to: p};
        const w = view(doc, p);
        return {to: Math.min(bound(p + toggled.length), w.lastChar(p))};
      }
      case "J": {
        if (refuseReadOnly()) return {to: p};
        let at = lineEnd, cursor = lineEnd;
        const joins = Math.max(1, count - 1);
        for (let n = 0; n < joins; n++) {
          const w = view(doc, at);
          if (at >= doc.length) break;
          const nextLineStart = at + 1;
          if (nextLineStart >= doc.length) break;
          const next = w.firstNonBlank(nextLineStart);
          const nextIsEmpty = w.lineStart(nextLineStart) === w.lineEnd(nextLineStart);
          const prevChar = at > w.lineStart(at) ? w.ch(w.prevChar(at)) : "";
          const joined = nextIsEmpty || prevChar === " " || prevChar === "\t" ? "" : " ";
          cursor = at;
          if (!applyEdit({range: safeRange(at, nextIsEmpty ? nextLineStart : next), text: joined})) break;
          at = view(doc, at).lineEnd(at);
        }
        return {to: bound(cursor)};
      }
      case "u": {
        if (refuseReadOnly()) return {to: p};
        for (let n = 0; n < count; n++) if (!doc.undo()) break;
        state.expectedVersion = doc.version;
        const sel = doc.selection();
        state.expectedSelection = [sel[0], sel[1]];
        return {to: null};
      }
      case "ctrl-r": {
        if (refuseReadOnly()) return {to: p};
        for (let n = 0; n < count; n++) if (!doc.redo()) break;
        state.expectedVersion = doc.version;
        const sel = doc.selection();
        state.expectedSelection = [sel[0], sel[1]];
        return {to: null};
      }
      case "v": case "V": {
        state.mode = cmd.simple === "v" ? "visual" : "visual-line";
        state.anchor = p;
        state.head = p;
        return {to: p};
      }
      case "gv": {
        if (!state.lastVisual) return {to: p};
        const {mode, mark, reversed} = state.lastVisual;
        const [a, b] = [bound(mark[0]), bound(mark[1])];
        state.mode = mode;
        state.anchor = reversed ? b : a;
        state.head = reversed ? a : b;
        return {to: state.head};
      }
      case "zz": return {to: p, align: "center"};
      case "zt": return {to: p, align: "top"};
      case "zb": return {to: p, align: "bottom"};
      case "/": case "?": state.prompt = cmd.simple; state.line = ""; return {to: p};
      case ":": state.prompt = ":"; state.line = ""; return {to: p};
    }
    return {to: p};
  }

  function recordVisualMark(anchor, head, mode) {
    const lo = bound(Math.min(anchor, head)), hi = bound(Math.max(anchor, head));
    state.lastVisual = {mode, mark: doc.mark({range: [lo, hi]}), reversed: head < anchor};
  }

  function visual(cmd, p) {
    const v = view(doc, Math.min(state.anchor, p), Math.max(state.anchor, p));
    const lines = state.mode === "visual-line";
    if (cmd.motion) {
      const to = move(v, p, cmd.motion, cmd.count, null, cmd.counted);
      if (!to) return {to: p};
      if (to.vertical) {
        state.wantCol = to.keepCol;
        state.visualGoal = to.keepVisualGoal ?? null;
      } else if (to.setWantCol !== undefined) {
        state.wantCol = to.setWantCol;
        state.visualGoal = to.setVisualGoal ?? null;
      } else {
        state.wantCol = null;
        state.visualGoal = null;
      }
      return {to: to.to};
    }
    if (cmd.object) {
      const o = textObject(v, p, ...cmd.object);
      if (!o) return {to: p};
      state.anchor = o.a;
      return {to: Math.max(o.a, v.prevChar(o.b))};
    }

    const [lo, hi] = [Math.min(state.anchor, p), Math.max(state.anchor, p)];
    const a = lines ? v.lineStart(lo) : lo;
    const b = lines ? v.lineEnd(hi) : Math.min(v.to, v.nextChar(hi));
    const lineSpan = doc.lineAt({offset: bound(hi)}).line - doc.lineAt({offset: bound(lo)}).line + 1;
    const charSpan = Math.max(1, [...doc.readText({range: safeRange(a, b)})].length);

    const done = (to, recordChange = false) => {
      recordVisualMark(state.anchor, p, state.mode);
      if (recordChange && !state.repeating) {
        state.last = {
          kind: "visual",
          visualOp: cmd.visualOp,
          linewise: lines,
          lineSpan,
          charSpan,
          reg: cmd.reg,
          insertText: state.mode === "insert" ? "" : undefined,
        };
      }
      if (state.mode !== "insert") state.mode = "normal";
      state.anchor = null;
      state.head = null;
      state.wantCol = null;
      state.visualGoal = null;
      return {to};
    };

    switch (cmd.visualOp) {
      case "o": {
        const q = state.anchor;
        state.anchor = p;
        return {to: q};
      }
      case "v": case "V": {
        const want = cmd.visualOp === "v" ? "visual" : "visual-line";
        if (state.mode === want) return done(p);
        state.mode = want;
        return {to: p};
      }
      case "d": case "x": return done(operate(v, "d", a, lines ? b + 1 : b, lines, cmd.reg), true);
      case "c": case "s": return done(operate(v, "c", a, lines ? b + 1 : b, lines, cmd.reg), true);
      case "y": return done(operate(v, "y", a, lines ? b + 1 : b, lines, cmd.reg));
      case "p": case "P": {
        if (refuseReadOnly()) return done(p);
        const entry = readRegister(cmd.reg);
        if (!entry) return done(p);
        const replaced = doc.readText({range: safeRange(a, b)});
        let pasteText = entry.text;
        if (lines) pasteText = pasteText.replace(/\n$/, "");
        if (applyEdit({range: safeRange(a, b), text: pasteText})) {
          if (cmd.visualOp === "p") {
            writeRegister(null, {text: lines ? replaced + "\n" : replaced, line: lines}, false);
          }
        }
        return done(lines ? view(doc, a).firstNonBlank(a) : a);
      }
      case "~": case "u": case "U": {
        if (refuseReadOnly()) return done(p);
        const s = doc.readText({range: safeRange(a, b)});
        const fn = {
          "~": (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()),
          u: (c) => c.toLowerCase(),
          U: (c) => c.toUpperCase(),
        }[cmd.visualOp];
        applyEdit({range: safeRange(a, b), text: [...s].map(fn).join("")});
        return done(a, true);
      }
      case "J": {
        const r = run({simple: "J", count: Math.max(2, lineSpan), reg: cmd.reg}, a);
        return done(r.to, true);
      }
      case ">": case "<": {
        if (refuseReadOnly()) return done(p);
        const res = indentRange(a, lines ? b + 1 : b, cmd.visualOp === "<");
        return done(res, true);
      }
    }
    return {to: p};
  }

  function replayDot(dotCmd, p) {
    const last = state.last;
    if (!last) return {to: p};
    if (refuseReadOnly()) return {to: p};

    state.repeating = true;
    try {
      const overrideReg = dotCmd.reg ?? last.reg ?? null;
      if (last.kind === "visual") {
        const count = dotCmd.counted ? dotCmd.count : (last.linewise ? last.lineSpan : last.charSpan);
        const v = view(doc, p);
        let a = p, b = p;
        if (last.linewise) {
          const cur = doc.lineAt({offset: bound(p)});
          const end = lineInfoByZeroIndex(cur.line + count - 1);
          a = cur.range[0];
          b = end.range[1];
        } else {
          a = p;
          b = advanceByScalars(v, p, count, v.to);
        }
        state.mode = last.linewise ? "visual-line" : "visual";
        state.anchor = a;
        const head = Math.max(a, view(doc, b).prevChar(b));
        const res = visual({visualOp: last.visualOp, count: 1, reg: overrideReg}, head);
        if (state.mode === "insert") {
          const text = last.insertText ?? "";
          let q = bound(res.to ?? p);
          if (text) {
            if (applyEdit({range: [q, q], text})) q += text.length;
          }
          state.mode = "normal";
          state.insert = null;
          const w = view(doc, q);
          return {to: q > w.lineStart(q) ? w.prevChar(q) : q};
        }
        return res;
      }

      const replayCmd = {...last.cmd, reg: overrideReg};
      if (dotCmd.counted) {
        replayCmd.count = dotCmd.count;
        replayCmd.counted = true;
      }
      const res = run(replayCmd, p);
      if (state.mode === "insert") {
        const text = last.insertText ?? "";
        const repeatsInsertText = ["i", "a", "I", "A", "o", "O"].includes(last.cmd.simple);
        const insertCount = repeatsInsertText ? (dotCmd.counted ? dotCmd.count : (last.insertCount ?? 1)) : 1;
        const indent = state.insert?.indent ?? "";
        const isOpenLine = Boolean(state.insert?.isOpenLine);
        let q = bound(res.to ?? p);
        const totalChunk = isOpenLine
          ? text + ("\n" + indent + text).repeat(Math.max(0, insertCount - 1))
          : text.repeat(insertCount);
        if (totalChunk.length > MAX_PUT_BYTES) {
          state.message = "Repeat exceeds size limit";
        } else if (totalChunk.length > 0) {
          if (applyEdit({range: [q, q], text: totalChunk})) q += totalChunk.length;
        }
        state.mode = "normal";
        state.insert = null;
        const w = view(doc, q);
        return {to: q > w.lineStart(q) ? w.prevChar(q) : q};
      }
      return res;
    } finally {
      state.repeating = false;
    }
  }

  function prompt(key, p) {
    if (isCancel(key) || (key === "backspace" && !state.line)) { state.prompt = null; return p; }
    if (key === "backspace") {
      const chars = [...state.line];
      chars.pop();
      state.line = chars.join("");
      return p;
    }
    if (key !== "enter") {
      const c = char(key);
      if ([...c].length === 1 && state.line.length < 512) state.line += c;
      return p;
    }
    const [kind, line] = [state.prompt, state.line];
    state.prompt = null;
    if (kind === ":") {
      const trimmed = line.trim();
      if (/^\d+$/.test(trimmed)) {
        const off = lineOffset(Number(trimmed));
        return view(doc, off).firstNonBlank(off);
      }
      if (/^(w|wq|x|wa|wqa)!?$/.test(trimmed)) {
        state.message = "Mardo saves explicitly with Cmd-S";
        return p;
      }
      if (/^(q|qa)!?$/.test(trimmed)) {
        state.message = "Use Cmd-W to close, Cmd-S to save";
        return p;
      }
      state.message = trimmed ? `Not an editor command: ${trimmed}` : null;
      return p;
    }
    if (line) state.search = {pattern: line, display: line, back: kind === "?"};
    const to = search(p, false);
    return to ?? p;
  }

  function place(p, align = "nearest") {
    const bp = bound(p);
    const v = view(doc, bp);
    if (state.mode === "insert") {
      state.expectedSelection = [bp, bp];
      state.expectedVersion = doc.version;
      const ok = doc.select({range: [bp, bp], align});
      const settled = doc.selection();
      state.expectedSelection = [...settled];
      if (state.insert && !state.insert.moved && state.insert.text === "") {
        state.insert.start = settled[0];
        state.insert.end = settled[0];
      }
      return ok;
    }
    if (state.mode === "visual" || state.mode === "visual-line") {
      const [lo, hi] = [bound(Math.min(state.anchor, bp)), bound(Math.max(state.anchor, bp))];
      state.head = v.snap(bp);
      const r = state.mode === "visual"
        ? safeRange(lo, Math.min(v.nextChar(hi), v.to))
        : safeRange(v.lineStart(lo), v.lineEnd(hi));
      state.expectedSelection = r;
      state.expectedVersion = doc.version;
      return doc.select({range: r, align});
    }
    const q = v.snap(bound(Math.min(Math.max(bp, v.from), v.lastChar(bp))));
    state.expectedSelection = [q, q];
    state.expectedVersion = doc.version;
    const ok = doc.select({range: [q, q], align});
    // Rendered Edit may canonicalize a selection off concealed markers; remember
    // where Mardo settled so on.change doesn't treat that as a mouse click.
    state.expectedSelection = [...doc.selection()];
    return ok;
  }

  function finishInsert() {
    const sel = doc.selection();
    let p = sel[0];
    const ins = state.insert;
    if (ins) {
      if (!ins.moved && sel[0] === sel[1] && sel[0] >= ins.start) {
        ins.text = doc.readText({range: safeRange(ins.start, sel[0])});
      }
      if (ins.count > 1 && !ins.moved && !refuseReadOnly()) {
        const extra = ins.isOpenLine
          ? ("\n" + ins.indent + ins.text).repeat(ins.count - 1)
          : ins.text.repeat(ins.count - 1);
        if (extra.length > MAX_PUT_BYTES) {
          state.message = "Repeat exceeds size limit";
        } else if (extra.length > 0 && applyEdit({range: [p, p], text: extra})) {
          p += extra.length;
        }
      }
      if (state.last && state.last.insertText !== undefined) {
        state.last.insertText = ins.text;
      }
    }
    state.mode = "normal";
    state.insert = null;
    state.wantCol = null;
    state.visualGoal = null;
    const v = view(doc, p);
    const lineStart = v.lineStart(p);
    let to = p > lineStart ? v.prevChar(p) : p;
    if (hasVisualOffset && !isSourceMode() && p > lineStart) {
      const step = doc.visualOffset({from: bound(p), to: "left"});
      to = step && step.offset >= lineStart && step.offset < p ? step.offset : p;
    }
    place(to);
  }

  return {
    on: {
      command({command}) {
        if (command !== "toggle") return;
        state.disabled = !state.disabled;
        state.keys = [];
        state.prompt = null;
        state.insert = null;
        state.anchor = null;
        state.head = null;
        state.wantCol = null;
        state.visualGoal = null;
        state.message = null;
        if (!state.disabled) state.mode = initialMode();
      },

      change({edits}) {
        if (state.disabled) return;
        const sel = doc.selection();
        const hasEdits = Array.isArray(edits) && edits.length > 0;

        if (state.mode === "insert") {
          const ins = state.insert;
          if (!ins) return;
          if (hasEdits) {
            if (ins.moved) {
              ins.start = bound(edits[0][0]);
              ins.moved = false;
            }
            if (sel[0] < ins.start) ins.start = sel[0];
            ins.end = sel[0];
            ins.text = sel[0] > ins.start ? doc.readText({range: safeRange(ins.start, sel[0])}) : "";
          } else if (sel[0] !== ins.end || sel[1] !== ins.end) {
            ins.moved = true;
            ins.end = sel[0];
          }
          return;
        }

        const matchesExpected =
          state.expectedSelection &&
          state.expectedSelection[0] === sel[0] &&
          state.expectedSelection[1] === sel[1] &&
          state.expectedVersion === doc.version;
        if (!hasEdits && matchesExpected) return;

        // Native mouse click, mouse drag-selection, Cmd-A, or Cmd-V/Z/B edit
        state.expectedSelection = [sel[0], sel[1]];
        state.expectedVersion = doc.version;
        state.keys = [];
        state.prompt = null;
        state.wantCol = null;
        state.visualGoal = null;

        if (sel[0] !== sel[1]) {
          const v = view(doc, sel[0], sel[1]);
          state.mode = "visual";
          state.anchor = v.snap(sel[0]);
          state.head = Math.max(state.anchor, v.prevChar(sel[1]));
        } else if (state.mode === "visual" || state.mode === "visual-line") {
          state.mode = "normal";
          state.anchor = null;
          state.head = null;
        }
      },

      key({key: rawKey}) {
        if (state.disabled) return;
        const key = normalizeKey(rawKey);
        const selection = doc.selection();
        const isVisual = state.mode === "visual" || state.mode === "visual-line";
        let p = isVisual ? (state.head ?? selection[0]) : selection[0];
        if (state.message) state.message = null;

        if (state.mode === "insert") {
          if (isCancel(key)) finishInsert();
          return;
        }
        if (state.prompt) {
          place(prompt(key, p));
          return;
        }
        if (isCancel(key)) {
          state.keys = [];
          if (isVisual) {
            recordVisualMark(state.anchor, p, state.mode);
            state.mode = "normal";
            state.anchor = null;
            state.head = null;
            state.wantCol = null;
            state.visualGoal = null;
            place(p);
          }
          return;
        }

        const keys = [...state.keys, key];
        const cmd = parse(keys, isVisual);
        if (cmd === "more") {
          state.keys = keys;
          return;
        }
        state.keys = [];
        if (!cmd) return;

        if (!isVisual && cmd.simple === ".") {
          const res = replayDot(cmd, p);
          if (res.to !== null) place(res.to ?? p, res.align);
          return;
        }

        const res = isVisual ? visual(cmd, p) : run(cmd, p);

        if (!isVisual && !state.repeating) {
          const isNormalChange =
            (cmd.op && cmd.op !== "y") ||
            ["x", "X", "D", "C", "s", "S", "p", "P", "r", "~", "J", "o", "O", "i", "a", "I", "A"].includes(cmd.simple);
          if (isNormalChange && !state.message) {
            const enteredInsert = state.mode === "insert";
            state.last = {
              kind: "normal",
              cmd,
              reg: cmd.reg,
              insertText: enteredInsert ? "" : undefined,
              insertCount: enteredInsert ? cmd.count : undefined,
            };
          }
        }

        if (res.to === null) return;
        let to = res.to ?? p;
        place(to, res.align);
        // In Rendered/View modes, source-based motions (`w`/`b`/`e`/`0`/`^`) can
        // land on a concealed token (`[`, `**`, `|`, `](url)`) or an entirely
        // hidden line (`| --- | --- |`, code fence). Use `doc.visualOffset` to
        // step past hidden lines and concealed-token gaps cleanly with 0 regexes.
        if (!isSourceMode() && !isVisual && state.mode === "normal" && cmd.motion && !cmd.op) {
          const mName = cmd.motion.m;
          const isWordMotion = ["w", "W", "b", "B", "e", "E", "ge", "gE"].includes(mName);
          const isForwardWord = ["w", "W", "e", "E"].includes(mName);
          const isForward = to > p;
          let prev = p;
          for (let n = 0; n < 8; n++) {
            const settled = doc.selection()[0];
            // 1. Motion stalled because Mardo canonicalized `to` back onto `prev`.
            if (to !== prev && settled === prev) {
              const forward = to > prev;
              let resumeFrom = to;
              if (hasVisualOffset) {
                const hop = doc.visualOffset({from: prev, to: forward ? "right" : "left"});
                if (hop && hop.offset !== prev && (forward ? hop.offset > to : hop.offset < to)) {
                  resumeFrom = forward ? hop.offset : Math.min(prev, view(doc, hop.offset).nextChar(hop.offset));
                }
              }
              const again = run(cmd, resumeFrom);
              if (again.to === null || (again.to ?? resumeFrom) === resumeFrom) {
                if (resumeFrom !== to) place(resumeFrom, res.align);
                break;
              }
              to = again.to ?? resumeFrom;
              place(to, again.align);
              continue;
            }
            if (!hasVisualOffset) break;
            // 2. Motion landed on a completely hidden line (e.g. `| --- | --- |`
            // or a code fence): check the display line at the physical line's end
            // so leading table padding spaces on visible rows never false-positive.
            const curLine = doc.lineAt({offset: bound(settled)});
            const endRowEnd = curLine.range[1] > curLine.range[0]
              ? doc.visualOffset({from: curLine.range[1], to: "lineEnd"})
              : null;
            const onHiddenLine = Boolean(endRowEnd && endRowEnd.offset < curLine.range[0]);
            if (onHiddenLine) {
              const escaped = isForward
                ? doc.visualOffset({from: bound(settled), to: "down", goal: 0})
                : doc.visualOffset({from: bound(settled), to: "lineEnd"});
              if (!escaped || escaped.offset === settled) break;
              let target = escaped.offset;
              if (!isForward) {
                const left = doc.visualOffset({from: target, to: "left"});
                if (left && left.offset < target) target = left.offset;
              }
              prev = settled;
              to = target;
              place(to, res.align);
              continue;
            }
            // 3. Word motion (`w`/`b`) or `0`/`^` settled on horizontal whitespace
            // adjacent to a concealed token (e.g. `|` table divider or `](url)`).
            const ch = settled < doc.length ? doc.readText({range: [settled, settled + 1]}) : "";
            const isBlankChar = ch === " " || ch === "\t";
            if (isBlankChar && (isWordMotion || mName === "0" || mName === "^" || mName === "home")) {
              const goForward = !isWordMotion || isForwardWord;
              if (goForward) {
                const w = view(doc, settled);
                let next = settled;
                const end = w.lineEnd(settled);
                while (next < end && (w.ch(next) === " " || w.ch(next) === "\t")) next++;
                if (next < end && next !== settled) {
                  prev = settled;
                  to = next;
                  place(to, res.align);
                  continue;
                }
                if (isWordMotion && next === end && end < doc.length) {
                  const again = run(cmd, end);
                  if (again.to !== null && again.to !== end) {
                    prev = settled;
                    to = again.to;
                    place(to, again.align);
                    continue;
                  }
                }
              } else {
                const again = run(cmd, settled);
                if (again.to !== null && again.to !== settled) {
                  prev = settled;
                  to = again.to;
                  place(to, again.align);
                  continue;
                }
              }
            }
            // 4. `w`/`b` landed on an invisible trailing newline after a concealed
            // trailing pipe (`| ... |\n`): step onto the next/previous line's word.
            if (isWordMotion && ch === "\n" && settled < doc.length && settled > curLine.range[0]) {
              const again = run(cmd, settled);
              if (again.to !== null && again.to !== settled) {
                prev = settled;
                to = again.to;
                place(to, again.align);
                continue;
              }
            }
            break;
          }
        }
      },
    },

    onRender() {
      const win = mardo.editorInfo({editor: doc.id})?.window;
      if (state.disabled) {
        return win ? [{
          id: "mode",
          kind: "text",
          at: {window: win, place: "bottom-left"},
          text: "VI-LITE OFF",
          style: "font-family: var(--mardo-mono); color: var(--mardo-muted)",
        }] : [];
      }
      if (isViewMode() && state.mode === "insert") {
        state.mode = "normal";
        state.insert = null;
        state.wantCol = null;
        state.visualGoal = null;
      }
      const {mode, keys, prompt: pr, line, message} = state;
      const isVisual = mode === "visual" || mode === "visual-line";
      const label = {
        normal: "-- NORMAL --",
        insert: "-- INSERT --",
        visual: "-- VISUAL --",
        "visual-line": "-- VISUAL LINE --",
      }[mode] ?? "";
      const pending = keys.map((k) => (k.length === 1 ? k : `<${k}>`)).join("");
      const status = pr ? `${pr}${line}` : (message ?? (pending ? `${label}  ${pending}` : label));
      const items = [
        {id: "keys", kind: "keys", at: {editor: doc.id}, take: mode === "insert" ? INSERT_TAKE : "all"},
        {
          id: "caret",
          kind: "style",
          at: {editor: doc.id, place: "editor"},
          style: `caret-shape: ${mode === "insert" ? "bar" : isVisual ? "underline" : normalCaretShape}`,
        },
      ];
      if (win) {
        items.push({
          id: "mode",
          kind: "text",
          at: {window: win, place: "bottom-left"},
          text: status,
          style: "font-family: var(--mardo-mono)",
        });
      }
      return items;
    },
  };
}

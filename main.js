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
const WORD_MOTIONS = new Set(["w", "W", "b", "B", "e", "E", "ge", "gE"]);
const FORWARD_WORD_MOTIONS = new Set(["w", "W", "e", "E"]);
const RELATIVE_MOTIONS = new Set([
  "w", "W", "b", "B", "e", "E", "ge", "gE",
  "f", "F", "t", "T", ";", ",", "%", "{", "}", "n", "N", "*", "#",
]);
const OPENING_CONCEALED_RE = /^(?:\*{1,3}|_{1,3}|~~|==|`+|\[(?!\^))+/;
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

let UNICODE_WORD_RE;
try {
  UNICODE_WORD_RE = /^[\p{L}\p{N}_]$/u;
} catch {
  UNICODE_WORD_RE = /^\w$/;
}
const isWordChar = (c) => Boolean(c) && UNICODE_WORD_RE.test(c);

function isSurrogateError(err) {
  return Boolean(err && String(err.message || err).toLowerCase().includes("surrogate"));
}

function safeReadRange(doc, rawFrom, rawTo) {
  const len = doc.length;
  let from = Math.max(0, Math.min(rawFrom, len));
  let to = Math.max(from, Math.min(rawTo, len));
  if (from >= to) return {from, to, text: ""};
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const text = doc.readText({range: [from, to]});
      return {from, to: from + text.length, text};
    } catch (err) {
      if (!isSurrogateError(err)) throw err;
      if (attempt === 0 && to < len) {
        to++;
      } else if (attempt === 1 && rawTo > rawFrom) {
        to = Math.max(from, Math.min(rawTo, len) - 1);
      } else if (attempt === 2 && from > 0) {
        from--;
        to = Math.max(from, Math.min(rawTo, len));
      } else {
        from = Math.min(len, Math.max(0, rawFrom) + 1);
        to = Math.max(from, Math.min(len, rawTo) - 1);
        if (from >= to) return {from, to, text: ""};
      }
    }
  }
  return {from, to: from, text: ""};
}

function charAtOffset(doc, off) {
  const len = doc.length;
  if (off < 0 || off >= len) return "";
  const seg = safeReadRange(doc, off, Math.min(len, off + 2));
  if (!seg.text || off < seg.from || off >= seg.to) return "";
  const idx = off - seg.from;
  const c0 = seg.text.charCodeAt(idx);
  if (idx + 1 < seg.text.length && isHigh(c0) && isLow(seg.text.charCodeAt(idx + 1))) {
    return seg.text.slice(idx, idx + 2);
  }
  return seg.text[idx];
}

function nextCharAt(doc, off) {
  const len = doc.length;
  if (off >= len) return len;
  const ch = charAtOffset(doc, off);
  return Math.min(len, off + Math.max(1, ch.length));
}

function prevCharAt(doc, off) {
  if (off <= 0) return 0;
  const seg = safeReadRange(doc, Math.max(0, off - 2), off);
  if (!seg.text || off <= seg.from) return Math.max(0, off - 1);
  const end = off - seg.from;
  if (end >= 2 && isLow(seg.text.charCodeAt(end - 1)) && isHigh(seg.text.charCodeAt(end - 2))) {
    return off - 2;
  }
  return off - 1;
}

function safeLineAtOffset(doc, rawOff) {
  const len = doc.length;
  const off = Math.max(0, Math.min(rawOff, len));
  try {
    return doc.lineAt({offset: off});
  } catch (err) {
    if (!isSurrogateError(err) || off <= 0) throw err;
    return doc.lineAt({offset: off - 1});
  }
}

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
  const {from, to, text} = safeReadRange(doc, Math.max(0, lo - REACH), Math.min(len, hi + REACH));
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
    lineStart: (p) => {
      if (p <= from) return from;
      const idx = text.lastIndexOf("\n", Math.min(p, to) - from - 1);
      if (idx >= 0) return from + idx + 1;
      return from === 0 ? 0 : safeLineAtOffset(doc, p).range[0];
    },
    lineEnd: (p) => {
      const i = text.indexOf("\n", Math.max(0, Math.min(p, to) - from));
      if (i >= 0) return from + i;
      return to === len ? len : safeLineAtOffset(doc, p).range[1];
    },
  };
  v.lastChar = (p) => {
    const s = v.lineStart(p), e = v.lineEnd(p);
    if (e <= s) return s;
    return e <= to ? v.prevChar(e) : prevCharAt(doc, e);
  };
  v.firstNonBlank = (p) => {
    const s = v.lineStart(p), e = v.lineEnd(p);
    let q = s;
    while (q < e && q < to && /[ \t]/.test(v.ch(q))) q++;
    return q < e ? q : v.lastChar(p);
  };
  v.lastNonBlank = (p) => {
    const s = v.lineStart(p);
    let q = v.lastChar(p);
    while (q > s && q >= from && /[ \t]/.test(v.ch(q))) q = v.prevChar(q);
    return q;
  };
  v.column = (p, col) => {
    const s = v.lineStart(p), last = v.lastChar(p);
    if (col === Infinity) return last;
    return v.snap(Math.min(s + col, last));
  };
  return v;
}

const kind = (c, big) => (!c || /\s/.test(c) ? 0 : big || isWordChar(c) ? 1 : 2);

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

function around(v, p, open, count = 1) {
  const close = PAIRS[open];
  let pair = null;
  let cur = p;
  for (let n = 0; n < Math.max(1, count); n++) {
    let a = cur, depth = 0;
    if (n > 0) a = cur - 1;
    else if (v.ch(cur) === close) a = cur - 1;
    for (; a >= v.from; a--) {
      if (v.ch(a) === close && (n > 0 || a !== cur)) depth++;
      if (v.ch(a) === open) { if (depth === 0) break; depth--; }
    }
    if (a < v.from) {
      if (n > 0) return pair;
      // Seek forward on the current line when not already enclosed (matches Vim ci( / ci[ / ci{)
      const end = v.lineEnd(cur);
      a = cur;
      while (a < end && v.ch(a) !== open) a = v.nextChar(a);
      if (a >= end) return null;
    }
    let b = a + 1;
    for (depth = 0; b < v.to; b++) {
      if (v.ch(b) === open) depth++;
      if (v.ch(b) === close) { if (depth === 0) break; depth--; }
    }
    if (b >= v.to) return pair;
    pair = [a, b];
    cur = a;
  }
  return pair;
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

function isEscapedQuote(line, idx) {
  let slashes = 0;
  for (let k = idx - 1; k >= 0 && line[k] === "\\"; k--) slashes++;
  return (slashes & 1) === 1;
}

function textObject(v, p, which, obj, count = 1) {
  const inner = which === "i";
  if (obj === "w" || obj === "W") {
    const big = obj === "W", k = kind(v.ch(p), big);
    let a = p, b = p;
    const ls = v.lineStart(p), le = v.lineEnd(p);
    while (a > ls && kind(v.ch(v.prevChar(a)), big) === k) a = v.prevChar(a);
    while (b < le && kind(v.ch(b), big) === k) b = v.nextChar(b);
    if (!inner) {
      const b0 = b;
      while (b < le && /[ \t]/.test(v.ch(b))) b++;
      if (b === b0) while (a > ls && /[ \t]/.test(v.ch(v.prevChar(a)))) a = v.prevChar(a);
    }
    return {a, b};
  }
  if (obj === '"' || obj === "'" || obj === "`") {
    const s = v.lineStart(p), line = v.get(s, v.lineEnd(p)), col = p - s;
    const quotes = [];
    for (let i = 0; i < line.length; i++) {
      if (line[i] === obj && (obj === "`" || !isEscapedQuote(line, i))) quotes.push(i);
    }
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
    const pair = around(v, p, open, count);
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
  let turnCache = null;
  function beginTurn() {
    turnCache = {len: null, ver: null, info: undefined, view: null};
  }
  function invalidateDocCache() {
    if (turnCache) {
      turnCache.len = null;
      turnCache.ver = null;
      turnCache.view = null;
    }
  }
  function endTurn() {
    turnCache = null;
  }
  function docLength() {
    if (turnCache && turnCache.len !== null) return turnCache.len;
    const len = doc.length;
    if (turnCache) turnCache.len = len;
    return len;
  }
  function docVersion() {
    if (turnCache && turnCache.ver !== null) return turnCache.ver;
    const ver = doc.version;
    if (turnCache) turnCache.ver = ver;
    return ver;
  }
  function editorInfo() {
    if (turnCache && turnCache.info !== undefined) return turnCache.info;
    const info = mardo.editorInfo({editor: doc.id});
    if (turnCache) turnCache.info = info;
    return info;
  }
  function cachedView(at, until = at) {
    const len = docLength();
    const lo = Math.max(0, Math.min(at, until, len));
    const hi = Math.min(len, Math.max(at, until, 0));
    const tv = turnCache?.view;
    if (tv && (lo >= tv.from + 512 || tv.from === 0) && (hi <= tv.to - 512 || tv.to === len)) {
      return tv;
    }
    const v = view(doc, at, until);
    if (turnCache) turnCache.view = v;
    return v;
  }
  function fastCharAt(off) {
    const tv = turnCache?.view;
    if (tv && off >= tv.from && off < tv.to) return tv.ch(off);
    return charAtOffset(doc, off);
  }
  function fastNextChar(off) {
    const tv = turnCache?.view;
    if (tv && off >= tv.from && off + 1 < tv.to) return tv.nextChar(off);
    return nextCharAt(doc, off);
  }
  function fastPrevChar(off) {
    const tv = turnCache?.view;
    if (tv && off > tv.from + 1 && off <= tv.to) return tv.prevChar(off);
    return prevCharAt(doc, off);
  }
  const editorMode = () => editorInfo()?.mode ?? "renderedEdit";
  const isViewMode = () => editorMode() === "view";
  const isSourceMode = () => editorMode() === "sourceCode";
  const hasVisualOffset = typeof doc.visualOffset === "function";
  const useVisualLines = () => hasVisualOffset && settings?.visualLines !== false;
  const initialMode = () => (!isViewMode() && settings?.startInInsertMode ? "insert" : "normal");
  // Mardo 1.2.0-1.2.1 rendered `caret-shape: block` as an opaque capsule pill;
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
    lastSceneKey: null,
  };

  const bound = (p) => Math.max(0, Math.min(p, docLength()));
  const safeRange = (a, b) => { const s = bound(a); return [s, Math.max(s, bound(b))]; };

  function lastContentLineIndex() {
    const len = docLength();
    if (len === 0) return 0;
    const last = doc.lineAt({offset: len});
    if (last.range[0] === len && last.line > 0) return last.line - 1;
    return last.line;
  }

  function lineInfoByZeroIndex(lineIdx) {
    const maxLine = lastContentLineIndex();
    const clamped = Math.max(0, Math.min(maxLine, lineIdx));
    return doc.lineAt({line: clamped});
  }

  function lineOffset(oneBasedLine) {
    return lineInfoByZeroIndex(Math.max(0, oneBasedLine - 1)).range[0];
  }

  function clampNormalPosition(bp) {
    const len = docLength();
    if (len === 0) return 0;
    if (bp === len) {
      const last = doc.lineAt({offset: len});
      if (last.range[0] === len && last.line > 0) {
        return doc.lineAt({line: last.line - 1}).range[1];
      }
    }
    return bp;
  }

  // In Rendered Edit / View modes, Mardo canonicalizes a caret at the start of
  // concealed inline markup (`**Bold**`, `*ital*`, `` `code` ``, `[link](url)`)
  // to the outer source offset before the delimiter. Use Mardo's `doc.visualOffset`
  // oracle to step onto the actual visible first character under the block caret
  // without false positives on literal punctuation.
  function visibleContentStart(v, p) {
    if (!hasVisualOffset || isSourceMode()) return p;
    const bp = bound(p);
    const lineEnd = v.lineEnd(bp);
    if (bp >= lineEnd) return bp;
    const right = doc.visualOffset({from: bp, to: "right"});
    const next = v.nextChar(bp);
    if (!right || right.offset <= next) return bp;
    const slice = v.get(bp, Math.min(lineEnd, right.offset));
    const m = OPENING_CONCEALED_RE.exec(slice);
    if (!m) return bp;
    const inner = bp + m[0].length;
    return inner < right.offset && inner < lineEnd ? inner : bp;
  }

  function applyEdit(opts) {
    const ok = doc.edit(opts);
    if (!ok) {
      state.message = isViewMode() ? "Read-only (View mode, press Cmd-E to edit)" : "Cannot edit document";
      return false;
    }
    invalidateDocCache();
    state.expectedVersion = docVersion();
    return true;
  }

  function refuseReadOnly() {
    if (!isViewMode()) return false;
    state.message = "Read-only (View mode, press Cmd-E to edit)";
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
      const flags = re.flags.includes("g") ? re.flags : re.flags + "g";
      found = [];
      for (const m of v.text.matchAll(new RegExp(re.source, flags))) {
        if (m[0].length > 0) found.push(v.from + m.index);
      }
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
    let q = visibleContentStart(v, p);
    const end = v.lineEnd(p);
    while (q < end && !isWordChar(v.ch(q))) q = v.nextChar(q);
    if (q >= end) return null;
    let a = q, b = q;
    while (a > v.lineStart(p) && isWordChar(v.ch(v.prevChar(a)))) a = v.prevChar(a);
    while (b < end && isWordChar(v.ch(b))) b = v.nextChar(b);
    const word = v.get(a, b);
    if (!word) return null;
    const isAsciiWord = /^\w+$/.test(word);
    const pattern = isAsciiWord ? `\\b${escapeRegex(word)}\\b` : escapeRegex(word);
    state.search = {pattern, display: word, back, caseSensitive: true};
    return search(back ? a : prevCharAt(doc, b), false);
  }

  function indentLines(startLine, endLine, outdent) {
    const firstInfo = lineInfoByZeroIndex(startLine);
    const lastInfo = lineInfoByZeroIndex(endLine);
    const first = firstInfo.range[0];
    const last = lastInfo.range[1];
    const text = doc.readText({range: [first, last]});
    const replaced = text.split("\n").map((l) => (
      outdent ? l.replace(/^ {1,2}|^\t/, "") : (l.length ? "  " + l : l)
    )).join("\n");
    if (!applyEdit({range: [first, last], text: replaced})) return first;
    return view(doc, first).firstNonBlank(first);
  }

  function visualVertical(v, p, down, count, op) {
    if (!hasVisualOffset) return null;
    const dir = down ? "down" : "up";
    const lastContentEnd = lineInfoByZeroIndex(lastContentLineIndex()).range[1];
    let cur = bound(p);
    let goal = state.visualGoal ?? undefined;
    let stepped = 0;
    for (let n = 0; n < count; n++) {
      const curRowStart = doc.visualOffset({from: cur, to: "lineStart"})?.offset ?? null;
      const res = doc.visualOffset({from: cur, to: dir, goal});
      if (!res) break;
      goal = res.goal;
      let next = res.offset;
      // Never step onto the phantom empty line past a trailing newline at EOF in Normal mode.
      if (down && !op && state.mode === "normal" && next > lastContentEnd) {
        stepped = count;
        break;
      }
      // On soft-wrapped rows, a far-right vertical goal (such as `$`) lands on
      // `targetRow.upperBound === followingRow.lowerBound`. Because Mardo's
      // `caretLine` assigns a shared wrap boundary to the following row, step
      // one visible glyph left onto the true last character of the target row.
      if (!op && state.mode === "normal") {
        const landedLine = safeLineAtOffset(doc, next);
        const landedRowStart = doc.visualOffset({from: next, to: "lineStart"})?.offset ?? null;
        if (down && curRowStart !== null && landedRowStart !== null && next === landedRowStart && next > landedLine.range[0]) {
          const prev = doc.visualOffset({from: next, to: "left"});
          if (prev && prev.offset >= landedLine.range[0] && prev.offset < next) {
            const prevRowStart = doc.visualOffset({from: prev.offset, to: "lineStart"})?.offset ?? null;
            if (prevRowStart !== null && prevRowStart >= landedLine.range[0] && prevRowStart > curRowStart) next = prev.offset;
          }
        } else if (!down && curRowStart !== null && next === curRowStart && next > landedLine.range[0]) {
          const prev = doc.visualOffset({from: next, to: "left"});
          if (prev && prev.offset >= landedLine.range[0] && prev.offset < next) {
            const prevRowStart = doc.visualOffset({from: prev.offset, to: "lineStart"})?.offset ?? null;
            if (prevRowStart !== null && prevRowStart >= landedLine.range[0] && prevRowStart < curRowStart) next = prev.offset;
          }
        }
      }
      if (next === cur) {
        stepped = count;
        break;
      }
      cur = next;
      stepped++;
    }
    if (stepped === 0) return null;
    const colFallback = state.wantCol ?? (p - v.lineStart(p));
    if (stepped < count) {
      const curLine = safeLineAtOffset(doc, cur);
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
      const line = safeLineAtOffset(doc, to);
      if (to === line.range[1] && to > line.range[0]) {
        const left = doc.visualOffset({from: to, to: "left"});
        if (left && left.offset >= line.range[0] && left.offset < to) to = left.offset;
        else to = prevCharAt(doc, to);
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
          const lastEnd = lineInfoByZeroIndex(lastContentLineIndex()).range[1];
          for (let n = 0; n < count; n++) {
            const step = doc.visualOffset({from: q, to: "right"});
            if (!step || step.offset <= q) break;
            if (normal && step.offset > lastEnd) break;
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
        const cur = safeLineAtOffset(doc, p);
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
        if (!op && !firstNB && state.mode !== "visual-line" && useVisualLines()) {
          const vis = visualVertical(v, p, down, count, null);
          if (vis) return vis;
        }
        const cur = safeLineAtOffset(doc, p);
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
          return {to: left && left.offset >= startRes.offset ? left.offset : prevCharAt(doc, endRes.offset)};
        }
        return {to: startRes.offset};
      }
      case "g_": {
        let target = safeLineAtOffset(doc, p);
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
          const cur = safeLineAtOffset(doc, anchor);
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
          else to = prevCharAt(doc, to);
        }
        return {
          to,
          far: count > 1,
          setWantCol: Infinity,
          setVisualGoal: 1e6,
        };
      }
      case "$": case "end": {
        const cur = safeLineAtOffset(doc, p);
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
        const start = visibleContentStart(v, p);
        if (op === "c" && kind(v.ch(start), big) !== 0) {
          let q = start;
          const k0 = kind(v.ch(start), big);
          while (v.nextChar(q) < v.lineEnd(start) && kind(v.ch(v.nextChar(q)), big) === k0) q = v.nextChar(q);
          for (let n = 1; n < count; n++) q = wordEnd(v, q, big);
          return {from: start, to: q, inclusive: true};
        }
        let q = start;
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
        return {from: op ? start : undefined, to: q};
      }
      case "e": case "E": {
        const start = visibleContentStart(v, p);
        let q = start;
        for (let n = 0; n < count; n++) q = wordEnd(v, q, m === "E");
        return {from: op ? start : undefined, to: q, inclusive: true};
      }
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
        const top = safeLineAtOffset(doc, vis[0]).line;
        const bot = Math.min(lastContentLineIndex(), safeLineAtOffset(doc, vis[1]).line);
        let line = top;
        if (m === "H") line = Math.min(bot, top + count - 1);
        else if (m === "M") line = Math.floor((top + bot) / 2);
        else line = Math.max(top, bot - (count - 1));
        const off = lineInfoByZeroIndex(line).range[0];
        return {to: view(doc, off).firstNonBlank(off), line: true, far: true};
      }
      case "ctrl-d": case "ctrl-u": case "ctrl-f": case "ctrl-b": {
        const vis = doc.visible();
        const top = safeLineAtOffset(doc, vis[0]).line;
        const bot = Math.min(lastContentLineIndex(), safeLineAtOffset(doc, vis[1]).line);
        const page = Math.max(1, bot - top + 1);
        const step = (m === "ctrl-d" || m === "ctrl-u") ? Math.max(1, Math.floor(page / 2)) : Math.max(1, page - 2);
        const down = m === "ctrl-d" || m === "ctrl-f";
        const cur = safeLineAtOffset(doc, p).line;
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
        let q = fwd ? visibleContentStart(v, p) : p;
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

  function operateLines(op, startLine, endLine, reg) {
    const loLine = Math.min(startLine, endLine);
    const hiLine = Math.max(startLine, endLine);
    if (op === ">" || op === "<") {
      if (refuseReadOnly()) return lineInfoByZeroIndex(loLine).range[0];
      return indentLines(loLine, hiLine, op === "<");
    }
    if (op !== "y" && refuseReadOnly()) return lineInfoByZeroIndex(loLine).range[0];

    const startInfo = lineInfoByZeroIndex(loLine);
    const endInfo = lineInfoByZeroIndex(hiLine);
    let sa = startInfo.range[0], sb = endInfo.range[1];
    const lineText = doc.readText({range: [sa, sb]});
    const text = lineText + "\n";
    if (op === "c") {
      const indent = /^[ \t]*/.exec(lineText)[0];
      if (lineText.length > 0) writeRegister(reg, {text, line: true}, false);
      if (!applyEdit({range: [sa, sb], text: indent})) return sa;
      return enterInsert(sa + indent.length);
    }
    writeRegister(reg, {text, line: true}, op === "y");
    if (op === "y") return view(doc, sa).firstNonBlank(sa);
    if (sb < doc.length) sb++;
    else if (sa > 0) sa--;
    if (!applyEdit({range: [sa, sb], text: ""})) return startInfo.range[0];
    const nextA = bound(sa);
    const lastLine = lineInfoByZeroIndex(lastContentLineIndex());
    const clamped = Math.min(nextA, lastLine.range[1]);
    return view(doc, clamped).firstNonBlank(clamped);
  }

  function operateRange(op, a, b, reg) {
    if (op === ">" || op === "<") {
      if (refuseReadOnly()) return bound(a);
      const startLine = safeLineAtOffset(doc, a).line;
      const endOff = b > a ? prevCharAt(doc, bound(b)) : bound(a);
      const endLine = safeLineAtOffset(doc, endOff).line;
      return indentLines(startLine, endLine, op === "<");
    }
    if (op !== "y" && refuseReadOnly()) return bound(a);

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
    const eff = visibleContentStart(v, p);
    const at = bound(before || v.lineStart(eff) === v.lineEnd(eff) ? eff : v.nextChar(eff));
    if (!applyEdit({range: [at, at], text})) return p;
    const endPos = bound(at + text.length);
    return endPos > at ? prevCharAt(doc, endPos) : at;
  }

  function advanceByScalars(v, start, count, limit) {
    let q = start;
    for (let n = 0; n < count && q < limit; n++) q = q < v.to ? v.nextChar(q) : nextCharAt(doc, q);
    return Math.min(q, limit);
  }

  function retreatByScalars(v, start, count, limit) {
    let q = start;
    for (let n = 0; n < count && q > limit; n++) q = q > v.from ? v.prevChar(q) : prevCharAt(doc, q);
    return Math.max(q, limit);
  }

  function run(cmd, p) {
    const v = cachedView(p);
    const {count, reg} = cmd;

    if (cmd.op) {
      if (cmd.lines) {
        const cur = safeLineAtOffset(doc, p);
        return {to: operateLines(cmd.op, cur.line, cur.line + count - 1, reg)};
      }
      if (cmd.object) {
        const objPos = (cmd.object[1] === "w" || cmd.object[1] === "W") ? visibleContentStart(v, p) : p;
        const o = textObject(v, objPos, cmd.object[0], cmd.object[1], count);
        if (!o) return {to: p};
        if (o.line) {
          const startLine = safeLineAtOffset(doc, o.a).line;
          const endOff = o.b > o.a ? prevCharAt(doc, bound(o.b)) : bound(o.a);
          const endLine = safeLineAtOffset(doc, endOff).line;
          return {to: operateLines(cmd.op, startLine, endLine, reg)};
        }
        return {to: operateRange(cmd.op, o.a, o.b, reg)};
      }
      const to = move(v, p, cmd.motion, count, cmd.op, cmd.counted);
      if (!to) return {to: p};
      const origin = to.from ?? p;
      const a = Math.min(origin, to.to), b = Math.max(origin, to.to);
      if (to.line) {
        return {to: operateLines(cmd.op, safeLineAtOffset(doc, a).line, safeLineAtOffset(doc, b).line, reg)};
      }
      const end = to.inclusive ? nextCharAt(doc, b) : b;
      return {to: operateRange(cmd.op, a, end, reg)};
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
      case "I": {
        if (refuseReadOnly()) return {to: p};
        let at = v.firstNonBlank(p);
        if (hasVisualOffset && !isSourceMode() && v.ch(at) === "|") {
          let q = v.nextChar(at);
          while (q < lineEnd && (v.ch(q) === " " || v.ch(q) === "\t")) q++;
          if (q < lineEnd) at = q;
        }
        return {to: enterInsert(at, {count})};
      }
      case "A": {
        if (refuseReadOnly()) return {to: p};
        let at = lineEnd;
        if (hasVisualOffset && !isSourceMode() && lineEnd > lineStart) {
          const rowEnd = doc.visualOffset({from: bound(lineEnd), to: "lineEnd"});
          if (rowEnd && rowEnd.offset >= lineStart && rowEnd.offset < lineEnd) at = rowEnd.offset;
        }
        return {to: enterInsert(at, {count})};
      }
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
        const eff = visibleContentStart(v, p);
        let b = advanceByScalars(v, eff, count, lineEnd);
        // Atomic construct (e.g. rendered image `![alt](img.png)`): delete whole atom
        if (!isSourceMode() && hasVisualOffset && eff === p) {
          const right = doc.visualOffset({from: bound(p), to: "right"});
          if (right && right.offset > v.nextChar(p) && right.offset <= lineEnd) {
            let q = bound(p);
            for (let n = 0; n < count && q < lineEnd; n++) {
              const step = doc.visualOffset({from: q, to: "right"});
              if (!step || step.offset <= q || step.offset > lineEnd) break;
              q = step.offset;
            }
            if (q > eff) b = q;
          }
        }
        return {to: operateRange("d", eff, b, reg)};
      }
      case "X": {
        if (p <= lineStart) return {to: p};
        if (!isSourceMode() && hasVisualOffset) {
          const left = doc.visualOffset({from: bound(p), to: "left"});
          if (!left || left.offset < lineStart || left.offset >= p) return {to: p};
          if (count === 1 && left.offset < v.prevChar(p)) {
            const eff = visibleContentStart(v, left.offset);
            const slice = v.get(left.offset, p);
            const isAtom = eff === left.offset && (slice.startsWith("![") || slice.startsWith("[^"));
            const b = isAtom ? p : v.nextChar(eff);
            return {to: operateRange("d", eff, Math.min(b, p), reg)};
          }
        }
        const a = retreatByScalars(v, p, count, lineStart);
        return {to: operateRange("d", a, p, reg)};
      }
      case "D": {
        const cur = safeLineAtOffset(doc, p);
        const end = count > 1 ? lineInfoByZeroIndex(cur.line + count - 1).range[1] : lineEnd;
        const eff = visibleContentStart(v, p);
        if (end <= eff) return {to: p};
        const res = operateRange("d", eff, end, reg);
        return {to: Math.max(lineStart, prevCharAt(doc, res))};
      }
      case "C": {
        const cur = safeLineAtOffset(doc, p);
        const end = count > 1 ? lineInfoByZeroIndex(cur.line + count - 1).range[1] : lineEnd;
        const eff = visibleContentStart(v, p);
        return {to: operateRange("c", eff, end, reg)};
      }
      case "s": {
        const eff = visibleContentStart(v, p);
        const b = advanceByScalars(v, eff, count, lineEnd);
        return {to: operateRange("c", eff, b, reg)};
      }
      case "S": {
        const cur = safeLineAtOffset(doc, p);
        return {to: operateLines("c", cur.line, cur.line + count - 1, reg)};
      }
      case "Y": {
        const cur = safeLineAtOffset(doc, p);
        const end = lineInfoByZeroIndex(cur.line + count - 1);
        const text = doc.readText({range: [cur.range[0], end.range[1]]}) + "\n";
        writeRegister(reg, {text, line: true}, true);
        return {to: p};
      }
      case "p": case "P": return {to: put(v, p, count, cmd.simple === "P", reg)};
      case "r": {
        if (refuseReadOnly()) return {to: p};
        const eff = visibleContentStart(v, p);
        let end = eff, got = 0;
        while (got < count && end < lineEnd) { end = v.nextChar(end); got++; }
        if (got < count) return {to: p};
        const text = cmd.arg === "\n" ? "\n" : cmd.arg.repeat(count);
        if (!applyEdit({range: safeRange(eff, end), text})) return {to: p};
        if (cmd.arg === "\n") return {to: view(doc, eff + 1).firstNonBlank(eff + 1)};
        const endAfter = bound(eff + text.length);
        return {to: prevCharAt(doc, endAfter)};
      }
      case "~": {
        if (refuseReadOnly()) return {to: p};
        const eff = visibleContentStart(v, p);
        const b = advanceByScalars(v, eff, count, lineEnd);
        if (b <= eff) return {to: p};
        const s = v.get(eff, b);
        const toggled = [...s].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
        if (!applyEdit({range: safeRange(eff, b), text: toggled})) return {to: p};
        const w = view(doc, eff);
        return {to: Math.min(bound(eff + toggled.length), w.lastChar(eff))};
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
          const nextLineEnd = w.lineEnd(nextLineStart);
          let next = nextLineStart;
          while (next < nextLineEnd && /[ \t]/.test(w.ch(next))) next++;
          const nextIsBlank = next >= nextLineEnd;
          const curIsEmpty = at === w.lineStart(at);
          const prevChar = !curIsEmpty ? w.ch(w.prevChar(at)) : "";
          const joined = curIsEmpty || nextIsBlank || prevChar === " " || prevChar === "\t" ? "" : " ";
          cursor = at;
          if (!applyEdit({range: safeRange(at, next), text: joined})) break;
          at = view(doc, at).lineEnd(at);
        }
        return {to: bound(cursor)};
      }
      case "u": {
        if (refuseReadOnly()) return {to: p};
        for (let n = 0; n < count; n++) if (!doc.undo()) break;
        invalidateDocCache();
        state.expectedVersion = docVersion();
        const sel = doc.selection();
        state.expectedSelection = [sel[0], sel[1]];
        return {to: null};
      }
      case "ctrl-r": {
        if (refuseReadOnly()) return {to: p};
        for (let n = 0; n < count; n++) if (!doc.redo()) break;
        invalidateDocCache();
        state.expectedVersion = docVersion();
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
      case "/": case "?": state.prompt = cmd.simple; state.line = ""; return {to: null};
      case ":": state.prompt = ":"; state.line = ""; return {to: null};
    }
    return {to: p};
  }

  function recordVisualMark(anchor, head, mode) {
    const lo = bound(Math.min(anchor, head)), hi = bound(Math.max(anchor, head));
    state.lastVisual = {mode, mark: doc.mark({range: [lo, hi]}), reversed: head < anchor};
  }

  function visual(cmd, p) {
    const v = view(doc, p);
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
      const objPos = (cmd.object[1] === "w" || cmd.object[1] === "W") ? visibleContentStart(v, p) : p;
      const o = textObject(v, objPos, cmd.object[0], cmd.object[1], cmd.count);
      if (!o || o.a >= o.b) return {to: p};
      state.anchor = o.a;
      return {to: Math.max(o.a, prevCharAt(doc, o.b))};
    }

    const [lo, hi] = [bound(Math.min(state.anchor, p)), bound(Math.max(state.anchor, p))];
    const loLine = safeLineAtOffset(doc, lo);
    const hiLine = safeLineAtOffset(doc, hi);
    const a = lines ? loLine.range[0] : lo;
    const b = lines ? hiLine.range[1] : nextCharAt(doc, hi);
    const lineSpan = hiLine.line - loLine.line + 1;
    const charSpan = lines
      ? 1
      : (b - a <= MAX_PUT_BYTES ? Math.max(1, [...doc.readText({range: safeRange(a, b)})].length) : Math.max(1, b - a));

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
      case "d": case "x":
        return done(lines ? operateLines("d", loLine.line, hiLine.line, cmd.reg) : operateRange("d", a, b, cmd.reg), true);
      case "c": case "s":
        return done(lines ? operateLines("c", loLine.line, hiLine.line, cmd.reg) : operateRange("c", a, b, cmd.reg), true);
      case "y":
        return done(lines ? operateLines("y", loLine.line, hiLine.line, cmd.reg) : operateRange("y", a, b, cmd.reg));
      case "p": case "P": {
        if (refuseReadOnly()) return done(p);
        const entry = readRegister(cmd.reg);
        if (!entry) return done(p);
        if (entry.text.length * cmd.count > MAX_PUT_BYTES) {
          state.message = "Repeat exceeds size limit";
          return done(p);
        }
        const replaced = doc.readText({range: safeRange(a, b)});
        let pasteText = entry.text.repeat(cmd.count);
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
        const res = indentLines(loLine.line, hiLine.line, cmd.visualOp === "<");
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
          const cur = safeLineAtOffset(doc, p);
          const end = lineInfoByZeroIndex(cur.line + count - 1);
          a = cur.range[0];
          b = end.range[1];
        } else {
          a = p;
          b = advanceByScalars(v, p, count, doc.length);
        }
        state.mode = last.linewise ? "visual-line" : "visual";
        state.anchor = a;
        const head = Math.max(a, prevCharAt(doc, b));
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
          return {to: q > w.lineStart(q) ? prevCharAt(doc, q) : q};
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
        return {to: q > w.lineStart(q) ? prevCharAt(doc, q) : q};
      }
      return res;
    } finally {
      state.repeating = false;
    }
  }

  function prompt(key, p) {
    if (isCancel(key) || (key === "backspace" && !state.line)) { state.prompt = null; return null; }
    if (key === "ctrl-u") { state.line = ""; return null; }
    if (key === "ctrl-w") {
      state.line = state.line.replace(/\s*\S+\s*$/, "");
      return null;
    }
    if (key === "backspace") {
      const chars = [...state.line];
      chars.pop();
      state.line = chars.join("");
      return null;
    }
    if (key !== "enter") {
      const c = char(key);
      if ([...c].length === 1 && state.line.length < 512) state.line += c;
      return null;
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
        return null;
      }
      if (/^(q|qa)!?$/.test(trimmed)) {
        state.message = "Use Cmd-W to close, Cmd-S to save";
        return null;
      }
      state.message = trimmed ? `Not an editor command: ${trimmed}` : null;
      return null;
    }
    if (line) state.search = {pattern: line, display: line, back: kind === "?"};
    const to = search(p, false);
    return to ?? null;
  }

  function place(p, align = "nearest") {
    const bp = bound(p);
    if (state.mode === "insert") {
      state.expectedSelection = [bp, bp];
      state.expectedVersion = docVersion();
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
      state.head = bp;
      const r = state.mode === "visual"
        ? safeRange(lo, fastNextChar(hi))
        : safeRange(safeLineAtOffset(doc, lo).range[0], safeLineAtOffset(doc, hi).range[1]);
      state.expectedSelection = r;
      state.expectedVersion = docVersion();
      return doc.select({range: r, align});
    }
    const clamped = clampNormalPosition(bp);
    const v = cachedView(clamped);
    const q = v.snap(bound(Math.min(Math.max(clamped, v.from), v.lastChar(clamped))));
    state.expectedSelection = [q, q];
    state.expectedVersion = docVersion();
    const ok = doc.select({range: [q, q], align});
    // Rendered Edit may canonicalize a selection off concealed markers; remember
    // where Mardo settled so on.change doesn't treat that as a mouse click.
    state.expectedSelection = [...doc.selection()];
    return ok;
  }

  function settleRenderedMotion(cmd, startPos, initialTo, align) {
    const mName = cmd.motion.m;
    const isWordMotion = WORD_MOTIONS.has(mName);
    const isForwardWord = FORWARD_WORD_MOTIONS.has(mName);
    const isRelative = RELATIVE_MOTIONS.has(mName);
    const isLineStartMotion = mName === "0" || mName === "^" || mName === "home";
    const singleCmd = {...cmd, count: 1, counted: false};
    if (mName === "*" || mName === "#") singleCmd.motion = {m: mName === "#" ? "N" : "n"};

    let prev = startPos;
    let to = initialTo;
    const isForward = to > startPos;

    for (let n = 0; n < 12; n++) {
      const settled = doc.selection()[0];
      // 1. Relative motion stalled because Mardo canonicalized `to` back onto `prev`.
      if (isRelative && to !== prev && settled === prev) {
        const forward = to > prev;
        let resumeFrom = to;
        if (hasVisualOffset) {
          const hop = doc.visualOffset({from: prev, to: forward ? "right" : "left"});
          if (hop && hop.offset !== prev && (forward ? hop.offset > to : hop.offset < to)) {
            resumeFrom = forward ? hop.offset : Math.min(prev, fastNextChar(hop.offset));
          }
        }
        const again = run(singleCmd, resumeFrom);
        if (again.to === null || (again.to ?? resumeFrom) === resumeFrom) {
          if (resumeFrom !== to) place(resumeFrom, align);
          break;
        }
        to = again.to ?? resumeFrom;
        place(to, again.align ?? align);
        continue;
      }
      if (!hasVisualOffset) break;

      // 2. Motion landed on a completely hidden line (e.g. `| --- | --- |`
      // or a code fence): check the display line at the physical line's end
      // so leading table padding spaces on visible rows never false-positive.
      const curLine = safeLineAtOffset(doc, settled);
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
        place(to, align);
        continue;
      }

      // 3. Word motion (`w`/`b`) or `0`/`^` settled on horizontal whitespace
      // adjacent to a concealed token (e.g. `|` table divider or `](url)`),
      // or on an invisible trailing newline after a concealed trailing pipe (`| ... |\n`).
      const ch = fastCharAt(settled);
      const isBlankChar = ch === " " || ch === "\t";
      const isTrailingNL = isWordMotion && ch === "\n" && settled < docLength() && settled > curLine.range[0];
      if ((isBlankChar && (isWordMotion || isLineStartMotion)) || isTrailingNL) {
        const goForward = !isWordMotion || isForwardWord;
        if (goForward) {
          if (isBlankChar) {
            const w = cachedView(settled);
            let next = settled;
            const end = w.lineEnd(settled);
            while (next < end && (w.ch(next) === " " || w.ch(next) === "\t")) next++;
            if (next < end && next !== settled) {
              prev = settled;
              to = next;
              place(to, align);
              continue;
            }
            if (isWordMotion && next === end && end < docLength()) {
              const again = run(singleCmd, end);
              if (again.to !== null && again.to !== end) {
                prev = settled;
                to = again.to;
                place(to, again.align ?? align);
                continue;
              }
            }
          } else {
            const again = run(singleCmd, settled);
            if (again.to !== null && again.to !== settled) {
              prev = settled;
              to = again.to;
              place(to, again.align ?? align);
              continue;
            }
          }
        } else {
          // Walk left with read-only `doc.visualOffset` past consecutive table-divider
          // spaces, concealed closers, and trailing newlines in one shot (0 extra selects).
          let probe = settled;
          for (let h = 0; h < 16; h++) {
            const left = doc.visualOffset({from: probe, to: "left"});
            if (!left || left.offset >= probe) break;
            probe = left.offset;
            const pch = fastCharAt(probe);
            if (pch === " " || pch === "\t") continue;
            if (pch === "\n") {
              const pLine = safeLineAtOffset(doc, probe);
              if (probe > pLine.range[0]) continue;
            }
            break;
          }
          if (probe < settled) {
            const w = cachedView(probe);
            const content = visibleContentStart(w, probe);
            const pch = fastCharAt(probe);
            if (pch === "\n") {
              // Landed on a genuine blank line (empty line `\n`): stop here just like Vim `b`.
              prev = settled;
              to = probe;
              place(to, align);
              break;
            }
            const resume = mName === "ge" || mName === "gE"
              ? probe
              : Math.min(settled, fastNextChar(content));
            const again = mName === "ge" || mName === "gE"
              ? {to: probe}
              : run(singleCmd, resume);
            if (again.to !== null && again.to !== settled) {
              prev = settled;
              to = again.to;
              place(to, again.align ?? align);
              continue;
            }
          }
        }
      }
      break;
    }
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

      editorChanged() {
        // Clear stale pixel horizontal goal when window resizes, zooms, or switches modes.
        state.visualGoal = null;
        if (!state.disabled && isViewMode() && state.mode === "insert") {
          state.mode = "normal";
          state.insert = null;
          state.wantCol = null;
        }
      },

      settings() {
        state.visualGoal = null;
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
        if (matchesExpected) return;

        // Pure scroll tick (no edit and selection unchanged): preserve open prompt / pending keys.
        const sameSelection =
          state.expectedSelection &&
          state.expectedSelection[0] === sel[0] &&
          state.expectedSelection[1] === sel[1];
        if (!hasEdits && sameSelection && state.expectedVersion === doc.version) return;

        // Native mouse click, mouse drag-selection, Cmd-A, or Cmd-V/Z/B edit
        state.expectedSelection = [sel[0], sel[1]];
        state.expectedVersion = doc.version;
        state.keys = [];
        state.prompt = null;
        state.wantCol = null;
        state.visualGoal = null;

        if (sel[0] !== sel[1]) {
          state.mode = "visual";
          state.anchor = sel[0];
          state.head = Math.max(state.anchor, prevCharAt(doc, sel[1]));
        } else if (state.mode === "visual" || state.mode === "visual-line") {
          state.mode = "normal";
          state.anchor = null;
          state.head = null;
        }
      },

      key({key: rawKey}) {
        if (state.disabled) return;
        beginTurn();
        try {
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
            const target = prompt(key, p);
            if (target !== null) place(target);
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

          // In Rendered Edit / View modes, step counted word motions one visible
          // word at a time (up to 64 steps) so concealed markup (`**`, `[`) is
          // never counted as extra words.
          if (!isVisual && !isSourceMode() && state.mode === "normal" && cmd.motion && !cmd.op && WORD_MOTIONS.has(cmd.motion.m) && cmd.count > 1 && cmd.count <= 64) {
            const stepCmd = {...cmd, count: 1, counted: false};
            let cur = p;
            for (let s = 0; s < cmd.count; s++) {
              const stepRes = run(stepCmd, cur);
              if (stepRes.to === null) break;
              const target = stepRes.to ?? cur;
              place(target, stepRes.align);
              settleRenderedMotion(stepCmd, cur, target, stepRes.align);
              const next = doc.selection()[0];
              if (next === cur) break;
              cur = next;
            }
            return;
          }

          const prevVersion = docVersion();
          const res = isVisual ? visual(cmd, p) : run(cmd, p);

          if (!isVisual && !state.repeating) {
            const isNormalChange =
              (cmd.op && cmd.op !== "y") ||
              ["x", "X", "D", "C", "s", "S", "p", "P", "r", "~", "J", "o", "O", "i", "a", "I", "A"].includes(cmd.simple);
            const enteredInsert = state.mode === "insert";
            const mutated = docVersion() !== prevVersion;
            if (isNormalChange && !state.message && (enteredInsert || mutated)) {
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
          const to = res.to ?? p;
          place(to, res.align);
          if (!isSourceMode() && !isVisual && state.mode === "normal" && cmd.motion && !cmd.op) {
            settleRenderedMotion(cmd, p, to, res.align);
          }
        } finally {
          endTurn();
        }
      },
    },

    onRender() {
      const info = editorInfo();
      const win = info?.window;
      const docMode = info?.mode ?? "renderedEdit";
      if (!state.disabled && docMode === "view" && state.mode === "insert") {
        state.mode = "normal";
        state.insert = null;
        state.wantCol = null;
        state.visualGoal = null;
      }

      if (state.disabled) {
        const sceneKey = `off|${win ?? ""}`;
        if (state.lastSceneKey === sceneKey) return false;
        state.lastSceneKey = sceneKey;
        return win ? [{
          id: "mode",
          kind: "text",
          at: {window: win, place: "bottom-left"},
          text: "VI-LITE OFF",
          style: "font-family: var(--mardo-mono); color: var(--mardo-muted)",
          hover: {text: "Vi-Lite paused. Run Toggle Vi-Lite Mode from Command Palette (Shift-Cmd-K) to resume."},
        }] : [];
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
      const sceneKey = `on|${win ?? ""}|${mode}|${status}`;
      if (state.lastSceneKey === sceneKey) return false;
      state.lastSceneKey = sceneKey;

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
          hover: {text: "Vi-Lite modal editing. Press Cmd-. to pause/reclaim keys, or Shift-Cmd-K for Toggle Vi-Lite Mode."},
        });
      }
      return items;
    },
  };
}

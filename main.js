// Vi-Lite: lightweight Vi modal editing for Mardo. Zero WebKit (native status text + native caret-shape).
// Insert mode stays on native AppKit text input; Cmd shortcuts and explicit Cmd-S save stay Mac-native.
// Module-level registers share yanks across editors in the same Mardo session.

import {exEdit} from "./lib/ex.js";
import {compilePattern} from "./lib/pattern.js";

const isClipboard = reg => reg === "+" || reg === "*";
const isCase = op => op === "gu" || op === "gU";
const changeCase = (op, text) => op === "gu" ? text.toLowerCase() : text.toUpperCase();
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
// A CRLF is a single editable line break, just as a surrogate pair is a
// single editable scalar. Keep host offsets in UTF-16 throughout.
const paired = (a,b) => (a === 13 && b === 10) || (isHigh(a) && isLow(b));

let UNICODE_WORD_RE;
try {
  UNICODE_WORD_RE = /^[\p{L}\p{N}\p{M}_]/u;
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
  for (const [a,b] of [[from,to],[from,to+1],[from-1,to],[from-1,to+1]]) {
    if (a < 0 || b > len) continue;
    try { return {from:a,to:b,text:doc.readText({range:[a,b]})}; }
    catch (err) { if (!isSurrogateError(err) && err.code !== "invalid") throw err; }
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
  if (idx + 1 < seg.text.length && paired(c0, seg.text.charCodeAt(idx + 1))) {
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
  if (end >= 2 && paired(seg.text.charCodeAt(end - 2), seg.text.charCodeAt(end - 1))) {
    return off - 2;
  }
  return off - 1;
}

function contentLine(doc, info, cached) {
  let [a,b] = info.range;
  if (!a && b && (cached?.bom || ((!cached || cached.from>0) && charAtOffset(doc,0)==="\uFEFF"))) {
    a=1;
    info={...info,range:[a,b]};
  }
  // Some line APIs exclude LF only, others exclude the whole terminator.
  if (b <= a || b === (cached?.len ?? doc.length)) return info;
  const tail = cached && b-1 >= cached.from && b < cached.to
    ? cached.ch(b-1) : charAtOffset(doc,b-1);
  return tail === "\r\n" ? {...info, range:[a,b-1]} : info;
}

function safeLineAtOffset(doc, rawOff, cached) {
  const len = cached?.len ?? doc.length;
  const off = Math.max(0, Math.min(rawOff, len));
  try {
    return contentLine(doc, doc.lineAt({offset: off}), cached);
  } catch (err) {
    if (!isSurrogateError(err) || off <= 0) throw err;
    return contentLine(doc, doc.lineAt({offset: off - 1}), cached);
  }
}

function storeRegister(name, entry, isYank) {
  if (name === "_") return;
  registers['"'] = entry;
  if (name === "0" || (isYank && (!name || name === '"'))) registers["0"] = entry;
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
      const joined = prev.text + sep + entry.text;
      registers[k] = {text: line && !joined.endsWith("\n") ? joined + "\n" : joined, line};
    }
    // An uppercase yank selects the entire appended register for ""p.
    // A delete still exposes the most recently deleted text.
    if (isYank) registers['"'] = registers[k];
  }
}

function sessionRegister(name) {
  if (name === "_") return null;
  if (!name || name === '"') return registers['"'] ?? null;
  if (name === "0") return registers["0"] ?? null;
  if (/^[a-zA-Z]$/.test(name)) return registers[name.toLowerCase()] ?? null;
  return null;
}

const segmenter=new Intl.Segmenter(undefined,{granularity:"grapheme"});
function singleCharacter(c) {
  if (!c || c.length>64 || /[\ud800-\udfff]/u.test(c)) return false;
  return c.length===1 || segmenter.segment(c).containing(0).segment.length===c.length;
}
// A plain scalar or CRLF needs no ICU call. Consult Unicode segmentation
// only at possible joins, keeping UTF-16 offsets for the native editor.
function boundaries(text,from,to,bom) {
  const code=p=>p>=from && p<to ? text.charCodeAt(p-from) : 0;
  let segments;
  function cluster(p) {
    const c=code(p);
    if (p<=from || p>=to || (c<768 && code(p-1)!==0x200d)) return null;
    const at=p-from, cp=text.codePointAt(at);
    if (code(p-1)!==0x200d && !/[\p{M}\p{Regional_Indicator}\p{Emoji_Modifier}\u200c\u200d\u1100-\u11ff\u{e0020}-\u{e007f}]/u.test(String.fromCodePoint(cp))) return null;
    segments ??= segmenter.segment(text);
    return segments.containing(at+(cp>0xffff ? 1 : 0));
  }
  function snap(p) {
    if (bom && p<=1) return 1;
    if (paired(code(p-1),code(p))) p--;
    const span=cluster(p);
    return span ? span.index+from : p;
  }
  function width(p) {
    const n=paired(code(p),code(p+1)) ? 2 : 1;
    const span=cluster(p+n);
    return span && span.index+from<=p ? span.index+from+span.segment.length-p : n;
  }
  return {code,snap,width};
}

function view(doc, at, until = at) {
  const len = doc.length;
  const lo = Math.max(0, Math.min(at, until, len));
  const hi = Math.min(len, Math.max(at, until, 0));
  let {from, to, text} = safeReadRange(doc, Math.max(0, lo - REACH), Math.min(len, hi + REACH));
  // Unlike a split surrogate, a split CRLF is a legal host read. Extend
  // either edge so a bounded motion can never consume just half the break.
  if (from > 0 && text.startsWith("\n") && charAtOffset(doc,from-1) === "\r\n") {
    from--; text = "\r" + text;
  }
  if (to < len && text.endsWith("\r") && charAtOffset(doc,to) === "\n") {
    to++; text += "\n";
  }
  const bom=!from && text.startsWith("\uFEFF");
  if (bom) {from=1;text=text.slice(1);}
  const {code,snap,width}=boundaries(text,from,to,bom);
  const v = {
    from, to, text, len, bom, code, snap, width,
    nextChar: (p) => Math.min(to, p + v.width(p)),
    prevChar: (p) => {
      if (p <= from) return from;
      return v.snap(p - 1);
    },
    ch: (p) => {
      if (p < from || p >= to) return "";
      return text.slice(p - from, p - from + v.width(p));
    },
    get: (a, b) => text.slice(Math.max(a, from) - from, Math.min(b, to) - from),
    lineStart: (p) => {
      if (p <= from) return from;
      const idx = text.lastIndexOf("\n", Math.min(p, to) - from - 1);
      if (idx >= 0) return from + idx + 1;
      return !from || bom ? from : safeLineAtOffset(doc, p).range[0];
    },
    lineEnd: (p) => {
      const i = text.indexOf("\n", Math.max(0, Math.min(p, to) - from));
      if (i >= 0) return v.snap(from + i);
      return to === len ? len : safeLineAtOffset(doc, p).range[1];
    },
  };
  v.eol = (p, fallback = "\n") => {
    const end = v.lineEnd(p);
    if (end < len) return (end < to ? v.ch(end) : charAtOffset(doc,end)) === "\r\n" ? "\r\n" : "\n";
    const start = v.lineStart(p);
    if (!start || (bom && start===1)) return fallback;
    return start >= 2 && (start-2 >= from ? v.ch(start-2) : charAtOffset(doc,start-2)) === "\r\n" ? "\r\n" : "\n";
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
    while (q > s && q > from && /[ \t]/.test(v.ch(q))) q = v.prevChar(q);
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
    if (v.ch(p).endsWith("\n") && v.ch(v.nextChar(p)).endsWith("\n")) return v.nextChar(p);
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
    if (v.ch(p).endsWith("\n") && v.code(p - 1) === 10) return p;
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
  while (p > v.from && kind(v.ch(p), big) === 0) {
    if (v.ch(p).endsWith("\n") && v.code(p-1) === 10) return p;
    p = v.prevChar(p);
  }
  return Math.max(p, v.from);
}

function escapedAt(v, p) {
  let q = p;
  while (q > v.from && v.code(q-1) === 92) q--;
  return (p-q) % 2 !== 0;
}

// Index double-quoted strings and single-quoted character literals lazily
// within a bounded view. An internal bracket must not close an outer pair.
function quoteAt(v, p) {
  if (v.quotes === undefined) {
    v.quotes = null;
    if (/["']/.test(v.text)) {
      const literals = /\\[^\r\n]|"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])'/gu;
      for (const m of v.text.matchAll(literals)) {
        if (m[0][0] === "\\") continue;
        v.quotes ??= new Uint32Array(v.text.length);
        v.quotes.fill(m.index + 1, m.index, m.index + m[0].length);
      }
    }
  }
  return v.quotes?.[p-v.from] || 0;
}

function matchBracket(v, p) {
  let q = p;
  const end = Math.min(v.to, v.lineEnd(p));
  while (q < end && !"()[]{}".includes(v.ch(q))) q = v.nextChar(q);
  const c = v.ch(q);
  if (!c || !"()[]{}".includes(c)) return null;
  const open = PAIRS[c] ? c : OPEN[c], close = PAIRS[open], step = PAIRS[c] ? 1 : -1;
  const escaped = escapedAt(v,q), quote = quoteAt(v,q);
  for (let depth = 0; q >= v.from && q < v.to; q += step) {
    const ch = v.ch(q);
    if (ch !== open && ch !== close) continue;
    if (quoteAt(v,q) !== quote || escapedAt(v,q) !== escaped) continue;
    if (ch === open) depth += step;
    if (ch === close) depth -= step;
    if (depth === 0) return q;
  }
  return null;
}

function around(v, p, open, count = 1) {
  const close = PAIRS[open];
  const quote = quoteAt(v,p);
  // Find the requested ancestor in one backward pass, then scan its body
  // once, even for high counts and deeply nested pairs.
  let a = v.ch(p) === close ? p - 1 : p;
  let depth = 0, remaining = Math.max(1,count);
  for (; a >= v.from; a--) {
    const ch = v.ch(a);
    if ((ch !== close && ch !== open) || escapedAt(v,a)) continue;
    if (ch === close) depth++;
    else if (depth) depth--;
    else if (--remaining === 0) break;
  }
  if (a < v.from) {
    if (count > 1) return null;
    const end = Math.min(v.to,v.lineEnd(p));
    a = p;
    while (a < end && (v.ch(a) !== open || escapedAt(v,a) || quoteAt(v,a) !== quote)) a = v.nextChar(a);
    if (a >= end) return null;
  }
  depth = 0;
  const scope = quoteAt(v,a);
  for (let b = a + 1; b < v.to; b++) {
    const ch = v.ch(b);
    if ((ch !== close && ch !== open) || escapedAt(v,b) || quoteAt(v,b) !== scope) continue;
    if (ch === open) depth++;
    else if (!depth) return [a,b];
    else depth--;
  }
  return null;
}

function paragraph(v, p, dir) {
  const blank = (q) => v.lineStart(q) === v.lineEnd(q);
  const step = (q) => (dir > 0 ? v.nextChar(v.lineEnd(q)) : v.lineStart(q) - 1);
  let q = v.lineStart(p);
  while (blank(q)) {
    const n = step(q);
    if (n < v.from || n >= v.to) return dir > 0 ? (n >= v.len ? v.len : p) : (!v.from || v.bom ? v.from : p);
    q = v.lineStart(n);
  }
  for (;;) {
    const n = step(q);
    if (n < v.from || n >= v.to) return dir > 0 ? (n >= v.len ? v.len : p) : (!v.from || v.bom ? v.from : p);
    q = v.lineStart(n);
    if (blank(q)) return q;
  }
}

function isEscapedQuote(line, idx) {
  let slashes = 0;
  for (let k = idx - 1; k >= 0 && line[k] === "\\"; k--) slashes++;
  return (slashes & 1) === 1;
}

// Match tags by name and nesting, ignoring quoted ">" in attributes,
// comments and self-closing elements. Only inspect the bounded document view.
function tagObject(v, p, inner, count) {
  const tags = /<!--[\s\S]*?-->|<(\/?)([a-z][\w:.-]*)(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?>/gi;
  const stack = [];
  for (const m of v.text.matchAll(tags)) {
    if (!m[2]) continue;
    const name = m[2].toLowerCase(), start = v.from + m.index, end = start + m[0].length;
    if (m[0].endsWith("/>") || /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(name)) continue;
    if (!m[1]) stack.push({name,start,end});
    else {
      const open = stack.pop();
      if (!open || open.name !== name) { stack.length = 0; continue; }
      if (open.start <= p && p < end && --count === 0)
        return inner ? {a:open.end,b:start} : {a:open.start,b:end};
    }
  }
  return null;
}

// Sentence punctuation may be followed by closing quotes or brackets.
// Keep separator runs distinct: "is" on a space selects just that gap,
// while "as" prefers the trailing gap, falling back to the preceding one.
function sentenceObject(v, p, inner, count) {
  const parts = [];
  let start = v.from;
  function push(end, gap) {
    if (end > start) parts.push({a:start, b:end, gap});
    start = end;
  }
  const boundary = /[.!?][\])"']*(?=[ \t]|\r?\n|$)|\r?\n(?=\r?\n)/g;
  for (const m of v.text.matchAll(boundary)) {
    if (v.from + m.index < start) continue;
    let end = v.from + m.index + m[0].length;
    if (!m[0].endsWith("\n") && v.ch(end).endsWith("\n")) end = v.nextChar(end);
    push(end, false);
    while (end < v.to && /[ \t]/.test(v.ch(end))) end++;
    push(end, true);
  }
  push(v.to, false);
  const at = parts.findIndex(part => part.b > p);
  if (at < 0) return null;
  let {a, gap} = parts[at], last = at;
  if (inner) last = Math.min(parts.length-1, at+count-1);
  else {
    if (gap) last++;
    if (last >= parts.length) return null;
    while (--count > 0 && last+1 < parts.length) {
      if (parts[last+1].gap) last++;
      if (last+1 < parts.length) last++;
    }
    if (!gap && parts[last+1]?.gap) last++;
    else if (!gap && parts[at-1]?.gap && !parts[last+1]) a = parts[at-1].a;
  }
  const b = parts[last].b;
  if ((a === v.from && a > 0 && !v.bom) || (b === v.to && b < v.len)) return null;
  return {a,b};
}

function textObject(v, p, which, obj, count = 1) {
  const inner = which === "i";
  if (obj === "s") return sentenceObject(v,p,inner,count);
  if (obj === "t") return tagObject(v,p,inner,count);
  if (obj === "w" || obj === "W") {
    const big = obj === "W", k = kind(v.ch(p), big);
    let a = p, b = p;
    const ls = Math.max(v.from,v.lineStart(p));
    while (a > ls && kind(v.ch(v.prevChar(a)), big) === k) a = v.prevChar(a);
    const newline = q => v.ch(q).endsWith("\n");
    const space = q => !newline(q) && !kind(v.ch(q),big);
    const missing = () => v.to < v.len ? null : {failed:true, to:v.len};
    let trailing = false;
    for (let n=0; n<count; n++) {
      // Line breaks separate runs without counting as an extra word.
      // An empty line is itself an inner word of zero width.
      if (n && newline(b)) b = v.nextChar(b);
      if (b >= v.to) {
        if (!n && inner && v.len === v.to) return {a,b};
        return missing();
      }
      const leading = !inner && !kind(v.ch(b),big);
      if (leading) {
        if (newline(b)) b = v.nextChar(b);
        while (b < v.to && space(b)) b = v.nextChar(b);
        if (b >= v.to) return missing();
      }
      const type = kind(v.ch(b),big);
      while (b < v.to && !newline(b) && kind(v.ch(b),big) === type) b = v.nextChar(b);
      const end = b;
      if (!inner && !leading) while (b < v.to && space(b)) b = v.nextChar(b);
      trailing = b > end;
    }
    if (!inner && k && !trailing)
      while (a > ls && /[ \t]/.test(v.ch(v.prevChar(a)))) a = v.prevChar(a);
    if ((a === v.from && a > v.lineStart(p)) || (b === v.to && b < v.len)) return null;
    return {a, b};
  }
  if (obj === '"' || obj === "'" || obj === "`") {
    const s = Math.max(v.from,v.lineStart(p)), line = v.get(s, v.lineEnd(p)), col = p - s;
    const quotes = [];
    for (let i = 0; i < line.length; i++) {
      if (line[i] === obj && !isEscapedQuote(line, i)) quotes.push(i);
    }
    for (let i = 0; i + 1 < quotes.length; i += 2) {
      if (col > quotes[i+1]) continue;
      let a=s+quotes[i], b=s+quotes[i+1]+1;
      if (inner) return count>1 ? {a,b} : {a:a+1,b:b-1};
      const tail=b;
      while (b<s+line.length && /[ \t]/.test(v.ch(b))) b++;
      if (tail===b) while (a>s && /[ \t]/.test(v.ch(a-1))) a--;
      return {a,b};
    }
    return null;
  }
  const open = PAIRS[obj] ? obj : OPEN[obj];
  if (open) {
    const pair = around(v, p, open, count);
    if (!pair) return null;
    if (!inner) return {a:pair[0], b:pair[1]+1};
    let a = pair[0]+1, b = pair[1];
    const ownLine = v.ch(a).endsWith("\n");
    if (ownLine) a = v.nextChar(a);
    const closingLine = v.lineStart(b);
    if (closingLine >= a && /^[ \t]*$/.test(v.get(closingLine,b))) {
      if (ownLine) {
        if (closingLine === a || /^[ \t]*$/.test(v.get(a,v.prevChar(closingLine)))) return {a,b:a};
        return {a,b:closingLine,line:true};
      }
      b = v.prevChar(closingLine);
    }
    return {a,b};
  }
  if (obj === "p") {
    let a = v.lineStart(p), b = v.lineEnd(p);
    const blank = a === b;
    while (a > v.from && (v.lineStart(a - 1) === v.prevChar(a)) === blank) a = v.lineStart(a - 1);
    // ip counts alternating text and blank runs. ap includes a separator
    // after each paragraph, or the one before a final paragraph.
    const groups = inner ? count : count*2;
    for (let g=0; g<groups; g++) {
      if (g) {
        if (v.nextChar(b)>=v.to) {
          if (!inner && g===groups-1 && !blank)
            while (a>v.from && v.lineStart(a-1)===v.prevChar(a)) a=v.prevChar(a);
          else return null;
          break;
        }
        b=v.lineEnd(v.nextChar(b));
      }
      const empty = g%2 ? !blank : blank;
      while (v.nextChar(b) < v.to && (v.lineEnd(v.nextChar(b))===v.nextChar(b))===empty)
        b=v.lineEnd(v.nextChar(b));
    }
    if (b >= v.to && v.to < v.len) return null;
    return {a, b: v.nextChar(b), line: true};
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
    return singleCharacter(c) ? {m: k, arg: c, next: i + 2} : null;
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
  let turnCache = null, disposed = false, action=0;
  function writeRegister(name, entry, isYank) {
    storeRegister(name, entry, isYank);
    if (isClipboard(name)) turnCache.copy = entry.text;
  }
  function readRegister(name) {
    return isClipboard(name) ? turnCache.clip : sessionRegister(name);
  }
  async function copy(text) {
    try { if (await mardo.clipboard({mode:"write", text})) return; } catch {}
    if (!disposed) state.message = "Clipboard unavailable";
  }
  async function paste(cmd, p, visual) {
    if (refuseReadOnly()) return;
    const ticket=action, version = doc.version, [a,b] = doc.selection(), mode = state.mode;
    const before = {...editorInfo()};
    let text;
    try { text = await mardo.clipboard({mode:"read"}); } catch {}
    if (disposed || ticket!==action || state.disabled || state.mode !== mode) return;
    const current = editorInfo();
    if (!current || current.capped || current.focused === false || current.window !== before.window ||
        current.path !== before.path || current.root!==before.root || current.mode !== before.mode || version !== doc.version) return;
    const after = doc.selection();
    if (a !== after[0] || b !== after[1]) return;
    if (typeof text !== "string" || !text) { state.message = "Clipboard empty or unavailable"; return; }
    if (text.length > MAX_PUT_BYTES) { state.message = "Paste exceeds size limit"; return; }
    beginTurn();
    try {
      turnCache.clip = {text, line:text.endsWith("\n")};
      execute(cmd,p,visual);
    } finally { endTurn(); }
  }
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
  // A change can remove the last line break. Retain its convention for
  // subsequent puts, open-line commands and replacements in this editor.
  let lastEol;
  function cachedView(at, until = at) {
    const len = docLength();
    const lo = Math.max(0, Math.min(at, until, len));
    const hi = Math.min(len, Math.max(at, until, 0));
    const tv = turnCache?.view;
    if (tv && (lo >= tv.from + 512 || tv.from === 0 || tv.bom) && (hi <= tv.to - 512 || tv.to === len)) {
      return tv;
    }
    const v = view(doc, at, until);
    const newline = v.text.indexOf("\n");
    if (newline >= 0) lastEol = v.text[newline-1] === "\r" ? "\r\n" : "\n";
    else if (lastEol === undefined && v.len > v.text.length) lastEol = v.eol(bound(at));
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
  const initialMode = () => (!isViewMode() && settings?.startInInsertMode===true ? "insert" : "normal");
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
    expectedVersion: null,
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

  function lineAtOffset(offset) {
    return safeLineAtOffset(doc, offset, turnCache?.view);
  }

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
    return contentLine(doc, doc.lineAt({line: clamped}), turnCache?.view);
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
        return contentLine(doc, doc.lineAt({line: last.line - 1}), turnCache?.view).range[1];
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

  // A visual stop may cover both a visible scalar and concealed delimiters.
  // Keep the source interval for the scalar separate from the next caret stop.
  function displayStep(v, pos, backwards) {
    const next = doc.visualOffset({from:pos,to:backwards?"left":"right"})?.offset;
    if (!Number.isInteger(next) || (backwards ? next>=pos : next<=pos)) return null;
    const start = backwards ? next : pos, end = backwards ? pos : next;
    if (start < v.from || end > v.to || v.snap(start)!==start || v.snap(end)!==end) return null;
    const slice = v.get(start,end);
    if (/[\r\n]/.test(slice)) return null;
    const marker = OPENING_CONCEALED_RE.exec(slice)?.[0] ?? "";
    const a = start + (marker.length < slice.length ? marker.length : 0);
    const atom = a === start && /^(?:!\[|\[\^)/.test(slice);
    const b = atom ? end : Math.min(v.nextChar(a),end);
    return a < b ? {a,b,next} : null;
  }

  function displayChars(v,p,count,backwards) {
    const spans=[];
    for (let n=0; n<count; n++) {
      const step = displayStep(v,p,backwards);
      if (!step) break;
      spans.push(step);
      p=step.next;
    }
    return backwards ? spans.reverse() : spans;
  }

  // Apply a single edit so undo, the register and hidden Markdown agree.
  function operateDisplay(v,op,spans,reg,p,arg) {
    if (!spans.length || (op!=="y" && refuseReadOnly())) return p;
    const a=spans[0].a, b=spans.at(-1).b;
    let text="", replacement="", last=a;
    for (const span of spans) {
      replacement+=v.get(last,span.a);
      const value=v.get(span.a,span.b);
      text+=value;
      if (isCase(op)) replacement+=changeCase(op,value);
      if (op==="r") replacement+=arg;
      if (op==="~") replacement+=value===value.toUpperCase()?value.toLowerCase():value.toUpperCase();
      last=span.b;
    }
    if (op==="y") { writeRegister(reg,{text,line:false},true); return p; }
    if (!applyEdit({range:[a,b],text:replacement})) return p;
    if (isCase(op)) return a;
    if (op==="r") return prevCharAt(doc,a+replacement.length);
    if (op==="~") return a+replacement.length;
    writeRegister(reg,{text,line:false},false);
    return op==="c" ? enterInsert(a) : a;
  }

  function displayFind(v,p,f,count,repeat,op) {
    const back=f.m==="F" || f.m==="T", till=f.m==="t" || f.m==="T";
    const spans=[];
    let q=p;
    for (let n=0; n<REACH; n++) {
      const step=displayStep(v,q,back);
      if (!step) return null;
      const candidate=back || n>0;
      const adjacent=back ? n===0 : n===1;
      if (candidate && !(repeat && till && adjacent) &&
          v.get(step.a,step.b)===f.arg && --count===0) {
        if (!till) spans.push(step);
        const hit = back ? step.next : q;
        const to = till ? (back ? q : (spans.at(-1)?.stop ?? p)) : hit;
        return {to,spans:op ? (back ? spans.reverse() : spans) : undefined};
      }
      spans.push({...step,stop:q});
      q=step.next;
    }
    return null;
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

  // The host's paragraph matcher computes a line number by walking the
  // paragraph prefix for every hit. Collect offsets once in bounded reads.
  function scanLines(pattern) {
    const found=[], len=docLength();
    const re=pattern.fixed && new RegExp(pattern.fixed.source,pattern.fixed.flags+"gm");
    let pending="", start=0;
    function collect(line) {
      const bom=!start && line.startsWith("\uFEFF") ? 1 : 0;
      const body=line.slice(bom,line.endsWith("\r") ? -1 : undefined);
      if (body.length>262144) throw Error("Search line too long");
      // A pattern such as /./ can hit several scalars inside one visible
      // character. Store one cursor position so n cannot get stuck there.
      let edge;
      function add(at) {
        if (at && body.charCodeAt(at)>=768) {
          edge ??= boundaries(body,0,body.length,false);
          at=edge.snap(at);
        }
        const offset=start+bom+at;
        if (offset===found.at(-1)) return;
        if (found.length>=100000) throw Error("Too many matches");
        found.push(offset);
      }
      if (re) {
        for (let m; (m=re.exec(body));) {
          add(m.index);
          if (!m[0]) re.lastIndex+=body.codePointAt(m.index)>0xffff ? 2 : 1;
        }
      } else {
        for (const hit of pattern.matches(body)) add(hit.index);
      }
      start+=line.length+1;
    }
    for(let offset=0;offset<len;) {
      const block=safeReadRange(doc,offset,offset+32768);
      if (block.to<=offset) throw Error("Cannot read search range");
      offset=block.to;
      const lines=(pending+block.text).split("\n");
      pending=lines.pop();
      if (pending.length>262144) throw Error("Search line too long");
      for(const line of lines) collect(line);
    }
    if (pending || !len) collect(pending);
    return found;
  }

  function search(from, back, count = 1) {
    const s = state.search;
    if (!s) return null;
    let found=s.version===docVersion() ? s.hits : null;
    if (!found) {
      let pattern;
      try {
        pattern=s.word ? {fixed:new RegExp(s.pattern,"u")} :
          compilePattern(s.pattern,!/\p{Lu}/u.test(s.pattern.replace(/\\./g,"")));
      } catch {
        state.message = `Bad pattern: ${s.pattern}`;
        return null;
      }
      try {
        found=scanLines(pattern);
      } catch (error) {
        state.message=error.message || "Search limit exceeded";
        return null;
      }
      s.hits=found;
      s.version=docVersion();
    }
    if (!found.length) {
      state.message = `Pattern not found: ${s.display ?? s.pattern}`;
      return null;
    }
    const forward = s.back ? back : !back;
    let lo=0,hi=found.length;
    while(lo<hi) {
      const mid=(lo+hi)>>>1;
      if (found[mid]<from || (forward && found[mid]===from)) lo=mid+1;
      else hi=mid;
    }
    let index=forward ? lo : lo-1;
    index += (forward ? 1 : -1) * (count - 1);
    if (index >= found.length) state.message = "search hit BOTTOM, continuing at TOP";
    if (index < 0) state.message = "search hit TOP, continuing at BOTTOM";
    // Operators consume the result before caret placement can snap it.
    const hit = found[(index % found.length + found.length) % found.length];
    return cachedView(hit).snap(hit);
  }

  function searchWordUnderCursor(v, p, back, count) {
    let q = visibleContentStart(v, p);
    const end = Math.min(v.to, v.lineEnd(p));
    while (q < end && !isWordChar(v.ch(q))) q = v.nextChar(q);
    if (q >= end) return null;
    let a = q, b = q;
    const start=Math.max(v.from,v.lineStart(p));
    while (a > start && isWordChar(v.ch(v.prevChar(a)))) a = v.prevChar(a);
    while (b < end && isWordChar(v.ch(b))) b = v.nextChar(b);
    const word = v.get(a, b);
    if (!word || word.length>REACH) return null;
    const letter = "[\\p{L}\\p{N}\\p{M}_]";
    const pattern = "(?<!" + letter + ")" + escapeRegex(word) + "(?!" + letter + ")";
    state.search = {pattern, display: word, back, word: true};
    return search(back ? a : prevCharAt(doc, b), false, count);
  }

  function indentLines(startLine, endLine, outdent, levels = 1) {
    const firstInfo = lineInfoByZeroIndex(startLine);
    const lastInfo = lineInfoByZeroIndex(endLine);
    const first = firstInfo.range[0];
    const last = lastInfo.range[1];
    const text = doc.readText({range: [first, last]});
    const pad = "  ".repeat(levels);
    if (!outdent && pad.length * (endLine-startLine+1) > MAX_PUT_BYTES) {
      state.message = "Repeat exceeds size limit";
      return first;
    }
    const replaced = text.replace(/^[^\r\n]+/gm, line => {
      if (!outdent) return pad + line;
      let i = 0;
      for (let n=0; n<levels && /[ \t]/.test(line[i]); n++) {
        i += line.startsWith("  ", i) ? 2 : 1;
      }
      return line.slice(i);
    });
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
      let next = cachedView(res.offset).snap(res.offset);
      // Never step onto the phantom empty line past a trailing newline at EOF in Normal mode.
      if (down && !op && next > lastContentEnd) {
        stepped = count;
        break;
      }
      // On soft-wrapped rows, a far-right vertical goal (such as `$`) lands on
      // `targetRow.upperBound === followingRow.lowerBound`. Because Mardo's
      // `caretLine` assigns a shared wrap boundary to the following row, step
      // one visible glyph left onto the true last character of the target row.
      if (!op && state.mode === "normal") {
        const landedLine = lineAtOffset(next);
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
      const curLine = lineAtOffset(cur);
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
      const line = lineAtOffset(to);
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
    const repeat = (fn) => {
      let q = p;
      for (let n = 0; n < count; n++) {
        const next = fn(q);
        if (next === q || next === v.len) return next;
        q = next;
      }
      return q;
    };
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
        return {to:retreatByScalars(v,q,count,s)};
      }
      case "space": {
        if (!op) {
          if (!hasVisualOffset || isSourceMode()) {
            let q=p, local=v;
            for (let n=0;n<count;n++) {
              if (q>=local.to-32 && local.to<local.len) local=view(doc,q);
              let step=local.nextChar(q);
              if (local.ch(step).endsWith("\n") && !local.ch(q).endsWith("\n")) step=local.nextChar(step);
              if (step>=local.len) break;
              q=step;
            }
            return {to:q};
          }
          const last = lastContentLineIndex();
          let q = p;
          for (let n=0; n<count; n++) {
            const line = lineAtOffset(q);
            const next = hasVisualOffset && !isSourceMode() ? doc.visualOffset({from:q,to:"right"})?.offset : null;
            const step = next > q ? next : fastNextChar(q);
            if (step >= line.range[1]) {
              if (line.line >= last) break;
              q = lineInfoByZeroIndex(line.line+1).range[0];
            } else q=step;
          }
          return {to:q};
        }
      }
      // Operator-space has the same exclusive endpoint as l.
      case "l": case "right": {
        if (!op && hasVisualOffset && !isSourceMode()) {
          let q = bound(p);
          const lineEnd = v.lineEnd(p);
          const normal = state.mode === "normal";
          const lastEnd = lineInfoByZeroIndex(lastContentLineIndex()).range[1];
          for (let n = 0; n < count; n++) {
            const step = doc.visualOffset({from: q, to: "right"});
            if (!step || step.offset <= q) break;
            if (normal && step.offset > lastEnd) break;
            if (step.offset > lineEnd || (normal && step.offset === lineEnd)) break;
            q = step.offset;
          }
          return {to: q};
        }
        let q = p;
        const limit = op || state.mode === "visual" ? v.lineEnd(p) : v.lastChar(p);
        return {to:advanceByScalars(v,q,count,limit)};
      }
      case "gj": case "gdown": case "gk": case "gup": {
        const down = m === "gj" || m === "gdown";
        const vis = visualVertical(v, p, down, count, op);
        if (vis) return vis;
        const cur = lineAtOffset(p);
        const target = lineInfoByZeroIndex(cur.line + (down ? count : -count));
        if (op && target.line === cur.line) return null;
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
        const cur = lineAtOffset(p);
        const target = lineInfoByZeroIndex(cur.line + (down ? count : -count));
        if (op && target.line === cur.line) return null;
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
        let target = lineAtOffset(p);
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
          const cur = lineAtOffset(anchor);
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
        const cur = lineAtOffset(p);
        const target = count > 1 ? lineInfoByZeroIndex(cur.line + count - 1) : cur;
        const w = view(doc, target.range[0], target.range[1]);
        if (state.mode === "visual") return {to:target.range[1], setWantCol:Infinity};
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
          const k0 = kind(v.ch(start), big), end = Math.min(v.to,v.lineEnd(start));
          while (v.nextChar(q) < end && kind(v.ch(v.nextChar(q)), big) === k0) q = v.nextChar(q);
          for (let n = 1; n < count; n++) {
            const next=wordEnd(v,q,big);
            if (next===q) break;
            q=next;
          }
          return {from: start, to: q, inclusive: true};
        }
        let q = start;
        for (let n = 0; n < count; n++) {
          const prevLineEnd = op && n===count-1 ? v.lineEnd(q) : 0;
          const next = wordForward(v, q, big);
          if (next === q) break;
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
        for (let n = 0; n < count; n++) {
          const next = wordEnd(v,q,m==="E");
          if (next===q) break;
          q=next;
        }
        return {from: op ? start : undefined, to: q, inclusive: true};
      }
      case "b": case "B": return {to: repeat((q) => wordBack(v, q, m === "B"))};
      case "ge": case "gE":
        if (op && p === (v.bom ? 1 : 0)) return null;
        return {to: repeat((q) => wordEndBack(v, q, m === "gE")), inclusive: true};
      case "gg": case "G": {
        let to = 0;
        if (counted) to = lineOffset(count);
        else if (m === "G") to = lineInfoByZeroIndex(lastContentLineIndex()).range[0];
        return {to: view(doc, to).firstNonBlank(to), line: true, far: true};
      }
      case "H": case "M": case "L": {
        const vis = doc.visible();
        const top = lineAtOffset(vis[0]).line;
        const bot = Math.min(lastContentLineIndex(), lineAtOffset(vis[1]).line);
        let line = top;
        if (m === "H") line = Math.min(bot, top + count - 1);
        else if (m === "M") line = Math.floor((top + bot) / 2);
        else line = Math.max(top, bot - (count - 1));
        const off = lineInfoByZeroIndex(line).range[0];
        return {to: view(doc, off).firstNonBlank(off), line: true, far: true};
      }
      case "ctrl-d": case "ctrl-u": case "ctrl-f": case "ctrl-b": {
        const vis = doc.visible();
        const top = lineAtOffset(vis[0]).line;
        const bot = Math.min(lastContentLineIndex(), lineAtOffset(vis[1]).line);
        const page = Math.max(1, bot - top + 1);
        const step = (m === "ctrl-d" || m === "ctrl-u") ? Math.max(1, Math.floor(page / 2)) : Math.max(1, page - 2);
        const down = m === "ctrl-d" || m === "ctrl-f";
        const cur = lineAtOffset(p).line;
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
        // Plain lines can use the bounded local scan without a host round trip
        // for every character.
        // A bare till-repeat skips the previous adjacent hit. A counted
        // repeat includes it when counting toward a more distant target.
        const skipAdjacent = count === 1 && (m === ";" || m === ",");
        if (hasVisualOffset && !isSourceMode() && /[*_~=\x60[!\]|]/.test(v.get(v.lineStart(p),v.lineEnd(p)))) {
          return displayFind(v,p,f,count,skipAdjacent,op);
        }
        const fwd = f.m === "f" || f.m === "t";
        const s = v.lineStart(p), e = v.lineEnd(p);
        let q = fwd ? visibleContentStart(v, p) : p;
        for (let n = 0; n < count; n++) {
          let r = fwd ? v.nextChar(q) : v.prevChar(q);
          if (r === q) return null;
          if (skipAdjacent && (f.m === "t" || f.m === "T") && r >= s && r < e && v.ch(r) === f.arg && n === 0) {
            const adjacent = r;
            r = fwd ? v.nextChar(r) : v.prevChar(r);
            if (adjacent === r) return null;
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
        return {from:op ? visibleContentStart(v,p) : undefined, to:q, inclusive:fwd};
      }
      case "%": {
        if (counted) {
          if (count > 100) return null;
          const to = lineOffset(Math.ceil((lastContentLineIndex()+1)*count/100));
          return {to:view(doc,to).firstNonBlank(to), line:true, far:true};
        }
        const q = matchBracket(v, p);
        return q === null ? null : {to: q, inclusive: true};
      }
      case "}": {
        const target = repeat(q => paragraph(v,q,1));
        if (op && target > p) {
          const atEnd = target === v.len;
          const end = atEnd ? lineInfoByZeroIndex(lastContentLineIndex()).range[1] : v.prevChar(target);
          if (p <= v.firstNonBlank(p)) return {to:end,line:true};
          return {to:Math.max(p,end)};
        }
        return {to:target===v.len ? v.lastChar(Math.max(0,v.len-1)) : target};
      }
      case "{": return {to: repeat((q) => paragraph(v, q, -1))};
      case "n": case "N": { const q = search(p, m === "N", count); return q === null ? null : {to: q, far: true}; }
      case "*": case "#": { const q = searchWordUnderCursor(v, p, m === "#", count); return q === null ? null : {to: q, far: true}; }
    }
    return null;
  }

  function parse(keys, visual) {
    if (keys.length > MAX_KEYS) return null;
    let i = 0, reg = null, count = "";
    const readReg = () => {
      if (keys[i] !== '"') return "none";
      if (keys[i + 1] === undefined) return "more";
      if (!/^["0_a-zA-Z+*]$/.test(keys[i + 1])) return "bad";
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

    // Absolute destinations need no per-line loop. Keep repeat counts
    // bounded without silently changing a 50,000G jump to line 10,000.
    const absolute=pos=>keys[pos]==="G" || (keys[pos]==="g" && keys[pos+1]==="g");
    const n = count ? (absolute(i) ? Number(count) : clampCount(Number(count))) : 1;
    const k = keys[i];
    if (k === undefined) return "more";
    const cmd = {count: n, counted: Boolean(count), reg};

    const casing = k === "g" && (keys[i+1] === "u" || keys[i+1] === "U");
    if (visual) {
      if (casing) return {...cmd, visualOp:keys[i+1]};
      if (k === ":" || k === "/" || k === "?") return {...cmd, simple:k};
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

    if (casing || (OPERATORS.includes(k) && k.length === 1)) {
      const op = casing ? "g" + keys[i+1] : k;
      let j = i + op.length, count2 = "";
      while (/^[1-9]$/.test(keys[j]) || (count2 && keys[j] === "0")) count2 += keys[j++];
      const total = absolute(j) ? Number(count || 1)*Number(count2 || 1) :
        clampCount(n * (count2 ? clampCount(Number(count2)) : 1));
      if (keys[j] === undefined) return "more";
      if (keys[j] === op.at(-1) || (casing && keys[j] === "g" && keys[j+1] === op[1]))
        return {...cmd, op, count: total, counted: Boolean(count || count2), lines: true};
      if (keys[j] === "i" || keys[j] === "a") {
        return keys[j + 1] === undefined ? "more" : {...cmd, op, count: total, object: [keys[j], keys[j + 1]]};
      }
      const motion = readMotion(keys, j);
      return motion === "more" ? "more" : motion && {...cmd, op, count: total, counted: Boolean(count || count2), motion};
    }

    if (k === "r") {
      if (keys[i + 1] === undefined) return "more";
      const c = char(keys[i + 1]);
      return singleCharacter(c) ? {...cmd, simple: "r", arg: c} : null;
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
      eol: meta.eol ?? "\n",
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
    if (isCase(op)) {
      const text = changeCase(op,lineText);
      if (text !== lineText) applyEdit({range:[sa,sb], text});
      return view(doc,sa).firstNonBlank(sa);
    }
    const text = lineText.replace(/\r\n/g,"\n") + "\n";
    if (op === "c") {
      const indent = /^[ \t]*/.exec(lineText)[0];
      if (lineText.length > 0) writeRegister(reg, {text, line: true}, false);
      if (!applyEdit({range: [sa, sb], text: indent})) return sa;
      return enterInsert(sa + indent.length);
    }
    writeRegister(reg, {text, line: true}, op === "y");
    if (op === "y") return view(doc, sa).firstNonBlank(sa);
    if (sb < doc.length) sb = nextCharAt(doc,sb);
    else if (startInfo.line > 0) sa = prevCharAt(doc,sa);
    if (!applyEdit({range: [sa, sb], text: ""})) return startInfo.range[0];
    const nextA = bound(sa);
    const lastLine = lineInfoByZeroIndex(lastContentLineIndex());
    const clamped = Math.min(nextA, lastLine.range[1]);
    return view(doc, clamped).firstNonBlank(clamped);
  }

  function operateRange(op, a, b, reg) {
    if (op === ">" || op === "<") {
      if (refuseReadOnly()) return bound(a);
      const startLine = lineAtOffset(a).line;
      const endOff = b > a ? prevCharAt(doc, bound(b)) : bound(a);
      const endLine = lineAtOffset(endOff).line;
      return indentLines(startLine, endLine, op === "<");
    }
    if (op !== "y" && refuseReadOnly()) return bound(a);

    const [sa, sb] = safeRange(a, b);
    const slice = doc.readText({range: [sa, sb]});
    if (isCase(op)) {
      const text = changeCase(op,slice);
      if (text !== slice) applyEdit({range:[sa,sb], text});
      return sa;
    }
    if (sa < sb) writeRegister(reg, {text: slice, line: false}, op === "y");
    if (op === "y") return sa;
    if (sa < sb && !applyEdit({range: [sa, sb], text: ""})) return sa;
    if (op === "c") return enterInsert(sa);
    return sa;
  }

  function operateWords(v, op, a, b, reg, exclusive = false) {
    // An exclusive motion to column zero stops on the preceding line.
    // When it starts in indentation, Vim treats that range as linewise.
    if (exclusive && b > a && v.code(b-1) === 10) {
      b = v.prevChar(b);
      if (a <= v.firstNonBlank(a)) {
        const to = operateLines(op, lineAtOffset(a).line, lineAtOffset(b).line, reg);
        return op === "y" ? a : to;
      }
    }
    // A delete that spans lines and leaves only horizontal whitespace on
    // the two ends removes whole lines, including their line terminators.
    if (op === "d" && b > v.lineEnd(a) && a <= v.firstNonBlank(a)) {
      const end = v.lineEnd(b);
      if (end <= v.to && /^[ \t]*$/.test(v.get(b,end)))
        return operateLines(op, lineAtOffset(a).line, lineAtOffset(b).line, reg);
    }
    return operateRange(op,a,b,reg);
  }

  function put(v, p, count, before, reg) {
    if (refuseReadOnly()) return p;
    const entry = readRegister(reg);
    if (!entry) return p;
    const eol = v.eol(p, lastEol);
    const normalized = entry.text.replace(/\r?\n/g,eol);
    if (normalized.length * count > MAX_PUT_BYTES) {
      state.message = "Repeat exceeds size limit";
      return p;
    }
    const text = normalized.repeat(count);
    if (entry.line) {
      if (before) {
        const at = bound(v.lineStart(p));
        if (!applyEdit({range: [at, at], text})) return p;
        return view(doc, at).firstNonBlank(at);
      }
      const at = bound(v.lineEnd(p));
      if (!applyEdit({range: [at, at], text: eol + text.replace(/\r?\n$/, "")})) return p;
      return view(doc, at + eol.length).firstNonBlank(at + eol.length);
    }
    const eff = visibleContentStart(v, p);
    const at = bound(before || v.lineStart(eff) === v.lineEnd(eff) ? eff : v.nextChar(eff));
    if (!applyEdit({range: [at, at], text})) return p;
    if (text.includes("\n")) return at;
    const endPos = bound(at + text.length);
    return endPos > at ? prevCharAt(doc, endPos) : at;
  }

  function advanceByScalars(v, start, count, limit) {
    let q = start;
    for (let n = 0; n < count && q < limit; n++) {
      if (q>=v.to-16 && v.to<v.len) v=view(doc,q);
      q=v.nextChar(q);
    }
    return Math.min(q, limit);
  }

  function retreatByScalars(v, start, count, limit) {
    let q = start;
    for (let n = 0; n < count && q > limit; n++) {
      if (q<=v.from+16 && v.from && !v.bom) v=view(doc,q);
      q=v.prevChar(q);
    }
    return Math.max(q, limit);
  }

  function run(cmd, p) {
    const v = cachedView(p);
    if (state.mode === "normal") {
      p = v.snap(p);
      if (isSourceMode() && (p === v.len || v.ch(p).endsWith("\n"))) p = v.lastChar(p);
    }
    const {count, reg} = cmd;

    if (cmd.op) {
      if (cmd.lines) {
        const cur = lineAtOffset(p);
        const to = operateLines(cmd.op, cur.line, cur.line + count - 1, reg);
        return {to: cmd.op === "y" ? p : to};
      }
      if (cmd.object) {
        const objPos = (cmd.object[1] === "w" || cmd.object[1] === "W") ? visibleContentStart(v, p) : p;
        const o = textObject(v, objPos, cmd.object[0], cmd.object[1], count);
        if (!o) return {to: p};
        if (o.failed) return {to:o.to};
        if (cmd.object[1] === "w" || cmd.object[1] === "W")
          return {to:operateWords(v,cmd.op,o.a,o.b,reg)};
        if (o.line) {
          const startLine = lineAtOffset(o.a).line;
          const endOff = o.b > o.a ? prevCharAt(doc, bound(o.b)) : bound(o.a);
          const endLine = lineAtOffset(endOff).line;
          return {to: operateLines(cmd.op, startLine, endLine, reg)};
        }
        return {to: operateRange(cmd.op, o.a, o.b, reg)};
      }
      const to = move(v, p, cmd.motion, count, cmd.op, cmd.counted);
      if (!to) return {to: p};
      if (to.spans) return {to:operateDisplay(v,cmd.op,to.spans,reg,p)};
      const origin = to.from ?? p;
      const a = Math.min(origin, to.to), b = Math.max(origin, to.to);
      if (to.line) {
        const result = operateLines(cmd.op, lineAtOffset(a).line, lineAtOffset(b).line, reg);
        return {to:cmd.op === "y" ? a : result};
      }
      const end = to.inclusive ? cachedView(b).nextChar(b) : b;
      if (WORD_MOTIONS.has(cmd.motion.m)) {
        // A clipped word is not a complete motion. Never change a prefix
        // just because the bounded scan ran out of context.
        if ((a === v.from && a > 0 && !v.bom) || (end >= v.to && v.to < v.len)) return {to:p};
        return {to:operateWords(v,cmd.op,a,end,reg,!to.inclusive)};
      }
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
    if (hasVisualOffset && !isSourceMode() && ["x","X","r","s","~"].includes(cmd.simple) &&
        cmd.arg !== "\n" && /[*_~=\x60[!\]|]/.test(v.get(lineStart,lineEnd))) {
      const spans=displayChars(v,p,count,cmd.simple==="X");
      if (cmd.simple==="r" && spans.length<count) return {to:p};
      if (!spans.length && cmd.simple==="s" && lineStart===lineEnd)
        return {to:operateRange("c",p,p,reg)};
      const op=({x:"d",X:"d",s:"c"})[cmd.simple] ?? cmd.simple;
      return {to:operateDisplay(v,op,spans,reg,p,cmd.arg)};
    }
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
        const eol = v.eol(p, lastEol);
        if (!applyEdit({range: [lineEnd, lineEnd], text: eol + indent})) return {to: p};
        return {to: enterInsert(lineEnd + eol.length + indent.length, {count, indent, eol, isOpenLine: true})};
      }
      case "O": {
        if (refuseReadOnly()) return {to: p};
        const indent = /^[ \t]*/.exec(v.get(lineStart, lineEnd))[0];
        const eol = v.eol(p, lastEol);
        if (!applyEdit({range: [lineStart, lineStart], text: indent + eol})) return {to: p};
        return {to: enterInsert(lineStart + indent.length, {count, indent, eol, isOpenLine: true})};
      }
      case "x": {
        if (lineEnd <= p) return {to: p};
        const eff = visibleContentStart(v, p);
        let b = advanceByScalars(v, eff, count, lineEnd);
        return {to: operateRange("d", eff, b, reg)};
      }
      case "X": {
        if (p <= lineStart) return {to: p};
        const a = retreatByScalars(v, p, count, lineStart);
        return {to: operateRange("d", a, p, reg)};
      }
      case "D": {
        if (refuseReadOnly()) return {to:p};
        const cur = lineAtOffset(p);
        const end = count > 1 ? lineInfoByZeroIndex(cur.line + count - 1).range[1] : lineEnd;
        const eff = visibleContentStart(v, p);
        if (end <= eff) return {to: p};
        const res = operateRange("d", eff, end, reg);
        return {to: Math.max(lineStart, prevCharAt(doc, res))};
      }
      case "C": {
        const cur = lineAtOffset(p);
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
        const cur = lineAtOffset(p);
        return {to: operateLines("c", cur.line, cur.line + count - 1, reg)};
      }
      case "Y": {
        const cur = lineAtOffset(p);
        const end = lineInfoByZeroIndex(cur.line + count - 1);
        const text = doc.readText({range: [cur.range[0], end.range[1]]}).replace(/\r\n/g,"\n") + "\n";
        writeRegister(reg, {text, line: true}, true);
        return {to: p};
      }
      case "p": case "P": return {to: put(v, p, count, cmd.simple === "P", reg)};
      case "r": {
        if (refuseReadOnly()) return {to: p};
        const eff = visibleContentStart(v, p);
        let end = eff, got = 0, local=v;
        while (got < count && end < lineEnd) {
          if (end>=local.to-16 && local.to<local.len) local=view(doc,end);
          end=local.nextChar(end);got++;
        }
        if (got < count) return {to: p};
        const text = cmd.arg === "\n" ? v.eol(p, lastEol) : cmd.arg.repeat(count);
        if (!applyEdit({range: safeRange(eff, end), text})) return {to: p};
        if (cmd.arg === "\n") return {to: view(doc, eff + text.length).firstNonBlank(eff + text.length)};
        const endAfter = bound(eff + text.length);
        return {to: prevCharAt(doc, endAfter)};
      }
      case "~": {
        if (refuseReadOnly()) return {to: p};
        const eff = visibleContentStart(v, p);
        const b = advanceByScalars(v, eff, count, lineEnd);
        if (b <= eff) return {to: p};
        const s = b<=v.to ? v.get(eff, b) : doc.readText({range:[eff,b]});
        const toggled = [...s].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
        if (!applyEdit({range: safeRange(eff, b), text: toggled})) return {to: p};
        const w = view(doc, eff);
        return {to: Math.min(bound(eff + toggled.length), w.lastChar(eff))};
      }
      case "J": {
        if (refuseReadOnly()) return {to: p};
        const line = lineAtOffset(p).line;
        const end = lineInfoByZeroIndex(line + Math.max(1,count-1)).range[1];
        if (end <= lineEnd) return {to:p};
        // A counted join is one undoable edit, even beyond the host's
        // per-turn edit-record limit.
        const rest = doc.readText({range:[nextCharAt(doc,lineEnd),end]}).split(/\r?\n/);
        let prev = lineEnd>lineStart ? fastCharAt(fastPrevChar(lineEnd)) : "";
        let replacement = "", cursor = lineEnd;
        for (const row of rest) {
          const next = row.replace(/^[ \t]+/,"");
          cursor = lineEnd + replacement.length;
          if (!next) continue;
          if (prev && !/[ \t]/.test(prev) && next[0] !== ")") replacement += " ";
          replacement += next;
          prev = next.at(-1);
        }
        return {to:applyEdit({range:[lineEnd,end],text:replacement}) ? cursor : p};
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
      case "/": case "?": state.prompt = cmd.simple; state.searchCount = count; state.line = ""; return {to: null};
      case ":": state.prompt = ":"; state.line = ""; return {to: null};
    }
    return {to: p};
  }

  function recordVisualMark(anchor, head, mode) {
    const lo = bound(Math.min(anchor, head)), hi = bound(Math.max(anchor, head));
    state.lastVisual = {mode, mark: doc.mark({range: [lo, hi]}), reversed: head < anchor};
  }

  function visual(cmd, p) {
    if (cmd.simple === ":") {
      const a = lineAtOffset(state.anchor).line+1, b = lineAtOffset(p).line+1;
      recordVisualMark(state.anchor,p,state.mode);
      state.mode = "normal";
      state.head = state.anchor = null;
      state.prompt = ":";
      state.line = Math.min(a,b) + "," + Math.max(a,b);
      return {to:p};
    }
    if (cmd.simple === "/" || cmd.simple === "?") return run(cmd,p);
    const v = cachedView(p);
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
      if (!o || o.failed || o.a >= o.b) return {to: p};
      state.mode = o.line ? "visual-line" : "visual";
      state.anchor = o.a;
      return {to: Math.max(o.a, prevCharAt(doc, o.b))};
    }

    const [lo, hi] = [bound(Math.min(state.anchor, p)), bound(Math.max(state.anchor, p))];
    const loLine = lineAtOffset(lo);
    const hiLine = lineAtOffset(hi);
    const a = lines ? loLine.range[0] : lo;
    const b = lines ? hiLine.range[1] : cachedView(hi).nextChar(hi);
    const lineSpan = hiLine.line - loLine.line + 1;
    let charSpan=1;
    const repeatable=lines || b-a<=MAX_PUT_BYTES;
    if (repeatable && !lines && !state.repeating && !["o","y","v","V"].includes(cmd.visualOp)) {
      // Vim remembers a width on one line and the final column across
      // multiple lines. Earlier lines can have radically different lengths.
      const text=doc.readText({range:safeRange(lineSpan>1 ? hiLine.range[0] : a,b)});
      const {width}=boundaries(text,0,text.length,false);
      charSpan=0;
      for(let at=0;at<text.length;at+=width(at)) charSpan++;
    }

    if (cmd.visualOp !== "o") recordVisualMark(state.anchor, p, state.mode);
    const previous=docVersion();
    const done = (to, recordChange = false, pasteText) => {
      if (recordChange && repeatable && !state.repeating && !state.message &&
          (state.mode==="insert" || docVersion()!==previous)) {
        state.last = {
          kind: "visual",
          visualOp: cmd.visualOp,
          levels: cmd.visualOp === ">" || cmd.visualOp === "<" ? cmd.count : 1,
          linewise: lines,
          lineSpan,
          charSpan,
          endOfLine:hi===hiLine.range[1],
          pasteText,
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
        const entry = cmd.pasteText !== undefined ? {text:cmd.pasteText} : readRegister(cmd.reg);
        if (!entry) return done(p);
        const normalized = entry.text.replace(/\r?\n/g,v.eol(p, lastEol));
        if (normalized.length * cmd.count > MAX_PUT_BYTES) {
          state.message = "Repeat exceeds size limit";
          return done(p);
        }
        const replaced = doc.readText({range: safeRange(a, b)});
        let pasteText = normalized.repeat(cmd.count);
        if (lines) pasteText = pasteText.replace(/\r?\n$/, "");
        if (!applyEdit({range: safeRange(a, b), text: pasteText})) return done(p);
        if (cmd.visualOp === "p") {
          writeRegister(null, {text: lines ? replaced + "\n" : replaced, line: lines}, false);
        }
        return done(lines ? view(doc, a).firstNonBlank(a) : a,true,pasteText);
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
        const res = indentLines(loLine.line, hiLine.line, cmd.visualOp === "<", cmd.count);
        return done(res, true);
      }
    }
    return {to: p};
  }

  function replayDot(dotCmd, p) {
    const last = state.last;
    if (!last) return {to: p};
    if (refuseReadOnly()) return {to: p};
    if (last.insertText?.length>MAX_PUT_BYTES) {
      state.message="Repeat exceeds size limit";
      return {to:p};
    }

    state.repeating = true;
    try {
      const overrideReg = dotCmd.reg ?? last.reg ?? null;
      if (last.kind === "visual") {
        // A count on dot does not resize the saved Visual selection.
        const cur=lineAtOffset(p);
        const end=last.lineSpan===1 ? cur : lineInfoByZeroIndex(cur.line+last.lineSpan-1);
        const a=last.linewise ? cur.range[0] : p;
        const start=last.lineSpan===1 ? p : Math.max(p,end.range[0]);
        const head=last.linewise || last.endOfLine ? end.range[1] :
          advanceByScalars(cachedView(start),start,last.charSpan-1,end.range[1]);
        state.mode = last.linewise ? "visual-line" : "visual";
        state.anchor = a;
        const res = visual({visualOp: last.visualOp, count: last.levels, reg: overrideReg, pasteText:dotCmd.reg ? undefined : last.pasteText}, head);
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
      if (["i","a","I","A","o","O"].includes(replayCmd.simple)) {
        const copies=dotCmd.counted ? dotCmd.count : (last.insertCount ?? 1);
        let size=(last.insertText?.length || 0)*copies;
        if (replayCmd.simple==="o" || replayCmd.simple==="O") {
          const v=cachedView(p);
          const indent=/^[ \t]*/.exec(v.get(v.lineStart(p),v.lineEnd(p)))[0];
          size+=(v.eol(p,lastEol).length+indent.length)*copies;
        }
        if (size>MAX_PUT_BYTES) {state.message="Repeat exceeds size limit";return {to:p};}
      }
      if (dotCmd.counted) {
        replayCmd.count = dotCmd.count;
        replayCmd.counted = true;
      }
      const previous=docVersion();
      const res = run(replayCmd, p);
      // Failed overrides leave the previous successful repeat intact.
      if (dotCmd.counted && !state.message && (state.mode==="insert" || previous!==docVersion())) {
        last.cmd=replayCmd;
        last.insertCount=dotCmd.count;
      }
      if (state.mode === "insert") {
        const text = last.insertText ?? "";
        const repeatsInsertText = ["i", "a", "I", "A", "o", "O"].includes(last.cmd.simple);
        const insertCount = repeatsInsertText ? (dotCmd.counted ? dotCmd.count : (last.insertCount ?? 1)) : 1;
        const indent = state.insert?.indent ?? "";
        const eol = state.insert?.eol ?? "\n";
        const isOpenLine = Boolean(state.insert?.isOpenLine);
        let q = bound(res.to ?? p);
        const size = text.length*insertCount + (isOpenLine ? (indent.length+eol.length)*(insertCount-1) : 0);
        const totalChunk = size > MAX_PUT_BYTES ? "" : isOpenLine
          ? text + (eol + indent + text).repeat(Math.max(0, insertCount - 1))
          : text.repeat(insertCount);
        if (size > MAX_PUT_BYTES) {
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
    if (isCancel(key) || (key === "backspace" && state.line==="")) { state.prompt = null; return null; }
    if (key === "ctrl-u") { state.line = ""; return null; }
    // Swallow the rest of an oversized paste. Its suffix must never run
    // as Normal-mode keystrokes or execute a truncated substitution.
    if (state.line===null) {
      if (key==="enter") {state.prompt=null;state.message="Command too long";}
      return null;
    }
    if (key === "ctrl-w") {
      let end=state.line.trimEnd().length;
      while (end && !/\s/.test(state.line[end-1])) end--;
      state.line=state.line.slice(0,end).trimEnd();
      return null;
    }
    if (key === "backspace") {
      const last=segmenter.segment(state.line).containing(state.line.length-1);
      state.line=state.line.slice(0,last.index);
      return null;
    }
    if (key !== "enter") {
      const c = char(key);
      if (singleCharacter(c)) {
        if (state.line.length+c.length<=512) state.line+=c;
        else state.line=null;
      }
      return null;
    }
    const [kind, line] = [state.prompt, state.line];
    state.prompt = null;
    if (kind === ":") {
      const trimmed = line.trim();
      const jump = /^(?:line[ \t]+)?(\d+)$/.exec(trimmed);
      if (jump) {
        const off = lineOffset(Number(jump[1]));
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
      try {
        const edit = exEdit(trimmed,lineAtOffset(p).line,lastContentLineIndex(),lineInfoByZeroIndex,
          range => doc.readText({range}));
        if (edit) {
          if (refuseReadOnly()) return null;
          if (edit.del) return operateLines("d",edit.start,edit.end,null);
          if (edit.changed && !applyEdit({range:edit.range,text:edit.text})) return null;
          const off = lineInfoByZeroIndex(edit.row).range[0];
          return view(doc,off).firstNonBlank(off);
        }
      } catch (error) { state.message = error.message; return null; }
      state.message = trimmed ? `Not an editor command: ${trimmed}` : null;
      return null;
    }
    const previous=state.search;
    if (line) state.search = {pattern: line, display: line, back: kind === "?"};
    else if (state.search) state.search.back = kind === "?";
    const to = search(p, false, state.searchCount);
    if (to===null && !state.search?.hits) state.search=previous;
    return to ?? null;
  }

  function place(p, align = "nearest") {
    const bp = cachedView(bound(p)).snap(bound(p));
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
        : safeRange(lineAtOffset(lo).range[0], lineAtOffset(hi).range[1]);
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
    if (mName === "*" || mName === "#") singleCmd.motion = {m: "n"};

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
      const curLine = lineAtOffset(settled);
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
      const isTrailingNL = isWordMotion && ch.endsWith("\n") && settled < docLength() && settled > curLine.range[0];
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
            if (pch.endsWith("\n")) {
              const pLine = lineAtOffset(probe);
              if (probe > pLine.range[0]) continue;
            }
            break;
          }
          if (probe < settled) {
            const w = cachedView(probe);
            const content = visibleContentStart(w, probe);
            const pch = fastCharAt(probe);
            if (pch.endsWith("\n")) {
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
        const size = (ins.text.length + (ins.isOpenLine ? ins.indent.length+ins.eol.length : 0))*(ins.count-1);
        const extra = size > MAX_PUT_BYTES ? "" : ins.isOpenLine
          ? (ins.eol + ins.indent + ins.text).repeat(ins.count - 1)
          : ins.text.repeat(ins.count - 1);
        if (size > MAX_PUT_BYTES) {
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

  function execute(cmd,p,isVisual) {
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
  }

  return {
    on: {
      command({command,editor,window}) {
        if (disposed || command !== "toggle" || (editor && editor!==doc.id) ||
            (window && window!==editorInfo()?.window)) return;
        action++;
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
        action++;
        // Clear stale pixel horizontal goal when window resizes, zooms, or switches modes.
        state.visualGoal = null;
        state.message = null;
        const info = editorInfo();
        if (!info || info.capped) {
          state.keys = [];
          state.prompt = state.insert = state.anchor = state.head = null;
          state.mode = "normal";
          state.lastSceneKey = null;
          return;
        }
        if (info.focused === false) {
          state.keys = [];
          state.prompt = null;
        }
        if (!state.disabled && info.mode === "view" && state.mode === "insert") {
          state.mode = "normal";
          state.insert = null;
          state.wantCol = null;
        }
      },

      settings() {
        state.visualGoal = null;
      },

      change({edits}) {
        if (disposed || state.disabled) return;
        const info = editorInfo();
        if (!info || info.capped) return;
        const sel = doc.selection();
        if (sel[0]>sel[1]) return;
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
            // Read the completed insertion once, on Escape or a native
            // caret move. Reading it after each keystroke is quadratic.
          } else if (sel[0] !== ins.end || sel[1] !== ins.end) {
            if (!ins.moved) ins.text=doc.readText({range:safeRange(ins.start,ins.end)});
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

        // Native mouse click, mouse drag-selection, Cmd-A, or Cmd-V/Z/B edit
        state.expectedSelection = [sel[0], sel[1]];
        state.expectedVersion = doc.version;
        state.keys = [];
        state.prompt = null;
        state.wantCol = null;
        state.visualGoal = null;

        if (sel[0] !== sel[1]) {
          state.mode = "visual";
          state.anchor = view(doc,sel[0]).snap(sel[0]);
          state.head = Math.max(state.anchor, view(doc,sel[1]).prevChar(sel[1]));
        } else if (state.mode === "visual" || state.mode === "visual-line") {
          state.mode = "normal";
          state.anchor = null;
          state.head = null;
        }
      },

      key({key: rawKey,editor,window}) {
        if (disposed || state.disabled || (editor && editor!==doc.id)) return;
        action++;
        beginTurn();
        try {
          const info = editorInfo();
          if (!info || info.capped || info.focused === false || (window && window!==info.window)) return;
          const key = normalizeKey(rawKey);
          const selection = doc.selection();
          if (selection[0]>selection[1]) return;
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

          const replay = cmd.simple === "." ? state.last : null;
          const reg = cmd.reg ?? replay?.reg;
          const action = replay ? replay.cmd?.simple ?? replay.visualOp : cmd.simple ?? cmd.visualOp;
          if (isClipboard(reg) && (action === "p" || action === "P") && (!replay?.pasteText || cmd.reg))
            return paste(cmd,p,isVisual);
          execute(cmd,p,isVisual);
          if (turnCache.copy !== undefined) return copy(turnCache.copy);
        } finally {
          endTurn();
        }
      },
    },

    onUnload() {
      disposed = true;
      turnCache = null;
      state.keys = [];
      state.insert = state.lastVisual = state.last = state.search = state.find = null;
    },
    onRender() {
      if (disposed) return [];
      const info = editorInfo();
      if (!info || info.capped || info.focused === false) { state.lastSceneKey = null; return []; }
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
      const status = pr ? (line===null ? "Command too long · Ctrl-U clears" : pr+line) :
        (message ?? (pending ? `${label}  ${pending}` : label));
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

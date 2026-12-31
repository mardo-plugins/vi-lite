import {compilePattern} from "./pattern.js";

// Default substitutions are literal. A leading \v opts into bounded
// pattern matching, with \1 through \9 for captured text.
const LIMIT = 262144;
function substitute(command) {
  const sep = command[1];
  if (!sep || /[\w\s\\\ud800-\udfff]/.test(sep)) return null;
  let i = 2;
  function part() {
    let result = "";
    while (i < command.length) {
      const c = command[i++];
      if (c === sep) return result;
      if (c === "\\" && command[i] === sep) result += command[i++];
      else if (c === "\\" && command[i] === "\\") result += c + command[i++];
      else result += c;
    }
    return null;
  }
  const needle = part(), value = part(), flags = command.slice(i);
  if (!needle || value == null || !/^[giI]*$/.test(flags)) return null;
  const magic=needle.startsWith("\\v"), global=flags.includes("g");
  const insensitive=flags.includes("i") && !flags.includes("I");
  const pattern=magic ? compilePattern(needle.slice(2),insensitive) :
    {fixed:new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),insensitive ? "iu" : "u")};
  const literalCost=value.replace(/\\[\\&1-9]|&/g,"").length;
  // Match one logical line at a time. Apple JSC's non-multiline Unicode
  // scan can miss a literal immediately after a joined emoji.
  const re=pattern.fixed && new RegExp(pattern.fixed.source,pattern.fixed.flags+"gm");
  return lines => {
    let budget = LIMIT, matches = 0, last = 0;
    for (let row = 0; row < lines.length; row++) {
      const line=lines[row];
      let text="", start=0;
      for (const hit of re ? line.matchAll(re) : pattern.matches(line,global)) {
        last = row;
        if (++matches > 50000) throw Error("Too many matches");
        if ((budget-=literalCost)<0) throw Error("Replacement too large");
        text+=line.slice(start,hit.index);
        text+=value.replace(/\\[\\&1-9]|&/g, token => {
          const part=token==="&" ? hit[0] : token[1]==="&" || token[1]==="\\" ? token[1] :
            magic ? hit[Number(token[1])] ?? "" : token;
          if ((budget-=part.length)<0) throw Error("Replacement too large");
          return part;
        });
        if (text.length>LIMIT) throw Error("Replacement too large");
        start=hit.index+hit[0].length;
        if (!global) break;
      }
      lines[row]=text+line.slice(start);
    }
    if (!matches) throw Error("Pattern not found");
    return last;
  };
}

function sort(command) {
  const m = /^sort(!?)(?:[ \t]+([inu]+))?$/.exec(command);
  if (!m) return null;
  const flags = m[2] || "";
  const key = s => flags.includes("i") ? s.toLowerCase() : s;
  const number = s => Number(/-?\d+/.exec(s)?.[0] || 0);
  return lines => {
    const rows = lines.map(line => ({line, k:key(line), n:flags.includes("n") ? number(line) : 0}));
    rows.sort((a,b) => (a.n-b.n || (a.k < b.k ? -1 : a.k > b.k ? 1 : 0)) * (m[1] ? -1 : 1));
    lines.length = 0;
    for (let i = 0; i < rows.length; i++)
      if (!flags.includes("u") || rows[i].k !== rows[i-1]?.k) lines.push(rows[i].line);
    return 0;
  };
}

export function exEdit(input, current, last, line, read) {
  const m = /^(%|(\d+|[.$])(?:,(\d+|[.$]))?)?[ \t]*(d|delete|s.+)$/.exec(input);
  if (!m) return null;
  const cmd = m[4], sorting = cmd.startsWith("sort");
  const index = s => s === "$" ? last : s === "." ? current : Number(s) - 1;
  const whole = m[1] === "%" || (!m[1] && sorting);
  const start = whole ? 0 : m[2] ? index(m[2]) : current;
  const end = whole ? last : m[3] ? index(m[3]) : start;
  if (start < 0 || end < start || end > last) throw Error("Invalid range");
  const range = [line(start).range[0],line(end).range[1]];
  if (range[1]-range[0] > LIMIT || end-start >= 20000) throw Error("Ex range too large");
  if (cmd[0] === "d") return {start,end,del:true};
  const transform = sorting ? sort(cmd) : substitute(cmd);
  if (!transform) throw Error("Invalid Ex command");
  let original=read(range);
  if (!start && original.startsWith("\uFEFF")) {
    range[0]++;
    original=original.slice(1);
  }
  const lines=original.split(/\r?\n/);
  const endings=original.match(/\r?\n/g) || [];
  const row = transform(lines);
  const text = lines.map((line,i)=>(i ? endings[i-1] : "")+line).join("");
  if (text.length > LIMIT) throw Error("Replacement too large");
  return {range,text,row: start + row,changed:text !== original};
}

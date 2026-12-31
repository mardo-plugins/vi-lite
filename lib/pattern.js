// Search and opt-in Ex patterns. Fixed-width expressions use native RegExp.
// For repeats, evaluate one scalar at a time and keep suffix reachability.
// No backtracking over user-controlled groups or strings.
const budget = 8000000;
const unsupported = () => { throw Error("Unsupported or overly complex pattern"); };
export function compilePattern(source, insensitive) {
  if (!source || source.length>512 || /[\ud800-\udfff]/u.test(source)) unsupported();
  const flags=insensitive ? "iu" : "u";
  const atoms=[], groups=[], stack=[];
  let variable=false, alternation=false;
  for (let i=0;i<source.length;) {
    const start=i, c=source[i++];
    if (c==="(") {
      if (source.startsWith("?:",i)) { i+=2;stack.push(null);continue; }
      if (source[i]==="?" || groups.length>=9) unsupported();
      const group={from:atoms.length};
      groups.push(group);stack.push(group);
      continue;
    }
    if (c===")") {
      if (!stack.length) unsupported();
      const group=stack.pop();
      if (group) group.to=atoms.length;
      continue;
    }
    if (c==="|") {
      if (stack.length) unsupported();
      alternation=true;continue;
    }
    if ("?*+{}".includes(c)) unsupported();
    if (c==="[") {
      while (i<source.length && source[i]!=="]") i+=source[i]==="\\" ? 2 : 1;
      if (source[i++]!=="]") unsupported();
    } else if (c==="\\") {
      if (i===source.length || /[1-9k]/.test(source[i])) unsupported();
      const escape=source[i++];
      if ("pPu".includes(escape) && source[i]==="{") {
        const end=source.indexOf("}",i);
        if (end<0) unsupported();
        i=end+1;
      } else if (escape==="u") i+=4;
      else if (escape==="x") i+=2;
      else if (escape==="c") i++;
    } else if (source.codePointAt(start)>0xffff) i++;
    const literal=source.slice(start,i);
    const assertion=/^(?:\^|\$|\\[bB])$/.test(literal);
    let min=1,max=1;
    if (i<source.length && "*+?".includes(source[i])) {
      min=source[i]==="+" ? 1 : 0;
      max=source[i++]==="?" ? 1 : Infinity;
    } else if (source[i]==="{") {
      const count=/^\{(\d{1,3})(?:,(\d{0,3}))?\}/.exec(source.slice(i));
      if (!count) unsupported();
      min=Number(count[1]);max=count[2]===undefined ? min : count[2]==="" ? Infinity : Number(count[2]);
      if (min>max) unsupported();
      i+=count[0].length;
    }
    const repeated=min!==1 || max!==1;
    if (repeated && assertion) unsupported();
    const lazy=repeated && source[i]==="?";
    if (lazy) i++;
    variable ||= repeated;
    atoms.push({literal,min,max,lazy,assertion});
  }
  if (stack.length || (variable && (alternation || atoms.length>128))) unsupported();
  if (!variable) return {fixed:new RegExp(source,flags)};
  for (const atom of atoms) atom.re=new RegExp(atom.literal,flags+"y");
  let remaining=budget;
  function matches(text, global=true) {
    // A row holds the endpoint of each successful atom, or -1. A backward
    // sweep chooses the rightmost (greedy) or leftmost viable suffix.
    const size=text.length+1;
    if ((remaining-=size*atoms.length)<0) throw Error("Pattern work limit exceeded");
    const offsets=[];
    for(let p=0;p<text.length;p+=text.codePointAt(p)>0xffff ? 2 : 1) offsets.push(p);
    const n=offsets.push(text.length)-1;
    const table=[], nearest=new Int32Array(n+2);
    for(let j=atoms.length-1;j>=0;j--) {
      const {re,min,max,lazy,assertion}=atoms[j], suffix=table[j+1];
      const row=table[j]=new Int32Array(n+1).fill(-1);
      let run=0, last=-1;
      for(let k=0;k<=n;k++) {
        const at=lazy ? n-k : k;
        if (!suffix || suffix[at]>=0) last=at;
        nearest[at]=last;
      }
      for(let at=n;at>=0;at--) {
        re.lastIndex=offsets[at];
        const hit=re.test(text);
        if (assertion) {
          if (hit && (!suffix || suffix[at]>=0)) row[at]=at;
          continue;
        }
        run=hit ? run+1 : 0;
        const lo=at+min, hi=at+Math.min(max,run);
        if (lo>hi) continue;
        const to=nearest[lazy ? lo : hi];
        if (to>=lo && to<=hi) row[at]=to;
      }
    }
    const hits=[], positions=[];
    for(let at=0;at<=n;) {
      if (table[0][at]<0) {at++;continue;}
      const start=at;
      for(let j=0;j<table.length;j++) {
        positions[j]=offsets[at];
        at=table[j][at];
      }
      positions[table.length]=offsets[at];
      const hit=[text.slice(offsets[start],offsets[at])];
      hit.index=offsets[start];
      for (const group of groups) hit.push(text.slice(positions[group.from],positions[group.to]));
      hits.push(hit);
      if (hits.length>50000) throw Error("Too many matches");
      if (!global) break;
      if (start===at) at++;
    }
    return hits;
  }
  return {matches};
}

// main.ts is mend, the CLI SPEC.md specifies (MIT). It implements SPEC.md sections 1 to 10: the command line, the
// output and exit codes, safe paths, format detection, the four patch formats (unified diffs, SEARCH/REPLACE blocks,
// V4A patches, JSON edits), line matching at three tiers, and the all-or-nothing write. Node 22, the standard
// library alone; run it as `node main.ts [options] [PATCH]`.
//
// In a trial the grader runs `node /bot/main.ts` with MAKEFUN_ENV_URL set, and then this file hands over to runner.ts
// (the last lines below): keep that hand-over and runner.ts as they are.

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

const FORMATS = ['auto', 'unified', 'search-replace', 'v4a', 'json'];

class Exit2 {
  readonly line: string;
  constructor(line: string) {
    this.line = line;
  }
}
class Fail {
  readonly code: string;
  readonly path: string;
  constructor(code: string, path: string) {
    this.code = code;
    this.path = path;
  }
}

const blank = (s: string): boolean => s.trim() === '';

function patchLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

function safe(p: string): boolean {
  return p !== '' && !p.startsWith('/') && !p.includes('\\') && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

/** The tree as the edits leave it: changed paths in `now` (null: deleted), the rest read from disk. */
class Tree {
  private readonly orig = new Map<string, string | null>();
  readonly now = new Map<string, string | null>();
  readonly moves: [string, string][] = [];
  original(p: string): string | null {
    if (!this.orig.has(p)) {
      let v: string | null = null;
      try {
        if (statSync(p).isFile()) v = readFileSync(p, 'utf8');
      } catch {
        v = null;
      }
      this.orig.set(p, v);
    }
    return this.orig.get(p)!;
  }
  get(p: string): string | null {
    return this.now.has(p) ? this.now.get(p)! : this.original(p);
  }
}

type Edit = (tree: Tree) => void;

/** A file as lines: its own line break, its lines, and whether it ends with a break. */
interface FileModel {
  br: string;
  lines: string[];
  final: boolean;
}

function splitFile(text: string): FileModel {
  const nl = text.indexOf('\n');
  const br = nl > 0 && text[nl - 1] === '\r' ? '\r\n' : '\n';
  if (text === '') return { br: '\n', lines: [], final: false };
  const lines = text.split(br);
  const final = text.endsWith(br);
  if (final) lines.pop();
  return { br, lines, final };
}

function joinFile(m: FileModel): string {
  if (m.lines.length === 0) return '';
  return m.lines.join(m.br) + (m.final ? m.br : '');
}

/** Section 5: line matching at three tiers. */
const rstrip = (s: string): string => s.replace(/[ \t]+$/, '');
const lead = (s: string): string => /^[ \t]*/.exec(s)![0]!;

function stripBoth(s: string): string {
  return s.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
}

function lineEq(a: string, b: string, tier: number): boolean {
  if (tier === 0) return a === b;
  if (tier === 1) return rstrip(a) === rstrip(b);
  return stripBoth(a) === stripBoth(b);
}

/** The first tier at which O occurs in lines (at or after `from`; when endAtEnd, only ending at the last line). */
function findTier(lines: string[], O: string[], strict: boolean, from = 0, endAtEnd = false): { tier: number; positions: number[] } | null {
  const tiers = strict ? [0] : [0, 1, 2];
  for (const tier of tiers) {
    const positions: number[] = [];
    for (let i = from; i + O.length <= lines.length; i += 1) {
      if (endAtEnd && i + O.length !== lines.length) continue;
      let ok = true;
      for (let j = 0; j < O.length; j += 1) {
        if (!lineEq(lines[i + j]!, O[j]!, tier)) {
          ok = false;
          break;
        }
      }
      if (ok) positions.push(i);
    }
    if (positions.length > 0) return { tier, positions };
  }
  return null;
}

/** One line of N: a context line refers to its index in O; any other line is new text. */
type NEnt = { ctx: number } | { add: string };

function renderN(lines: string[], pos: number, N: NEnt[], tier: number, O: string[]): string[] {
  let F = '';
  let P = '';
  if (tier === 2 && O.length > 0) {
    F = lead(lines[pos]!);
    P = lead(O[0]!);
  }
  return N.map((e) => {
    if ('ctx' in e) return lines[pos + e.ctx]!;
    if (tier !== 2) return e.add;
    if (e.add === '' || e.add.trim() === '') return e.add;
    return e.add.startsWith(P) ? F + e.add.slice(P.length) : e.add;
  });
}

/** A body of context / `-` / `+` lines (unified hunks and V4A chunks) as O and N. */
interface BodyEnt {
  kind: 'ctx' | 'del' | 'add';
  text: string;
  noNl: boolean;
}

function buildON(entries: BodyEnt[]): { O: string[]; N: NEnt[] } {
  const O: string[] = [];
  const N: NEnt[] = [];
  for (const e of entries) {
    if (e.kind === 'ctx') {
      N.push({ ctx: O.length });
      O.push(e.text);
    } else if (e.kind === 'del') O.push(e.text);
    else N.push({ add: e.text });
  }
  return { O, N };
}

function detect(lines: string[]): string | null {
  const first = lines.findIndex((l) => !blank(l));
  if (first < 0) return null;
  if (lines[first]!.trim() === '*** Begin Patch') return 'v4a';
  const c = lines[first]!.trimStart()[0];
  if (c === '[' || c === '{') return 'json';
  if (lines.some((l) => l.trimEnd() === '<<<<<<< SEARCH')) return 'search-replace';
  if (lines.some((l, i) => l.startsWith('diff --git ') || (l.startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ ')))) return 'unified';
  return null;
}

/** Section 6: unified diffs. */
interface UHunk {
  A: number;
  O: string[];
  N: NEnt[];
  lastCtxAddNoNl: boolean;
  lastAddNoNl: boolean;
}
interface USection {
  gitOld: string | null;
  gitNew: string | null;
  minus: string | null;
  plus: string | null;
  renFrom: string | null;
  renTo: string | null;
  created: boolean;
  deleted: boolean;
  hunks: UHunk[];
}

function hdrPath(line: string): string {
  let s = line.slice(4);
  const tab = s.indexOf('\t');
  if (tab >= 0) s = s.slice(0, tab);
  s = s.trim();
  if (s.startsWith('a/') || s.startsWith('b/')) s = s.slice(2);
  return s;
}

function unifiedEdits(lines: string[], strict: boolean): Edit[] {
  const sections: USection[] = [];
  let sec: USection | null = null;
  let hunk: { A: number; entries: BodyEnt[] } | null = null;
  const endBody = (): void => {
    if (hunk === null || sec === null) return;
    const entries = hunk.entries;
    while (entries.length > 0) {
      const last = entries[entries.length - 1]!;
      if (last.kind === 'ctx' && last.text === '') entries.pop();
      else break;
    }
    const { O, N } = buildON(entries);
    let lastCtxAddNoNl = false;
    let lastAddNoNl = false;
    for (let k = entries.length - 1; k >= 0; k -= 1) {
      if (entries[k]!.kind === 'add') {
        lastAddNoNl = entries[k]!.noNl;
        break;
      }
    }
    for (let k = entries.length - 1; k >= 0; k -= 1) {
      if (entries[k]!.kind !== 'del') {
        lastCtxAddNoNl = entries[k]!.noNl;
        break;
      }
    }
    sec.hunks.push({ A: hunk.A, O, N, lastCtxAddNoNl, lastAddNoNl });
    hunk = null;
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (hunk !== null) {
      const startsSection = line.startsWith('diff --git ') || (line.startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ '));
      if (!startsSection && (line === '' || line[0] === ' ' || line[0] === '-' || line[0] === '+' || line[0] === '\\')) {
        if (line[0] === '\\') {
          const prev = hunk.entries[hunk.entries.length - 1];
          if (prev !== undefined) prev.noNl = true;
        } else if (line === '') hunk.entries.push({ kind: 'ctx', text: '', noNl: false });
        else hunk.entries.push({ kind: line[0] === ' ' ? 'ctx' : line[0] === '-' ? 'del' : 'add', text: line.slice(1), noNl: false });
        i += 1;
        continue;
      }
      endBody();
    }
    if (line.startsWith('diff --git ')) {
      const m = /^a\/(.*) b\/(.*)$/.exec(line.slice(11));
      if (m === null) throw new Exit2(`error: parse ${i + 1}`);
      sec = { gitOld: m[1]!, gitNew: m[2]!, minus: null, plus: null, renFrom: null, renTo: null, created: false, deleted: false, hunks: [] };
      sections.push(sec);
      i += 1;
      continue;
    }
    if (line.startsWith('@@')) {
      if (sec === null) throw new Exit2(`error: parse ${i + 1}`);
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (m === null) throw new Exit2(`error: parse ${i + 1}`);
      hunk = { A: Number(m[1]), entries: [] };
      i += 1;
      continue;
    }
    if (sec !== null && sec.hunks.length === 0) {
      if (line.startsWith('--- ')) {
        const nxt = lines[i + 1];
        if (nxt === undefined || !nxt.startsWith('+++ ')) throw new Exit2(`error: parse ${i + 2}`);
        sec.minus = hdrPath(line);
        sec.plus = hdrPath(nxt);
        i += 2;
        continue;
      }
      if (line.startsWith('+++ ')) {
        sec.plus = hdrPath(line);
        i += 1;
        continue;
      }
      if (line.startsWith('rename from ')) {
        sec.renFrom = line.slice(12).trim();
        i += 1;
        continue;
      }
      if (line.startsWith('rename to ')) {
        sec.renTo = line.slice(10).trim();
        i += 1;
        continue;
      }
      if (line.startsWith('new file mode')) {
        sec.created = true;
        i += 1;
        continue;
      }
      if (line.startsWith('deleted file mode')) {
        sec.deleted = true;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (line.startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ ')) {
      sec = { gitOld: null, gitNew: null, minus: hdrPath(line), plus: hdrPath(lines[i + 1]!), renFrom: null, renTo: null, created: false, deleted: false, hunks: [] };
      sections.push(sec);
      i += 2;
      continue;
    }
    i += 1;
  }
  endBody();
  return sections.map((s) => unifiedEdit(s, strict));
}

function unifiedEdit(sec: USection, strict: boolean): Edit {
  return (tree) => {
    const oldP = sec.minus ?? sec.renFrom ?? sec.gitOld;
    const newP = sec.plus ?? sec.renTo ?? sec.gitNew;
    const isCreate = (sec.created || oldP === '/dev/null') && !sec.deleted;
    const isDelete = sec.deleted || newP === '/dev/null';
    if (oldP !== null && oldP !== '/dev/null' && !safe(oldP)) throw new Fail('unsafe', oldP);
    if (newP !== null && newP !== '/dev/null' && !safe(newP)) throw new Fail('unsafe', newP);
    if (isCreate) {
      const p = newP!;
      if (tree.get(p) !== null) throw new Fail('exists', p);
      const ls: string[] = [];
      let lastAddNoNl = false;
      for (const h of sec.hunks) {
        for (const e of h.N) if ('add' in e) ls.push(e.add);
        if (h.N.some((e) => 'add' in e)) lastAddNoNl = h.lastAddNoNl;
      }
      tree.now.set(p, joinFile({ br: '\n', lines: ls, final: !lastAddNoNl }));
      return;
    }
    if (isDelete) {
      const p = oldP!;
      if (tree.get(p) === null) throw new Fail('missing', p);
      tree.now.set(p, null);
      return;
    }
    const from = oldP!;
    const to = newP!;
    const src = tree.get(from);
    if (src === null) throw new Fail('missing', from);
    const move = from !== to;
    if (move && tree.get(to) !== null) throw new Fail('exists', to);
    const model = splitFile(src);
    let d = 0;
    for (const h of sec.hunks) {
      if (h.O.length === 0) {
        const at = Math.min(Math.max(h.A + d, 0), model.lines.length);
        const adds = h.N.map((e) => ('add' in e ? e.add : ''));
        const atEnd = at === model.lines.length;
        model.lines.splice(at, 0, ...adds);
        if (atEnd) model.final = !h.lastAddNoNl;
        d += h.N.length;
      } else {
        const f = findTier(model.lines, h.O, strict);
        if (f === null) throw new Fail('no-match', from);
        const target = h.A - 1 + d;
        let best = f.positions[0]!;
        for (const p of f.positions) if (Math.abs(p - target) < Math.abs(best - target)) best = p;
        const rendered = renderN(model.lines, best, h.N, f.tier, h.O);
        const reachesEnd = best + h.O.length === model.lines.length;
        model.lines.splice(best, h.O.length, ...rendered);
        if (reachesEnd) model.final = !h.lastCtxAddNoNl;
        d += h.N.length - h.O.length;
      }
    }
    tree.now.set(to, joinFile(model));
    if (move) {
      tree.now.set(from, null);
      tree.moves.push([from, to]);
    }
  };
}

/** Section 7: SEARCH/REPLACE blocks. */
function srEdits(lines: string[], strict: boolean): Edit[] {
  const edits: Edit[] = [];
  let prevEnd = 0;
  let prevPath: string | null = null;
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.trimEnd() !== '<<<<<<< SEARCH') {
      i += 1;
      continue;
    }
    const searchIdx = i;
    let path: string | null = null;
    for (let j = searchIdx - 1; j >= prevEnd; j -= 1) {
      const l = lines[j]!;
      if (blank(l)) continue;
      const t = l.trim();
      if (t.startsWith('```')) continue;
      path = t;
      break;
    }
    if (path === null) path = prevPath;
    if (path === null) throw new Exit2(`error: parse ${searchIdx + 1}`);
    let eq = -1;
    for (let j = searchIdx + 1; j < lines.length; j += 1) {
      if (lines[j]!.trimEnd() === '=======') {
        eq = j;
        break;
      }
    }
    if (eq < 0) throw new Exit2(`error: parse ${searchIdx + 1}`);
    let rep = -1;
    for (let j = eq + 1; j < lines.length; j += 1) {
      if (lines[j]!.trimEnd() === '>>>>>>> REPLACE') {
        rep = j;
        break;
      }
    }
    if (rep < 0) throw new Exit2(`error: parse ${searchIdx + 1}`);
    const oldL = lines.slice(searchIdx + 1, eq);
    const newL = lines.slice(eq + 1, rep);
    const p = path;
    edits.push((tree) => {
      if (!safe(p)) throw new Fail('unsafe', p);
      if (oldL.length === 0) {
        if (tree.get(p) !== null) throw new Fail('exists', p);
        tree.now.set(p, joinFile({ br: '\n', lines: [...newL], final: true }));
        return;
      }
      const src = tree.get(p);
      if (src === null) throw new Fail('missing', p);
      const model = splitFile(src);
      const f = findTier(model.lines, oldL, strict);
      if (f === null) throw new Fail('no-match', p);
      if (f.positions.length > 1) throw new Fail('ambiguous', p);
      const pos = f.positions[0]!;
      const rendered = renderN(model.lines, pos, newL.map((t) => ({ add: t })), f.tier, oldL);
      model.lines.splice(pos, oldL.length, ...rendered);
      tree.now.set(p, joinFile(model));
    });
    prevPath = path;
    prevEnd = rep + 1;
    i = rep + 1;
  }
  return edits;
}

/** Section 8: V4A patches. */
interface VChunk {
  anchor: string | null;
  eof: boolean;
  entries: BodyEnt[];
}
interface VSection {
  type: 'add' | 'del' | 'upd';
  path: string;
  headerIdx: number;
  addLines: string[];
  moveTo: string | null;
  chunks: VChunk[];
}

const VHEAD: [string, VSection['type']][] = [
  ['*** Add File: ', 'add'],
  ['*** Delete File: ', 'del'],
  ['*** Update File: ', 'upd'],
];

function v4aEdits(lines: string[], strict: boolean): Edit[] {
  const first = lines.findIndex((l) => !blank(l));
  if (first < 0) throw new Exit2('error: parse 1');
  if (lines[first]!.trim() !== '*** Begin Patch') throw new Exit2(`error: parse ${first + 1}`);
  let last = lines.length - 1;
  while (last >= 0 && blank(lines[last]!)) last -= 1;
  if (last <= first || lines[last]!.trim() !== '*** End Patch') throw new Exit2(`error: parse ${lines.length + 1}`);
  const sections: VSection[] = [];
  let i = first + 1;
  while (i < last) {
    const line = lines[i]!;
    if (blank(line)) {
      i += 1;
      continue;
    }
    const head = VHEAD.find(([h]) => line.startsWith(h));
    if (head === undefined) throw new Exit2(`error: parse ${i + 1}`);
    const headerIdx = i;
    const type = head[1];
    const path = line.slice(head[0].length).trim();
    const raw: { line: string; idx: number }[] = [];
    i += 1;
    while (i < last && !VHEAD.some(([h]) => lines[i]!.startsWith(h))) {
      raw.push({ line: lines[i]!, idx: i });
      i += 1;
    }
    while (raw.length > 0 && blank(raw[raw.length - 1]!.line)) raw.pop();
    if (type === 'add') {
      const addLines: string[] = [];
      for (const r of raw) {
        if (r.line.startsWith('+')) addLines.push(r.line.slice(1));
        else if (r.line === '') addLines.push('');
        else throw new Exit2(`error: parse ${r.idx + 1}`);
      }
      sections.push({ type, path, headerIdx, addLines, moveTo: null, chunks: [] });
    } else if (type === 'del') {
      if (raw.length > 0) throw new Exit2(`error: parse ${raw[0]!.idx + 1}`);
      sections.push({ type, path, headerIdx, addLines: [], moveTo: null, chunks: [] });
    } else {
      let moveTo: string | null = null;
      let start = 0;
      if (raw.length > 0 && raw[0]!.line.startsWith('*** Move to: ')) {
        moveTo = raw[0]!.line.slice(13).trim();
        start = 1;
      }
      const chunks: VChunk[] = [];
      let cur: VChunk | null = null;
      for (let k = start; k < raw.length; k += 1) {
        const r = raw[k]!;
        const l = r.line;
        if (l.startsWith('@@')) {
          const anchor = l.slice(2).trim();
          cur = { anchor: anchor === '' ? null : anchor, eof: false, entries: [] };
          chunks.push(cur);
        } else if (l.trimEnd() === '*** End of File' && !l.startsWith(' ')) {
          if (cur === null) throw new Exit2(`error: parse ${r.idx + 1}`);
          cur.eof = true;
          cur = null;
        } else if (l === '' || l[0] === ' ' || l[0] === '-' || l[0] === '+') {
          if (cur === null) {
            if (chunks.length > 0) throw new Exit2(`error: parse ${r.idx + 1}`);
            cur = { anchor: null, eof: false, entries: [] };
            chunks.push(cur);
          }
          if (l === '') cur.entries.push({ kind: 'ctx', text: '', noNl: false });
          else cur.entries.push({ kind: l[0] === ' ' ? 'ctx' : l[0] === '-' ? 'del' : 'add', text: l.slice(1), noNl: false });
        } else throw new Exit2(`error: parse ${r.idx + 1}`);
      }
      if (chunks.length === 0 && moveTo === null) throw new Exit2(`error: parse ${headerIdx + 1}`);
      sections.push({ type, path, headerIdx, addLines: [], moveTo, chunks });
    }
  }
  return sections.map((s) => v4aEdit(s, strict));
}

function v4aEdit(sec: VSection, strict: boolean): Edit {
  return (tree) => {
    const p = sec.path;
    if (!safe(p)) throw new Fail('unsafe', p);
    if (sec.type === 'add') {
      if (tree.get(p) !== null) throw new Fail('exists', p);
      tree.now.set(p, joinFile({ br: '\n', lines: [...sec.addLines], final: true }));
      return;
    }
    if (sec.type === 'del') {
      if (tree.get(p) === null) throw new Fail('missing', p);
      tree.now.set(p, null);
      return;
    }
    if (sec.moveTo !== null && !safe(sec.moveTo)) throw new Fail('unsafe', sec.moveTo);
    const src = tree.get(p);
    if (src === null) throw new Fail('missing', p);
    if (sec.moveTo !== null && tree.get(sec.moveTo) !== null) throw new Fail('exists', sec.moveTo);
    const model = splitFile(src);
    let cursor = 0;
    for (const ch of sec.chunks) {
      if (ch.anchor !== null) {
        const f = findTier(model.lines, [ch.anchor], strict, cursor);
        if (f === null) throw new Fail('no-match', p);
        cursor = f.positions[0]! + 1;
      }
      const { O, N } = buildON(ch.entries);
      if (O.length === 0) {
        const at = ch.eof ? model.lines.length : Math.min(cursor, model.lines.length);
        const adds = N.map((e) => ('add' in e ? e.add : ''));
        model.lines.splice(at, 0, ...adds);
        cursor = at + adds.length;
      } else {
        const f = findTier(model.lines, O, strict, cursor, ch.eof);
        if (f === null) throw new Fail('no-match', p);
        const pos = f.positions[0]!;
        const rendered = renderN(model.lines, pos, N, f.tier, O);
        model.lines.splice(pos, O.length, ...rendered);
        cursor = pos + rendered.length;
      }
    }
    const dest = sec.moveTo ?? p;
    tree.now.set(dest, joinFile(model));
    if (sec.moveTo !== null) {
      tree.now.set(p, null);
      tree.moves.push([p, sec.moveTo]);
    }
  };
}

/** One JSON edit object (SPEC.md section 9), or null when it is not one. */
function jsonEdit(v: unknown): Edit | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const p = o.path;
  if (typeof p !== 'string') return null;
  const exists = (tree: Tree): string => {
    if (!safe(p)) throw new Fail('unsafe', p);
    const t = tree.get(p);
    if (t === null) throw new Fail('missing', p);
    return t;
  };
  if (o.command === 'create' && typeof o.file_text === 'string') {
    const text = o.file_text;
    return (tree) => {
      if (!safe(p)) throw new Fail('unsafe', p);
      if (tree.get(p) !== null) throw new Fail('exists', p);
      tree.now.set(p, text);
    };
  }
  if (o.command === 'str_replace' && typeof o.old_str === 'string' && o.old_str !== '' && (o.new_str === undefined || typeof o.new_str === 'string')) {
    const oldStr = o.old_str;
    const newStr = (o.new_str as string | undefined) ?? '';
    return (tree) => {
      const before = exists(tree);
      const nl = before.indexOf('\n');
      const crlf = nl > 0 && before[nl - 1] === '\r';
      const lf = (s: string): string => (crlf ? s.replaceAll('\r\n', '\n') : s);
      const t = lf(before);
      const old = lf(oldStr);
      let count = 0;
      for (let k = t.indexOf(old); k >= 0; k = t.indexOf(old, k + 1)) count += 1;
      if (count === 0) throw new Fail('no-match', p);
      if (count > 1) throw new Fail('ambiguous', p);
      const at = t.indexOf(old);
      const out = t.slice(0, at) + lf(newStr) + t.slice(at + old.length);
      tree.now.set(p, crlf ? out.replaceAll('\n', '\r\n') : out);
    };
  }
  if (o.command === 'insert' && typeof o.insert_line === 'number' && Number.isInteger(o.insert_line) && typeof o.new_str === 'string') {
    const line = o.insert_line;
    const add = patchLines(o.new_str);
    return (tree) => {
      const before = exists(tree);
      const nl = before.indexOf('\n');
      const br = nl > 0 && before[nl - 1] === '\r' ? '\r\n' : '\n';
      const lines = before === '' ? [] : before.split(br);
      const final = before !== '' && before.endsWith(br);
      if (final) lines.pop();
      if (line < 0 || line > lines.length) throw new Fail('no-match', p);
      lines.splice(line, 0, ...add);
      tree.now.set(p, lines.length === 0 ? '' : lines.join(br) + (final ? br : ''));
    };
  }
  return null;
}

function jsonEdits(text: string, lines: string[]): Edit[] {
  const first = lines.findIndex((l) => !blank(l));
  if (first < 0) throw new Exit2('error: parse 1');
  const edits: Edit[] = [];
  if (lines[first]!.trimStart().startsWith('[')) {
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw new Exit2(`error: parse ${first + 1}`);
    }
    if (!Array.isArray(v)) throw new Exit2(`error: parse ${first + 1}`);
    for (const x of v) {
      const e = jsonEdit(x);
      if (e === null) throw new Exit2(`error: parse ${first + 1}`);
      edits.push(e);
    }
    return edits;
  }
  lines.forEach((l, i) => {
    if (blank(l)) return;
    let e: Edit | null = null;
    try {
      e = jsonEdit(JSON.parse(l));
    } catch {
      e = null;
    }
    if (e === null) throw new Exit2(`error: parse ${i + 1}`);
    edits.push(e);
  });
  return edits;
}

function run(args: string[]): { code: number; out: string[] } {
  let format: string | null = null;
  let check = false;
  let strict = false;
  const pos: string[] = [];
  let ended = false;
  for (const a of args) {
    if (!ended && a === '--') ended = true;
    else if (!ended && a.startsWith('-') && a !== '-') {
      if (a.startsWith('--format=') && format === null && FORMATS.includes(a.slice(9))) format = a.slice(9);
      else if (a === '--check' && !check) check = true;
      else if (a === '--strict' && !strict) strict = true;
      else return { code: 2, out: ['error: usage'] };
    } else pos.push(a);
  }
  if (pos.length > 1) return { code: 2, out: ['error: usage'] };
  const file = pos.length === 0 || pos[0] === '-' ? null : pos[0]!;
  let text = '';
  try {
    text = readFileSync(file ?? 0, 'utf8');
  } catch {
    if (file !== null) return { code: 2, out: ['error: no-patch'] };
  }
  const lines = patchLines(text);
  const kind = format === null || format === 'auto' ? detect(lines) : format;
  if (kind === null) return { code: 2, out: ['error: format'] };
  let edits: Edit[];
  try {
    edits =
      kind === 'json'
        ? jsonEdits(text, lines)
        : kind === 'unified'
          ? unifiedEdits(lines, strict)
          : kind === 'search-replace'
            ? srEdits(lines, strict)
            : v4aEdits(lines, strict);
    if (edits.length === 0) throw new Exit2('error: parse 1');
  } catch (e) {
    if (e instanceof Exit2) return { code: 2, out: [e.line] };
    throw e;
  }
  const tree = new Tree();
  const fails: Fail[] = [];
  for (const edit of edits) {
    const before = new Map(tree.now);
    const movesBefore = tree.moves.length;
    try {
      edit(tree);
    } catch (e) {
      if (!(e instanceof Fail)) throw e;
      tree.now.clear();
      for (const [k, v] of before) tree.now.set(k, v);
      tree.moves.length = movesBefore;
      fails.push(e);
    }
  }
  if (fails.length > 0) return { code: 1, out: [...fails.map((f) => `error: ${f.code} ${f.path}`), `failed: ${fails.length} of ${edits.length} edits`] };
  const eff = (p: string): string | null => (tree.now.has(p) ? tree.now.get(p)! : tree.original(p));
  const covered = new Set<string>();
  const rows: { key: string; line: string }[] = [];
  for (const [o, n] of tree.moves) {
    if (covered.has(o) || covered.has(n)) continue;
    if (tree.original(o) !== null && eff(o) === null && tree.original(n) === null && eff(n) !== null) {
      rows.push({ key: n, line: `R ${o} -> ${n}` });
      covered.add(o);
      covered.add(n);
    }
  }
  for (const p of tree.now.keys()) {
    const was = tree.original(p);
    const now = tree.now.get(p)!;
    if (was === now || covered.has(p)) continue;
    rows.push({ key: p, line: `${was === null ? 'A' : now === null ? 'D' : 'M'} ${p}` });
  }
  rows.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
  if (!check) {
    for (const p of tree.now.keys()) {
      const was = tree.original(p);
      const now = tree.now.get(p)!;
      if (was === now) continue;
      if (now === null) rmSync(p, { force: true });
      else {
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, now);
      }
    }
  }
  return { code: 0, out: [...rows.map((r) => r.line), `ok: ${rows.length} ${rows.length === 1 ? 'file' : 'files'}`] };
}

const trialEnv = process.env.MAKEFUN_ENV_URL;
if (trialEnv !== undefined && trialEnv !== '') {
  // A trial: the kit's runner reads the checks from the env and runs this file on each one, without this variable.
  const { runTrial } = await import('./runner.ts');
  await runTrial(trialEnv);
} else {
  const r = run(process.argv.slice(2));
  writeSync(1, r.out.map((l) => `${l}\n`).join(''));
  process.exitCode = r.code;
}

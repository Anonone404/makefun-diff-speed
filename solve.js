// diff-speed: a fast drop-in for makefun-diff 1.0.0.
//
// The gate is byte-identical output, not just a correct diff, so this is a
// from-scratch reimplementation of makefun-diff's exact rule (see the header
// of the house baseline's vendor/makefun-diff/index.js), written for speed:
//
//   - Lines are interned to integer ids once, so the search compares ints.
//   - Myers's greedy search runs on plain Int32Arrays: no object is
//     allocated in the hot loop (the reference builds a linked path object
//     per diagonal per edit step, which is most of its CPU time).
//   - The tie-break is make.fun's, not jsdiff's: when a deletion and an
//     insertion reach the same point, the deletion wins. Public drop-ins
//     (jsdiff, diff-fast) take the insertion and fail the gate.
//   - The full furthest-point history is kept so backtracking reproduces
//     the reference's first-reaching path exactly, edit for edit.
//   - No edge-diagonal pruning, no caching between cases, no network, no
//     environment reads: everything the entry runs is in this repository.
//
// The patch builder mirrors the reference's hunk grouping (3 kept lines of
// context, runs at most 6 kept lines apart share a hunk, deletions before
// insertions in each run, "%" after a line with no trailing newline).

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(`${parts[i]}\n`);
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * The runs of the edit script of id arrays A into B: [{ kind, count }] in
 * order. The forward search keeps, per edit count d and diagonal k, the
 * furthest old position reached; the backtrack replays the same
 * deletion-first choice to rebuild the reference's path exactly.
 */
function editRuns(A, B) {
  const N = A.length;
  const M = B.length;
  if (N === 0 && M === 0) return [];

  // Vs[d] is the furthest old count per diagonal after d edits and its
  // snake: index ki holds diagonal k = 2*ki - d, -1 when unreachable.
  const Vs = [];
  const v0 = new Int32Array(1);
  let x = 0;
  let y = 0;
  while (x < N && y < M && A[x] === B[y]) {
    x++;
    y++;
  }
  v0[0] = x;
  Vs.push(v0);
  if (x === N && y === M) return x > 0 ? [{ kind: KEEP, count: x }] : [];

  let D = -1;
  let kFinal = 0;
  for (let d = 1; d <= N + M; d++) {
    const prev = Vs[d - 1];
    const prevLen = prev.length;
    const row = new Int32Array(2 * d + 1);
    // Sliding window over prev: delPrev for this ki is the insPrev of the
    // previous ki, so each entry of prev is read once, not twice.
    let left = -1;
    let done = false;
    for (let ki = 0; ki <= d; ki++) {
      const k = 2 * ki - d;
      // Deletion's source is diagonal k - 1 (left); insertion's is
      // diagonal k + 1 (prev index ki).
      const delPrev = left;
      const insPrev = ki < prevLen ? prev[ki] : -1;
      left = insPrev;
      let xDel = -1;
      let xIns = -1;
      if (delPrev >= 0 && delPrev < N) xDel = delPrev + 1;
      if (insPrev >= 0 && insPrev - (k + 1) < M) xIns = insPrev;
      if (xDel < 0 && xIns < 0) {
        row[ki] = -1;
        continue;
      }
      // make.fun's tie-break: the deletion when both reach one point.
      x = xDel >= xIns ? xDel : xIns;
      y = x - k;
      while (x < N && y < M && A[x] === B[y]) {
        x++;
        y++;
      }
      row[ki] = x;
      if (x === N && y === M) {
        D = d;
        kFinal = k;
        done = true;
        break;
      }
    }
    Vs.push(row);
    if (done) break;
  }
  if (D < 0) throw new Error('diff-speed: the search ended without reaching both ends');

  // Backtrack from (N, M): replay each step's choice from Vs, then the
  // snake that followed it, until the d = 0 snake.
  const edits = [];
  x = N;
  y = M;
  let k = kFinal;
  for (let d = D; d >= 1; d--) {
    const prev = Vs[d - 1];
    const prevLen = prev.length;
    const ki = (k + d) >> 1;
    const delPrev = ki > 0 ? prev[ki - 1] : -1;
    const insPrev = ki < prevLen ? prev[ki] : -1;
    let xDel = -1;
    let xIns = -1;
    if (delPrev >= 0 && delPrev < N) xDel = delPrev + 1;
    if (insPrev >= 0 && insPrev - (k + 1) < M) xIns = insPrev;
    if (xDel < 0 && xIns < 0) throw new Error('diff-speed: the backtrack lost its path');
    let preX;
    let preY;
    let move;
    if (xDel >= xIns) {
      move = DELETE;
      preX = xDel;
      preY = xDel - k;
    } else {
      move = INSERT;
      preX = xIns;
      preY = xIns - k;
    }
    edits.push({ move, snake: x - preX });
    if (move === DELETE) {
      x = preX - 1;
      y = preY;
    } else {
      x = preX;
      y = preY - 1;
    }
    k = x - y;
  }

  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  pushRun(KEEP, Vs[0][0]);
  for (let i = edits.length - 1; i >= 0; i--) {
    pushRun(edits[i].move, 1);
    pushRun(KEEP, edits[i].snake);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input: its patch of { old, new }, as one JSON string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  // Intern the middle slices' lines to ids, so the search compares ints.
  const midA = a.slice(prefix, n - suffix);
  const midB = b.slice(prefix, m - suffix);
  const ids = new Map();
  const intern = (lines) => {
    const out = new Int32Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
      let id = ids.get(lines[i]);
      if (id === undefined) {
        id = ids.size;
        ids.set(lines[i], id);
      }
      out[i] = id;
    }
    return out;
  };
  const A = intern(midA);
  const B = intern(midB);

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(A, B));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const CONTEXT = 3;
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a[at]));
  }
  return out.join('');
}

(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api; else root.SqlLineage = api;
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';
// ===================== 01 TOKENIZER =====================
// T-SQL tokenizer: comments (nested block comments), 'strings' (N'..'), [bracket] and "quoted"
// identifiers, @vars, #temp tables, numbers, operators, GO batch separators.
// Every '(' / ')' token gets .m = index of its partner (or -1) so parsers can skip groups in O(1).

function tokenize(sql) {
  const toks = [];
  const n = sql.length;
  let i = 0, line = 1;
  const isStart = c => /[A-Za-z_À-￿]/.test(c);
  const isPart = c => /[A-Za-z0-9_@#$À-￿]/.test(c);
  const OPS2 = new Set(['<>', '>=', '<=', '!=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '::', '!<', '!>', '||']);
  const push = (t, v, s, l, e) => toks.push({ t, v, u: (t === 'op' ? v : v.toUpperCase()), pos: s, end: e, line: l });

  while (i < n) {
    const c = sql[i], c2 = sql[i + 1];
    if (c === '\n') { line++; i++; continue; }
    if (c <= ' ' || c === '﻿' || c === ' ') { i++; continue; }
    if (c === '-' && c2 === '-') { while (i < n && sql[i] !== '\n') i++; continue; }
    if (c === '/' && c2 === '*') {
      let d = 1; i += 2;
      while (i < n && d > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { d++; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { d--; i += 2; }
        else { if (sql[i] === '\n') line++; i++; }
      }
      continue;
    }
    const s = i, l = line;

    // string literal, optionally N-prefixed
    if (c === "'" || ((c === 'N' || c === 'n') && c2 === "'")) {
      if (c !== "'") i++;
      i++;
      let v = '';
      while (i < n) {
        if (sql[i] === "'") { if (sql[i + 1] === "'") { v += "'"; i += 2; continue; } i++; break; }
        if (sql[i] === '\n') line++;
        v += sql[i++];
      }
      push('str', v, s, l, i); continue;
    }
    // [bracketed] identifier
    if (c === '[') {
      i++; let v = '';
      while (i < n) {
        if (sql[i] === ']') { if (sql[i + 1] === ']') { v += ']'; i += 2; continue; } i++; break; }
        v += sql[i++];
      }
      push('qid', v, s, l, i); continue;
    }
    // "quoted" identifier
    if (c === '"') {
      i++; let v = '';
      while (i < n) {
        if (sql[i] === '"') { if (sql[i + 1] === '"') { v += '"'; i += 2; continue; } i++; break; }
        v += sql[i++];
      }
      push('qid', v, s, l, i); continue;
    }
    // @var, @@sysvar, #temp, ##global, $action
    if (c === '@' || c === '#' || c === '$' || isStart(c)) {
      i++;
      while (i < n && (isPart(sql[i]) || (sql[i] === '@' && c === '@' && i === s + 1) || (sql[i] === '#' && c === '#' && i === s + 1))) i++;
      const v = sql.slice(s, i);
      if (v === '@' || v === '#' || v === '$') { push('op', v, s, l, i); continue; }
      if (c === '@') { push('var', v, s, l, i); continue; }
      if (c === '$') { push('id', v, s, l, i); continue; }
      // GO batch separator: alone on its line (optional repeat count)
      if (v.toUpperCase() === 'GO') {
        let k = s - 1; while (k >= 0 && sql[k] !== '\n' && /[ \t\r]/.test(sql[k])) k--;
        const startOk = k < 0 || sql[k] === '\n';
        let m = i; while (m < n && /[ \t\r\d]/.test(sql[m])) m++;
        const endOk = m >= n || sql[m] === '\n' || (sql[m] === '-' && sql[m + 1] === '-');
        if (startOk && endOk) { push('go', 'GO', s, l, i); continue; }
      }
      push('id', v, s, l, i); continue;
    }
    // numbers
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(c2 || ''))) {
      const re = /0[xX][0-9a-fA-F]*|\d*\.?\d+(?:[eE][+-]?\d+)?|\d+\.?/y;
      re.lastIndex = i; const m = re.exec(sql);
      i = m ? i + m[0].length : i + 1;
      push('num', sql.slice(s, i), s, l, i); continue;
    }
    // operators
    const two = c + (c2 || '');
    if (OPS2.has(two)) { i += 2; push('op', two, s, l, i); continue; }
    i++; push('op', c, s, l, i);
  }

  // paren matching
  const st = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.t !== 'op') continue;
    if (t.v === '(') st.push(k);
    else if (t.v === ')') {
      if (st.length) { const o = st.pop(); toks[o].m = k; t.m = o; } else t.m = -1;
    }
  }
  st.forEach(k => { toks[k].m = -1; });
  return toks;
}

const isId = t => !!t && (t.t === 'id' || t.t === 'qid');
const isKw = (t, ...ws) => !!t && t.t === 'id' && ws.includes(t.u);
const isOp = (t, v) => !!t && t.t === 'op' && t.v === v;

// ===================== 02 MODEL: names, scopes, sources, helpers =====================
const SEP = '\u0001';
const leafT = l => l.slice(0, l.indexOf(SEP));
const leafC = l => l.slice(l.indexOf(SEP) + 1);

const AGG = new Set(['SUM', 'COUNT', 'COUNT_BIG', 'AVG', 'MIN', 'MAX', 'STDEV', 'STDEVP', 'VAR', 'VARP', 'STRING_AGG', 'GROUPING', 'GROUPING_ID', 'CHECKSUM_AGG', 'APPROX_COUNT_DISTINCT', 'ARRAY_AGG', 'JSON_ARRAYAGG', 'JSON_OBJECTAGG']);
const WINFN = new Set(['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'NTILE', 'LAG', 'LEAD', 'FIRST_VALUE', 'LAST_VALUE', 'CUME_DIST', 'PERCENT_RANK', 'PERCENTILE_CONT', 'PERCENTILE_DISC']);
const DATEPART_FIRST = new Set(['DATEADD', 'DATEDIFF', 'DATEDIFF_BIG', 'DATEPART', 'DATENAME', 'DATETRUNC', 'DATE_BUCKET']);
const XML_METHODS = new Set(['VALUE', 'QUERY', 'EXIST', 'NODES', 'MODIFY']);
const NILADIC = new Set(['CURRENT_TIMESTAMP', 'CURRENT_USER', 'SESSION_USER', 'SYSTEM_USER', 'USER', 'CURRENT_DATE']);
const EXPR_WORDS = new Set(['CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'AND', 'OR', 'NOT', 'IS', 'NULL', 'IN', 'LIKE', 'BETWEEN', 'EXISTS', 'DISTINCT', 'ALL', 'ANY', 'SOME', 'AS', 'ASC', 'DESC', 'TOP', 'PERCENT', 'TIES', 'COLLATE', 'ESCAPE', 'OVER', 'PARTITION', 'BY', 'ORDER', 'ROWS', 'RANGE', 'UNBOUNDED', 'PRECEDING', 'FOLLOWING', 'CURRENT', 'ROW', 'WITHIN', 'GROUP', 'FILTER', 'WHERE', 'AT', 'TIME', 'ZONE', 'IGNORE', 'RESPECT', 'NULLS', 'SELECT', 'FROM', 'WITH', 'XMLNAMESPACES', 'TRUE', 'FALSE']);
const FROM_STOP = new Set(['WHERE', 'GROUP', 'ORDER', 'HAVING', 'UNION', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'OUTER', 'JOIN', 'ON', 'PIVOT', 'UNPIVOT', 'WITH', 'FOR', 'OPTION', 'SET', 'WHEN', 'USING', 'OUTPUT', 'EXCEPT', 'INTERSECT', 'WINDOW', 'OFFSET', 'TABLESAMPLE', 'NATURAL', 'APPLY', 'INTO', 'SELECT', 'VALUES', 'FETCH']);
const ALIAS_BAD = new Set(['END', 'NULL', 'AND', 'OR', 'NOT', 'IS', 'IN', 'LIKE', 'BETWEEN', 'THEN', 'ELSE', 'WHEN', 'CASE', 'ASC', 'DESC', 'OVER', 'PERCENT', 'ROW', 'ROWS', 'ZONE', 'TIME', 'ESCAPE', 'COLLATE', 'DISTINCT', 'EXISTS', 'PRECEDING', 'FOLLOWING', 'UNBOUNDED', 'CURRENT', 'BY', 'FROM', 'INTO']);

class Registry {
  constructor() { this.m = new Map(); }
  get(display, key) { const k = (key || display).toLowerCase(); if (!this.m.has(k)) this.m.set(k, display); return this.m.get(k); }
}

class Scope {
  constructor(parent) { this.parent = parent || null; this.list = []; this.map = new Map(); this.ctes = new Map(); this.ind = newInd(); }
  add(alias, src) {
    if (alias) this.map.set(alias.toLowerCase(), src);
    if (!this.list.includes(src)) { this.list.push(src); if (src.ind) mergeInd(this.ind, src.ind); }
  }
  find(k) { k = k.toLowerCase(); for (let s = this; s; s = s.parent) { const x = s.map.get(k); if (x) return x; } return null; }
  findCte(name) { name = name.toLowerCase(); for (let s = this; s; s = s.parent) { const x = s.ctes.get(name); if (x) return x; } return null; }
}

// A "source" is anything in a FROM clause. out = [{name, leaves:Set}] or star placeholders {name:'*', star:Src}
class Src {
  constructor(o) { Object.assign(this, { kind: 'table', alias: '', id: null, cols: null, out: null, ov: null }, o); }
  has(c) {
    const k = c.toLowerCase();
    if (this.ov) return this.ov.has(c);
    if (this.out) {
      if (this.out.some(o => !o.star && o.name.toLowerCase() === k)) return true;
      const stars = this.out.filter(o => o.star);
      if (!stars.length) return false;
      return stars.some(o => o.star.has(c) !== false) ? null : false;
    }
    if (this.cols) return this.cols.some(x => x.toLowerCase() === k);
    return null;
  }
  resolve(ctx, c) {
    const k = c.toLowerCase();
    if (this.ov) return this.ov.resolve(c);
    if (this.out) {
      const o = this.out.find(o => !o.star && o.name.toLowerCase() === k);
      if (o) return o.leaves;
      const r = new Set();
      for (const s of this.out) if (s.star && s.star.has(c) !== false) s.star.resolve(ctx, c).forEach(x => r.add(x));
      return r;
    }
    return new Set([ctx.L(this.id, c)]);
  }
  columns(ctx) {
    if (this.ov) return this.ov.columns();
    if (this.out) {
      const res = [];
      for (const o of this.out) {
        if (o.star) { const cs = o.star.columns(ctx); if (!cs) return null; cs.forEach(x => res.push(x)); }
        else res.push(o);
      }
      return res;
    }
    if (this.cols) return this.cols.map(n => ({ name: n, leaves: new Set([ctx.L(this.id, n)]) }));
    return null;
  }
}

function readChain(toks, i, b) {
  const parts = []; let j = i, star = false;
  while (j < b && isId(toks[j])) {
    parts.push(toks[j].v); j++;
    if (j < b && isOp(toks[j], '.')) {
      if (j + 1 < b && isOp(toks[j + 1], '.')) { parts.push(''); j += 2; continue; }
      if (j + 1 < b && isOp(toks[j + 1], '*')) { star = true; j += 2; break; }
      if (j + 1 < b && isId(toks[j + 1])) { j++; continue; }
    }
    break;
  }
  return { parts, next: j, star };
}

function splitTop(toks, a, b, delim = ',') {
  const out = []; let s = a;
  for (let j = a; j < b; j++) {
    const t = toks[j];
    if (t.t !== 'op') continue;
    if (t.v === '(') { if (t.m > j) j = t.m; continue; }
    if (t.v === delim) { out.push([s, j]); s = j + 1; }
  }
  out.push([s, b]);
  return out;
}

// first depth-0 index in [a,b) where pred(tok, j) is true (CASE..END aware); -1 if none
function findTop(toks, a, b, pred) {
  let cd = 0;
  for (let j = a; j < b; j++) {
    const t = toks[j];
    if (t.t === 'op' && t.v === '(') { if (t.m > j) j = t.m; continue; }
    if (t.t === 'id') {
      if (t.u === 'CASE') { cd++; continue; }
      if (t.u === 'END' && cd > 0) { cd--; continue; }
    }
    if (cd === 0 && pred(t, j)) return j;
  }
  return -1;
}

function newCtx(sql, file, opts, catalog) {
  const ctx = {
    sql, file, opts, catalog, reg: opts._reg,
    out: opts._out, obj: null, objShort: '(script-level: ' + file + ')', objType: 'script',
    vars: new Map(), strVars: new Map(), params: new Set(), cursors: new Map(), tvfs: opts._tvfs,
    dyn: 0, depth: 0,
    L(t, c) { return leaf(this.reg.get(t), this.reg.get(c, t + SEP + c)); }
  };
  return ctx;
}
function leaf(t, c) { return t + SEP + c; }

function exprText(ctx, toks, a, b, max = 400) {
  if (b <= a || !toks[a] || !toks[b - 1]) return '';
  let s = ctx.sql.slice(toks[a].pos, toks[b - 1].end).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function addReview(ctx, stmt, line, reason, snippet, severity) {
  ctx.out.review.push({
    SourceFile: ctx.file, Procedure: ctx.objShort, StatementType: stmt, LineNumber: line || 0,
    Severity: severity || 'warning', Reason: reason, Snippet: (snippet || '').replace(/\s+/g, ' ').trim().slice(0, 240)
  });
}

// canonical id for a physical object (table/view/temp/var). Temps and vars are scoped to the owning object.
function objId(ctx, parts) {
  const p = parts.slice();
  const last = p[p.length - 1] || '';
  if (/^__DYN_\d+__$/.test(last)) return ctx.reg.get('(dynamic table)');
  if (last[0] === '#' && last[1] === '#') return ctx.reg.get(last);
  if (last[0] === '#' || last[0] === '@') return ctx.reg.get(last + ' (' + scopeTag(ctx) + ')');
  if (p.length === 1) p.unshift(ctx.opts.defaultSchema);
  else if (p.length >= 3 && p[p.length - 2] === '') p[p.length - 2] = ctx.opts.defaultSchema;
  return ctx.reg.get(p.join('.'));
}
const scopeTag = ctx => (ctx.objType === 'script' ? ctx.file : ctx.objShort);
const isTempId = id => /^[#@]/.test(id);

function catalogCols(ctx, id) {
  const k = id.toLowerCase();
  const e = ctx.out.schemas.get(k) || ctx.catalog.get(k);
  return e && e.cols && e.cols.length ? e.cols : null;
}

function registerSchema(ctx, id, cols, kind) {
  const k = id.toLowerCase();
  const cur = ctx.out.schemas.get(k);
  if (!cur) ctx.out.schemas.set(k, { name: id, kind: kind || 'table', cols: cols.slice() });
  else {
    const have = new Set(cur.cols.map(c => c.toLowerCase()));
    cols.forEach(c => { if (!have.has(c.toLowerCase())) cur.cols.push(c); });
  }
}

// emit lineage rows: every leaf in `leaves` feeds tgtTable.tgtCol
function emit(ctx, leaves, tgtTable, tgtCol, o) {
  tgtTable = ctx.reg.get(tgtTable);
  const dn0 = s => /^__DYN_\d+__$/.test(s) ? '(dynamic)' : s;
  const dn = s => /^__DYN_\d+__$/.test(s) ? '(dynamic)' : s;
  tgtCol = dn(tgtCol);
  const kind = o.kind || 'expression';
  const conf = ctx.dyn > 0 ? 'dynamic' : (o.conf || 'high');
  const tgtColD = ctx.reg.get(tgtCol, tgtTable + SEP + tgtCol);
  const complexity = o.complexity || (kind === 'direct' || kind === 'cast' ? 'Direct' : kind === 'constant' ? 'Constant/Literal' : 'Transformed/Expression');
  for (const l of leaves) {
    const st = leafT(l), sc = dn(leafC(l));
    const unresolved = st === '(unresolved)' || sc === '*' || conf === 'dynamic' || conf === 'ambiguous';
    ctx.out.rows.push({
      SourceFile: ctx.file, Procedure: ctx.objShort, StatementType: o.stmt, LineNumber: o.line || 0,
      TargetTable: tgtTable, TargetColumn: tgtColD, SourceTable: st, SourceColumn: sc,
      Expression: o.expr || '', Complexity: sc === '*' ? 'Unresolved - SELECT * needs schema' : complexity,
      NeedsReview: unresolved, TransformKind: kind, EdgeKind: o.edge || 'direct',
      Confidence: conf, ObjectType: ctx.objType
    });
  }
}

// ===================== 03 EXPRESSIONS & COLUMN RESOLUTION =====================

const newInd = () => ({ filter: new Set(), join: new Set(), group: new Set() });
function mergeInd(dst, src) { if (!src) return; for (const k of ['filter', 'join', 'group']) src[k].forEach(x => dst[k].add(x)); }
const newAcc = () => ({ leaves: new Set(), kinds: new Set(), ind: newInd(), consts: false, vars: new Set(), rows: false, amb: false, unres: false });

// find the source (in scope chain) that owns a physical table id
function findById(scope, id) {
  const k = id.toLowerCase();
  for (let s = scope; s; s = s.parent) for (const x of s.list) if (x.id && x.id.toLowerCase() === k) return x;
  return null;
}

function resolveRef(ctx, parts, scope, acc) {
  const col = parts[parts.length - 1];
  const add = set => set.forEach(l => acc.leaves.add(l));
  if (parts.length === 1) {
    for (let s = scope; s; s = s.parent) {
      if (!s.list.length) continue;
      const known = s.list.filter(x => x.has(col) === true);
      const cand = known.length ? known : s.list.filter(x => x.has(col) === null);
      if (!cand.length) continue;
      if (cand.length > 1) acc.amb = true;
      cand.forEach(x => add(x.resolve(ctx, col)));
      return;
    }
    acc.unres = true; acc.leaves.add(ctx.L('(unresolved)', col)); return;
  }
  const q = parts[parts.length - 2];
  let src = scope.find(q);
  if (!src && parts.length >= 3) src = findById(scope, objId(ctx, parts.slice(0, -1)));
  if (!src && parts.length === 2) { const id = objId(ctx, [q]); src = findById(scope, id); }
  if (src) { add(src.resolve(ctx, col)); return; }
  acc.unres = true; acc.leaves.add(ctx.L('(unresolved)', parts.join('.')));
}

function varRef(ctx, tok, acc) {
  const k = tok.v.toLowerCase();
  if (k.startsWith('@@')) { acc.consts = true; acc.kinds.add('function'); return; }
  if (ctx.vars.has(k)) { ctx.vars.get(k).forEach(l => acc.leaves.add(l)); acc.kinds.add('variable'); return; }
  if (ctx.params.has(k)) { acc.leaves.add(ctx.L('Params:' + ctx.objShort, tok.v)); return; }
  acc.vars.add(tok.v);
}

function walkExpr(ctx, toks, a, b, scope, acc) {
  let j = a;
  while (j < b) {
    const t = toks[j];
    if (t.t === 'op') {
      if (t.v === '(') {
        const m = t.m;
        if (m < 0 || m > b) { j++; continue; }
        if (isKw(toks[j + 1], 'SELECT', 'WITH')) {
          const q = analyzeQueryExpr(ctx, toks, j + 1, m, scope);
          acc.kinds.add('subquery');
          if (q.cols[0]) q.cols[0].leaves.forEach(l => acc.leaves.add(l));
          mergeInd(acc.ind, q.ind);
          if (q.amb) acc.amb = true;
        } else walkExpr(ctx, toks, j + 1, m, scope, acc);
        j = m + 1; continue;
      }
      j++; continue;
    }
    if (t.t === 'var') { varRef(ctx, t, acc); j++; continue; }
    if (t.t === 'str' || t.t === 'num') { acc.consts = true; j++; continue; }
    if (t.t === 'id' || t.t === 'qid') {
      if (t.t === 'id') {
        if (t.u === 'CASE') { acc.kinds.add('case'); j++; continue; }
        if (t.u === 'GROUPING' && isKw(toks[j + 1], 'SETS')) { j += 2; continue; }
        if (EXPR_WORDS.has(t.u)) { j++; continue; }
      }
      const ch = readChain(toks, j, b);
      const nx = ch.next;
      if (ch.parts.length === 1 && /^__DYN_\d+__$/.test(ch.parts[0])) { acc.consts = true; j = nx; continue; }
      if (isOp(toks[nx], '(') && toks[nx].m > nx && toks[nx].m <= b) { j = walkCall(ctx, toks, ch, nx, b, scope, acc); continue; }
      if (ch.parts.length === 1 && t.t === 'id' && NILADIC.has(t.u)) { acc.kinds.add('function'); acc.consts = true; j = nx; continue; }
      if (ch.star) { acc.rows = true; j = nx; continue; }
      resolveRef(ctx, ch.parts, scope, acc);
      j = nx; continue;
    }
    j++;
  }
}

function walkCall(ctx, toks, ch, nx, b, scope, acc) {
  const U = ch.parts[ch.parts.length - 1].toUpperCase();
  const m = toks[nx].m, a2 = nx + 1;
  if (ch.parts.length >= 2 && XML_METHODS.has(U)) {
    resolveRef(ctx, ch.parts.slice(0, -1), scope, acc); acc.kinds.add('xml');
  } else if (U === 'CAST' || U === 'TRY_CAST' || U === 'PARSE' || U === 'TRY_PARSE') {
    const k = findTop(toks, a2, m, t => isKw(t, 'AS'));
    walkExpr(ctx, toks, a2, k < 0 ? m : k, scope, acc); acc.kinds.add('cast');
  } else if (U === 'CONVERT' || U === 'TRY_CONVERT') {
    const parts = splitTop(toks, a2, m);
    parts.slice(1).forEach(r => walkExpr(ctx, toks, r[0], r[1], scope, acc)); acc.kinds.add('cast');
  } else if (DATEPART_FIRST.has(U)) {
    splitTop(toks, a2, m).slice(1).forEach(r => walkExpr(ctx, toks, r[0], r[1], scope, acc)); acc.kinds.add('function');
  } else if (AGG.has(U) && ch.parts.length === 1) {
    if (a2 + 1 === m && isOp(toks[a2], '*')) acc.rows = true; else walkExpr(ctx, toks, a2, m, scope, acc);
    acc.kinds.add('aggregate');
  } else if (WINFN.has(U) && ch.parts.length === 1) {
    walkExpr(ctx, toks, a2, m, scope, acc); acc.kinds.add('window');
  } else {
    walkExpr(ctx, toks, a2, m, scope, acc);
    acc.kinds.add(/^(JSON_|OPENJSON|ISJSON)/.test(U) ? 'json' : 'function');
  }
  // trailing WITHIN GROUP (...) / FILTER (...) / OVER (...)
  let j = m + 1;
  for (;;) {
    if (isKw(toks[j], 'WITHIN') && isKw(toks[j + 1], 'GROUP') && isOp(toks[j + 2], '(')) { walkExpr(ctx, toks, j + 3, toks[j + 2].m, scope, acc); j = toks[j + 2].m + 1; continue; }
    if (isKw(toks[j], 'FILTER') && isOp(toks[j + 1], '(')) { walkExpr(ctx, toks, j + 2, toks[j + 1].m, scope, acc); j = toks[j + 1].m + 1; continue; }
    if (isKw(toks[j], 'OVER')) {
      acc.kinds.add('window');
      if (isOp(toks[j + 1], '(') && toks[j + 1].m > 0) { walkExpr(ctx, toks, j + 2, toks[j + 1].m, scope, acc); j = toks[j + 1].m + 1; } else j += 2;
      continue;
    }
    break;
  }
  return j;
}

// Is [a,b) just one column reference (optionally wrapped in parentheses)?
function isPlainRef(toks, a, b) {
  while (isOp(toks[a], '(') && toks[a].m === b - 1) { a++; b--; }
  if (a >= b || !isId(toks[a])) return false;
  if (toks[a].t === 'id' && EXPR_WORDS.has(toks[a].u)) return false;
  const ch = readChain(toks, a, b);
  return ch.next === b && !ch.star;
}
function wholeCall(toks, a, b, names) {
  return isKw(toks[a], ...names) && isOp(toks[a + 1], '(') && toks[a + 1].m === b - 1;
}

// Turn an accumulated expression into {leaves, kind}
function finishExpr(ctx, toks, a, b, acc, scope) {
  const K = acc.kinds;
  const plain = isPlainRef(toks, a, b);
  let kind;
  if (K.has('aggregate')) kind = 'aggregate';
  else if (K.has('window')) kind = 'window';
  else if (K.has('case')) kind = 'case';
  else if (K.has('subquery')) kind = 'subquery';
  else if (K.has('xml') || K.has('json')) kind = K.has('xml') ? 'xml' : 'json';
  else if (K.has('function')) kind = 'function';
  else if (K.has('cast') && wholeCall(toks, a, b, ['CAST', 'TRY_CAST', 'CONVERT', 'TRY_CONVERT'])) kind = 'cast';
  else if (plain || (K.has('variable') && acc.leaves.size === 1 && b - a === 1)) kind = 'direct';
  else if (!acc.leaves.size && !acc.rows) kind = 'constant';
  else kind = 'expression';
  const leaves = new Set(acc.leaves);
  if (acc.rows && scope) {
    for (const s of scope.list) {
      if (s.id) leaves.add(ctx.L(s.id, '[rows]'));
      else { const cs = s.columns(ctx); if (cs && cs[0]) cs[0].leaves.forEach(l => leaves.add(l)); }
    }
  }
  if (!leaves.size) {
    const label = exprText(ctx, toks, a, b, 40) || 'NULL';
    leaves.add(ctx.L(acc.vars.size ? '(variable)' : '(literal)', label));
    if (kind !== 'constant' && !K.size) kind = 'constant';
    if (kind === 'expression') kind = 'constant';
  }
  return { leaves, kind };
}

// ===================== 04 QUERIES: SELECT / FROM / CTE / set operations =====================

const HINTS = new Set(['NOLOCK', 'READUNCOMMITTED', 'READCOMMITTED', 'REPEATABLEREAD', 'SERIALIZABLE', 'HOLDLOCK', 'UPDLOCK', 'XLOCK', 'ROWLOCK', 'PAGLOCK', 'TABLOCK', 'TABLOCKX', 'READPAST', 'NOWAIT', 'FORCESEEK', 'FORCESCAN', 'INDEX', 'NOEXPAND', 'SNAPSHOT']);
const JOINSTART = (toks, j) => {
  const t = toks[j]; if (!t || t.t !== 'id') return false;
  const u = t.u;
  if (u === 'JOIN' || u === 'INNER' || u === 'CROSS' || u === 'FULL' || u === 'NATURAL') return true;
  if (u === 'LEFT' || u === 'RIGHT') return isKw(toks[j + 1], 'JOIN', 'OUTER');
  if (u === 'OUTER') return isKw(toks[j + 1], 'APPLY', 'JOIN');
  return false;
};

function emitInd(ctx, ind, tgtTable, o) {
  if (!ctx.opts.indirect) return;
  for (const k of ['filter', 'join', 'group']) {
    if (ind[k].size) emit(ctx, ind[k], tgtTable, '[rows]', { stmt: o.stmt, line: o.line, expr: '(row ' + k + ')', kind: 'expression', edge: k, complexity: 'Indirect (' + k + ')', conf: 'high' });
  }
}

function skipOperand(toks, j) {
  const t = toks[j]; if (!t) return j;
  if (isId(t)) { const ch = readChain(toks, j, toks.length); j = ch.next; if (isOp(toks[j], '(') && toks[j].m > 0) j = toks[j].m + 1; return j; }
  if (isOp(t, '(') && t.m > 0) return t.m + 1;
  return j + 1;
}
function skipTemporal(toks, j) {
  if (isKw(toks[j], 'AS') && isKw(toks[j + 1], 'OF')) return skipOperand(toks, j + 2);
  if (isKw(toks[j], 'ALL')) return j + 1;
  if (isKw(toks[j], 'BETWEEN')) { j = skipOperand(toks, j + 1); if (isKw(toks[j], 'AND')) j = skipOperand(toks, j + 1); return j; }
  if (isKw(toks[j], 'FROM')) { j = skipOperand(toks, j + 1); if (isKw(toks[j], 'TO')) j = skipOperand(toks, j + 1); return j; }
  if (isKw(toks[j], 'CONTAINED')) { j += 2; if (isOp(toks[j], '(') && toks[j].m > 0) return toks[j].m + 1; }
  return j;
}
function skipTableMods(toks, j) {
  for (;;) {
    if (isKw(toks[j], 'WITH') && isOp(toks[j + 1], '(') && toks[j + 1].m > 0) { j = toks[j + 1].m + 1; continue; }
    if (isOp(toks[j], '(') && toks[j].m > 0 && toks[j + 1] && toks[j + 1].t === 'id' && HINTS.has(toks[j + 1].u)) { j = toks[j].m + 1; continue; }
    if (isKw(toks[j], 'TABLESAMPLE')) { j++; if (isKw(toks[j], 'SYSTEM')) j++; if (isOp(toks[j], '(') && toks[j].m > 0) j = toks[j].m + 1; if (isKw(toks[j], 'REPEATABLE')) { j++; if (isOp(toks[j], '(') && toks[j].m > 0) j = toks[j].m + 1; } continue; }
    if (isKw(toks[j], 'FOR') && isKw(toks[j + 1], 'SYSTEM_TIME')) { j = skipTemporal(toks, j + 2); continue; }
    return j;
  }
}
function readAlias(toks, j, b) {
  let alias = null, cols = null;
  if (isKw(toks[j], 'AS')) j++;
  if (j < b && isId(toks[j]) && !(toks[j].t === 'id' && FROM_STOP.has(toks[j].u))) { alias = toks[j].v; j++; }
  if (alias && isOp(toks[j], '(') && toks[j].m > j) {
    cols = splitTop(toks, j + 1, toks[j].m).map(r => toks[r[0]] ? toks[r[0]].v : '?'); j = toks[j].m + 1;
  }
  return { alias, cols, j };
}

function mkDerived(q, alias, colList) {
  const out = q.cols.map((c, i) => ({ name: colList && colList[i] ? colList[i] : c.name, leaves: c.leaves, star: c.star }));
  const s = new Src({ kind: 'derived', alias, out });
  s.ind = q.ind;
  return s;
}

function addSrc(scope, src, alias, parts, id) {
  if (alias) scope.add(alias, src);
  else {
    scope.add(parts ? parts[parts.length - 1] : null, src);
    if (id) scope.map.set(id.toLowerCase(), src);
    if (parts && parts.length > 1) scope.map.set(parts.slice(-2).join('.').toLowerCase(), src);
  }
}

function parseFactor(ctx, toks, i, b, scope, conds) {
  const t = toks[i];
  if (!t) return b;
  let j = i, src = null, alias = null, colList = null;

  if (isOp(t, '(')) {
    const m = t.m;
    if (m < 0 || m >= b + 1) return b;
    const n = toks[i + 1];
    if (isKw(n, 'SELECT', 'WITH')) {
      const q = analyzeQueryExpr(ctx, toks, i + 1, m, scope);
      const r = readAlias(toks, m + 1, b); j = r.j;
      src = mkDerived(q, r.alias, r.cols); alias = r.alias;
    } else if (isKw(n, 'VALUES')) {
      const rows = splitTop(toks, i + 2, m), cols = [];
      rows.forEach(r => {
        if (isOp(toks[r[0]], '(') && toks[r[0]].m > 0) {
          splitTop(toks, r[0] + 1, toks[r[0]].m).forEach((c, k) => {
            const acc = newAcc(); walkExpr(ctx, toks, c[0], c[1], scope, acc);
            (cols[k] = cols[k] || new Set()); acc.leaves.forEach(l => cols[k].add(l));
          });
        }
      });
      const r = readAlias(toks, m + 1, b); j = r.j; alias = r.alias;
      src = new Src({ kind: 'values', alias, out: cols.map((s, k) => ({ name: r.cols && r.cols[k] ? r.cols[k] : 'col' + (k + 1), leaves: s })) });
    } else {
      processFrom(ctx, toks, i + 1, m, scope, conds);   // parenthesised join group
      j = m + 1;
      return j;
    }
  } else if (isId(t) || t.t === 'var') {
    const ch = t.t === 'var' ? { parts: [t.v], next: i + 1, star: false } : readChain(toks, i, b);
    j = ch.next;
    const isCall = isOp(toks[j], '(') && toks[j].m > j && !(toks[j + 1] && toks[j + 1].t === 'id' && HINTS.has(toks[j + 1].u));
    if (isCall) return parseFuncSource(ctx, toks, ch, j, b, scope);
    j = skipTableMods(toks, j);
    const r = readAlias(toks, j, b); alias = r.alias; colList = r.cols; j = skipTableMods(toks, r.j);
    const parts = ch.parts;
    const cte = parts.length === 1 ? scope.findCte(parts[0]) : null;
    if (ctx.trigTable && parts.length === 1 && /^(inserted|deleted)$/i.test(parts[0])) {
      src = new Src({ kind: 'table', id: ctx.trigTable, cols: catalogCols(ctx, ctx.trigTable), alias });
      addSrc(scope, src, alias || parts[0], null, null);
      return wrapPivot(ctx, toks, j, b, scope, src);
    }
    if (cte) src = cte.make(alias || parts[0]);
    else {
      const id = objId(ctx, parts);
      src = new Src({ kind: 'table', id, cols: catalogCols(ctx, id), alias });
      if (colList) src.cols = colList;
      addSrc(scope, src, alias, parts, id);
      return wrapPivot(ctx, toks, j, b, scope, src);
    }
    addSrc(scope, src, alias, parts, null);
    if (!alias) scope.add(parts[0], src);
    return wrapPivot(ctx, toks, j, b, scope, src);
  } else return i + 1;

  addSrc(scope, src, alias, null, null);
  return wrapPivot(ctx, toks, j, b, scope, src);
}

// PIVOT / UNPIVOT applied to the factor just parsed
function wrapPivot(ctx, toks, j, b, scope, inner) {
  if (!isKw(toks[j], 'PIVOT', 'UNPIVOT') || !isOp(toks[j + 1], '(') || toks[j + 1].m < 0) return j;
  const isPivot = toks[j].u === 'PIVOT';
  const m = toks[j + 1].m, a2 = j + 2;
  const forIdx = findTop(toks, a2, m, t => isKw(t, 'FOR'));
  const inIdx = findTop(toks, a2, m, t => isKw(t, 'IN'));
  if (forIdx < 0 || inIdx < 0) return m + 1;
  const defs = new Map(), consumed = new Set();
  const acc1 = newAcc(); walkExpr(ctx, toks, a2, forIdx, scope, acc1);
  const acc2 = newAcc(); walkExpr(ctx, toks, forIdx + 1, inIdx, scope, acc2);
  [...acc1.leaves, ...acc2.leaves].forEach(l => consumed.add(leafC(l).toLowerCase()));
  const inList = (isOp(toks[inIdx + 1], '(') && toks[inIdx + 1].m > 0) ? splitTop(toks, inIdx + 2, toks[inIdx + 1].m) : [];
  if (isPivot) {
    const lv = new Set([...acc1.leaves, ...acc2.leaves]);
    inList.forEach(r => { if (toks[r[0]]) defs.set(toks[r[0]].v.toLowerCase(), { name: toks[r[0]].v, leaves: lv }); });
  } else {
    const lv = new Set();
    inList.forEach(r => { const a = newAcc(); walkExpr(ctx, toks, r[0], r[1], scope, a); a.leaves.forEach(l => { lv.add(l); consumed.add(leafC(l).toLowerCase()); }); });
    const vn = toks[a2] ? toks[a2].v : 'value', nn = toks[forIdx + 1] ? toks[forIdx + 1].v : 'name';
    defs.set(vn.toLowerCase(), { name: vn, leaves: lv });
    defs.set(nn.toLowerCase(), { name: nn, leaves: lv });
  }
  const r = readAlias(toks, m + 1, b);
  const ov = {
    has: c => defs.has(c.toLowerCase()) ? true : (consumed.has(c.toLowerCase()) ? false : inner.has(c)),
    resolve: c => defs.has(c.toLowerCase()) ? defs.get(c.toLowerCase()).leaves : inner.resolve(ctx, c),
    columns: () => {
      const base = inner.columns(ctx); if (!base) return null;
      return base.filter(x => !consumed.has(x.name.toLowerCase())).concat([...defs.values()]);
    }
  };
  const w = new Src({ kind: isPivot ? 'pivot' : 'unpivot', alias: r.alias, ov });
  scope.list = scope.list.filter(x => x !== inner);
  for (const [k, v] of [...scope.map]) if (v === inner) scope.map.delete(k);
  addSrc(scope, w, r.alias, null, null);
  return r.j;
}

function parseFuncSource(ctx, toks, ch, j, b, scope) {
  const U = ch.parts[ch.parts.length - 1].toUpperCase();
  const m = toks[j].m;
  const acc = newAcc();
  if (ch.parts.length >= 2 && XML_METHODS.has(U)) resolveRef(ctx, ch.parts.slice(0, -1), scope, acc);
  else walkExpr(ctx, toks, j + 1, m, scope, acc);
  let k = m + 1, names = null;
  if (isKw(toks[k], 'WITH') && isOp(toks[k + 1], '(') && toks[k + 1].m > 0) {
    names = splitTop(toks, k + 2, toks[k + 1].m).map(r => toks[r[0]] ? toks[r[0]].v : '?'); k = toks[k + 1].m + 1;
  }
  const r = readAlias(toks, k, b);
  if (!names && r.cols) names = r.cols;
  if (!names && (U === 'STRING_SPLIT')) names = ['value', 'ordinal'];
  if (!names && U === 'GENERATE_SERIES') names = ['value'];
  const id = objId(ctx, ch.parts);
  const ent = ctx.catalog.get(id.toLowerCase());
  let src;
  if (ent && ent.kind === 'function') src = new Src({ kind: 'table', id, cols: ent.cols, alias: r.alias });
  else {
    const extName = '(external) ' + ch.parts.join('.');
    const argL = acc.leaves;
    src = new Src({
      kind: 'func', alias: r.alias, ov: {
        has: c => names ? names.some(n => n.toLowerCase() === c.toLowerCase()) : null,
        resolve: c => argL.size ? new Set(argL) : new Set([ctx.L(extName, c)]),
        columns: () => names ? names.map(n => ({ name: n, leaves: argL.size ? new Set(argL) : new Set([ctx.L(extName, n)]) })) : null
      }
    });
    src.ind = null;
  }
  addSrc(scope, src, r.alias || ch.parts[ch.parts.length - 1], null, null);
  return skipTableMods(toks, r.j);
}

function processFrom(ctx, toks, a, b, scope, conds) {
  let i = a;
  while (i < b) {
    let ni = parseFactor(ctx, toks, i, b, scope, conds);
    i = ni > i ? ni : i + 1;
    for (;;) {
      if (i >= b) break;
      const t = toks[i];
      if (isOp(t, ',')) { i++; break; }
      if (JOINSTART(toks, i)) {
        while (i < b && !isKw(toks[i], 'JOIN', 'APPLY')) i++;
        i++;
        ni = parseFactor(ctx, toks, i, b, scope, conds);
        i = ni > i ? ni : i + 1;
        if (isKw(toks[i], 'ON')) {
          const s = i + 1;
          let e = findTop(toks, s, b, (tk, jj) => isOp(tk, ',') || JOINSTART(toks, jj));
          if (e < 0) e = b;
          conds.push([s, e]); i = e;
        }
        continue;
      }
      i++;
    }
  }
}

// ---------- select list helpers ----------
const OPERATOR_WORDS = new Set(['AND', 'OR', 'NOT', 'IS', 'IN', 'LIKE', 'BETWEEN', 'THEN', 'ELSE', 'WHEN', 'CASE', 'COLLATE', 'AS', 'BY', 'ON', 'ESCAPE', 'FROM', 'SELECT', 'DISTINCT', 'TOP', 'ALL', 'ANY', 'SOME', 'EXISTS', 'OVER', 'AT', 'ZONE']);
function operandEnd(t) {
  if (!t) return false;
  if (t.t === 'str' || t.t === 'num' || t.t === 'var' || t.t === 'qid') return true;
  if (t.t === 'op') return t.v === ')';
  return t.t === 'id' && !OPERATOR_WORDS.has(t.u);
}
// split "expr [AS] alias" / "alias = expr" → {ea, eb, name, assign}
function splitAlias(toks, a, b) {
  if (b - a >= 3 && toks[a].t === 'var' && toks[a + 1].t === 'op' && (toks[a + 1].v === '=' || toks[a + 1].v === '+=')) return { ea: a + 2, eb: b, name: toks[a].v, assign: toks[a + 1].v };
  if (b - a >= 3 && (isId(toks[a]) || toks[a].t === 'str') && isOp(toks[a + 1], '=') && !(toks[a].t === 'id' && EXPR_WORDS.has(toks[a].u))) return { ea: a + 2, eb: b, name: toks[a].v };
  const asI = (() => { let r = -1; findTop(toks, a, b, (t, j) => { if (isKw(t, 'AS')) r = j; return false; }); return r; })();
  if (asI > a && b - asI === 2 && (isId(toks[asI + 1]) || toks[asI + 1].t === 'str')) return { ea: a, eb: asI, name: toks[asI + 1].v };
  if (b - a >= 2) {
    const L = toks[b - 1], P = toks[b - 2];
    if ((L.t === 'qid' || (L.t === 'id' && !ALIAS_BAD.has(L.u) && !EXPR_WORDS.has(L.u))) && operandEnd(P) && !isOp(P, '.')) return { ea: a, eb: b - 1, name: L.v };
  }
  return { ea: a, eb: b, name: null };
}

function analyzeSelectItem(ctx, toks, a, b, scope, idx, out, assigns) {
  // star forms
  if (b - a === 1 && isOp(toks[a], '*')) { scope.list.forEach(s => expandStar(ctx, s, out)); return; }
  if (isId(toks[a])) {
    const ch = readChain(toks, a, b);
    if (ch.star && ch.next === b) {
      const q = ch.parts[ch.parts.length - 1];
      const src = scope.find(q) || findById(scope, objId(ctx, ch.parts));
      if (src) expandStar(ctx, src, out); else out.push({ name: '*', leaves: new Set([ctx.L('(unresolved)', ch.parts.join('.') + '.*')]), kind: 'direct', expr: ch.parts.join('.') + '.*', star: null });
      return;
    }
  }
  const sp = splitAlias(toks, a, b);
  const acc = newAcc();
  walkExpr(ctx, toks, sp.ea, sp.eb, scope, acc);
  if (sp.assign) {   // SELECT @v = expr
    const k = sp.name.toLowerCase();
    const fin = finishExpr(ctx, toks, sp.ea, sp.eb, acc, scope);
    const real = new Set([...fin.leaves].filter(l => leafT(l) !== '(literal)'));
    if (sp.assign === '+=' && ctx.vars.has(k)) ctx.vars.get(k).forEach(l => real.add(l));
    assigns.push({ name: sp.name, leaves: real, expr: exprText(ctx, toks, sp.ea, sp.eb) });
    return;
  }
  const fin = finishExpr(ctx, toks, sp.ea, sp.eb, acc, scope);
  let name = sp.name;
  if (!name && isPlainRef(toks, sp.ea, sp.eb)) { let x = sp.ea; while (isOp(toks[x], '(')) x++; name = readChain(toks, x, sp.eb).parts.pop(); }
  if (!name) name = '(col' + (idx + 1) + ')';
  mergeInd(scope.ind, acc.ind);
  out.push({ name, leaves: fin.leaves, kind: fin.kind, expr: exprText(ctx, toks, sp.ea, sp.eb), amb: acc.amb, unres: acc.unres, star: null });
}

function expandStar(ctx, src, out) {
  const cols = src.columns(ctx);
  if (cols) { cols.forEach(c => out.push({ name: c.name, leaves: c.leaves, kind: 'direct', expr: (src.alias || src.id || '') + '.' + c.name, star: null })); return; }
  const lf = src.id ? ctx.L(src.id, '*') : (src.ov ? [...src.ov.resolve('*')][0] : ctx.L('(unresolved)', '*'));
  out.push({ name: '*', leaves: new Set([lf]), kind: 'direct', expr: (src.alias || src.id || '') + '.*', star: src });
}

function analyzeQuerySpec(ctx, toks, a, b, parent) {
  const scope = new Scope(parent);
  const pos = {};
  let cd = 0;
  for (let j = a + 1; j < b; j++) {
    const t = toks[j];
    if (isOp(t, '(')) { if (t.m > j) j = t.m; continue; }
    if (t.t !== 'id') continue;
    if (t.u === 'CASE') { cd++; continue; }
    if (t.u === 'END' && cd > 0) { cd--; continue; }
    if (cd) continue;
    const u = t.u;
    if (u === 'INTO' && pos.FROM === undefined && pos.INTO === undefined) pos.INTO = j;
    else if (u === 'FROM' && pos.FROM === undefined) pos.FROM = j;
    else if (u === 'WHERE' && pos.WHERE === undefined && pos.FROM !== undefined) pos.WHERE = j;
    else if (u === 'GROUP' && isKw(toks[j + 1], 'BY') && pos.GROUP === undefined) pos.GROUP = j;
    else if (u === 'HAVING' && pos.HAVING === undefined) pos.HAVING = j;
    else if (u === 'WINDOW' && pos.FROM !== undefined && pos.WINDOW === undefined && isId(toks[j + 1]) && isKw(toks[j + 2], 'AS')) pos.WINDOW = j;
    else if (u === 'ORDER' && isKw(toks[j + 1], 'BY') && pos.ORDER === undefined) pos.ORDER = j;
    else if (u === 'OFFSET' && pos.OFFSET === undefined && pos.FROM !== undefined) pos.OFFSET = j;
    else if (u === 'FOR' && isKw(toks[j + 1], 'XML', 'JSON', 'BROWSE') && pos.FOR === undefined) pos.FOR = j;
    else if (u === 'OPTION' && isOp(toks[j + 1], '(') && pos.OPTION === undefined) pos.OPTION = j;
  }
  const ps = Object.entries(pos).sort((x, y) => x[1] - y[1]);
  const endOf = k => { const i = ps.findIndex(p => p[0] === k); return i >= 0 && i + 1 < ps.length ? ps[i + 1][1] : b; };
  const listEnd = ps.length ? ps[0][1] : b;

  let s = a + 1;
  if (isKw(toks[s], 'DISTINCT', 'ALL')) s++;
  if (isKw(toks[s], 'TOP')) {
    s++; if (isOp(toks[s], '(') && toks[s].m > 0) s = toks[s].m + 1; else s++;
    if (isKw(toks[s], 'PERCENT')) s++;
    if (isKw(toks[s], 'WITH') && isKw(toks[s + 1], 'TIES')) s += 2;
  }

  const joinConds = [];
  if (pos.FROM !== undefined) processFrom(ctx, toks, pos.FROM + 1, endOf('FROM'), scope, joinConds);

  const cols = [], assigns = [];
  if (s < listEnd) splitTop(toks, s, listEnd).forEach((r, idx) => { if (r[1] > r[0]) analyzeSelectItem(ctx, toks, r[0], r[1], scope, idx, cols, assigns); });

  const ind = newInd();
  joinConds.forEach(r => { const acc = newAcc(); walkExpr(ctx, toks, r[0], r[1], scope, acc); acc.leaves.forEach(l => ind.join.add(l)); mergeInd(ind, acc.ind); });
  for (const [k, kind] of [['WHERE', 'filter'], ['HAVING', 'filter']]) {
    if (pos[k] !== undefined) { const acc = newAcc(); walkExpr(ctx, toks, pos[k] + 1, endOf(k), scope, acc); acc.leaves.forEach(l => ind[kind].add(l)); mergeInd(ind, acc.ind); }
  }
  if (pos.GROUP !== undefined) {
    const acc = newAcc(); walkExpr(ctx, toks, pos.GROUP + 2, endOf('GROUP'), scope, acc); acc.leaves.forEach(l => ind.group.add(l));
  }
  mergeInd(ind, scope.ind);

  let into = null;
  if (pos.INTO !== undefined) into = [pos.INTO + 1, endOf('INTO')];
  return { cols, ind, into, assigns, amb: cols.some(c => c.amb), scope };
}

function splitSetOps(toks, a, b) {
  const parts = []; let s = a;
  for (let j = a; j < b; j++) {
    const t = toks[j];
    if (isOp(t, '(')) { if (t.m > j) j = t.m; continue; }
    if (t.t === 'id' && (t.u === 'UNION' || t.u === 'INTERSECT' || t.u === 'EXCEPT')) {
      parts.push([s, j]); let k = j + 1; if (isKw(toks[k], 'ALL')) k++; s = k; j = k - 1;
    }
  }
  parts.push([s, b]);
  return parts;
}

function analyzeQueryExpr(ctx, toks, a, b, parent) {
  if (ctx.depth > 40) return { cols: [], ind: newInd(), into: null, assigns: [], amb: false };
  ctx.depth++;
  try {
    while (b > a && isOp(toks[b - 1], ';')) b--;
    while (isOp(toks[a], '(') && toks[a].m === b - 1) { a++; b--; while (b > a && isOp(toks[b - 1], ';')) b--; }
    let scope = parent;
    if (isKw(toks[a], 'WITH') && !isOp(toks[a + 1], '(')) { const r = parseCtes(ctx, toks, a, b, parent); scope = r.scope; a = r.bodyStart; }
    const branches = splitSetOps(toks, a, b).map(([s, e]) => {
      while (isOp(toks[s], '(') && toks[s].m === e - 1) { s++; e--; }
      if (isKw(toks[s], 'SELECT')) return analyzeQuerySpec(ctx, toks, s, e, scope);
      if (isKw(toks[s], 'WITH')) return analyzeQueryExpr(ctx, toks, s, e, scope);
      return { cols: [], ind: newInd(), into: null, assigns: [], amb: false };
    });
    const first = branches[0];
    if (branches.length === 1) return first;
    const cols = first.cols.map(c => ({ ...c, leaves: new Set(c.leaves), kind: c.kind === 'direct' ? 'direct' : c.kind }));
    const ind = newInd(); mergeInd(ind, first.ind);
    branches.slice(1).forEach(br => {
      br.cols.forEach((c, i) => { if (cols[i]) c.leaves.forEach(l => cols[i].leaves.add(l)); });
      mergeInd(ind, br.ind);
    });
    return { cols, ind, into: first.into, assigns: first.assigns, amb: cols.some(c => c.amb), union: true };
  } finally { ctx.depth--; }
}

// ---------- CTEs ----------
function parseCtes(ctx, toks, a, b, parent) {
  const scope = new Scope(parent);
  let j = a + 1;
  if (isKw(toks[j], 'XMLNAMESPACES') && isOp(toks[j + 1], '(')) { j = toks[j + 1].m + 1; if (isOp(toks[j], ',')) j++; }
  for (;;) {
    if (!isId(toks[j]) || j >= b) break;
    const name = toks[j].v; j++;
    let colList = null;
    if (isOp(toks[j], '(') && toks[j].m > 0) { colList = splitTop(toks, j + 1, toks[j].m).map(r => toks[r[0]].v); j = toks[j].m + 1; }
    if (!isKw(toks[j], 'AS')) break;
    j++;
    if (!(isOp(toks[j], '(') && toks[j].m > 0)) break;
    const bs = j + 1, be = toks[j].m; j = be + 1;
    try { defineCte(ctx, toks, name, colList, bs, be, scope); }
    catch (e) { addReview(ctx, 'CTE-DEFINITION', toks[bs] ? toks[bs].line : 0, "Could not analyse CTE '" + name + "': " + e.message, exprText(ctx, toks, bs, be, 200), 'error'); }
    if (isOp(toks[j], ',')) { j++; continue; }
    break;
  }
  return { scope, bodyStart: j };
}

function defineCte(ctx, toks, name, colList, bs, be, scope) {
  const cteId = ctx.reg.get('CTE:' + name + ' (' + scopeTag(ctx) + ')');
  const line = toks[bs] ? toks[bs].line : 0;
  let selfRef = false;
  for (let k = bs; k < be; k++) {
    const t = toks[k];
    if (isId(t) && t.v.toLowerCase() === name.toLowerCase() && !isOp(toks[k - 1], '.') && !isOp(toks[k + 1], '.') && (isKw(toks[k - 1], 'FROM', 'JOIN', 'APPLY') || isOp(toks[k - 1], ','))) { selfRef = true; break; }
  }
  if (selfRef) {
    const u = findTop(toks, bs, be, t => isKw(t, 'UNION'));
    const anchor = analyzeQueryExpr(ctx, toks, bs, u > 0 ? u : be, scope);
    const names0 = anchor.cols.map((c, i) => colList && colList[i] ? colList[i] : c.name);
    scope.ctes.set(name.toLowerCase(), { make: alias => new Src({ kind: 'table', id: cteId, cols: names0, alias }) });
  }
  const res = analyzeQueryExpr(ctx, toks, bs, be, scope);
  const names = res.cols.map((c, i) => colList && colList[i] ? colList[i] : c.name);
  const hasStar = res.cols.some(c => c.star);
  const materialize = ctx.opts.materializeCtes && (!hasStar || selfRef);
  if (materialize) {
    res.cols.forEach((c, i) => emit(ctx, c.leaves, cteId, names[i], { stmt: 'CTE-DEFINITION', line, expr: c.expr, kind: c.kind, conf: c.amb ? 'ambiguous' : 'high' }));
    emitInd(ctx, res.ind, cteId, { stmt: 'CTE-DEFINITION', line });
    registerSchema(ctx, cteId, names, 'cte');
    scope.ctes.set(name.toLowerCase(), { make: alias => new Src({ kind: 'table', id: cteId, cols: names, alias }) });
  } else {
    const q = { cols: res.cols.map((c, i) => ({ ...c, name: names[i] })), ind: res.ind };
    scope.ctes.set(name.toLowerCase(), { make: alias => mkDerived(q, alias, null) });
  }
  if (selfRef) addReview(ctx, 'CTE-DEFINITION', line, "Recursive CTE '" + name + "': lineage captured as a self-referencing node (iteration depth is not modelled)", '', 'info');
}

// ===================== 05 DML STATEMENTS =====================

const STARTERS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'CREATE', 'ALTER', 'DROP', 'DECLARE', 'SET', 'EXEC', 'EXECUTE', 'TRUNCATE', 'IF', 'ELSE', 'WHILE', 'BEGIN', 'END', 'RETURN', 'PRINT', 'FETCH', 'OPEN', 'CLOSE', 'DEALLOCATE', 'RAISERROR', 'THROW', 'COMMIT', 'ROLLBACK', 'USE', 'GRANT', 'REVOKE', 'DENY', 'WAITFOR', 'GOTO', 'BREAK', 'CONTINUE', 'BACKUP', 'RESTORE', 'WITH', 'SAVE', 'KILL', 'DBCC']);

// Statement end: T-SQL semicolons are optional, so we also stop at the next statement-starting keyword
function findStmtEnd(toks, i, b, kind) {
  let cd = 0, seenSel = kind === 'select', seenSet = false, seenExec = false, seenOffset = false;
  for (let j = i + 1; j < b; j++) {
    const t = toks[j];
    if (t.t === 'go') return j;
    if (t.t === 'op') { if (t.v === '(') { if (t.m > j) j = t.m; continue; } if (t.v === ';') return j; continue; }
    if (t.t !== 'id') continue;
    const u = t.u;
    if (u === 'CASE') { cd++; continue; }
    if (u === 'END' && cd > 0) { cd--; continue; }
    if (cd > 0) continue;
    if (u === 'OFFSET') seenOffset = true;
    if (!STARTERS.has(u)) continue;
    const prev = toks[j - 1];
    if (kind === 'with' && ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(u) && !seenSel) { kind = u.toLowerCase(); seenSel = (u === 'SELECT'); continue; }
    switch (u) {
      case 'SELECT':
        if (isKw(prev, 'UNION', 'ALL', 'INTERSECT', 'EXCEPT') || isOp(prev, '(')) continue;
        if (!seenSel && (kind === 'insert' || kind === 'create' || kind === 'declare')) { seenSel = true; continue; }
        return j;
      case 'WITH':
        if (isOp(toks[j + 1], '(') || kind === 'create' || (kind === 'with' && !seenSel)) continue;
        if (isKw(prev, 'ALL', 'UNION')) continue;
        return j;
      case 'INSERT': case 'UPDATE': case 'DELETE':
        if (kind === 'merge') continue;
        if (isKw(prev, 'ON', 'FOR', 'OF', 'AFTER', 'OR')) continue;
        return j;
      case 'SET':
        if (kind === 'merge') continue;
        if (kind === 'update' && !seenSet) { seenSet = true; continue; }
        return j;
      case 'EXEC': case 'EXECUTE':
        if (kind === 'insert' && !seenExec) { seenExec = true; continue; }
        return j;
      case 'FETCH':
        if (isKw(toks[j + 1], 'NEXT', 'FIRST') && seenOffset) continue;
        return j;
      case 'END': return j;
      default: return j;
    }
  }
  return b;
}

function parseStatements(ctx, toks, a, b, pscope) {
  let i = a;
  while (i < b) {
    const t = toks[i];
    if (t.t === 'go') { resetBatch(ctx); i++; continue; }
    if (isOp(t, '(') && t.m > i) { i = t.m + 1; continue; }
    if (t.t !== 'id') { i++; continue; }
    let kind = null;
    switch (t.u) {
      case 'SELECT': kind = 'select'; break;
      case 'INSERT': kind = 'insert'; break;
      case 'UPDATE': kind = 'update'; break;
      case 'DELETE': kind = 'delete'; break;
      case 'MERGE': kind = 'merge'; break;
      case 'WITH': if (isOp(toks[i + 1], '(')) { i++; continue; } kind = 'with'; break;
      case 'DECLARE': kind = 'declare'; break;
      case 'SET': kind = 'set'; break;
      case 'EXEC': case 'EXECUTE': kind = 'exec'; break;
      case 'TRUNCATE': kind = 'truncate'; break;
      case 'FETCH': kind = 'fetch'; break;
      case 'CREATE': case 'ALTER': {
        let ni = i;
        try { ni = handleCreate(ctx, toks, i, b); }
        catch (e) { addReview(ctx, 'CREATE', t.line, 'Parser error: ' + e.message, exprText(ctx, toks, i, Math.min(b, i + 12), 160), 'error'); ni = findStmtEnd(toks, i, b, 'create'); }
        i = Math.max(ni, i + 1); continue;
      }
      default: i++; continue;
    }
    const end = findStmtEnd(toks, i, b, kind);
    try { STMT[kind](ctx, toks, i, end, pscope); }
    catch (e) { addReview(ctx, kind.toUpperCase(), t.line, 'Parser error: ' + e.message, exprText(ctx, toks, i, Math.min(end, i + 14), 200), 'error'); }
    i = Math.max(end, i + 1);
  }
}

function resetBatch(ctx) { ctx.vars = new Map(); ctx.strVars = new Map(); ctx.cursors = new Map(); }

function readTarget(ctx, toks, j, end) {
  const t = toks[j];
  if (!t) return null;
  const mk = (parts, next) => { let _id = null; return { parts, next, get id() { return _id || (_id = objId(ctx, parts)); } }; };
  if (t.t === 'var') return mk([t.v], j + 1);
  if (!isId(t)) return null;
  const ch = readChain(toks, j, end);
  if (!ch.parts.length) return null;
  return mk(ch.parts, ch.next);
}

function writeQuery(ctx, id, tcols, q, stmt, line) {
  const names = tcols || catalogCols(ctx, id);
  let star = false;
  q.cols.forEach((c, i) => {
    if (c.name === '*' && c.star) star = true;
    const tn = c.name === '*' ? '*' : ((names && names[i]) || c.name);
    emit(ctx, c.leaves, id, tn, { stmt, line, expr: c.expr, kind: c.kind, conf: c.amb ? 'ambiguous' : 'high' });
  });
  if (star) addReview(ctx, stmt, line, 'SELECT * feeding ' + id + ' - source column list unknown. Include the source CREATE TABLE/VIEW scripts or load a schema CSV to expand it.', '', 'warning');
  emitInd(ctx, q.ind, id, { stmt, line });
  return names;
}

function registerFromQuery(ctx, id, q, kind) {
  if (q.cols.some(c => c.star)) return;
  registerSchema(ctx, id, q.cols.map(c => c.name), kind);
}

function handleOutput(ctx, toks, a, b, scope, tgtSrc, stmt) {
  // OUTPUT item,... [INTO target [(cols)]]
  const intoIdx = findTop(toks, a, b, t => isKw(t, 'INTO'));
  const itemsEnd = intoIdx < 0 ? b : intoIdx;
  if (intoIdx < 0) return;
  const outScope = new Scope(scope);
  outScope.add('inserted', tgtSrc); outScope.add('deleted', tgtSrc);
  const tg = readTarget(ctx, toks, intoIdx + 1, b);
  if (!tg) return;
  let tcols = null, j = tg.next;
  if (isOp(toks[j], '(') && toks[j].m > 0) { tcols = splitTop(toks, j + 1, toks[j].m).map(r => toks[r[0]].v); }
  const cols = [];
  splitTop(toks, a, itemsEnd).forEach((r, idx) => { if (r[1] > r[0]) analyzeSelectItem(ctx, toks, r[0], r[1], outScope, idx, cols, []); });
  const names = tcols || catalogCols(ctx, tg.id);
  cols.forEach((c, i) => emit(ctx, c.leaves, tg.id, (names && names[i]) || c.name, { stmt: 'OUTPUT-INTO', line: toks[a].line, expr: c.expr, kind: c.kind }));
  if (isTempId(tg.id) && !names) registerSchema(ctx, tg.id, cols.map(c => c.name), 'temp');
}

const STMT = {};

STMT.select = function (ctx, toks, i, end, pscope) {
  const line = toks[i].line;
  const q = analyzeQueryExpr(ctx, toks, i, end, pscope || null);
  applyAssigns(ctx, q);
  if (q.into) {
    const tg = readTarget(ctx, toks, q.into[0], q.into[1]);
    if (tg) {
      writeQuery(ctx, tg.id, null, q, 'SELECT-INTO', line);
      registerFromQuery(ctx, tg.id, q, isTempId(tg.id) ? 'temp' : 'table');
    }
  }
};

function applyAssigns(ctx, q) {
  (q.assigns || []).forEach(a => {
    const k = a.name.toLowerCase();
    ctx.vars.set(k, a.leaves);
  });
}

STMT.insert = function (ctx, toks, i, end, pscope) {
  const line = toks[i].line;
  let j = i + 1;
  if (isKw(toks[j], 'TOP') && isOp(toks[j + 1], '(')) j = toks[j + 1].m + 1;
  if (isKw(toks[j], 'INTO')) j++;
  const tg = readTarget(ctx, toks, j, end);
  if (!tg) return;
  j = skipTableMods(toks, tg.next);
  let tcols = null;
  if (isOp(toks[j], '(') && toks[j].m > 0 && !isKw(toks[j + 1], 'SELECT')) { tcols = splitTop(toks, j + 1, toks[j].m).map(r => toks[r[0]].v); j = toks[j].m + 1; }
  const tgtSrc = new Src({ kind: 'table', id: tg.id, cols: catalogCols(ctx, tg.id) });
  let outRange = null;
  if (isKw(toks[j], 'OUTPUT')) {
    let e = findTop(toks, j + 1, end, (t, k) => (isKw(t, 'INTO') ? false : isKw(t, 'SELECT', 'VALUES', 'EXEC', 'EXECUTE', 'DEFAULT', 'WITH')));
    // OUTPUT .. INTO tbl: the body starts after INTO's target
    const intoI = findTop(toks, j + 1, end, t => isKw(t, 'INTO'));
    let bodyStart = e < 0 ? end : e;
    if (intoI >= 0 && intoI < bodyStart) { const tt = readTarget(ctx, toks, intoI + 1, end); let nx = tt ? tt.next : intoI + 2; if (isOp(toks[nx], '(') && toks[nx].m > 0) nx = toks[nx].m + 1; bodyStart = Math.min(Math.max(nx, intoI + 2), end); }
    outRange = [j + 1, bodyStart]; j = bodyStart;
  }
  const w = toks[j];
  if (isKw(w, 'SELECT', 'WITH') || (isOp(w, '(') && isKw(toks[j + 1], 'SELECT', 'WITH'))) {
    const q = analyzeQueryExpr(ctx, toks, j, end, pscope || null);
    writeQuery(ctx, tg.id, tcols, q, 'INSERT-SELECT', line);
    if (isTempId(tg.id) && !catalogCols(ctx, tg.id)) registerFromQuery(ctx, tg.id, q, 'temp');
    if (outRange) handleOutput(ctx, toks, outRange[0], outRange[1], new Scope(pscope || null), tgtSrc, 'INSERT');
  } else if (isKw(w, 'VALUES')) {
    const names = tcols || catalogCols(ctx, tg.id);
    splitTop(toks, j + 1, end).forEach(r => {
      if (!(isOp(toks[r[0]], '(') && toks[r[0]].m > 0)) return;
      splitTop(toks, r[0] + 1, toks[r[0]].m).forEach((c, k) => {
        const acc = newAcc(); walkExpr(ctx, toks, c[0], c[1], new Scope(pscope || null), acc);
        const fin = finishExpr(ctx, toks, c[0], c[1], acc, null);
        let leaves = fin.leaves;
        if (fin.kind === 'constant') leaves = new Set([ctx.L('(literal)', 'VALUES constant')]);
        emit(ctx, leaves, tg.id, (names && names[k]) || ('(col' + (k + 1) + ')'), { stmt: 'INSERT-VALUES', line, expr: exprText(ctx, toks, c[0], c[1]), kind: fin.kind });
      });
    });
  } else if (isKw(w, 'EXEC', 'EXECUTE')) {
    const callee = readChain(toks, j + 1, end);
    const cname = callee.parts.length ? objId(ctx, callee.parts) : '(unknown procedure)';
    ctx.out.calls.push({ Caller: ctx.objShort, Callee: cname, SourceFile: ctx.file, LineNumber: line });
    emit(ctx, new Set([ctx.L('Result of ' + cname, '*')]), tg.id, '*', { stmt: 'INSERT-EXEC', line, expr: 'INSERT ... EXEC ' + cname, kind: 'expression', conf: 'ambiguous' });
    addReview(ctx, 'INSERT-EXEC', line, 'INSERT ... EXEC ' + cname + ': result-set columns come from that procedure; run the extractor over it too (its final SELECT feeds this table).', '', 'info');
  }
};

STMT.update = function (ctx, toks, i, end, pscope) {
  const line = toks[i].line;
  let j = i + 1;
  if (isKw(toks[j], 'TOP') && isOp(toks[j + 1], '(')) j = toks[j + 1].m + 1;
  const tg = readTarget(ctx, toks, j, end);
  if (!tg) return;
  const setI = findTop(toks, tg.next, end, t => isKw(t, 'SET'));
  if (setI < 0) return;
  const stop = (t) => isKw(t, 'OUTPUT', 'FROM', 'WHERE', 'OPTION');
  const setEnd0 = findTop(toks, setI + 1, end, stop);
  const setEnd = setEnd0 < 0 ? end : setEnd0;
  const outI = findTop(toks, setEnd, end, t => isKw(t, 'OUTPUT'));
  const fromI = findTop(toks, setEnd, end, t => isKw(t, 'FROM'));
  const whereI = findTop(toks, setEnd, end, t => isKw(t, 'WHERE'));
  const scope = new Scope(pscope || null);
  const conds = [];
  if (fromI >= 0) {
    const fe = [whereI, findTop(toks, fromI, end, t => isKw(t, 'OPTION'))].filter(x => x > fromI).sort((x, y) => x - y)[0];
    processFrom(ctx, toks, fromI + 1, fe === undefined ? end : fe, scope, conds);
  }
  // resolve the target: alias in FROM, or the table itself
  let tsrc = scope.find(tg.parts[tg.parts.length - 1]);
  if (!tsrc || tg.parts.length > 1 && !tsrc.id) tsrc = findById(scope, tg.id);
  if (!tsrc) { tsrc = new Src({ kind: 'table', id: tg.id, cols: catalogCols(ctx, tg.id) }); addSrc(scope, tsrc, null, tg.parts, tg.id); }
  const tid = tsrc.id || tg.id;
  ctx.out.ops.push({ SourceFile: ctx.file, Procedure: ctx.objShort, LineNumber: line, Operation: 'UPDATE', Table: tid });
  splitTop(toks, setI + 1, setEnd).forEach(r => {
    const eq = findTop(toks, r[0], r[1], t => t.t === 'op' && ['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^='].includes(t.v));
    if (eq < 0) return;
    const compound = toks[eq].v !== '=';
    const acc = newAcc(); walkExpr(ctx, toks, eq + 1, r[1], scope, acc);
    const fin = finishExpr(ctx, toks, eq + 1, r[1], acc, scope);
    if (toks[r[0]].t === 'var') { ctx.vars.set(toks[r[0]].v.toLowerCase(), new Set([...fin.leaves].filter(l => leafT(l) !== '(literal)'))); return; }
    const lc = readChain(toks, r[0], eq).parts;
    if (!lc.length) return;
    const col = lc[lc.length - 1];
    const leaves = new Set(fin.leaves);
    if (compound) leaves.add(ctx.L(tid, col));
    emit(ctx, leaves, tid, col, { stmt: 'UPDATE-SET', line, expr: exprText(ctx, toks, r[0], r[1]), kind: fin.kind, conf: acc.amb ? 'ambiguous' : 'high' });
  });
  const ind = newInd();
  conds.forEach(r => { const a2 = newAcc(); walkExpr(ctx, toks, r[0], r[1], scope, a2); a2.leaves.forEach(l => ind.join.add(l)); mergeInd(ind, a2.ind); });
  if (whereI >= 0) { const a2 = newAcc(); walkExpr(ctx, toks, whereI + 1, end, scope, a2); a2.leaves.forEach(l => ind.filter.add(l)); mergeInd(ind, a2.ind); }
  mergeInd(ind, scope.ind);
  emitInd(ctx, ind, tid, { stmt: 'UPDATE-SET', line });
  if (outI >= 0) {
    const oe = [fromI, whereI].filter(x => x > outI).sort((x, y) => x - y)[0];
    handleOutput(ctx, toks, outI + 1, oe === undefined ? end : oe, scope, tsrc, 'UPDATE');
  }
};

STMT.delete = function (ctx, toks, i, end, pscope) {
  const line = toks[i].line;
  let j = i + 1;
  if (isKw(toks[j], 'TOP') && isOp(toks[j + 1], '(')) j = toks[j + 1].m + 1;
  if (isKw(toks[j], 'FROM')) j++;
  const tg = readTarget(ctx, toks, j, end);
  if (!tg) return;
  const scope = new Scope(pscope || null), conds = [];
  const outI = findTop(toks, tg.next, end, t => isKw(t, 'OUTPUT'));
  const fromI = findTop(toks, tg.next, end, t => isKw(t, 'FROM'));
  const whereI = findTop(toks, tg.next, end, t => isKw(t, 'WHERE'));
  if (fromI >= 0) processFrom(ctx, toks, fromI + 1, whereI > fromI ? whereI : end, scope, conds);
  let tsrc = scope.find(tg.parts[tg.parts.length - 1]) || findById(scope, tg.id);
  if (!tsrc) { tsrc = new Src({ kind: 'table', id: tg.id, cols: catalogCols(ctx, tg.id) }); addSrc(scope, tsrc, null, tg.parts, tg.id); }
  const tid = tsrc.id || tg.id;
  ctx.out.ops.push({ SourceFile: ctx.file, Procedure: ctx.objShort, LineNumber: line, Operation: 'DELETE', Table: tid });
  const ind = newInd();
  conds.forEach(r => { const a2 = newAcc(); walkExpr(ctx, toks, r[0], r[1], scope, a2); a2.leaves.forEach(l => ind.join.add(l)); });
  if (whereI >= 0) { const a2 = newAcc(); walkExpr(ctx, toks, whereI + 1, end, scope, a2); a2.leaves.forEach(l => ind.filter.add(l)); mergeInd(ind, a2.ind); }
  mergeInd(ind, scope.ind);
  emitInd(ctx, ind, tid, { stmt: 'DELETE', line });
  if (outI >= 0) {
    const oe = [fromI, whereI].filter(x => x > outI).sort((x, y) => x - y)[0];
    handleOutput(ctx, toks, outI + 1, oe === undefined ? end : oe, scope, tsrc, 'DELETE');
  }
};

STMT.merge = function (ctx, toks, i, end, pscope) {
  const line = toks[i].line;
  let j = i + 1;
  if (isKw(toks[j], 'TOP') && isOp(toks[j + 1], '(')) j = toks[j + 1].m + 1;
  if (isKw(toks[j], 'INTO')) j++;
  const tg = readTarget(ctx, toks, j, end);
  if (!tg) return;
  j = skipTableMods(toks, tg.next);
  const ra = readAlias(toks, j, end);
  const usingI = findTop(toks, ra.j - 1 > j ? ra.j - 1 : j, end, t => isKw(t, 'USING'));
  if (usingI < 0) throw new Error('MERGE without USING');
  const scope = new Scope(pscope || null);
  const tsrc = new Src({ kind: 'table', id: tg.id, cols: catalogCols(ctx, tg.id), alias: ra.alias });
  addSrc(scope, tsrc, ra.alias, tg.parts, tg.id);
  const onI = findTop(toks, usingI + 1, end, t => isKw(t, 'ON'));
  const condsDummy = [];
  parseFactor(ctx, toks, usingI + 1, onI < 0 ? end : onI, scope, condsDummy);
  const ind = newInd();
  const whenIdx = [];
  findTop(toks, onI + 1, end, (t, k) => { if (isKw(t, 'WHEN')) whenIdx.push(k); return false; });
  const onEnd = whenIdx.length ? whenIdx[0] : end;
  if (onI >= 0) { const a2 = newAcc(); walkExpr(ctx, toks, onI + 1, onEnd, scope, a2); a2.leaves.forEach(l => ind.join.add(l)); mergeInd(ind, a2.ind); }
  const outI = findTop(toks, onEnd, end, t => isKw(t, 'OUTPUT'));
  const tailStart = outI >= 0 ? outI : findTop(toks, onEnd, end, t => isKw(t, 'OPTION'));
  whenIdx.forEach((w, k) => {
    let e = k + 1 < whenIdx.length ? whenIdx[k + 1] : (tailStart >= 0 && tailStart > w ? tailStart : end);
    const thenI = findTop(toks, w, e, t => isKw(t, 'THEN'));
    if (thenI < 0) return;
    const andI = findTop(toks, w, thenI, t => isKw(t, 'AND'));
    if (andI >= 0) { const a2 = newAcc(); walkExpr(ctx, toks, andI + 1, thenI, scope, a2); a2.leaves.forEach(l => ind.filter.add(l)); }
    const act = toks[thenI + 1];
    if (isKw(act, 'UPDATE')) {
      const setI = findTop(toks, thenI, e, t => isKw(t, 'SET'));
      splitTop(toks, setI + 1, e).forEach(r => {
        const eq = findTop(toks, r[0], r[1], t => t.t === 'op' && ['=', '+=', '-=', '*=', '/='].includes(t.v));
        if (eq < 0) return;
        const compound = toks[eq].v !== '=';
        const acc = newAcc(); walkExpr(ctx, toks, eq + 1, r[1], scope, acc);
        const fin = finishExpr(ctx, toks, eq + 1, r[1], acc, scope);
        const lc = readChain(toks, r[0], eq).parts; if (!lc.length) return;
        const col = lc[lc.length - 1], leaves = new Set(fin.leaves);
        if (compound) leaves.add(ctx.L(tg.id, col));
        emit(ctx, leaves, tg.id, col, { stmt: 'MERGE-UPDATE', line: toks[w].line, expr: exprText(ctx, toks, r[0], r[1]), kind: fin.kind, conf: acc.amb ? 'ambiguous' : 'high' });
      });
    } else if (isKw(act, 'INSERT')) {
      let p = thenI + 2, cols = null;
      if (isOp(toks[p], '(') && toks[p].m > 0) { cols = splitTop(toks, p + 1, toks[p].m).map(r => toks[r[0]].v); p = toks[p].m + 1; }
      if (isKw(toks[p], 'VALUES') && isOp(toks[p + 1], '(') && toks[p + 1].m > 0) {
        const vals = splitTop(toks, p + 2, toks[p + 1].m);
        const names = cols || catalogCols(ctx, tg.id);
        vals.forEach((r, k) => {
          const acc = newAcc(); walkExpr(ctx, toks, r[0], r[1], scope, acc);
          const fin = finishExpr(ctx, toks, r[0], r[1], acc, scope);
          emit(ctx, fin.leaves, tg.id, (names && names[k]) || ('(col' + (k + 1) + ')'), { stmt: 'MERGE-INSERT', line: toks[w].line, expr: exprText(ctx, toks, r[0], r[1]), kind: fin.kind, conf: acc.amb ? 'ambiguous' : 'high' });
        });
      } else if (isKw(toks[p], 'VALUES') || isKw(toks[p], 'DEFAULT')) { /* DEFAULT VALUES: no lineage */ }
    } else if (isKw(act, 'DELETE')) ctx.out.ops.push({ SourceFile: ctx.file, Procedure: ctx.objShort, LineNumber: toks[w].line, Operation: 'DELETE', Table: tg.id });
  });
  ctx.out.ops.push({ SourceFile: ctx.file, Procedure: ctx.objShort, LineNumber: line, Operation: 'MERGE', Table: tg.id });
  emitInd(ctx, ind, tg.id, { stmt: 'MERGE', line });
  if (outI >= 0) handleOutput(ctx, toks, outI + 1, end, scope, tsrc, 'MERGE');
};

STMT.with = function (ctx, toks, i, end, pscope) {
  const r = parseCtes(ctx, toks, i, end, pscope || null);
  const k = r.bodyStart;
  const w = toks[k];
  if (!w || k >= end) return;
  const map = { SELECT: 'select', INSERT: 'insert', UPDATE: 'update', DELETE: 'delete', MERGE: 'merge' };
  const h = map[w.u];
  if (h) STMT[h](ctx, toks, k, end, r.scope);
};

STMT.truncate = function (ctx, toks, i, end) {
  let j = i + 1; if (isKw(toks[j], 'TABLE')) j++;
  const tg = readTarget(ctx, toks, j, end);
  if (tg) ctx.out.ops.push({ SourceFile: ctx.file, Procedure: ctx.objShort, LineNumber: toks[i].line, Operation: 'TRUNCATE', Table: tg.id });
};

// ===================== 06 DDL, VARIABLES, CURSORS, DYNAMIC SQL =====================

const ROUTINE_START = (toks, k) => isKw(toks[k], 'CREATE', 'ALTER') &&
  isKw(toks[isKw(toks[k + 1], 'OR') && isKw(toks[k + 2], 'ALTER') ? k + 3 : k + 1], 'PROC', 'PROCEDURE', 'FUNCTION', 'VIEW', 'TRIGGER');

function routineEnd(toks, from, b) {
  for (let k = from; k < b; k++) {
    if (toks[k].t === 'go') return k;
    if (isOp(toks[k], '(') && toks[k].m > k) { k = toks[k].m; continue; }
    if (ROUTINE_START(toks, k)) return k;
  }
  return b;
}

function handleCreate(ctx, toks, i, b) {
  let j = i + 1;
  const isAlter = isKw(toks[i], 'ALTER');
  if (isKw(toks[j], 'OR') && isKw(toks[j + 1], 'ALTER')) j += 2;
  while (isKw(toks[j], 'UNIQUE', 'CLUSTERED', 'NONCLUSTERED', 'MATERIALIZED', 'EXTERNAL', 'GLOBAL', 'TEMPORARY', 'COLUMNSTORE', 'SPATIAL', 'XML')) j++;
  const w = toks[j];
  if (!w || w.t !== 'id') return findStmtEnd(toks, i, b, 'create');
  switch (w.u) {
    case 'PROC': case 'PROCEDURE': return createRoutine(ctx, toks, i, j, b, 'procedure');
    case 'FUNCTION': return createRoutine(ctx, toks, i, j, b, 'function');
    case 'TRIGGER': return createRoutine(ctx, toks, i, j, b, 'trigger');
    case 'VIEW': return createView(ctx, toks, i, j, b);
    case 'TABLE': if (!isAlter) return createTable(ctx, toks, i, j, b); break;
  }
  return findStmtEnd(toks, i, b, 'create');
}

function qualName(ctx, parts) {
  const p = parts.slice();
  if (p.length === 1) p.unshift(ctx.opts.defaultSchema);
  return ctx.reg.get(p.join('.'));
}


function isConstraintItem(toks, k) {
  const f = toks[k];
  if (f.t !== 'id') return false;
  if (['CONSTRAINT', 'PRIMARY', 'FOREIGN', 'CHECK', 'PERIOD'].includes(f.u)) return true;
  if (['UNIQUE', 'INDEX', 'CLUSTERED', 'NONCLUSTERED'].includes(f.u)) return isOp(toks[k + 1], '(') || isKw(toks[k + 1], 'CLUSTERED', 'NONCLUSTERED', 'INDEX');
  return false;
}

// register column list of a table definition "( col type, ..., col AS (expr) )" and emit computed-column lineage
function defineTable(ctx, id, toks, open, line, kind) {
  const m = toks[open].m;
  const cols = [], computed = [];
  splitTop(toks, open + 1, m).forEach(r => {
    const f = toks[r[0]];
    if (!f || !isId(f) || isConstraintItem(toks, r[0])) return;
    cols.push(f.v);
    if (isKw(toks[r[0] + 1], 'AS') && isOp(toks[r[0] + 2], '(') && toks[r[0] + 2].m > 0) computed.push({ col: f.v, a: r[0] + 3, b: toks[r[0] + 2].m });
  });
  registerSchema(ctx, id, cols, kind);
  const scope = new Scope(null);
  const src = new Src({ kind: 'table', id, cols });
  scope.add(id.split('.').pop(), src);
  computed.forEach(c => {
    const acc = newAcc(); walkExpr(ctx, toks, c.a, c.b, scope, acc);
    const fin = finishExpr(ctx, toks, c.a, c.b, acc, scope);
    emit(ctx, fin.leaves, id, c.col, { stmt: 'COMPUTED-COLUMN', line, expr: exprText(ctx, toks, c.a, c.b), kind: fin.kind });
  });
  return cols;
}

function createTable(ctx, toks, i, j, b) {
  const line = toks[i].line;
  const nm = readChain(toks, j + 1, b);
  if (!nm.parts.length) return findStmtEnd(toks, i, b, 'create');
  const id = objId(ctx, nm.parts);
  let p = nm.next;
  const kind = isTempId(id) ? 'temp' : 'table';
  if (isOp(toks[p], '(') && toks[p].m > 0) { defineTable(ctx, id, toks, p, line, kind); p = toks[p].m + 1; }
  while (isKw(toks[p], 'WITH', 'ON', 'TEXTIMAGE_ON') && p < b) { p++; if (isOp(toks[p], '(') && toks[p].m > 0) p = toks[p].m + 1; else p++; }
  const end = findStmtEnd(toks, i, b, 'create');
  if (isKw(toks[p], 'AS') && isKw(toks[p + 1], 'SELECT', 'WITH') || (isKw(toks[p], 'AS') && isOp(toks[p + 1], '('))) {
    const q = analyzeQueryExpr(ctx, toks, p + 1, end, null);
    writeQuery(ctx, id, null, q, 'CTAS', line);
    registerFromQuery(ctx, id, q, kind);
  }
  return end;
}

function createView(ctx, toks, i, j, b) {
  const line = toks[i].line;
  const nm = readChain(toks, j + 1, b);
  if (!nm.parts.length) return findStmtEnd(toks, i, b, 'create');
  const id = qualName(ctx, nm.parts);
  let p = nm.next, colList = null;
  if (isOp(toks[p], '(') && toks[p].m > 0) { colList = splitTop(toks, p + 1, toks[p].m).map(r => toks[r[0]].v); p = toks[p].m + 1; }
  const asI = findTop(toks, p, b, t => isKw(t, 'AS'));
  if (asI < 0) return findStmtEnd(toks, i, b, 'create');
  let end = findStmtEnd(toks, asI, b, 'with');
  if (isKw(toks[end - 3], 'WITH') && isKw(toks[end - 2], 'CHECK') && isKw(toks[end - 1], 'OPTION')) end -= 3;
  const saved = [ctx.objShort, ctx.objType];
  ctx.objShort = id; ctx.objType = 'view'; resetBatch(ctx);
  ctx.out.objects.push({ Name: id, Type: 'view', SourceFile: ctx.file, LineNumber: line });
  try {
    const q = analyzeQueryExpr(ctx, toks, asI + 1, end, null);
    const names = q.cols.map((c, k) => colList && colList[k] ? colList[k] : c.name);
    q.cols.forEach((c, k) => emit(ctx, c.leaves, id, names[k], { stmt: 'CREATE-VIEW', line, expr: c.expr, kind: c.kind, conf: c.amb ? 'ambiguous' : 'high' }));
    emitInd(ctx, q.ind, id, { stmt: 'CREATE-VIEW', line });
    if (q.cols.some(c => c.star)) addReview(ctx, 'CREATE-VIEW', line, 'View ' + id + ' uses SELECT * over a source whose columns are unknown; downstream columns resolve through it where possible.', '', 'warning');
    else registerSchema(ctx, id, names, 'view');
  } finally { ctx.objShort = saved[0]; ctx.objType = saved[1]; }
  return end;
}

function createRoutine(ctx, toks, i, j, b, type) {
  const line = toks[i].line;
  const nm = readChain(toks, j + 1, b);
  if (!nm.parts.length) return findStmtEnd(toks, i, b, 'create');
  const name = qualName(ctx, nm.parts);
  let p = nm.next;
  if (isOp(toks[p], ';') && toks[p + 1] && toks[p + 1].t === 'num') p += 2;
  const params = new Set();
  const collect = (a2, b2) => splitTop(toks, a2, b2).forEach(r => { if (toks[r[0]] && toks[r[0]].t === 'var') params.add(toks[r[0]].v.toLowerCase()); });
  let bodyStart = -1, retTable = null, tvfCols = null, inlineQ = null, trigTable = null;

  if (type === 'trigger') {
    const onI = findTop(toks, p, b, t => isKw(t, 'ON'));
    if (onI > 0) { const tt = readChain(toks, onI + 1, b); trigTable = objId(ctx, tt.parts); }
    const asI = findTop(toks, p, b, t => isKw(t, 'AS'));
    bodyStart = asI + 1;
  } else if (type === 'function') {
    if (isOp(toks[p], '(') && toks[p].m > 0) { collect(p + 1, toks[p].m); p = toks[p].m + 1; }
    if (isKw(toks[p], 'RETURNS')) {
      p++;
      if (isKw(toks[p], 'TABLE')) { retTable = 'inline'; p++; }
      else if (toks[p] && toks[p].t === 'var' && isKw(toks[p + 1], 'TABLE') && isOp(toks[p + 2], '(') && toks[p + 2].m > 0) {
        retTable = { var: toks[p].v, open: p + 2 }; p = toks[p + 2].m + 1;
      }
    }
    const asI = findTop(toks, p, b, (t, k) => isKw(t, 'AS') && !isKw(toks[k - 1], 'EXECUTE'));
    bodyStart = asI + 1;
  } else {
    if (isOp(toks[p], '(') && toks[p].m > 0) { collect(p + 1, toks[p].m); p = toks[p].m + 1; }
    let k = p;
    for (; k < b; k++) {
      const t = toks[k];
      if (isOp(t, '(') && t.m > k) { k = t.m; continue; }
      if (t.t === 'var') { params.add(t.v.toLowerCase()); continue; }
      if (isKw(t, 'AS') && !isKw(toks[k - 1], 'EXECUTE') && !(toks[k - 1] && toks[k - 1].t === 'var')) break;
    }
    bodyStart = k + 1;
  }
  if (bodyStart <= 0 || bodyStart > b) return findStmtEnd(toks, i, b, 'create');
  const end = routineEnd(toks, bodyStart, b);

  const saved = { s: ctx.objShort, t: ctx.objType, p: ctx.params, tt: ctx.trigTable };
  ctx.objShort = name; ctx.objType = type; ctx.params = params; ctx.trigTable = trigTable;
  resetBatch(ctx);
  ctx.out.objects.push({ Name: name, Type: type, SourceFile: ctx.file, LineNumber: line });
  try {
    if (retTable === 'inline') {
      let qs = bodyStart;
      if (isKw(toks[qs], 'BEGIN')) qs++;
      if (isKw(toks[qs], 'RETURN')) qs++;
      const q = analyzeQueryExpr(ctx, toks, qs, end, null);
      const names = q.cols.map(c => c.name);
      q.cols.forEach((c, k) => emit(ctx, c.leaves, name, names[k], { stmt: 'CREATE-FUNCTION', line, expr: c.expr, kind: c.kind, conf: c.amb ? 'ambiguous' : 'high' }));
      emitInd(ctx, q.ind, name, { stmt: 'CREATE-FUNCTION', line });
      if (!q.cols.some(c => c.star)) registerSchema(ctx, name, names, 'function');
    } else if (retTable) {
      const tv = objId(ctx, [retTable.var]);
      const cols = defineTable(ctx, tv, toks, retTable.open, line, 'temp');
      parseStatements(ctx, toks, bodyStart, end, null);
      cols.forEach(c => emit(ctx, new Set([ctx.L(tv, c)]), name, c, { stmt: 'CREATE-FUNCTION', line, expr: retTable.var + '.' + c, kind: 'direct' }));
      registerSchema(ctx, name, cols, 'function');
    } else {
      parseStatements(ctx, toks, bodyStart, end, null);
    }
  } finally { ctx.objShort = saved.s; ctx.objType = saved.t; ctx.params = saved.p; ctx.trigTable = saved.tt; }
  return end;
}

// ---------------- variables, cursors ----------------
function buildString(ctx, toks, a, b) {
  let anyLit = false, n = 0;
  const piece = (pa, pb) => {
    while (isOp(toks[pa], '(') && toks[pa].m === pb - 1) { pa++; pb--; }
    if (pb - pa === 1) {
      const t = toks[pa];
      if (t.t === 'str') { anyLit = true; return t.v; }
      if (t.t === 'var') { const sv = ctx.strVars.get(t.v.toLowerCase()); if (sv) { if (sv.lit) anyLit = true; return sv.text; } }
    }
    if (isKw(toks[pa], 'CONCAT') && isOp(toks[pa + 1], '(') && toks[pa + 1].m === pb - 1) return splitTop(toks, pa + 2, pb - 1).map(r => piece(r[0], r[1])).join('');
    if (isKw(toks[pa], 'QUOTENAME')) return '[__DYN_' + (++n) + '__]';
    return '__DYN_' + (++n) + '__';
  };
  const text = splitTop(toks, a, b, '+').map(r => piece(r[0], r[1])).join('');
  return anyLit ? { text, lit: true } : null;
}

STMT.declare = function (ctx, toks, i, end) {
  const first = toks[i + 1];
  if (first && isId(first) && isKw(toks[i + 2], 'CURSOR')) {
    const forI = findTop(toks, i + 2, end, t => isKw(t, 'FOR'));
    if (forI > 0) { const q = analyzeQueryExpr(ctx, toks, forI + 1, end, null); ctx.cursors.set(first.v.toLowerCase(), q.cols); }
    return;
  }
  splitTop(toks, i + 1, end).forEach(r => {
    const t = toks[r[0]];
    if (!t || t.t !== 'var') return;
    let p = r[0] + 1; if (isKw(toks[p], 'AS')) p++;
    if (isKw(toks[p], 'TABLE') && isOp(toks[p + 1], '(') && toks[p + 1].m > 0) { defineTable(ctx, objId(ctx, [t.v]), toks, p + 1, t.line, 'temp'); return; }
    const eq = findTop(toks, r[0], r[1], x => isOp(x, '='));
    if (eq > 0) assignVar(ctx, toks, t.v, '=', eq + 1, r[1]);
  });
};

function assignVar(ctx, toks, name, op, a, b) {
  const k = name.toLowerCase();
  const acc = newAcc(); walkExpr(ctx, toks, a, b, new Scope(null), acc);
  const leaves = new Set(acc.leaves);
  if (op !== '=' && ctx.vars.has(k)) ctx.vars.get(k).forEach(l => leaves.add(l));
  ctx.vars.set(k, leaves);
  const s = buildString(ctx, toks, a, b);
  if (s) {
    const old = ctx.strVars.get(k);
    ctx.strVars.set(k, { text: (op === '+=' && old ? old.text : '') + s.text, lit: true });
  } else if (op === '=') ctx.strVars.delete(k);
}

STMT.set = function (ctx, toks, i, end) {
  const t = toks[i + 1];
  if (!t || t.t !== 'var') return;
  const op = toks[i + 2];
  if (!op || op.t !== 'op' || !['=', '+=', '-=', '*=', '/='].includes(op.v)) return;
  assignVar(ctx, toks, t.v, op.v, i + 3, end);
};

STMT.fetch = function (ctx, toks, i, end) {
  const fromI = findTop(toks, i, end, t => isKw(t, 'FROM'));
  const intoI = findTop(toks, i, end, t => isKw(t, 'INTO'));
  if (fromI < 0 || intoI < 0) return;
  let c = fromI + 1; if (isKw(toks[c], 'GLOBAL')) c++;
  const cols = ctx.cursors.get((toks[c] ? toks[c].v : '').toLowerCase());
  if (!cols) return;
  splitTop(toks, intoI + 1, end).forEach((r, k) => {
    if (toks[r[0]] && toks[r[0]].t === 'var' && cols[k]) ctx.vars.set(toks[r[0]].v.toLowerCase(), new Set(cols[k].leaves));
  });
};

// ---------------- EXEC / dynamic SQL ----------------
function runDynamic(ctx, text, line) {
  if (ctx.dyn >= 3) return;
  const t2 = tokenize(text);
  t2.forEach(t => { t.line = line; });
  const savedSql = ctx.sql, savedVars = ctx.vars;
  ctx.sql = text; ctx.dyn++;
  ctx.vars = new Map(savedVars);
  const before = ctx.out.rows.length;
  try { parseStatements(ctx, t2, 0, t2.length, null); }
  finally { ctx.dyn--; ctx.sql = savedSql; ctx.vars = savedVars; }
  addReview(ctx, 'DYNAMIC-SQL', line, 'Dynamic SQL rebuilt from string literals and analysed (' + (ctx.out.rows.length - before) + ' mapping(s)); marked confidence=dynamic. __DYN_n__ stands for a runtime value.', text, 'info');
}

STMT.exec = function (ctx, toks, i, end) {
  const line = toks[i].line;
  let j = i + 1;
  if (toks[j] && toks[j].t === 'var' && isOp(toks[j + 1], '=')) j += 2;
  if (isOp(toks[j], '(') && toks[j].m > 0) {
    const s = buildString(ctx, toks, j + 1, toks[j].m);
    if (s) runDynamic(ctx, s.text, line);
    else addReview(ctx, 'DYNAMIC-SQL', line, 'EXEC(...) builds its SQL at runtime; the text could not be reconstructed statically.', exprText(ctx, toks, i, end, 200), 'warning');
    return;
  }
  if (toks[j] && toks[j].t === 'var') { addReview(ctx, 'DYNAMIC-SQL', line, 'EXEC ' + toks[j].v + ' - procedure name is a variable.', exprText(ctx, toks, i, end, 200), 'warning'); return; }
  const ch = readChain(toks, j, end);
  if (!ch.parts.length) return;
  const U = ch.parts[ch.parts.length - 1].toUpperCase();
  if (U === 'SP_EXECUTESQL') {
    const args = splitTop(toks, ch.next, end);
    const f = args[0];
    if (f && f[1] > f[0]) {
      let a2 = f[0];
      if (toks[a2].t === 'var' && toks[a2].v.toLowerCase() === '@stmt' && isOp(toks[a2 + 1], '=')) a2 += 2;
      const s = buildString(ctx, toks, a2, f[1]);
      if (s) { runDynamic(ctx, s.text, line); return; }
    }
    addReview(ctx, 'DYNAMIC-SQL', line, 'sp_executesql statement text is built at runtime and could not be reconstructed.', exprText(ctx, toks, i, end, 200), 'warning');
    return;
  }
  ctx.out.calls.push({ Caller: ctx.objShort, Callee: objId(ctx, ch.parts), SourceFile: ctx.file, LineNumber: line });
};

// ===================== 07 PUBLIC API =====================

function isPseudoTbl(t) { return /^\(.*\)$/.test(t) || /^(Params:|Result of )/.test(t); }

// files: [{name, text}]; options: {defaultSchema, indirect, materializeCtes, maxPasses, schema:[{Table,Column}]}
function analyze(files, options) {
  const opts = Object.assign({ defaultSchema: 'dbo', indirect: true, materializeCtes: true, maxPasses: 3, includeUnreferenced: true, schema: [] }, options || {});
  const reg = new Registry();
  let catalog = new Map();
  (opts.schema || []).forEach(r => {
    const t = (r.Table || r.table || '').trim(), c = (r.Column || r.column || '').trim();
    if (!t || !c) return;
    const id = reg.get(t.includes('.') ? t : opts.defaultSchema + '.' + t);
    const k = id.toLowerCase();
    if (!catalog.has(k)) catalog.set(k, { name: id, kind: 'table', cols: [], external: true });
    catalog.get(k).cols.push(c);
  });
  const external = new Map(catalog);
  let out = null, passes = 0;
  const sig = m => { let n = 0; m.forEach(v => { n += v.cols.length + 1; }); return n; };

  for (let pass = 1; pass <= opts.maxPasses; pass++) {
    passes = pass;
    out = { rows: [], review: [], calls: [], ops: [], objects: [], schemas: new Map(), parseErrors: 0 };
    const po = Object.assign({}, opts, { _reg: reg, _out: out });
    for (const f of files) {
      const ctx = newCtx(f.text, f.name, po, catalog);
      try {
        const toks = tokenize(f.text);
        parseStatements(ctx, toks, 0, toks.length, null);
      } catch (e) {
        out.parseErrors++;
        addReview(ctx, 'PARSE-ERROR', 0, 'File-level failure: ' + e.message, '', 'error');
      }
    }
    // merge discovered schemas into catalog for the next pass
    const next = new Map(external);
    catalog.forEach((v, k) => { if (!next.has(k)) next.set(k, { name: v.name, kind: v.kind, cols: v.cols.slice() }); });
    out.schemas.forEach((v, k) => {
      if (next.has(k)) { const cur = next.get(k); const have = new Set(cur.cols.map(c => c.toLowerCase())); v.cols.forEach(c => { if (!have.has(c.toLowerCase())) cur.cols.push(c); }); cur.kind = cur.kind || v.kind; }
      else next.set(k, { name: v.name, kind: v.kind, cols: v.cols.slice() });
    });
    const grew = sig(next) > sig(catalog);
    catalog = next;
    if (!grew && pass > 1) break;
    if (!grew && pass === 1 && !out.schemas.size) break;
  }
  return buildResult(files, opts, out, catalog, passes);
}

function buildResult(files, opts, out, catalog, passes) {
  // de-duplicate identical rows (same statement analysed twice, e.g. inside IF/ELSE copies)
  const seen = new Set(); const rows = [];
  out.rows.forEach(r => {
    const k = [r.SourceTable, r.SourceColumn, r.TargetTable, r.TargetColumn, r.Procedure, r.StatementType, r.LineNumber, r.EdgeKind, r.Expression].join('|');
    if (!seen.has(k)) { seen.add(k); rows.push(r); }
  });

  const kindOf = id => { const e = catalog.get(id.toLowerCase()); return e ? e.kind : (isTempId(id) ? 'temp' : /^CTE:/.test(id) ? 'cte' : 'table'); };
  const nodeMap = new Map();
  const touch = (table, col, role) => {
    const id = table + '.' + col;
    let n = nodeMap.get(id);
    if (!n) { n = { Id: id, Table: table, Column: col, Role: role, ObjectKind: isPseudoTbl(table) ? 'pseudo' : kindOf(table) }; nodeMap.set(id, n); }
    else if (n.Role !== role && n.Role !== 'Source+Target') n.Role = (n.Role === 'Unused') ? role : 'Source+Target';
  };
  rows.forEach(r => { touch(r.SourceTable, r.SourceColumn, 'Source'); touch(r.TargetTable, r.TargetColumn, 'Target'); });
  if (opts.includeUnreferenced) {
    const present = new Set(); nodeMap.forEach(n => present.add(n.Table.toLowerCase()));
    catalog.forEach((e, k) => {
      if (!present.has(k) || e.kind === 'temp' || e.kind === 'cte') return;
      e.cols.forEach(c => { if (!nodeMap.has(e.name + '.' + c) && !nodeMap.has(e.name + '.' + (opts._reg ? c : c))) touch(e.name, c, 'Unused'); });
    });
  }

  const edgeMap = new Map();
  rows.forEach(r => {
    const key = [r.SourceTable, r.SourceColumn, r.TargetTable, r.TargetColumn, r.Procedure, r.EdgeKind].join('|');
    let e = edgeMap.get(key);
    if (!e) {
      e = edgeMap.set(key, {
        Source: r.SourceTable + '.' + r.SourceColumn, Target: r.TargetTable + '.' + r.TargetColumn, Procedure: r.Procedure, SourceFile: r.SourceFile,
        StatementType: new Set([r.StatementType]), Transformation: new Set([r.Expression]), Complexity: r.Complexity, NeedsReview: r.NeedsReview,
        TransformKind: r.TransformKind, EdgeKind: r.EdgeKind, Confidence: r.Confidence, LineNumber: r.LineNumber, ObjectType: r.ObjectType
      }).get(key);
    } else {
      e.StatementType.add(r.StatementType); e.Transformation.add(r.Expression);
      if (r.NeedsReview) e.NeedsReview = true;
      if (r.Confidence !== 'high') e.Confidence = r.Confidence;
    }
  });
  const edges = [...edgeMap.values()].map(e => Object.assign(e, {
    StatementType: [...e.StatementType].join('; '), Transformation: [...e.Transformation].filter(Boolean).join(' | ').slice(0, 600)
  }));

  // table-level graph (direct edges only, pseudo sources excluded)
  const teMap = new Map();
  rows.forEach(r => {
    if (r.EdgeKind !== 'direct' || isPseudoTbl(r.SourceTable) || r.SourceTable === r.TargetTable) return;
    const k = r.SourceTable + '>' + r.TargetTable;
    let e = teMap.get(k);
    if (!e) e = teMap.set(k, { Source: r.SourceTable, Target: r.TargetTable, ColumnLinks: 0, Procedures: new Set(), NeedsReview: false }).get(k);
    e.ColumnLinks++; e.Procedures.add(r.Procedure); if (r.NeedsReview) e.NeedsReview = true;
  });
  const tableEdges = [...teMap.values()].map(e => Object.assign(e, { Procedures: [...e.Procedures].join('; ') }));

  const procMap = new Map();
  rows.forEach(r => { const k = r.SourceFile + '|' + r.Procedure; procMap.set(k, (procMap.get(k) || 0) + 1); });
  out.objects.forEach(o => { const k = o.SourceFile + '|' + o.Name; if (!procMap.has(k)) procMap.set(k, 0); });
  const procedures = [...procMap.entries()].map(([k, n]) => { const [f, p] = k.split('|'); const o = out.objects.find(x => x.Name === p && x.SourceFile === f); return { SourceFile: f, Procedure: p, ObjectType: o ? o.Type : 'script', ColumnMappingsFound: n }; });

  const review = out.review.slice().sort((a, b) => ({ error: 0, warning: 1, info: 2 }[a.Severity] - { error: 0, warning: 1, info: 2 }[b.Severity]) || a.SourceFile.localeCompare(b.SourceFile) || a.LineNumber - b.LineNumber);
  const schemas = [...catalog.values()].map(e => ({ Table: e.name, Kind: e.kind, Columns: e.cols.join(', '), ColumnCount: e.cols.length }));
  return {
    rows, nodes: [...nodeMap.values()].sort((a, b) => a.Table.localeCompare(b.Table) || a.Column.localeCompare(b.Column)),
    edges, tableEdges, review, calls: out.calls, ops: out.ops, objects: out.objects, procedures, schemas,
    stats: { files: files.length, objects: out.objects.length, mappings: rows.length, nodes: nodeMap.size, edges: edges.length, review: review.length, errors: review.filter(r => r.Severity === 'error').length, passes }
  };
}


// Build a result from flat mapping rows (e.g. a previously exported LineageDetail.csv)
function fromRows(rows, options) {
  const opts = Object.assign({ includeUnreferenced: false }, options || {});
  const out = { rows: [], review: [], calls: [], ops: [], objects: [], schemas: new Map() };
  const isT = v => v === true || /^true$/i.test(String(v));
  rows.forEach(r => {
    const cx = String(r.Complexity || 'Direct');
    out.rows.push({
      SourceFile: r.SourceFile || '', Procedure: r.Procedure || '', StatementType: r.StatementType || '', LineNumber: +r.LineNumber || 0,
      TargetTable: r.TargetTable, TargetColumn: r.TargetColumn, SourceTable: r.SourceTable, SourceColumn: r.SourceColumn,
      Expression: r.Expression || r.Transformation || '', Complexity: cx, NeedsReview: isT(r.NeedsReview),
      TransformKind: r.TransformKind || (/^direct$/i.test(cx) ? 'direct' : /agg/i.test(cx) ? 'aggregate' : /case/i.test(cx) ? 'case' : /cast|conver/i.test(cx) ? 'cast' : /const|literal/i.test(cx) ? 'constant' : 'expression'),
      EdgeKind: r.EdgeKind || (/^indirect/i.test(cx) ? (/join/i.test(cx) ? 'join' : /group/i.test(cx) ? 'group' : 'filter') : 'direct'),
      Confidence: r.Confidence || 'high', ObjectType: r.ObjectType || ''
    });
  });
  return buildResult([], opts, out, new Map(), 0);
}

function toCSV(rowsArr, cols) {
  if (!rowsArr.length) return (cols || []).join(',') + '\n';
  cols = cols || Object.keys(rowsArr[0]);
  const q = v => { v = v == null ? '' : String(v); return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  return cols.join(',') + '\n' + rowsArr.map(r => cols.map(c => q(r[c])).join(',')).join('\n') + '\n';
}

return { analyze, fromRows, tokenize, toCSV, version: '2.0.0' };

});

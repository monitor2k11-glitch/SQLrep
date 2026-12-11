#!/usr/bin/env node
// Usage: node cli.js <folder-with-sql> [outDir] [--schema schema.csv] [--no-indirect]
const fs = require('fs'), path = require('path'), E = require('./sqllineage.js');
const a = process.argv.slice(2); if (!a.length) { console.log('Usage: node cli.js <sqlFolder> [outDir] [--schema schema.csv] [--no-indirect]'); process.exit(1); }
const dir = a[0], out = a[1] && !a[1].startsWith('--') ? a[1] : 'lineage-out';
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : /\.sql$/i.test(e.name) ? [path.join(d, e.name)] : []);
const dec = b => b[0] === 0xFF && b[1] === 0xFE ? b.slice(2).toString('utf16le') : b.toString('utf8').replace(/^﻿/, '');
const files = walk(dir).map(f => ({ name: path.relative(dir, f), text: dec(fs.readFileSync(f)) }));
let schema = []; const si = a.indexOf('--schema');
if (si > 0) { const L = fs.readFileSync(a[si + 1], 'utf8').split(/\r?\n/).slice(1); schema = L.filter(Boolean).map(l => { const [Table, Column] = l.split(','); return { Table, Column }; }); }
const r = E.analyze(files, { indirect: !a.includes('--no-indirect'), schema });
fs.mkdirSync(out, { recursive: true });
const cols = ['SourceFile', 'Procedure', 'ObjectType', 'StatementType', 'LineNumber', 'TargetTable', 'TargetColumn', 'SourceTable', 'SourceColumn', 'Expression', 'TransformKind', 'EdgeKind', 'Confidence', 'Complexity', 'NeedsReview'];
fs.writeFileSync(path.join(out, 'LineageDetail.csv'), E.toCSV(r.rows, cols));
fs.writeFileSync(path.join(out, 'ReviewLog.csv'), E.toCSV(r.review));
console.log(JSON.stringify(r.stats), '->', out);

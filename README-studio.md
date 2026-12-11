# SQL Lineage Studio (v2)
Single offline file: `lineage-studio.html` (no internet needed). Open it, drop .sql files/folder (or a saved LineageDetail CSV/XLSX).

Engine: real T-SQL tokenizer + scope-aware analyser (CTEs incl. recursive, derived tables, APPLY, PIVOT/UNPIVOT, MERGE, UPDATE..FROM, OUTPUT,
SELECT INTO, views, inline/multi-statement TVFs, triggers, temp tables/table variables, variables & cursors, OPENJSON/XML, window functions,
dynamic SQL reconstructed from literals). Indirect lineage (filter/join/group) is tracked via `[rows]`.

Viewer: column/table level, collapse tables, filters (edge type, transform, confidence, object kind, procedure), hide unused/isolated columns,
bypass CTE/temp hops, scoped/regex/phrase search + isolate, impact & origin analysis, path finder, SQL source view, review log, stats.
Export: true vector PDF (cover, graph at chosen page size, table inventory, mappings, review), PNG hi-res, SVG, XLSX, CSV, JSON, log.

CLI: `node cli.js <sqlFolder> [outDir] [--schema schema.csv]` (needs sqllineage.js alongside).
Limits: static analysis; SELECT * needs the table DDL or a Schema CSV; truly dynamic SQL is flagged `dynamic`/Review.
The older PowerShell script is unchanged.

# SQL Column Lineage Toolkit

Two pieces that work together:

## 1. `Extract-SqlColumnLineage.ps1` (PowerShell)

Scans a folder of `.sql` stored-procedure files and extracts column-level lineage
(which source `table.column` feeds which target `table.column`, via which
transformation, in which procedure).

```powershell
.\Extract-SqlColumnLineage.ps1 -InputFolder "C:\Repo\StoredProcedures" -OutputFolder "C:\Lineage\Output"
```

Useful extra options:

```powershell
# Skip Excel, only produce CSVs
.\Extract-SqlColumnLineage.ps1 -InputFolder .\procs -OutputFolder .\out -SkipExcel

# Also drop columns that never leave their own table (constants, self-referential
# updates) from the graph-focused Nodes/Edges output - LineageDetail.csv/xlsx sheet
# still has everything, this only thins the graph
.\Extract-SqlColumnLineage.ps1 -InputFolder .\procs -OutputFolder .\out -ExcludeIsolatedColumns

# Use a custom log file location instead of <OutputFolder>\LineageExtraction.log
.\Extract-SqlColumnLineage.ps1 -InputFolder .\procs -OutputFolder .\out -LogFile C:\Logs\run1.log
```

Statement types understood:
- `INSERT INTO ... SELECT ... FROM ... JOIN`
- `UPDATE ... SET ... FROM ... JOIN`
- `MERGE ... WHEN MATCHED / WHEN NOT MATCHED`
- **Common Table Expressions** (`WITH cte AS (SELECT ...)`) — the CTE's own mapping
  back to real source tables is captured, so the graph shows the full chain
  `real_table -> cte -> final_target` instead of stopping at the CTE. Recursive CTEs
  are flagged for manual review rather than guessed at.
- **Temp tables and table variables** (`SELECT ... INTO #Temp`, `INSERT INTO @TableVar`)
  — a temp table/table variable is treated as just another table name, so later
  statements that read from it resolve normally, producing a multi-hop
  `source -> #temp -> target` chain in the graph.
- **Derived tables / inline subqueries** used as a `FROM (SELECT ...) AS x` source are
  detected well enough to keep the rest of the statement resolving, with the derived
  table's own contents flagged for manual review.
- **Dynamic SQL** (`sp_executesql`, `EXEC(@sql)`) — every occurrence (not just one per
  file) is logged with its line number, plus a best-effort scan of nearby text for
  plausible table names as a hint. Never treated as resolved lineage.
- **Calls to other stored procedures** (`EXEC dbo.OtherProc`) are logged as
  informational "lineage continues elsewhere" items.

Outputs to `-OutputFolder`:
- `SqlColumnLineage.xlsx` — Lineage Detail, Nodes, Edges, Procedures, Needs Review sheets
  (requires the free `ImportExcel` module; the script auto-installs it if possible)
- `LineageDetail.csv`, `Nodes.csv`, `Edges.csv`, `NeedsReview.csv`, `Procedures.csv` — always written,
  so the tool works even without Excel/ImportExcel available
- `LineageExtraction.log` — a plain-text log capturing every flagged/review item and any
  hard parse errors, timestamped, so a run can be audited end-to-end without opening
  Excel. Overwritten each run (use `-LogFile` to point somewhere else if you want history).

**Important — read this before trusting the output:** this is a regex/heuristic T-SQL reader,
not a full parser. Even with CTE/temp-table/dynamic-SQL support, it cannot safely resolve
`SELECT *`, recursive CTEs, dynamic SQL contents, `PIVOT`/`UNPIVOT`, cursors, or
control-flow-dependent logic (an `IF/ELSE` that populates the same temp table two different
ways). Those are written to the **Needs Review** sheet/CSV *and* the log file instead of
being guessed at. Always check both before treating the lineage as authoritative.

## 2. `lineage-graph-viewer.html` (HTML/JS/CSS)

A single self-contained HTML file (no install, no server — just open it in a browser). Load
either the `.xlsx` workbook directly, or `Nodes.csv` + `Edges.csv` separately, and it renders
an interactive column-lineage graph:

- **Zoom / pan** — scroll to zoom, drag to pan, on-screen +/–/fit buttons
- **Collapse / expand** — double-click a table node to collapse all its columns into one
  box, double-click again to expand
- **Filters panel** (the "Filters" button in the toolbar) — a real hard filter, not just
  highlighting:
  - **Hide unused columns** — drops columns whose only relationships are within their own
    table (constants, self-referential updates), mirroring the PowerShell script's
    `-ExcludeIsolatedColumns` option
  - **Needs-review only** — show just the flagged/uncertain edges
  - **Statement type** and **Complexity** checklists, generated from whatever is actually
    in the loaded data, each with an "all / none" shortcut
  - **Per-table visibility** checkboxes in the left rail, with their own filter-the-list
    search box for large schemas, plus "all / none"
  - A live "showing X of Y columns · A of B links" counter, and one-click **Reset filters**
- **Extensive search** — type in the search box to get a live, keyboard-navigable results
  dropdown (arrow keys + Enter, or click):
  - **Scoped** — toggle which fields are searched: table.column, procedure, expression,
    source file, complexity
  - **Multi-term AND matching** — `customer email` matches items containing both words;
    wrap a term in quotes for an exact phrase, e.g. `"gross margin"`
  - **Regex mode** — toggle `.* regex` to treat the query as a regular expression for
    power-user searches
  - **Isolate mode** — toggle `⊙ isolate` to hide everything that does not match instead
    of just dimming it (combines with the Filters panel's hard filters)
  - Matches are highlighted inline in the results list and the view auto-fits to them
- **Click a column** — the right-hand inspector shows every upstream source and downstream
  target, with the procedure and transformation expression for each link
- **Trace upstream / downstream** — from the inspector, highlight the full lineage path in
  either direction and dim everything else (respects whatever is currently filtered/hidden)
- **Hierarchical / force layout toggle**, **PNG export** of the current view

Just double-click `lineage-graph-viewer.html` to open it (uses CDN-hosted vis-network,
PapaParse, and SheetJS — an internet connection is needed the first time it loads those).

## Suggested workflow

1. Run the PowerShell script against your stored-procedure repo.
2. Open the Excel workbook, review the **Needs Review** tab, and manually correct/annotate
   anything ambiguous directly in the **Edges**/**Lineage Detail** sheets if you want those
   corrections reflected in the graph (re-save as CSV, or edit `Edges.csv` directly).
3. Open `lineage-graph-viewer.html` and load the workbook (or the CSVs) to explore and
   present the lineage interactively.

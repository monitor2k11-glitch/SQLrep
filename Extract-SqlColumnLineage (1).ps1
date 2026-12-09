<#
.SYNOPSIS
    Scans a folder of SQL Server stored-procedure .sql files and extracts column-level
    data lineage (which source table.column feeds which target table.column, through
    which transformation, in which procedure) into an Excel workbook (and companion CSVs
    for the HTML lineage-graph viewer).

.DESCRIPTION
    This is a heuristic, regex/state-machine based T-SQL reader, not a full T-SQL parser.
    It is designed to get you most of the way on typical patterns, and to clearly FLAG
    anything it cannot confidently resolve so a human can review it instead of silently
    producing wrong lineage.

    Statement types understood:
      - INSERT INTO ... SELECT ... FROM ... JOIN ...
      - UPDATE ... SET ... FROM ... JOIN ...
      - MERGE ... WHEN MATCHED / WHEN NOT MATCHED
      - Common Table Expressions: WITH cte AS ( SELECT ... ) - the CTE's own column
        mapping back to real source tables is captured, so the graph shows the full
        chain source_table -> cte -> final_target instead of stopping at the CTE.
        Non-recursive CTEs only; a recursive CTE (one that references its own name in
        its body) is flagged for manual review rather than guessed at.
      - Temp tables and table variables: SELECT ... INTO #Temp / @TableVar FROM ... is
        parsed the same way as INSERT...SELECT, and later statements that read FROM
        #Temp or @TableVar are resolved normally (a temp table is just another "table"
        name to the alias-resolution logic), so multi-step ETL procedures that stage
        data in a #temp table before the final INSERT show up as a two-hop chain in the
        lineage graph rather than being silently skipped.
      - Derived tables / inline subqueries used as a FROM source
        (FROM (SELECT ...) AS x) are detected well enough to register the alias so the
        rest of the statement still resolves, but the derived table's own inner mapping
        is flagged for manual review rather than expanded.
      - Dynamic SQL (sp_executesql / EXEC(@sql)) is detected per-occurrence (not just
        once per file), logged with line number, and the surrounding text is scanned
        for plausible table names as a best-effort hint - it is never treated as
        resolved lineage.
      - Static calls to other stored procedures (EXEC dbo.OtherProc) are logged as
        informational "lineage continues elsewhere" items, since this tool only
        analyzes the file it is given.

    Anything that cannot be confidently resolved (SELECT *, recursive CTEs, dynamic
    SQL, unrecognized expressions, parse errors) is written to:
      - the "Needs Review" sheet/CSV, for lineage-specific follow-up, and
      - a plain-text log file, which captures every flagged item plus any hard parse
        errors, so a run can be reviewed end-to-end even without opening Excel.

    Output (written to -OutputFolder):
      - <WorkbookName>.xlsx (if the ImportExcel module is available) containing:
          * Lineage Detail   - one row per source-column -> target-column mapping
          * Nodes            - unique table.column nodes (for the graph viewer)
          * Edges            - unique source->target links with aggregated transformations
          * Procedures       - one row per procedure found, with stats
          * Needs Review     - statements/expressions that could not be confidently resolved
      - Nodes.csv / Edges.csv / LineageDetail.csv / NeedsReview.csv / Procedures.csv,
        for the companion HTML/JS lineage graph tool (works even without Excel/ImportExcel)
      - LineageExtraction.log (or -LogFile), a timestamped plain-text log of every
        review-flagged item and any parse errors, for review outside of Excel

.PARAMETER InputFolder
    Folder containing .sql files (searched recursively).

.PARAMETER OutputFolder
    Folder where the Excel workbook, CSV files, and log file will be written. Created if missing.

.PARAMETER WorkbookName
    File name (without extension) for the Excel workbook. Default: SqlColumnLineage

.PARAMETER IncludeSubfolders
    Recurse into subfolders. Default: $true (use -IncludeSubfolders:$false to disable).

.PARAMETER SkipExcel
    Skip Excel generation entirely and only produce CSVs (useful if ImportExcel cannot
    be installed in a locked-down environment).

.PARAMETER LogFile
    Path to the plain-text review/failure log. Default: <OutputFolder>\LineageExtraction.log
    (overwritten on each run - copy it out first if you want run-over-run history).

.PARAMETER ExcludeIsolatedColumns
    When set, drops columns from the Nodes/Edges output (and the Excel Nodes/Edges
    sheets) whose only relationships are within their own table - i.e. columns that are
    never a source or target for a DIFFERENT table (self-referential UPDATEs, constant
    or default-value assignments such as GETDATE()/NULL/IDENTITY). This declutters the
    lineage graph down to columns that actually participate in cross-table data flow.
    Nothing is removed from LineageDetail.csv or the Excel "Lineage Detail" sheet - that
    always contains the full picture; this switch only thins the graph-focused outputs.

.EXAMPLE
    .\Extract-SqlColumnLineage.ps1 -InputFolder "C:\Repo\StoredProcedures" -OutputFolder "C:\Lineage\Output"

.EXAMPLE
    .\Extract-SqlColumnLineage.ps1 -InputFolder .\procs -OutputFolder .\out -SkipExcel -ExcludeIsolatedColumns

.NOTES
    Author: Generated for column-lineage analysis
    Even with CTE/temp-table/dynamic-SQL handling, this remains a heuristic reader, not
    a full parser (a full parser would use something like
    Microsoft.SqlServer.TransactSql.ScriptDom). Control-flow-dependent logic (IF/ELSE
    branches that populate a temp table differently), PIVOT/UNPIVOT, cursors, and
    correlated subqueries nested more than one level deep are still out of scope and
    will generally end up in "Needs Review" rather than being silently misresolved.
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$InputFolder,

    [Parameter(Mandatory = $true)]
    [string]$OutputFolder,

    [string]$WorkbookName = "SqlColumnLineage",

    [bool]$IncludeSubfolders = $true,

    [switch]$SkipExcel,

    [string]$LogFile,

    [switch]$ExcludeIsolatedColumns
)

$ErrorActionPreference = "Stop"
$script:StartTime = Get-Date

#region ------------------------------- Setup / Logging -------------------------------

if (-not (Test-Path -LiteralPath $InputFolder)) {
    throw "InputFolder not found: $InputFolder"
}
if (-not (Test-Path -LiteralPath $OutputFolder)) {
    New-Item -ItemType Directory -Path $OutputFolder -Force | Out-Null
}

if (-not $LogFile) {
    $LogFile = Join-Path $OutputFolder "LineageExtraction.log"
}
$script:LogPath = $LogFile
Set-Content -LiteralPath $script:LogPath -Value "=== SQL Column Lineage Extraction Log ===" -Encoding UTF8
Add-Content -LiteralPath $script:LogPath -Value "Started:        $($script:StartTime.ToString('yyyy-MM-dd HH:mm:ss'))"
Add-Content -LiteralPath $script:LogPath -Value "InputFolder:    $InputFolder"
Add-Content -LiteralPath $script:LogPath -Value "OutputFolder:   $OutputFolder"
Add-Content -LiteralPath $script:LogPath -Value "SkipExcel:      $($SkipExcel.IsPresent)"
Add-Content -LiteralPath $script:LogPath -Value "ExcludeIsolatedColumns: $($ExcludeIsolatedColumns.IsPresent)"
Add-Content -LiteralPath $script:LogPath -Value "-------------------------------------------------------------"

function Write-Log {
    param([string]$Message, [string]$Level = "INFO")
    $ts = (Get-Date).ToString("HH:mm:ss")
    $color = switch ($Level) {
        "WARN"   { "Yellow" }
        "ERROR"  { "Red" }
        "REVIEW" { "DarkYellow" }
        "OK"     { "Green" }
        default  { "Gray" }
    }
    $line = "[$ts] [$Level] $Message"
    Write-Host $line -ForegroundColor $color
    try {
        Add-Content -LiteralPath $script:LogPath -Value $line -Encoding UTF8
    } catch {
        Write-Host "  (could not write to log file: $($_.Exception.Message))" -ForegroundColor Red
    }
}

$ExcelAvailable = $false
if (-not $SkipExcel) {
    if (-not (Get-Module -ListAvailable -Name ImportExcel)) {
        Write-Log "ImportExcel module not found. Attempting install for current user..." "WARN"
        try {
            Install-Module ImportExcel -Scope CurrentUser -Force -ErrorAction Stop
        } catch {
            Write-Log "Could not install ImportExcel automatically ($($_.Exception.Message)). Will fall back to CSV only." "WARN"
        }
    }
    if (Get-Module -ListAvailable -Name ImportExcel) {
        Import-Module ImportExcel -ErrorAction SilentlyContinue
        $ExcelAvailable = $true
    }
}
if ($SkipExcel) { $ExcelAvailable = $false }

#endregion

#region ------------------------------- Generic text helpers -------------------------------

# Removes -- line comments and /* */ block comments while preserving line breaks
# (replaced with spaces) so downstream line-number tracking stays roughly accurate.
function Remove-SqlComments {
    param([string]$Text)

    $sb = New-Object System.Text.StringBuilder
    $i = 0
    $len = $Text.Length
    $inLineComment = $false
    $inBlockComment = $false
    $inString = $false   # '...'
    $inBracket = $false  # [...]

    while ($i -lt $len) {
        $c  = $Text[$i]
        $c2 = if ($i + 1 -lt $len) { $Text[$i + 1] } else { "`0" }

        if ($inLineComment) {
            if ($c -eq "`n") { $inLineComment = $false; [void]$sb.Append($c) }
            else { [void]$sb.Append(' ') }
            $i++; continue
        }
        if ($inBlockComment) {
            if ($c -eq '*' -and $c2 -eq '/') { $inBlockComment = $false; [void]$sb.Append('  '); $i += 2; continue }
            if ($c -eq "`n") { [void]$sb.Append($c) } else { [void]$sb.Append(' ') }
            $i++; continue
        }
        if ($inString) {
            [void]$sb.Append($c)
            if ($c -eq "'" -and $c2 -eq "'") { [void]$sb.Append($c2); $i += 2; continue }
            if ($c -eq "'") { $inString = $false }
            $i++; continue
        }
        if ($inBracket) {
            [void]$sb.Append($c)
            if ($c -eq ']') { $inBracket = $false }
            $i++; continue
        }

        if ($c -eq '-' -and $c2 -eq '-') { $inLineComment = $true; [void]$sb.Append('  '); $i += 2; continue }
        if ($c -eq '/' -and $c2 -eq '*') { $inBlockComment = $true; [void]$sb.Append('  '); $i += 2; continue }
        if ($c -eq "'") { $inString = $true; [void]$sb.Append($c); $i++; continue }
        if ($c -eq '[') { $inBracket = $true; [void]$sb.Append($c); $i++; continue }

        [void]$sb.Append($c)
        $i++
    }
    return $sb.ToString()
}

# Splits a comma-separated expression list at TOP LEVEL ONLY (ignores commas inside
# (), [], or 'strings'). Used for column lists, SELECT lists, SET clauses.
function Split-TopLevel {
    param([string]$Text, [char]$Delimiter = ',')

    $parts = New-Object System.Collections.Generic.List[string]
    $depth = 0
    $inString = $false
    $inBracket = $false
    $current = New-Object System.Text.StringBuilder
    for ($i = 0; $i -lt $Text.Length; $i++) {
        $c = $Text[$i]
        if ($inString) {
            [void]$current.Append($c)
            if ($c -eq "'") { $inString = $false }
            continue
        }
        if ($inBracket) {
            [void]$current.Append($c)
            if ($c -eq ']') { $inBracket = $false }
            continue
        }
        switch ($c) {
            "'" { $inString = $true; [void]$current.Append($c) }
            '[' { $inBracket = $true; [void]$current.Append($c) }
            '(' { $depth++; [void]$current.Append($c) }
            ')' { $depth--; [void]$current.Append($c) }
            default {
                if ($c -eq $Delimiter -and $depth -eq 0) {
                    $parts.Add($current.ToString())
                    $current = New-Object System.Text.StringBuilder
                } else {
                    [void]$current.Append($c)
                }
            }
        }
    }
    if ($current.Length -gt 0 -or $parts.Count -gt 0) { $parts.Add($current.ToString()) }
    return @($parts | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne "" })
}

# Finds the matching closing paren for the '(' located at $OpenIndex, returns its index or -1.
function Find-MatchingParen {
    param([string]$Text, [int]$OpenIndex)
    $depth = 0
    for ($i = $OpenIndex; $i -lt $Text.Length; $i++) {
        if ($Text[$i] -eq '(') { $depth++ }
        elseif ($Text[$i] -eq ')') {
            $depth--
            if ($depth -eq 0) { return $i }
        }
    }
    return -1
}

# Splits text on the first TOP-LEVEL (outside any parens) UNION / UNION ALL / EXCEPT /
# INTERSECT and returns only the first branch. Used for CTE bodies that combine
# multiple SELECTs - the branches should share the same output shape, so parsing the
# first one is a reasonable approximation of the CTE's column mapping.
function Get-FirstTopLevelBranch {
    param([string]$Text)
    $depth = 0
    foreach ($m in [regex]::Matches($Text, '(?i)\bUNION\s+ALL\b|\bUNION\b|\bEXCEPT\b|\bINTERSECT\b|[()]')) {
        if ($m.Value -eq '(') { $depth++ }
        elseif ($m.Value -eq ')') { $depth-- }
        elseif ($depth -eq 0) { return $Text.Substring(0, $m.Index) }
    }
    return $Text
}

function Normalize-Identifier {
    param([string]$Id)
    if ([string]::IsNullOrWhiteSpace($Id)) { return $Id }
    $Id = $Id.Trim()
    $Id = $Id -replace '[\[\]]', ''
    return $Id
}

function Get-LineNumber {
    param([string]$FullText, [int]$CharIndex)
    if ($CharIndex -le 0) { return 1 }
    $slice = $FullText.Substring(0, [Math]::Min($CharIndex, $FullText.Length))
    return ($slice.ToCharArray() | Where-Object { $_ -eq "`n" } | Measure-Object).Count + 1
}

#endregion

#region ------------------------------- SQL structural parsing -------------------------------

# Splits a cleaned SQL file into procedure blocks: [{Name, Body, StartIndex}]
# Falls back to a single pseudo-procedure "(script-level)" if no CREATE PROC is found,
# so ad-hoc ETL scripts are still processed.
function Get-ProcedureBlocks {
    param([string]$CleanText, [string]$FileName)

    $pattern = '(?im)^\s*CREATE\s+(?:OR\s+ALTER\s+)?PROC(?:EDURE)?\s+([\[\]\w\.\$]+)'
    $matches = [regex]::Matches($CleanText, $pattern)

    if ($matches.Count -eq 0) {
        return @([PSCustomObject]@{
            Name       = "(script-level: $FileName)"
            Body       = $CleanText
            StartIndex = 0
        })
    }

    $blocks = New-Object System.Collections.Generic.List[object]
    for ($i = 0; $i -lt $matches.Count; $i++) {
        $start = $matches[$i].Index
        $end   = if ($i + 1 -lt $matches.Count) { $matches[$i + 1].Index } else { $CleanText.Length }
        $name  = Normalize-Identifier $matches[$i].Groups[1].Value
        $blocks.Add([PSCustomObject]@{
            Name       = $name
            Body       = $CleanText.Substring($start, $end - $start)
            StartIndex = $start
        })
    }
    return $blocks
}

# Parses a FROM ... (JOIN ...)* clause fragment into an alias -> table map.
# Handles: FROM dbo.Table t, JOIN [dbo].[Other] AS o ON ..., comma joins,
# #temp tables, @table variables, and derived tables/subqueries used as a source
# (FROM (SELECT ...) AS alias - registered as a "(derived table)" pseudo-source so the
# rest of the statement still resolves instead of erroring out).
function Get-TableAliasMap {
    param([string]$FromClauseText)

    $map = @{}
    $text = $FromClauseText

    # Derived tables / inline subqueries: FROM ( ... ) [AS] alias
    foreach ($m in [regex]::Matches($text, '(?is)\b(?:FROM|JOIN)\s*\(')) {
        $openIdx = $m.Index + $m.Length - 1
        $closeIdx = Find-MatchingParen -Text $text -OpenIndex $openIdx
        if ($closeIdx -lt 0) { continue }
        $rest = $text.Substring($closeIdx + 1)
        $aliasMatch = [regex]::Match($rest, '^\s*(?:AS\s+)?([A-Za-z_][\w\$]*)')
        if ($aliasMatch.Success) { $map[$aliasMatch.Groups[1].Value] = "(derived table)" }
    }

    # Regular table / temp-table / table-variable references
    $pattern = '(?is)\b(?:FROM|JOIN)\s+([\[\]\w\.\$#@]+)\s*(?:(?:AS)?\s+([A-Za-z_][\w\$]*))?\b'
    foreach ($m in [regex]::Matches($text, $pattern)) {
        $table = Normalize-Identifier $m.Groups[1].Value
        if ($table -match '^(SELECT|WHERE|ON|INNER|LEFT|RIGHT|FULL|OUTER|CROSS|APPLY)$') { continue }
        $alias = if ($m.Groups[2].Success) { $m.Groups[2].Value } else { $null }
        if ($alias -and ($alias -match '^(ON|WHERE|INNER|LEFT|RIGHT|FULL|OUTER|CROSS|APPLY|JOIN)$')) { $alias = $null }
        if ($alias) { $map[$alias] = $table }
        $shortName = ($table -split '\.')[-1]
        if (-not $map.ContainsKey($table)) { $map[$table] = $table }
        if (-not $map.ContainsKey($shortName)) { $map[$shortName] = $table }
    }
    return $map
}

# Given an expression like "t.SomeCol", "SUM(t.Amount)", "CASE WHEN a.X=1 THEN 'Y' ELSE 'N' END",
# resolve the best-guess source table/column plus a flag for whether it was a direct passthrough.
function Resolve-SourceExpression {
    param([string]$Expression, [hashtable]$AliasMap)

    $expr = $Expression.Trim()

    # Direct column reference: alias.column  OR  [alias].[column] OR @var.column OR #temp.column
    if ($expr -match '^\[?([\w\$#@]+)\]?\.\[?([\w\$#]+)\]?$') {
        $aliasOrTable = $Matches[1]
        $col          = $Matches[2]
        $table = if ($AliasMap.ContainsKey($aliasOrTable)) { $AliasMap[$aliasOrTable] } else { $aliasOrTable }
        return [PSCustomObject]@{
            SourceTable  = $table
            SourceColumn = $col
            IsDirect     = $true
            Complexity   = if ($table -eq "(derived table)") { "Derived table - needs manual review" } else { "Direct" }
        }
    }

    # Bare column name with no alias (ambiguous if multiple sources) - only safe with single source table
    if ($expr -match '^\[?([\w\$#]+)\]?$' -and $AliasMap.Count -gt 0) {
        $tables = $AliasMap.Values | Select-Object -Unique
        if ($tables.Count -eq 1) {
            return [PSCustomObject]@{
                SourceTable  = $tables[0]
                SourceColumn = $expr
                IsDirect     = $true
                Complexity   = "Direct (unaliased, single source)"
            }
        }
    }

    # Literal constant (number or quoted string) or NULL/GETDATE()/NEWID()/IDENTITY etc with no column ref
    if ($expr -match "^'.*'$" -or $expr -match '^-?\d+(\.\d+)?$' -or
        $expr -match '(?i)^(NULL|GETDATE\(\)|SYSDATETIME\(\)|NEWID\(\)|IDENTITY\(.*\))$') {
        return [PSCustomObject]@{
            SourceTable  = "(literal)"
            SourceColumn = $expr
            IsDirect     = $false
            Complexity   = "Constant/Literal"
        }
    }

    # Function/expression containing one or more column refs - pull all alias.column refs found inside
    $refs = [regex]::Matches($expr, '\[?([\w\$#@]+)\]?\.\[?([\w\$#]+)\]?')
    if ($refs.Count -gt 0) {
        $resolved = foreach ($r in $refs) {
            $a = $r.Groups[1].Value
            $c = $r.Groups[2].Value
            $t = if ($AliasMap.ContainsKey($a)) { $AliasMap[$a] } else { $a }
            "$t.$c"
        }
        return [PSCustomObject]@{
            SourceTable  = ($resolved -join '; ')
            SourceColumn = "(derived - see expression)"
            IsDirect     = $false
            Complexity   = "Transformed/Expression"
        }
    }

    # Subquery or fully unresolved expression
    if ($expr -match '(?is)\bSELECT\b') {
        return [PSCustomObject]@{
            SourceTable  = "(subquery)"
            SourceColumn = "(subquery)"
            IsDirect     = $false
            Complexity   = "Subquery - needs manual review"
        }
    }

    return [PSCustomObject]@{
        SourceTable  = "(unresolved)"
        SourceColumn = "(unresolved)"
        IsDirect     = $false
        Complexity   = "Unresolved - needs manual review"
    }
}

# Shared select-list resolver used by INSERT-SELECT, SELECT-INTO, and CTE parsing so all
# three apply identical column/alias logic instead of drifting apart over time.
function Resolve-SelectList {
    param([string]$SelectListRaw, [string[]]$ExplicitTargetCols, [hashtable]$AliasMap)

    $selectCols = Split-TopLevel -Text $SelectListRaw
    $results = New-Object System.Collections.Generic.List[object]

    for ($i = 0; $i -lt $selectCols.Count; $i++) {
        $col = $selectCols[$i]
        $targetCol = $null
        if ($ExplicitTargetCols -and $ExplicitTargetCols.Count -eq $selectCols.Count) {
            $targetCol = Normalize-Identifier $ExplicitTargetCols[$i]
        }
        $expr = $col
        if ($col -match '(?is)^(.*?)\bAS\b\s*\[?([\w\$#]+)\]?\s*$') {
            $expr = $Matches[1].Trim()
            if (-not $targetCol) { $targetCol = $Matches[2] }
        } elseif ($col -match '^\[?([\w\$#@]+)\]?\.\[?([\w\$#]+)\]?$') {
            if (-not $targetCol) { $targetCol = $Matches[2] }
        }
        if (-not $targetCol) { $targetCol = "(col$($i+1) - unnamed, review expression)" }

        $resolved = Resolve-SourceExpression -Expression $expr -AliasMap $AliasMap
        $results.Add([PSCustomObject]@{
            TargetColumn = $targetCol
            Expression   = $expr
            SourceTable  = $resolved.SourceTable
            SourceColumn = $resolved.SourceColumn
            Complexity   = $resolved.Complexity
        })
    }
    return $results
}

# Locates WITH cte1 [(cols)] AS ( ... ) [, cte2 AS ( ... )]* blocks. Table hints such as
# WITH (NOLOCK) are excluded because they are always immediately followed by '(' with no
# identifier in between, whereas a CTE name always appears between WITH and its own '('.
function Get-CteDefinitions {
    param([string]$Body)

    $ctes = [ordered]@{}
    foreach ($m in [regex]::Matches($Body, '(?i)\bWITH\b(?!\s*\()')) {
        $pos = $m.Index + $m.Length
        while ($true) {
            while ($pos -lt $Body.Length -and [char]::IsWhiteSpace($Body[$pos])) { $pos++ }
            if ($pos -ge $Body.Length) { break }

            $nameMatch = [regex]::Match($Body.Substring($pos), '^\[?([\w#]+)\]?')
            if (-not $nameMatch.Success) { break }
            if ($nameMatch.Groups[1].Value -match '(?i)^(SELECT|INSERT|UPDATE|MERGE|DELETE)$') { break }
            $cteName = $nameMatch.Groups[1].Value
            $pos += $nameMatch.Length

            while ($pos -lt $Body.Length -and [char]::IsWhiteSpace($Body[$pos])) { $pos++ }
            if ($pos -ge $Body.Length) { break }

            if ($Body[$pos] -eq '(') {
                $closeIdx = Find-MatchingParen -Text $Body -OpenIndex $pos
                if ($closeIdx -lt 0) { break }
                $pos = $closeIdx + 1
                while ($pos -lt $Body.Length -and [char]::IsWhiteSpace($Body[$pos])) { $pos++ }
            }

            $asMatch = [regex]::Match($Body.Substring($pos), '(?i)^AS\s*\(')
            if (-not $asMatch.Success) { break }
            $openIdx = $pos + $asMatch.Value.Length - 1
            $closeIdx = Find-MatchingParen -Text $Body -OpenIndex $openIdx
            if ($closeIdx -lt 0) { break }
            $cteBody = $Body.Substring($openIdx + 1, $closeIdx - $openIdx - 1)
            $isRecursive = [bool]([regex]::IsMatch($cteBody, '(?i)\b' + [regex]::Escape($cteName) + '\b'))

            $ctes[$cteName] = [PSCustomObject]@{
                Name        = $cteName
                Body        = $cteBody
                StartIndex  = $m.Index
                IsRecursive = $isRecursive
            }

            $pos = $closeIdx + 1
            while ($pos -lt $Body.Length -and [char]::IsWhiteSpace($Body[$pos])) { $pos++ }
            if ($pos -lt $Body.Length -and $Body[$pos] -eq ',') { $pos++; continue }
            break
        }
    }
    return $ctes
}

#endregion

#region ------------------------------- Statement parsers -------------------------------

$script:LineageRows = New-Object System.Collections.Generic.List[object]
$script:ReviewRows  = New-Object System.Collections.Generic.List[object]

function Add-LineageRow {
    param($FileName, $Procedure, $StatementType, $LineNumber,
          $TargetTable, $TargetColumn, $SourceTable, $SourceColumn,
          $Expression, $Complexity)
    $script:LineageRows.Add([PSCustomObject]@{
        SourceFile     = $FileName
        Procedure      = $Procedure
        StatementType  = $StatementType
        LineNumber     = $LineNumber
        TargetTable    = $TargetTable
        TargetColumn   = $TargetColumn
        SourceTable    = $SourceTable
        SourceColumn   = $SourceColumn
        Expression     = $Expression
        Complexity     = $Complexity
        NeedsReview    = ($Complexity -match 'review|Subquery|Unresolved|Derived table')
    })
}

function Add-ReviewRow {
    param($FileName, $Procedure, $StatementType, $LineNumber, $Snippet, $Reason)
    $flatSnippet = ($Snippet -replace '\s+', ' ').Trim()
    $flatSnippet = $flatSnippet.Substring(0, [Math]::Min(200, $flatSnippet.Length))
    $script:ReviewRows.Add([PSCustomObject]@{
        SourceFile    = $FileName
        Procedure     = $Procedure
        StatementType = $StatementType
        LineNumber    = $LineNumber
        Reason        = $Reason
        Snippet       = $flatSnippet
    })
    Write-Log "$FileName | $Procedure | line $LineNumber | $StatementType | $Reason" "REVIEW"
}

# INSERT INTO target (col1, col2, ...) SELECT expr1 [AS a1], expr2 [AS a2], ... FROM ... [WHERE ...]
function Parse-InsertSelect {
    param([string]$Body, [string]$FileName, [string]$Procedure)

    $pattern = '(?is)INSERT\s+INTO\s+([\[\]\w\.\$#@]+)\s*(\(([^)]*)\))?\s*SELECT\s+(.*?)\bFROM\b(.*?)(?=;|\bINSERT\s+INTO\b|\bUPDATE\b|\bMERGE\b|\bEND\b\s*$|$)'
    foreach ($m in [regex]::Matches($Body, $pattern)) {
        $lineNo      = Get-LineNumber -FullText $Body -CharIndex $m.Index
        $targetTable = Normalize-Identifier $m.Groups[1].Value
        $targetColsRaw = $m.Groups[3].Value
        $selectListRaw = $m.Groups[4].Value
        $fromClauseRaw = $m.Groups[5].Value

        if ($selectListRaw -match '(?i)^\s*(TOP\s+\d+\s+)?\*\s*$') {
            Add-ReviewRow -FileName $FileName -Procedure $Procedure -StatementType "INSERT-SELECT" `
                -LineNumber $lineNo -Snippet $m.Value -Reason "SELECT * used - column mapping cannot be resolved without schema metadata"
            continue
        }

        $aliasMap   = Get-TableAliasMap -FromClauseText $fromClauseRaw
        $targetCols = if ($targetColsRaw) { Split-TopLevel -Text $targetColsRaw } else { @() }

        foreach ($row in (Resolve-SelectList -SelectListRaw $selectListRaw -ExplicitTargetCols $targetCols -AliasMap $aliasMap)) {
            Add-LineageRow -FileName $FileName -Procedure $Procedure -StatementType "INSERT-SELECT" -LineNumber $lineNo `
                -TargetTable $targetTable -TargetColumn $row.TargetColumn `
                -SourceTable $row.SourceTable -SourceColumn $row.SourceColumn `
                -Expression $row.Expression -Complexity $row.Complexity
        }
    }
}

# SELECT expr1 [AS a1], ... INTO #Temp | @TableVar | table FROM ... [WHERE ...]
# Populates a temp table / table variable from scratch. Later statements that read FROM
# this name resolve normally through Get-TableAliasMap, since it is just another table
# name at that point - so this parser is what makes the "source -> #temp -> target"
# chain show up in the graph instead of stopping at the temp table.
function Parse-SelectInto {
    param([string]$Body, [string]$FileName, [string]$Procedure)

    $pattern = '(?is)\bSELECT\s+(.*?)\bINTO\s+([\[\]\w\.\$#@]+)\s*\bFROM\b(.*?)(?=;|\bINSERT\s+INTO\b|\bUPDATE\b|\bMERGE\b|$)'
    foreach ($m in [regex]::Matches($Body, $pattern)) {
        $lineNo        = Get-LineNumber -FullText $Body -CharIndex $m.Index
        $selectListRaw = $m.Groups[1].Value
        $targetTable   = Normalize-Identifier $m.Groups[2].Value
        $fromClauseRaw = $m.Groups[3].Value

        if ($selectListRaw -match '(?i)^\s*(TOP\s+\d+\s+)?\*\s*$') {
            Add-ReviewRow -FileName $FileName -Procedure $Procedure -StatementType "SELECT-INTO" `
                -LineNumber $lineNo -Snippet $m.Value -Reason "SELECT * ... INTO $targetTable - column mapping cannot be resolved"
            continue
        }

        $aliasMap = Get-TableAliasMap -FromClauseText $fromClauseRaw
        foreach ($row in (Resolve-SelectList -SelectListRaw $selectListRaw -ExplicitTargetCols @() -AliasMap $aliasMap)) {
            Add-LineageRow -FileName $FileName -Procedure $Procedure -StatementType "SELECT-INTO" -LineNumber $lineNo `
                -TargetTable $targetTable -TargetColumn $row.TargetColumn `
                -SourceTable $row.SourceTable -SourceColumn $row.SourceColumn `
                -Expression $row.Expression -Complexity $row.Complexity
        }
    }
}

# WITH cte AS ( SELECT ... FROM ... ) - captures the CTE's own column mapping back to
# real source tables/temp tables so downstream statements that read FROM the CTE show a
# complete chain rather than stopping at an opaque CTE name.
function Parse-CteDefinitions {
    param([string]$Body, [string]$FileName, [string]$Procedure)

    $ctes = Get-CteDefinitions -Body $Body
    foreach ($name in $ctes.Keys) {
        $cte = $ctes[$name]
        $lineNo = Get-LineNumber -FullText $Body -CharIndex $cte.StartIndex

        if ($cte.IsRecursive) {
            Add-ReviewRow -FileName $FileName -Procedure $Procedure -StatementType "CTE-DEFINITION" `
                -LineNumber $lineNo -Snippet $cte.Body -Reason "Recursive CTE '$name' - static lineage cannot safely unroll the recursion; review manually"
            continue
        }

        $firstBranch = Get-FirstTopLevelBranch -Text $cte.Body
        $selMatch = [regex]::Match($firstBranch, '(?is)SELECT\s+(.*?)\bFROM\b(.*)$')
        if (-not $selMatch.Success) {
            Add-ReviewRow -FileName $FileName -Procedure $Procedure -StatementType "CTE-DEFINITION" `
                -LineNumber $lineNo -Snippet $firstBranch -Reason "Could not locate a SELECT...FROM inside CTE '$name'"
            continue
        }

        $selectListRaw = $selMatch.Groups[1].Value
        $fromClauseRaw = $selMatch.Groups[2].Value

        if ($selectListRaw -match '(?i)^\s*(TOP\s+\d+\s+)?\*\s*$') {
            Add-ReviewRow -FileName $FileName -Procedure $Procedure -StatementType "CTE-DEFINITION" `
                -LineNumber $lineNo -Snippet $firstBranch -Reason "SELECT * inside CTE '$name' - cannot resolve column mapping"
            continue
        }

        $aliasMap = Get-TableAliasMap -FromClauseText $fromClauseRaw
        foreach ($row in (Resolve-SelectList -SelectListRaw $selectListRaw -ExplicitTargetCols @() -AliasMap $aliasMap)) {
            Add-LineageRow -FileName $FileName -Procedure $Procedure -StatementType "CTE-DEFINITION" -LineNumber $lineNo `
                -TargetTable $name -TargetColumn $row.TargetColumn `
                -SourceTable $row.SourceTable -SourceColumn $row.SourceColumn `
                -Expression $row.Expression -Complexity $row.Complexity
        }
    }
}

# UPDATE target SET col1 = expr1, col2 = expr2 [FROM ... JOIN ...] [WHERE ...]
function Parse-UpdateSet {
    param([string]$Body, [string]$FileName, [string]$Procedure)

    $pattern = '(?is)\bUPDATE\s+([\[\]\w\.\$#@]+)\s+SET\s+(.*?)(?:\bFROM\b(.*?))?(?=;|\bWHERE\b|\bINSERT\s+INTO\b|\bUPDATE\b|\bMERGE\b|$)'
    foreach ($m in [regex]::Matches($Body, $pattern)) {
        $lineNo      = Get-LineNumber -FullText $Body -CharIndex $m.Index
        $targetTable = Normalize-Identifier $m.Groups[1].Value
        $setClause   = $m.Groups[2].Value
        $fromClause  = if ($m.Groups[3].Success) { $m.Groups[3].Value } else { "" }

        $aliasMap = Get-TableAliasMap -FromClauseText $fromClause
        if (-not $aliasMap.ContainsKey($targetTable)) { $aliasMap[$targetTable] = $targetTable }

        $assignments = Split-TopLevel -Text $setClause
        foreach ($a in $assignments) {
            if ($a -notmatch '=') { continue }
            $eqIdx = $a.IndexOf('=')
            $lhs = $a.Substring(0, $eqIdx).Trim()
            $rhs = $a.Substring($eqIdx + 1).Trim()
            $targetCol = Normalize-Identifier (($lhs -split '\.')[-1])

            $resolved = Resolve-SourceExpression -Expression $rhs -AliasMap $aliasMap
            Add-LineageRow -FileName $FileName -Procedure $Procedure -StatementType "UPDATE-SET" -LineNumber $lineNo `
                -TargetTable $targetTable -TargetColumn $targetCol `
                -SourceTable $resolved.SourceTable -SourceColumn $resolved.SourceColumn `
                -Expression $rhs -Complexity $resolved.Complexity
        }
    }
}

# MERGE INTO target USING source ON (...) WHEN MATCHED THEN UPDATE SET ... WHEN NOT MATCHED THEN INSERT (...) VALUES (...)
function Parse-Merge {
    param([string]$Body, [string]$FileName, [string]$Procedure)

    $pattern = '(?is)MERGE\s+(?:INTO\s+)?([\[\]\w\.\$#@]+)\s*(?:AS\s+)?([A-Za-z_]\w*)?\s+USING\s+(.*?)\bON\b(.*?)(?=\bWHEN\b)(.*?)(?=;|$)'
    foreach ($m in [regex]::Matches($Body, $pattern)) {
        $lineNo      = Get-LineNumber -FullText $Body -CharIndex $m.Index
        $targetTable = Normalize-Identifier $m.Groups[1].Value
        $targetAlias = $m.Groups[2].Value
        $usingClause = $m.Groups[3].Value
        $whenClauses = $m.Groups[5].Value

        $aliasMap = Get-TableAliasMap -FromClauseText ("FROM " + $usingClause)
        if ($targetAlias) { $aliasMap[$targetAlias] = $targetTable }
        $aliasMap[$targetTable] = $targetTable

        foreach ($um in [regex]::Matches($whenClauses, '(?is)WHEN\s+MATCHED\b[^T]*?THEN\s+UPDATE\s+SET\s+(.*?)(?=\bWHEN\b|;|$)')) {
            $setClause = $um.Groups[1].Value
            foreach ($a in (Split-TopLevel -Text $setClause)) {
                if ($a -notmatch '=') { continue }
                $eqIdx = $a.IndexOf('=')
                $lhs = Normalize-Identifier (($a.Substring(0, $eqIdx).Trim() -split '\.')[-1])
                $rhs = $a.Substring($eqIdx + 1).Trim()
                $resolved = Resolve-SourceExpression -Expression $rhs -AliasMap $aliasMap
                Add-LineageRow -FileName $FileName -Procedure $Procedure -StatementType "MERGE-UPDATE" -LineNumber $lineNo `
                    -TargetTable $targetTable -TargetColumn $lhs `
                    -SourceTable $resolved.SourceTable -SourceColumn $resolved.SourceColumn `
                    -Expression $rhs -Complexity $resolved.Complexity
            }
        }

        foreach ($im in [regex]::Matches($whenClauses, '(?is)WHEN\s+NOT\s+MATCHED\b.*?THEN\s+INSERT\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)')) {
            $cols = Split-TopLevel -Text $im.Groups[1].Value
            $vals = Split-TopLevel -Text $im.Groups[2].Value
            for ($i = 0; $i -lt $cols.Count -and $i -lt $vals.Count; $i++) {
                $targetCol = Normalize-Identifier $cols[$i]
                $resolved = Resolve-SourceExpression -Expression $vals[$i] -AliasMap $aliasMap
                Add-LineageRow -FileName $FileName -Procedure $Procedure -StatementType "MERGE-INSERT" -LineNumber $lineNo `
                    -TargetTable $targetTable -TargetColumn $targetCol `
                    -SourceTable $resolved.SourceTable -SourceColumn $resolved.SourceColumn `
                    -Expression $vals[$i] -Complexity $resolved.Complexity
            }
        }

        if (-not $whenClauses.Trim()) {
            Add-ReviewRow -FileName $FileName -Procedure $Procedure -StatementType "MERGE" -LineNumber $lineNo `
                -Snippet $m.Value -Reason "MERGE WHEN clauses could not be isolated - review manually"
        }
    }
}

# Finds sp_executesql / EXEC(@var) occurrences and, best-effort, sniffs nearby text for
# plausible table names (FROM/JOIN/INTO/UPDATE followed by an identifier) to include as
# a hint in the log - this is never treated as resolved lineage, only as a pointer for
# the person reviewing the flagged item.
function Get-DynamicSqlTableHint {
    param([string]$Body, [int]$Index, [int]$WindowSize = 800)
    $endIdx = [Math]::Min($Body.Length, $Index + $WindowSize)
    $window = $Body.Substring($Index, $endIdx - $Index)
    $tables = [regex]::Matches($window, '(?i)\b(?:FROM|JOIN|INTO|UPDATE)\s+([\[\]\w\.\$#@]+)') |
        ForEach-Object { Normalize-Identifier $_.Groups[1].Value } |
        Where-Object { $_ -notmatch '(?i)^(SELECT|WHERE|ON)$' } |
        Select-Object -Unique
    if (@($tables).Count -eq 0) { return $null }
    return ($tables -join ', ')
}

function Find-DynamicSqlOccurrences {
    param([string]$Body, [string]$FileName, [string]$Procedure)

    foreach ($m in [regex]::Matches($Body, '(?i)\bsp_executesql\b|\bEXEC(?:UTE)?\s*\(\s*@')) {
        $lineNo = Get-LineNumber -FullText $Body -CharIndex $m.Index
        $hint = Get-DynamicSqlTableHint -Body $Body -Index $m.Index
        $reason = "Dynamic SQL - lineage inside the string cannot be statically resolved."
        if ($hint) { $reason += " Possible tables referenced nearby: $hint" }
        Add-ReviewRow -FileName $FileName -Procedure $Procedure -StatementType "DYNAMIC-SQL" `
            -LineNumber $lineNo -Snippet $m.Value -Reason $reason
    }
}

# Static calls to other stored procedures (EXEC dbo.OtherProc ...). Not an error - just
# informational, since this tool only analyzes the .sql file it was given and lineage
# genuinely continues inside that other procedure.
function Find-CrossProcedureCalls {
    param([string]$Body, [string]$FileName, [string]$Procedure)

    foreach ($m in [regex]::Matches($Body, '(?i)\bEXEC(?:UTE)?\s+(?!\(|sp_executesql\b)([\[\]\w\.\$#]+)')) {
        $lineNo = Get-LineNumber -FullText $Body -CharIndex $m.Index
        $calledProc = Normalize-Identifier $m.Groups[1].Value
        Add-ReviewRow -FileName $FileName -Procedure $Procedure -StatementType "CROSS-PROC-CALL" `
            -LineNumber $lineNo -Snippet $calledProc -Reason "Calls procedure '$calledProc' - lineage continues there; run this tool against that procedure's .sql file too"
    }
}

#endregion

#region ------------------------------- Main processing loop -------------------------------

Write-Log "Scanning '$InputFolder' for .sql files..."
$files = Get-ChildItem -LiteralPath $InputFolder -Filter *.sql -Recurse:$IncludeSubfolders -File
Write-Log "Found $($files.Count) .sql file(s)."

$procedureStats = New-Object System.Collections.Generic.List[object]

foreach ($file in $files) {
    try {
        Write-Log "Processing: $($file.Name)"
        $raw   = Get-Content -LiteralPath $file.FullName -Raw -ErrorAction Stop
        $clean = Remove-SqlComments -Text $raw

        $procBlocks = Get-ProcedureBlocks -CleanText $clean -FileName $file.Name

        foreach ($blk in $procBlocks) {
            $beforeCount = $script:LineageRows.Count
            try {
                Parse-CteDefinitions -Body $blk.Body -FileName $file.Name -Procedure $blk.Name
                Parse-SelectInto     -Body $blk.Body -FileName $file.Name -Procedure $blk.Name
                Parse-InsertSelect   -Body $blk.Body -FileName $file.Name -Procedure $blk.Name
                Parse-UpdateSet      -Body $blk.Body -FileName $file.Name -Procedure $blk.Name
                Parse-Merge          -Body $blk.Body -FileName $file.Name -Procedure $blk.Name
                Find-DynamicSqlOccurrences  -Body $blk.Body -FileName $file.Name -Procedure $blk.Name
                Find-CrossProcedureCalls    -Body $blk.Body -FileName $file.Name -Procedure $blk.Name
            }
            catch {
                Write-Log "Failed to parse procedure '$($blk.Name)' in $($file.Name): $($_.Exception.Message)" "ERROR"
                Add-ReviewRow -FileName $file.Name -Procedure $blk.Name -StatementType "PARSE-ERROR" `
                    -LineNumber 1 -Snippet $_.Exception.Message -Reason "Unhandled parsing error within this procedure - see message"
            }
            $mappedCount = $script:LineageRows.Count - $beforeCount

            $procedureStats.Add([PSCustomObject]@{
                SourceFile          = $file.Name
                Procedure           = $blk.Name
                ColumnMappingsFound = $mappedCount
            })
        }
    }
    catch {
        Write-Log "Failed to process $($file.Name): $($_.Exception.Message)" "ERROR"
        Add-ReviewRow -FileName $file.Name -Procedure "(file-level)" -StatementType "PARSE-ERROR" `
            -LineNumber 1 -Snippet $_.Exception.Message -Reason "Unhandled parsing error at file level - see message"
    }
}

Write-Log ("Extracted {0} column-lineage row(s) and flagged {1} item(s) for review." -f $script:LineageRows.Count, $script:ReviewRows.Count) "OK"

#endregion

#region ------------------------------- Build Nodes / Edges for graph viewer -------------------------------

function Get-NodeId {
    param($Table, $Column)
    "$Table.$Column"
}

$nodeMap = @{}
$edgeMap = @{}

foreach ($row in $script:LineageRows) {
    $srcId = Get-NodeId $row.SourceTable $row.SourceColumn
    $tgtId = Get-NodeId $row.TargetTable $row.TargetColumn

    if (-not $nodeMap.ContainsKey($srcId)) {
        $nodeMap[$srcId] = [PSCustomObject]@{ Id = $srcId; Table = $row.SourceTable; Column = $row.SourceColumn; Role = "Source" }
    }
    if (-not $nodeMap.ContainsKey($tgtId)) {
        $nodeMap[$tgtId] = [PSCustomObject]@{ Id = $tgtId; Table = $row.TargetTable; Column = $row.TargetColumn; Role = "Target" }
    } else {
        if ($nodeMap[$tgtId].Role -eq "Source") { $nodeMap[$tgtId].Role = "Source+Target" }
    }

    $edgeKey = "$srcId|$tgtId|$($row.Procedure)"
    if (-not $edgeMap.ContainsKey($edgeKey)) {
        $edgeMap[$edgeKey] = [PSCustomObject]@{
            Source         = $srcId
            Target         = $tgtId
            Procedure      = $row.Procedure
            SourceFile     = $row.SourceFile
            StatementTypes = @($row.StatementType)
            Expressions    = @($row.Expression)
            Complexity     = $row.Complexity
            NeedsReview    = $row.NeedsReview
        }
    } else {
        $edgeMap[$edgeKey].StatementTypes += $row.StatementType
        $edgeMap[$edgeKey].Expressions    += $row.Expression
    }
}

# A pseudo/placeholder table (not a real persisted table) - literals, unresolved
# expressions, subqueries, and derived-table markers all look like "(something)".
function Test-PseudoTable {
    param([string]$Table)
    return [bool]([regex]::IsMatch($Table, '^\(.*\)$'))
}

function Test-CrossTableEdge {
    param($Edge)
    $srcTable = if ($nodeMap.ContainsKey($Edge.Source)) { $nodeMap[$Edge.Source].Table } else { $null }
    $tgtTable = if ($nodeMap.ContainsKey($Edge.Target)) { $nodeMap[$Edge.Target].Table } else { $null }
    if (-not $srcTable -or -not $tgtTable) { return $false }
    if (Test-PseudoTable $srcTable) { return $false }
    if (Test-PseudoTable $tgtTable) { return $false }
    return ($srcTable -ne $tgtTable)
}

# Nodes that participate in at least one real cross-table relationship. Used by
# -ExcludeIsolatedColumns to thin the graph-focused outputs down to columns that
# actually move data between tables.
$crossTableNodeIds = New-Object System.Collections.Generic.HashSet[string]
foreach ($e in $edgeMap.Values) {
    if (Test-CrossTableEdge -Edge $e) {
        [void]$crossTableNodeIds.Add($e.Source)
        [void]$crossTableNodeIds.Add($e.Target)
    }
}

$isolatedNodeCount = 0
$isolatedEdgeCount = 0

$nodesOut = $nodeMap.Values | Sort-Object Table, Column | ForEach-Object {
    $isIsolated = -not $crossTableNodeIds.Contains($_.Id)
    if ($isIsolated) { $isolatedNodeCount++ }
    if ($ExcludeIsolatedColumns -and $isIsolated) { return }
    [PSCustomObject]@{
        Id     = $_.Id
        Table  = $_.Table
        Column = $_.Column
        Role   = $_.Role
    }
}

$edgesOut = $edgeMap.Values | Sort-Object Source, Target | ForEach-Object {
    $isCrossTable = Test-CrossTableEdge -Edge $_
    if (-not $isCrossTable) { $isolatedEdgeCount++ }
    if ($ExcludeIsolatedColumns -and -not $isCrossTable) { return }
    [PSCustomObject]@{
        Source         = $_.Source
        Target         = $_.Target
        Procedure      = $_.Procedure
        SourceFile     = $_.SourceFile
        StatementType  = ($_.StatementTypes | Select-Object -Unique) -join '; '
        Transformation = ($_.Expressions    | Select-Object -Unique) -join ' | '
        Complexity     = $_.Complexity
        NeedsReview    = $_.NeedsReview
    }
}

if ($ExcludeIsolatedColumns) {
    Write-Log "ExcludeIsolatedColumns: dropped $isolatedNodeCount single-table-only column(s) and $isolatedEdgeCount same-table/constant edge(s) from Nodes/Edges output." "OK"
} elseif ($isolatedNodeCount -gt 0) {
    Write-Log "$isolatedNodeCount column(s) only relate to their own table (constants/self-updates). Re-run with -ExcludeIsolatedColumns to drop them from the graph output." "INFO"
}

#endregion

#region ------------------------------- Write CSVs (always) -------------------------------

$csvLineagePath = Join-Path $OutputFolder "LineageDetail.csv"
$csvNodesPath   = Join-Path $OutputFolder "Nodes.csv"
$csvEdgesPath   = Join-Path $OutputFolder "Edges.csv"
$csvReviewPath  = Join-Path $OutputFolder "NeedsReview.csv"
$csvProcPath    = Join-Path $OutputFolder "Procedures.csv"

$script:LineageRows | Export-Csv -LiteralPath $csvLineagePath -NoTypeInformation -Encoding UTF8
$nodesOut           | Export-Csv -LiteralPath $csvNodesPath   -NoTypeInformation -Encoding UTF8
$edgesOut           | Export-Csv -LiteralPath $csvEdgesPath   -NoTypeInformation -Encoding UTF8
$script:ReviewRows  | Export-Csv -LiteralPath $csvReviewPath  -NoTypeInformation -Encoding UTF8
$procedureStats     | Export-Csv -LiteralPath $csvProcPath    -NoTypeInformation -Encoding UTF8

Write-Log "CSV files written to $OutputFolder" "OK"

#endregion

#region ------------------------------- Write Excel workbook (if available) -------------------------------

if ($ExcelAvailable) {
    $xlsxPath = Join-Path $OutputFolder "$WorkbookName.xlsx"
    if (Test-Path -LiteralPath $xlsxPath) { Remove-Item -LiteralPath $xlsxPath -Force }

    try {
        $script:LineageRows |
            Export-Excel -Path $xlsxPath -WorksheetName "Lineage Detail" -AutoSize -FreezeTopRow -AutoFilter -TableName "LineageDetail" -TableStyle Medium2

        $nodesOut |
            Export-Excel -Path $xlsxPath -WorksheetName "Nodes" -AutoSize -FreezeTopRow -AutoFilter -TableName "Nodes" -TableStyle Medium6

        $edgesOut |
            Export-Excel -Path $xlsxPath -WorksheetName "Edges" -AutoSize -FreezeTopRow -AutoFilter -TableName "Edges" -TableStyle Medium9

        $procedureStats |
            Export-Excel -Path $xlsxPath -WorksheetName "Procedures" -AutoSize -FreezeTopRow -AutoFilter -TableName "Procedures" -TableStyle Medium4

        if ($script:ReviewRows.Count -gt 0) {
            $script:ReviewRows |
                Export-Excel -Path $xlsxPath -WorksheetName "Needs Review" -AutoSize -FreezeTopRow -AutoFilter -TableName "NeedsReview" -TableStyle Medium11
        }

        # Conditional formatting: highlight rows in Lineage Detail where NeedsReview = True
        $pkg = Open-ExcelPackage -Path $xlsxPath
        $ws = $pkg.Workbook.Worksheets["Lineage Detail"]
        if ($ws -and $ws.Dimension) {
            $lastRow = $ws.Dimension.End.Row
            $needsReviewColIndex = 1
            for ($c = 1; $c -le $ws.Dimension.End.Column; $c++) {
                if ($ws.Cells[1, $c].Value -eq "NeedsReview") { $needsReviewColIndex = $c; break }
            }
            $colLetter = [OfficeOpenXml.ExcelCellAddress]::GetColumnLetter($needsReviewColIndex)
            $range = "A2:{0}{1}" -f [OfficeOpenXml.ExcelCellAddress]::GetColumnLetter($ws.Dimension.End.Column), $lastRow
            $rule = $ws.ConditionalFormatting.AddExpression((New-Object OfficeOpenXml.ExcelAddress($range)))
            $rule.Formula = "`$$($colLetter)2=TRUE"
            $rule.Style.Fill.PatternType = [OfficeOpenXml.Style.ExcelFillStyle]::Solid
            $rule.Style.Fill.BackgroundColor.Color = [System.Drawing.Color]::FromArgb(255, 242, 204)
        }
        Close-ExcelPackage $pkg

        Write-Log "Excel workbook written: $xlsxPath" "OK"
    }
    catch {
        Write-Log "Excel generation failed ($($_.Exception.Message)). CSVs are still available in $OutputFolder." "ERROR"
    }
} else {
    Write-Log "ImportExcel not available - skipped .xlsx generation. Use the CSVs in $OutputFolder (they open fine in Excel too)." "WARN"
}

#endregion

$elapsed = (Get-Date) - $script:StartTime
Write-Log ("Done in {0:N1}s. Files: {1} | Procedures: {2} | Lineage rows: {3} | Needs review: {4}" -f `
    $elapsed.TotalSeconds, $files.Count, $procedureStats.Count, $script:LineageRows.Count, $script:ReviewRows.Count) "OK"
Write-Log "Review log written to: $script:LogPath"
Write-Log "Next: open the HTML lineage graph viewer and load Nodes.csv + Edges.csv (or the .xlsx) from $OutputFolder"

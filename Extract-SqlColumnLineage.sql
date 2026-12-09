/*
===============================================================================
 Extract-SqlColumnLineage.sql
-------------------------------------------------------------------------------
 Builds the same feeds as Extract-SqlColumnLineage.ps1, but from the database's
 own catalog (no .sql files needed). Run it in the database you want to analyse.

 Requires : SQL Server 2017+ (STRING_AGG). VIEW DEFINITION on the objects.
 Output   : FIVE result sets, in this order, with the same columns as the CSVs
              1. LineageDetail   (LineageDetail.csv)
              2. Nodes           (Nodes.csv)
              3. Edges           (Edges.csv)
              4. Procedures      (Procedures.csv)
              5. NeedsReview     (NeedsReview.csv)
            In SSMS use the results grid > "Save Results As..." per grid, or
            load them with a small PowerShell/ADO.NET wrapper.

 HOW LINEAGE IS DERIVED (what the catalog can and cannot tell us)
   A. EXACT column lineage  - sys.dm_exec_describe_first_result_set(_for_object)
        * Views : each view column -> the base table.column it comes from.
                  (view-on-view chains are collapsed to the base tables)
        * Procs : each column of the proc's first result set -> source column.
        Computed/expression columns have no single source and are flagged.
   B. INFERRED write lineage - sys.dm_sql_referenced_entities
        The catalog tells us which columns a procedure READS (is_selected) and
        WRITES (is_updated), but NOT which read column feeds which written
        column. We pair them by identical column name across different tables
        and mark every such row NeedsReview = True. Written columns that have
        no same-named source are listed in NeedsReview instead of guessed at.
   C. NEEDS REVIEW - dynamic SQL, SELECT * / INSERT without column list,
        ambiguous / caller-dependent names, cross-procedure calls, unresolved or
        cross-database references, #temp / @table-variable staging, encrypted
        modules, and any object the catalog could not describe.

 KNOWN LIMITS (same spirit as the PS script: flag, don't guess)
   * SQL Server dependency tracking does NOT follow #temp tables or table
     variables, so multi-step ETL staged through them is only partly visible.
     Such procedures are flagged. (The file-parsing script resolves these.)
   * Renamed / derived columns written by a procedure cannot be paired from
     catalog data alone - they show up in NeedsReview, not in LineageDetail.
   * Dynamic-SQL detection is a text match on the module definition, so a
     comment containing "sp_executesql" will also be flagged.
===============================================================================
*/
SET NOCOUNT ON;

-------------------------------------------------------------------------------
-- 0. Settings
-------------------------------------------------------------------------------
DECLARE @SchemaFilter           sysname = NULL;  -- e.g. N'dbo'; NULL = all non-system schemas
DECLARE @IncludeViews           bit     = 1;
DECLARE @IncludeTriggers        bit     = 1;
DECLARE @InferNameMatchedPairs  bit     = 1;     -- section B pairing (needs-review rows)
DECLARE @ExcludeIsolatedColumns bit     = 0;     -- same meaning as the PS switch
DECLARE @SourceFile             nvarchar(260) = DB_NAME();  -- stands in for the .sql file name

-------------------------------------------------------------------------------
-- 1. Staging tables
-------------------------------------------------------------------------------
IF OBJECT_ID('tempdb..#Objs')    IS NOT NULL DROP TABLE #Objs;
IF OBJECT_ID('tempdb..#Refs')    IS NOT NULL DROP TABLE #Refs;
IF OBJECT_ID('tempdb..#Exact')   IS NOT NULL DROP TABLE #Exact;
IF OBJECT_ID('tempdb..#Lineage') IS NOT NULL DROP TABLE #Lineage;
IF OBJECT_ID('tempdb..#Review')  IS NOT NULL DROP TABLE #Review;
IF OBJECT_ID('tempdb..#Edges')   IS NOT NULL DROP TABLE #Edges;

CREATE TABLE #Objs (
    object_id   int PRIMARY KEY,
    SchemaName  nvarchar(128)  COLLATE DATABASE_DEFAULT,
    ObjName     nvarchar(128)  COLLATE DATABASE_DEFAULT,
    FullName    nvarchar(512)  COLLATE DATABASE_DEFAULT,   -- [schema].[name] for catalog calls
    PlainName   nvarchar(512)  COLLATE DATABASE_DEFAULT,   -- schema.name for output
    ObjType     varchar(2)     COLLATE DATABASE_DEFAULT,   -- P / V / TR
    IsEncrypted bit,
    Definition  nvarchar(max)  COLLATE DATABASE_DEFAULT
);

CREATE TABLE #Refs (
    object_id       int,
    TblName         nvarchar(512) COLLATE DATABASE_DEFAULT,
    ColName         nvarchar(256) COLLATE DATABASE_DEFAULT,   -- NULL = table-level row
    IsSelected      bit,
    IsUpdated       bit,
    IsSelectAll     bit,
    IsInsertAll     bit,
    IsAmbiguous     bit,
    IsCallerDep     bit
);

CREATE TABLE #Exact (
    object_id  int,
    Ordinal    int,
    ColName    nvarchar(256) COLLATE DATABASE_DEFAULT,
    SrcDb      nvarchar(256) COLLATE DATABASE_DEFAULT,
    SrcSchema  nvarchar(256) COLLATE DATABASE_DEFAULT,
    SrcTable   nvarchar(256) COLLATE DATABASE_DEFAULT,
    SrcCol     nvarchar(256) COLLATE DATABASE_DEFAULT,
    ErrNo      int,
    ErrMsg     nvarchar(max) COLLATE DATABASE_DEFAULT
);

CREATE TABLE #Lineage (
    SourceFile    nvarchar(260)  COLLATE DATABASE_DEFAULT,
    [Procedure]   nvarchar(512)  COLLATE DATABASE_DEFAULT,
    StatementType nvarchar(50)   COLLATE DATABASE_DEFAULT,
    LineNumber    int,
    TargetTable   nvarchar(512)  COLLATE DATABASE_DEFAULT,
    TargetColumn  nvarchar(256)  COLLATE DATABASE_DEFAULT,
    SourceTable   nvarchar(512)  COLLATE DATABASE_DEFAULT,
    SourceColumn  nvarchar(256)  COLLATE DATABASE_DEFAULT,
    Expression    nvarchar(1000) COLLATE DATABASE_DEFAULT,
    Complexity    nvarchar(100)  COLLATE DATABASE_DEFAULT,
    NeedsReview   bit
);

CREATE TABLE #Review (
    SourceFile    nvarchar(260) COLLATE DATABASE_DEFAULT,
    [Procedure]   nvarchar(512) COLLATE DATABASE_DEFAULT,
    StatementType nvarchar(50)  COLLATE DATABASE_DEFAULT,
    LineNumber    int,
    Reason        nvarchar(max) COLLATE DATABASE_DEFAULT,
    Snippet       nvarchar(400) COLLATE DATABASE_DEFAULT
);

-------------------------------------------------------------------------------
-- 2. Objects in scope (procedures, views, triggers)
-------------------------------------------------------------------------------
INSERT #Objs (object_id, SchemaName, ObjName, FullName, PlainName, ObjType, IsEncrypted, Definition)
SELECT o.object_id, s.name, o.name,
       QUOTENAME(s.name) + N'.' + QUOTENAME(o.name),
       s.name + N'.' + o.name,
       RTRIM(o.type),
       CASE WHEN m.object_id IS NOT NULL AND m.definition IS NULL THEN 1 ELSE 0 END,
       m.definition
FROM sys.objects o
JOIN sys.schemas s ON s.schema_id = o.schema_id
LEFT JOIN sys.sql_modules m ON m.object_id = o.object_id
WHERE o.is_ms_shipped = 0
  AND (   o.type = 'P'
       OR (o.type = 'V'  AND @IncludeViews    = 1)
       OR (o.type = 'TR' AND @IncludeTriggers = 1))
  AND (@SchemaFilter IS NULL OR s.name = @SchemaFilter);

-------------------------------------------------------------------------------
-- 3. Column-level read/write dependencies per object (feeds section B)
-------------------------------------------------------------------------------
DECLARE @id int, @full nvarchar(512), @plain nvarchar(512), @type varchar(2), @tsql nvarchar(max);

DECLARE c1 CURSOR LOCAL FAST_FORWARD FOR
    SELECT object_id, FullName, PlainName FROM #Objs WHERE Definition IS NOT NULL;
OPEN c1;
FETCH NEXT FROM c1 INTO @id, @full, @plain;
WHILE @@FETCH_STATUS = 0
BEGIN
    BEGIN TRY
        INSERT #Refs (object_id, TblName, ColName, IsSelected, IsUpdated, IsSelectAll, IsInsertAll, IsAmbiguous, IsCallerDep)
        SELECT DISTINCT
               @id,
               CONCAT(referenced_server_name + N'.', referenced_database_name + N'.',
                      referenced_schema_name + N'.', referenced_entity_name),
               referenced_minor_name,
               is_selected, is_updated, is_select_all, is_insert_all, is_ambiguous, is_caller_dependent
        FROM sys.dm_sql_referenced_entities(@full, N'OBJECT')
        WHERE referenced_class = 1;          -- objects / columns only
    END TRY
    BEGIN CATCH
        INSERT #Review VALUES (@SourceFile, @plain, N'DEPENDENCY-ERROR', NULL,
            N'Catalog could not list referenced entities: ' + ERROR_MESSAGE(), NULL);
    END CATCH;
    FETCH NEXT FROM c1 INTO @id, @full, @plain;
END
CLOSE c1; DEALLOCATE c1;

-------------------------------------------------------------------------------
-- 4. EXACT lineage: result-set column -> source column (views and procs)
-------------------------------------------------------------------------------
DECLARE c2 CURSOR LOCAL FAST_FORWARD FOR
    SELECT object_id, FullName, PlainName, ObjType FROM #Objs
    WHERE Definition IS NOT NULL AND ObjType IN ('P', 'V');
OPEN c2;
FETCH NEXT FROM c2 INTO @id, @full, @plain, @type;
WHILE @@FETCH_STATUS = 0
BEGIN
    BEGIN TRY
        IF @type = 'V'
        BEGIN
            SET @tsql = N'SELECT * FROM ' + @full;
            INSERT #Exact (object_id, Ordinal, ColName, SrcDb, SrcSchema, SrcTable, SrcCol, ErrNo, ErrMsg)
            SELECT @id, d.column_ordinal, d.name, d.source_database, d.source_schema,
                   d.source_table, d.source_column, d.error_number, d.error_message
            FROM sys.dm_exec_describe_first_result_set(@tsql, NULL, 1) d
            WHERE ISNULL(d.is_hidden, 0) = 0;
        END
        ELSE
        BEGIN
            INSERT #Exact (object_id, Ordinal, ColName, SrcDb, SrcSchema, SrcTable, SrcCol, ErrNo, ErrMsg)
            SELECT @id, d.column_ordinal, d.name, d.source_database, d.source_schema,
                   d.source_table, d.source_column, d.error_number, d.error_message
            FROM sys.dm_exec_describe_first_result_set_for_object(@id, 1) d
            WHERE ISNULL(d.is_hidden, 0) = 0;
        END
    END TRY
    BEGIN CATCH
        INSERT #Review VALUES (@SourceFile, @plain, N'DESCRIBE-ERROR', NULL,
            N'Could not describe result set: ' + ERROR_MESSAGE(), NULL);
    END CATCH;
    FETCH NEXT FROM c2 INTO @id, @full, @plain, @type;
END
CLOSE c2; DEALLOCATE c2;

-- Describe errors reported in-band (e.g. proc uses a #temp table before returning rows)
INSERT #Review
SELECT DISTINCT @SourceFile, o.PlainName, N'DESCRIBE-ERROR', NULL,
       N'Result-set lineage unavailable: ' + e.ErrMsg, NULL
FROM #Exact e JOIN #Objs o ON o.object_id = e.object_id
WHERE e.ErrNo IS NOT NULL;

-- Exact rows -> LineageDetail
INSERT #Lineage
SELECT @SourceFile,
       o.PlainName,
       CASE WHEN o.ObjType = 'V' THEN N'VIEW-COLUMN' ELSE N'PROC-RESULTSET' END,
       NULL,
       CASE WHEN o.ObjType = 'V' THEN o.PlainName ELSE o.PlainName + N' (result set)' END,
       ISNULL(e.ColName, N'(unnamed - ordinal ' + CAST(e.Ordinal AS nvarchar(10)) + N')'),
       CASE WHEN e.SrcTable IS NOT NULL
            THEN CONCAT(CASE WHEN e.SrcDb <> DB_NAME() THEN e.SrcDb + N'.' END,
                        e.SrcSchema + N'.', e.SrcTable)
            ELSE N'(expression)' END,
       CASE WHEN e.SrcTable IS NOT NULL THEN ISNULL(e.SrcCol, N'(unknown)')
            ELSE N'(expression - see definition)' END,
       CASE WHEN e.SrcTable IS NOT NULL
            THEN CONCAT(e.SrcSchema + N'.', e.SrcTable, N'.', e.SrcCol)
            ELSE N'(computed expression - see object definition)' END,
       CASE WHEN e.SrcTable IS NOT NULL THEN N'Direct (catalog column metadata)'
            ELSE N'Transformed/Expression - needs manual review' END,
       CASE WHEN e.SrcTable IS NOT NULL THEN 0 ELSE 1 END
FROM #Exact e
JOIN #Objs o ON o.object_id = e.object_id
WHERE e.ErrNo IS NULL;

-------------------------------------------------------------------------------
-- 5. INFERRED write lineage (name-matched, always flagged for review)
-------------------------------------------------------------------------------
IF @InferNameMatchedPairs = 1
BEGIN
    INSERT #Lineage
    SELECT DISTINCT
           @SourceFile, o.PlainName, N'PROC-WRITE-INFERRED', NULL,
           t.TblName, t.ColName,
           s.TblName, s.ColName,
           N'(name-matched on column ' + t.ColName + N')',
           N'Inferred - name-matched, needs manual review',
           1
    FROM #Refs t
    JOIN #Refs s ON s.object_id = t.object_id
                AND s.ColName   = t.ColName
                AND s.TblName  <> t.TblName
    JOIN #Objs o ON o.object_id = t.object_id
    WHERE t.IsUpdated = 1 AND t.ColName IS NOT NULL
      AND s.IsSelected = 1;
END

-- Written columns with no same-named source column in another table
;WITH W AS (
    SELECT r.object_id, r.TblName, r.ColName
    FROM #Refs r
    WHERE r.IsUpdated = 1 AND r.ColName IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM #Refs s
                      WHERE s.object_id = r.object_id AND s.IsSelected = 1
                        AND s.ColName = r.ColName AND s.TblName <> r.TblName)
)
INSERT #Review
SELECT @SourceFile, o.PlainName, N'PROC-WRITE', NULL,
       CONCAT(COUNT(*), N' written column(s) of ', w.TblName,
              N' have no same-named column read from another table - source cannot be derived from catalog metadata (renamed, derived or constant)'),
       LEFT(STRING_AGG(CAST(w.ColName AS nvarchar(max)), N', '), 400)
FROM W w
JOIN #Objs o ON o.object_id = w.object_id
GROUP BY o.PlainName, w.TblName;

-------------------------------------------------------------------------------
-- 6. NEEDS REVIEW - the rest
-------------------------------------------------------------------------------
-- 6a. Dynamic SQL (first occurrence per module; line is relative to the CREATE line)
INSERT #Review
SELECT @SourceFile, o.PlainName, N'DYNAMIC-SQL',
       LEN(LEFT(o.Definition, p.pos)) - LEN(REPLACE(LEFT(o.Definition, p.pos), NCHAR(10), N'')) + 1,
       N'Dynamic SQL - lineage inside the string cannot be statically resolved.',
       REPLACE(REPLACE(SUBSTRING(o.Definition, p.pos, 120), NCHAR(13), N' '), NCHAR(10), N' ')
FROM #Objs o
CROSS APPLY (
    SELECT MIN(t.v) AS pos
    FROM (VALUES
        (PATINDEX(N'%sp[_]executesql%', o.Definition COLLATE Latin1_General_CI_AS)),
        (PATINDEX(N'%EXEC (@%',         o.Definition COLLATE Latin1_General_CI_AS)),
        (PATINDEX(N'%EXEC(@%',          o.Definition COLLATE Latin1_General_CI_AS)),
        (PATINDEX(N'%EXECUTE (@%',      o.Definition COLLATE Latin1_General_CI_AS)),
        (PATINDEX(N'%EXECUTE(@%',       o.Definition COLLATE Latin1_General_CI_AS))
    ) t(v)
    WHERE t.v > 0
) p
WHERE o.Definition IS NOT NULL AND p.pos IS NOT NULL;

-- 6b. #temp / table-variable staging (dependency tracking does not follow these)
INSERT #Review
SELECT @SourceFile, o.PlainName, N'TEMP-STAGING', NULL,
       N'Uses #temp tables or table variables - SQL Server dependency tracking does not follow data staged through them, so lineage through the staging table is incomplete.',
       NULL
FROM #Objs o
WHERE o.Definition IS NOT NULL
  AND (   PATINDEX(N'%INTO #%',         o.Definition COLLATE Latin1_General_CI_AS) > 0
       OR PATINDEX(N'%CREATE TABLE #%', o.Definition COLLATE Latin1_General_CI_AS) > 0
       OR PATINDEX(N'%INSERT INTO @%',  o.Definition COLLATE Latin1_General_CI_AS) > 0
       OR PATINDEX(N'%INSERT @%',       o.Definition COLLATE Latin1_General_CI_AS) > 0);

-- 6c. SELECT * / INSERT without column list / ambiguous / caller-dependent
INSERT #Review
SELECT DISTINCT @SourceFile, o.PlainName,
       CASE WHEN r.IsSelectAll = 1 THEN N'SELECT-STAR'
            WHEN r.IsInsertAll = 1 THEN N'INSERT-NO-COLUMN-LIST'
            WHEN r.IsAmbiguous = 1 THEN N'AMBIGUOUS-REFERENCE'
            ELSE N'CALLER-DEPENDENT' END,
       NULL,
       CASE WHEN r.IsSelectAll = 1 THEN N'SELECT * on ' + r.TblName + N' - column mapping cannot be resolved without schema metadata'
            WHEN r.IsInsertAll = 1 THEN N'INSERT into ' + r.TblName + N' without a column list - mapping is positional, review manually'
            WHEN r.IsAmbiguous = 1 THEN N'Reference to ' + ISNULL(r.TblName + N'.' + r.ColName, r.TblName) + N' is ambiguous'
            ELSE N'Reference to ' + r.TblName + N' is resolved at run time by the caller (unqualified name)' END,
       NULL
FROM #Refs r
JOIN #Objs o ON o.object_id = r.object_id
WHERE r.IsSelectAll = 1 OR r.IsInsertAll = 1 OR r.IsAmbiguous = 1 OR r.IsCallerDep = 1;

-- 6d. Calls to other stored procedures (informational - lineage continues there)
INSERT #Review
SELECT DISTINCT @SourceFile, o.PlainName, N'CROSS-PROC-CALL', NULL,
       N'Calls procedure ''' + rs.name + N'.' + ro.name + N''' - lineage continues there',
       rs.name + N'.' + ro.name
FROM sys.sql_expression_dependencies d
JOIN #Objs o         ON o.object_id = d.referencing_id
JOIN sys.objects ro  ON ro.object_id = d.referenced_id AND ro.type IN ('P', 'PC')
JOIN sys.schemas rs  ON rs.schema_id = ro.schema_id
WHERE d.referenced_class = 1;

-- 6e. Unresolved / cross-database / cross-server references
INSERT #Review
SELECT DISTINCT @SourceFile, o.PlainName, N'UNRESOLVED-REFERENCE', NULL,
       N'Reference could not be resolved to a local object (missing, cross-database or linked server): '
         + CONCAT(d.referenced_server_name + N'.', d.referenced_database_name + N'.',
                  d.referenced_schema_name + N'.', d.referenced_entity_name),
       NULL
FROM sys.sql_expression_dependencies d
JOIN #Objs o ON o.object_id = d.referencing_id
WHERE d.referenced_id IS NULL
  AND d.referenced_class = 1
  AND d.is_ambiguous = 0;

-- 6f. Encrypted modules
INSERT #Review
SELECT @SourceFile, o.PlainName, N'ENCRYPTED', NULL,
       N'Module is WITH ENCRYPTION - definition unavailable, lineage cannot be extracted', NULL
FROM #Objs o WHERE o.IsEncrypted = 1;

-- 6g. Rows already flagged in LineageDetail (expression columns) - one summary line each
INSERT #Review
SELECT @SourceFile, l.[Procedure], l.StatementType, NULL,
       CONCAT(COUNT(*), N' column(s) are computed expressions with no single source column - see object definition'),
       LEFT(STRING_AGG(CAST(l.TargetColumn AS nvarchar(max)), N', '), 400)
FROM #Lineage l
WHERE l.StatementType IN (N'VIEW-COLUMN', N'PROC-RESULTSET') AND l.NeedsReview = 1
GROUP BY l.[Procedure], l.StatementType;

-------------------------------------------------------------------------------
-- 7. Edges (aggregated per source column -> target column -> procedure)
-------------------------------------------------------------------------------
;WITH L AS (
    SELECT SrcId = SourceTable + N'.' + SourceColumn,
           TgtId = TargetTable + N'.' + TargetColumn,
           SrcTable = SourceTable, TgtTable = TargetTable,
           [Procedure], SourceFile, StatementType, Expression, Complexity, NeedsReview
    FROM #Lineage
),
AG AS (
    SELECT SrcId, TgtId, [Procedure],
           MIN(SrcTable) AS SrcTable, MIN(TgtTable) AS TgtTable,
           MIN(SourceFile) AS SourceFile, MIN(Complexity) AS Complexity,
           MAX(CAST(NeedsReview AS int)) AS NeedsReview
    FROM L GROUP BY SrcId, TgtId, [Procedure]
),
ST AS (
    SELECT SrcId, TgtId, [Procedure], STRING_AGG(StatementType, N'; ') AS StatementType
    FROM (SELECT DISTINCT SrcId, TgtId, [Procedure], StatementType FROM L) d
    GROUP BY SrcId, TgtId, [Procedure]
),
EX AS (
    SELECT SrcId, TgtId, [Procedure], STRING_AGG(Expression, N' | ') AS Transformation
    FROM (SELECT DISTINCT SrcId, TgtId, [Procedure], Expression FROM L) d
    GROUP BY SrcId, TgtId, [Procedure]
)
SELECT [Source]        = a.SrcId,
       [Target]        = a.TgtId,
       [Procedure]     = a.[Procedure],
       SourceFile      = a.SourceFile,
       StatementType   = st.StatementType,
       Transformation  = ex.Transformation,
       Complexity      = a.Complexity,
       NeedsReview     = a.NeedsReview,
       IsCross         = CASE WHEN a.SrcTable <> a.TgtTable
                               AND a.SrcTable NOT LIKE N'(%)'
                               AND a.TgtTable NOT LIKE N'(%)' THEN 1 ELSE 0 END
INTO #Edges
FROM AG a
LEFT JOIN ST st ON st.SrcId = a.SrcId AND st.TgtId = a.TgtId AND st.[Procedure] = a.[Procedure]
LEFT JOIN EX ex ON ex.SrcId = a.SrcId AND ex.TgtId = a.TgtId AND ex.[Procedure] = a.[Procedure];

-------------------------------------------------------------------------------
-- 8. OUTPUT (5 result sets, same columns/order as the PowerShell CSVs)
-------------------------------------------------------------------------------
-- 8.1 LineageDetail
SELECT SourceFile, [Procedure], StatementType, LineNumber,
       TargetTable, TargetColumn, SourceTable, SourceColumn,
       Expression, Complexity,
       NeedsReview = CASE WHEN NeedsReview = 1 THEN 'True' ELSE 'False' END
FROM #Lineage
ORDER BY [Procedure], TargetTable, TargetColumn, SourceTable, SourceColumn;

-- 8.2 Nodes
;WITH Ends AS (
    SELECT Id = SourceTable + N'.' + SourceColumn, Tbl = SourceTable, Col = SourceColumn, R = 'S' FROM #Lineage
    UNION ALL
    SELECT TargetTable + N'.' + TargetColumn, TargetTable, TargetColumn, 'T' FROM #Lineage
),
N AS (
    SELECT Id, Tbl, Col,
           Role = CASE WHEN COUNT(DISTINCT R) = 2 THEN 'Source+Target'
                       WHEN MIN(R) = 'S' THEN 'Source' ELSE 'Target' END
    FROM Ends GROUP BY Id, Tbl, Col
)
SELECT Id, [Table] = Tbl, [Column] = Col, Role
FROM N
WHERE @ExcludeIsolatedColumns = 0
   OR EXISTS (SELECT 1 FROM #Edges e
              WHERE e.IsCross = 1 AND (e.[Source] = N.Id OR e.[Target] = N.Id))
ORDER BY Tbl, Col;

-- 8.3 Edges
SELECT [Source], [Target], [Procedure], SourceFile, StatementType, Transformation, Complexity,
       NeedsReview = CASE WHEN NeedsReview = 1 THEN 'True' ELSE 'False' END
FROM #Edges
WHERE @ExcludeIsolatedColumns = 0 OR IsCross = 1
ORDER BY [Source], [Target];

-- 8.4 Procedures
SELECT SourceFile = @SourceFile,
       [Procedure] = o.PlainName,
       ColumnMappingsFound = COUNT(l.[Procedure])
FROM #Objs o
LEFT JOIN #Lineage l ON l.[Procedure] = o.PlainName
GROUP BY o.PlainName
ORDER BY o.PlainName;

-- 8.5 NeedsReview
SELECT SourceFile, [Procedure], StatementType, LineNumber, Reason, Snippet
FROM #Review
ORDER BY [Procedure], StatementType, LineNumber;

/*
 2_Nodes.sql
 Feed: Nodes
 Self-contained: run in the target database (SQL Server 2017+, VIEW DEFINITION needed).
 Returns ONE result set; export it as 2_Nodes.csv (UTF-8, with header).
 See Extract-SqlColumnLineage.sql for the full explanation of how lineage is derived.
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
-- OUTPUT
-------------------------------------------------------------------------------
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

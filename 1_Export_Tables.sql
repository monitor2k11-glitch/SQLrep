/* =====================================================================================
   1_Export_Tables.sql  ->  Tables.csv
   Columns: TableName, ColumnNames, AdditionalInfo
   Read-only, no temp tables. SQL Server 2016+ (any compatibility level).
   Run in the database you want to document, then export the single result set to CSV.
   ===================================================================================== */
-- USE [YourDatabase];

SET NOCOUNT ON;
SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;

DECLARE @SchemaList             nvarchar(max) = NULL; -- e.g. N'dbo,sales' (comma separated, no spaces in names). NULL = all schemas
DECLARE @IncludeSchemaInNames   bit           = 1;    -- 1 => 'dbo.Customers', 0 => 'Customers'
DECLARE @ExcludeTemporalHistory bit           = 1;    -- 1 => skip system-versioned history tables
DECLARE @IncludeDescriptions    bit           = 1;    -- 1 => append MS_Description extended property
DECLARE @SchemaFilter           nvarchar(max) = N',' + REPLACE(ISNULL(@SchemaList, N''), N' ', N'') + N',';

;WITH ik AS (   -- key columns of every index, with the number of key columns in that index
    SELECT ic.[object_id], ic.index_id, ic.column_id,
           KeyCols = COUNT(*) OVER (PARTITION BY ic.[object_id], ic.index_id)
    FROM sys.index_columns AS ic
    WHERE ic.is_included_column = 0 AND ic.key_ordinal > 0
)
SELECT
    TableName = CASE WHEN @IncludeSchemaInNames = 1 THEN s.name + N'.' + t.name ELSE t.name END,

    ColumnNames = STUFF((
        SELECT N', ' + CASE WHEN c.name LIKE N'%[^A-Za-z0-9_]%' THEN QUOTENAME(c.name) ELSE c.name END
        FROM sys.columns AS c
        WHERE c.[object_id] = t.[object_id]
        ORDER BY c.column_id
        FOR XML PATH(N''), TYPE).value(N'(./text())[1]', N'nvarchar(max)'), 1, 2, N''),

    AdditionalInfo = ISNULL(STUFF((
        SELECT N'; ' + c.name
             + CASE WHEN c.is_nullable = 0 THEN N' NOT NULL' ELSE N' nullable' END
             + CASE WHEN c.is_identity = 1 THEN N', identity' ELSE N'' END
             + CASE
                 WHEN EXISTS (SELECT 1 FROM sys.indexes AS i JOIN ik ON ik.[object_id] = i.[object_id] AND ik.index_id = i.index_id
                              WHERE i.[object_id] = c.[object_id] AND i.is_primary_key = 1 AND ik.column_id = c.column_id AND ik.KeyCols = 1)
                      THEN N', primary key'
                 WHEN EXISTS (SELECT 1 FROM sys.indexes AS i JOIN ik ON ik.[object_id] = i.[object_id] AND ik.index_id = i.index_id
                              WHERE i.[object_id] = c.[object_id] AND i.is_primary_key = 1 AND ik.column_id = c.column_id AND ik.KeyCols > 1)
                      THEN N', composite-key member'   -- deliberately NOT "primary key": not unique by itself
                 ELSE N'' END
             + CASE
                 WHEN EXISTS (SELECT 1 FROM sys.indexes AS i JOIN ik ON ik.[object_id] = i.[object_id] AND ik.index_id = i.index_id
                              WHERE i.[object_id] = c.[object_id] AND i.is_unique = 1 AND i.is_primary_key = 0
                                AND i.has_filter = 0 AND i.is_disabled = 0 AND ik.column_id = c.column_id AND ik.KeyCols = 1)
                      THEN N', unique'
                 ELSE N'' END
        FROM sys.columns AS c
        WHERE c.[object_id] = t.[object_id]
        ORDER BY c.column_id
        FOR XML PATH(N''), TYPE).value(N'(./text())[1]', N'nvarchar(max)'), 1, 2, N''), N'')
        + CASE WHEN @IncludeDescriptions = 1 AND d.Descr IS NOT NULL THEN N'; Description: ' + d.Descr ELSE N'' END
FROM sys.tables AS t
JOIN sys.schemas AS s ON s.[schema_id] = t.[schema_id]
OUTER APPLY (
    SELECT Descr = REPLACE(REPLACE(REPLACE(CAST(ep.value AS nvarchar(max)), CHAR(13) + CHAR(10), N' '), CHAR(13), N' '), CHAR(10), N' ')
    FROM sys.extended_properties AS ep
    WHERE ep.class = 1 AND ep.major_id = t.[object_id] AND ep.minor_id = 0 AND ep.name = N'MS_Description'
) AS d
WHERE t.is_ms_shipped = 0
  AND t.name <> N'sysdiagrams'
  AND (@ExcludeTemporalHistory = 0 OR t.temporal_type <> 1)
  AND (@SchemaList IS NULL OR CHARINDEX(N',' + s.name + N',', @SchemaFilter) > 0)
ORDER BY TableName;

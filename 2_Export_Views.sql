/* =====================================================================================
   2_Export_Views.sql  ->  Views.csv
   Columns: ViewName, SQLStatement, AdditionalInfo
   Read-only, no temp tables. SQL Server 2016+ (any compatibility level).
   Run in the database you want to document, then export the single result set to CSV.
   ===================================================================================== */
-- USE [YourDatabase];

SET NOCOUNT ON;
SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;

DECLARE @SchemaList           nvarchar(max) = NULL; -- e.g. N'dbo,sales' (comma separated, no spaces in names). NULL = all schemas
DECLARE @IncludeSchemaInNames bit           = 1;    -- 1 => 'dbo.vCustomers', 0 => 'vCustomers'
DECLARE @IncludeDescriptions  bit           = 1;    -- 1 => append MS_Description extended property
DECLARE @SchemaFilter         nvarchar(max) = N',' + REPLACE(ISNULL(@SchemaList, N''), N' ', N'') + N',';

SELECT
    ViewName     = CASE WHEN @IncludeSchemaInNames = 1 THEN s.name + N'.' + v.name ELSE v.name END,

    SQLStatement = ISNULL(m.[definition], N'-- definition unavailable: encrypted view'),

    AdditionalInfo = N'Last modified ' + CONVERT(nchar(10), v.modify_date, 120)
        + CASE WHEN m.is_schema_bound = 1 THEN N'; Schema-bound' ELSE N'' END
        + CASE WHEN EXISTS (SELECT 1 FROM sys.indexes AS i WHERE i.[object_id] = v.[object_id] AND i.index_id = 1) THEN N'; Indexed view' ELSE N'' END
        + CASE WHEN m.[definition] IS NULL THEN N'; Definition unavailable (encrypted), lineage cannot be derived' ELSE N'' END
        + CASE WHEN @IncludeDescriptions = 1 AND d.Descr IS NOT NULL THEN N'; Description: ' + d.Descr ELSE N'' END
FROM sys.views AS v
JOIN sys.schemas AS s ON s.[schema_id] = v.[schema_id]
LEFT JOIN sys.sql_modules AS m ON m.[object_id] = v.[object_id]
OUTER APPLY (
    SELECT Descr = REPLACE(REPLACE(REPLACE(CAST(ep.value AS nvarchar(max)), CHAR(13) + CHAR(10), N' '), CHAR(13), N' '), CHAR(10), N' ')
    FROM sys.extended_properties AS ep
    WHERE ep.class = 1 AND ep.major_id = v.[object_id] AND ep.minor_id = 0 AND ep.name = N'MS_Description'
) AS d
WHERE v.is_ms_shipped = 0
  AND (@SchemaList IS NULL OR CHARINDEX(N',' + s.name + N',', @SchemaFilter) > 0)
ORDER BY ViewName;

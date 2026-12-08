-- A statement format's file name pattern is optional: a format without one is never picked from the file
-- name, only chosen by hand on the import page. An empty pattern ('') means "none", so the uniqueness of
-- patterns per file type now covers only formats that have one.

DROP INDEX statement_format_pattern_UQ;
CREATE UNIQUE INDEX statement_format_pattern_UQ ON statement_format (file_type, lower(trim(file_name_pattern)))
  WHERE trim(file_name_pattern) <> '';

-- Enforce at most one open tool breakdown per tool_no.
-- open_tool_key = tool_no while completed_at IS NULL, else NULL
-- (MySQL UNIQUE allows multiple NULLs, so closed rows can share a tool).
-- Skip any statement that errors if already applied.

-- Remove open duplicates first (keep lowest id) so UNIQUE can apply.
DELETE t1
FROM tool_breakdowns t1
INNER JOIN tool_breakdowns t2
  ON t1.tool_no = t2.tool_no
 AND t1.completed_at IS NULL
 AND t2.completed_at IS NULL
 AND t1.id > t2.id;

ALTER TABLE tool_breakdowns
  ADD COLUMN open_tool_key VARCHAR(128)
    GENERATED ALWAYS AS (
      CASE WHEN completed_at IS NULL THEN tool_no ELSE NULL END
    ) STORED;

ALTER TABLE tool_breakdowns
  ADD UNIQUE KEY uq_tool_breakdowns_open_tool (open_tool_key);

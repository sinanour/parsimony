-- The business fiscal year, for the profit and loss report: it ends on the last day of `end_month`.
-- One row, enforced by the key.
CREATE TABLE fiscal_year (
  fiscal_year_idx INTEGER PRIMARY KEY CHECK (fiscal_year_idx = 1),
  end_month INTEGER NOT NULL CHECK (end_month BETWEEN 1 AND 12)
);
INSERT INTO fiscal_year (fiscal_year_idx, end_month) VALUES (1, 12);

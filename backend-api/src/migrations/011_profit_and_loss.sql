-- Settings of the profit and loss report.

-- When the business fiscal year ends. A null `end_day` means the last day of `end_month`. One row, enforced by the key.
CREATE TABLE fiscal_year (
  fiscal_year_idx INTEGER PRIMARY KEY CHECK (fiscal_year_idx = 1),
  end_month INTEGER NOT NULL CHECK (end_month BETWEEN 1 AND 12),
  end_day INTEGER NULL CHECK (end_day BETWEEN 1 AND 30)
);
INSERT INTO fiscal_year (fiscal_year_idx, end_month, end_day) VALUES (1, 12, NULL);

-- The section chosen for a corporate expense category. Categories not listed are placed by name.
CREATE TABLE pnl_category_section (
  category TEXT PRIMARY KEY NOT NULL,
  section TEXT NOT NULL CHECK (section IN ('costOfGoodsSold', 'operating', 'other', 'incomeTax'))
);

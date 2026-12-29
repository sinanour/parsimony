-- The day the business fiscal year ends; null means the last day of `end_month`.
ALTER TABLE fiscal_year ADD COLUMN end_day INTEGER NULL CHECK (end_day BETWEEN 1 AND 30);

-- The profit and loss section chosen for a corporate expense category. Categories not listed are placed by name.
CREATE TABLE pnl_category_section (
  category TEXT PRIMARY KEY NOT NULL,
  section TEXT NOT NULL CHECK (section IN ('costOfGoodsSold', 'operating', 'other', 'incomeTax'))
);

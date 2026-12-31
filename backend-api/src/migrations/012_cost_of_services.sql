-- Adds "Cost of services rendered" to the profit and loss sections. SQLite can't change a CHECK in place, so
-- the table is rebuilt with its rows.
CREATE TABLE pnl_category_section_new (
  category TEXT PRIMARY KEY NOT NULL,
  section TEXT NOT NULL CHECK (section IN ('costOfGoodsSold', 'costOfServices', 'operating', 'other', 'incomeTax'))
);
INSERT INTO pnl_category_section_new (category, section) SELECT category, section FROM pnl_category_section;
DROP TABLE pnl_category_section;
ALTER TABLE pnl_category_section_new RENAME TO pnl_category_section;

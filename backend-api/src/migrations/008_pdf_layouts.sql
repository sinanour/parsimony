-- PDF layouts become data: the parsing metadata for a family of PDF statements, read by the generic PDF engine
-- (services/statements/pdf-engine.ts). statement_format.pdf_layout keeps referencing a layout by its key, so
-- the two seeded layouts reuse the keys of the built-in layouts they replace.
--
-- Additive, so older code keeps working after a rollback (it ignores this table and still knows both keys).

CREATE TABLE pdf_layout (
  -- Stable key, referenced by statement_format.pdf_layout; never changes after creation.
  layout_key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  -- PdfLayoutSpec as JSON (shared/types.ts).
  spec TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX pdf_layout_name_UQ ON pdf_layout (lower(trim(name)));

-- RBC chequing and savings statements. Amounts are right-aligned, so the withdrawals/deposits stop must clear the
-- left edge of the shortest withdrawal ("2.00"): on odd pages, business statements end that column at x=388
-- (personal ones at 374), putting short withdrawals as far right as x=371; deposits start at x=425 or later.
-- Personal statements say "From December 15, 2025 to January 14, 2026"; business ones drop the "From".
INSERT INTO pdf_layout (layout_key, name, description, spec) VALUES
  ('rbc-bank-statement', 'RBC bank account statement',
   'RBC chequing and savings PDF statements. The account number is read from the statement.',
   '{"kind":"bank",'
   || '"grid":{"oddPages":[80,300,400,500],"evenPages":[60,280,370,480],"rowSnap":8},'
   || '"stripCharacters":",$",'
   || '"period":{"prefix":"","separator":"to","dateFormat":"%B %d %Y"},'
   || '"fields":['
   ||   '{"field":"accountNumber","labels":["account number:"],"match":"endsWith","labelSource":"allBefore","caseSensitive":false,"ignoreSign":false,"combine":"set"},'
   ||   '{"field":"totalCredits","labels":["total deposits "],"match":"startsWith","labelSource":"allBefore","caseSensitive":false,"ignoreSign":true,"combine":"set"},'
   ||   '{"field":"totalDebits","labels":["total withdrawals from your account","total cheques & debits"],"match":"startsWith","labelSource":"allBefore","caseSensitive":false,"ignoreSign":true,"combine":"set"}'
   || '],'
   || '"transactions":{"dateColumn":0,"dateFormat":"%d %b","descriptionColumn":1,"amounts":{"style":"split","debitColumn":2,"creditColumn":3},"rowStyle":"dayGroups","splitMergedDates":false}}'),

-- RBC Visa statements: "STATEMENT FROM DEC 15 TO JAN 14, 2026" (the start may carry its own year), then
-- transaction date / posting date / description / signed amount. The summary box sits in a side panel whose
-- text can share a transaction's row, so totals read the label in the cell just before the value. Interest,
-- fees and cash advances are added to purchases.
  ('rbc-visa-statement', 'RBC Visa statement',
   'RBC personal and business Visa PDF statements. Choose the card account when importing, or set its statement file pattern.',
   '{"kind":"card",'
   || '"grid":{"oddPages":[88,124,300,370,500],"evenPages":[88,124,300,370,500],"rowSnap":4},'
   || '"stripCharacters":",$",'
   || '"period":{"prefix":"STATEMENT FROM","separator":"TO","dateFormat":"%b %d %Y"},'
   || '"fields":['
   ||   '{"field":"totalCredits","labels":["Payments & credits"],"match":"startsWith","labelSource":"previousCell","caseSensitive":true,"ignoreSign":true,"combine":"set"},'
   ||   '{"field":"totalDebits","labels":["Purchases & debits"],"match":"startsWith","labelSource":"previousCell","caseSensitive":true,"ignoreSign":false,"combine":"set"},'
   ||   '{"field":"totalDebits","labels":["Cash advances","Interest","Fees"],"match":"equals","labelSource":"previousCell","caseSensitive":true,"ignoreSign":false,"combine":"add"}'
   || '],'
   || '"transactions":{"dateColumn":1,"dateFormat":"%b %d","descriptionColumn":2,"amounts":{"style":"signed","column":3,"positive":"debit"},"rowStyle":"everyRow","splitMergedDates":true}}');

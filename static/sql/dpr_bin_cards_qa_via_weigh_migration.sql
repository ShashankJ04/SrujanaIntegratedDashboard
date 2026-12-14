-- Stamp when in-house QA Accept/Disposition was completed on the weigh post.
-- N = not via weighing app; A = Accept; R = Disposition (Returned).
-- Skip if qa_via_weigh already exists (also included in dpr_bin_cards.sql).

ALTER TABLE dpr_bin_cards
  ADD COLUMN qa_via_weigh CHAR(1) NOT NULL DEFAULT 'N' AFTER lot_no;

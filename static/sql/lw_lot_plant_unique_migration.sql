-- Allow the same ERP lot number on Unit 1 and Unit 2 as separate laser_welding_lot rows.
-- Required for whitelist part inspection across plants 1 and 2.
--
-- Before: UNIQUE KEY uq_new_lot (new_lot_no)  -- one lot number globally
-- After:  UNIQUE KEY uq_new_lot_plant (new_lot_no, plant_id)

ALTER TABLE laser_welding_lot DROP INDEX uq_new_lot;
ALTER TABLE laser_welding_lot ADD UNIQUE KEY uq_new_lot_plant (new_lot_no, plant_id);

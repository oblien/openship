ALTER TABLE "compute_destination"
  DROP CONSTRAINT compute_state_check,
  DROP CONSTRAINT compute_action_check,
  ADD CONSTRAINT compute_state_check CHECK (state IN ('creating','ready','starting','stopping','resizing','publishing','routing','deleting','deleted','failed')),
  ADD CONSTRAINT compute_action_check CHECK (action IN ('create','start','stop','resize','publish','route','delete'));

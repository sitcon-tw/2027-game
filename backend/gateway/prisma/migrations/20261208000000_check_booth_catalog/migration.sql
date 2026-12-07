-- The optional v2 booth catalog remains an object. Individual entries may
-- be null to hide a built-in booth without changing saved player progress.
ALTER TABLE public.sitcon_state ADD CONSTRAINT sitcon_state_booths_check CHECK (
    json_typeof(document -> 'booths') IN ('object', 'null')
);

DO $$
BEGIN
    LOCK TABLE public.sitcon_state IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM public.sitcon_state) THEN
        RAISE EXCEPTION 'Issued login requires a fresh game database';
    END IF;

    ALTER TABLE public.sitcon_state DROP CONSTRAINT sitcon_state_document_check;
    ALTER TABLE public.sitcon_state ADD CONSTRAINT sitcon_state_document_check CHECK (
        json_typeof(document) = 'object'
        AND json_typeof(document -> 'version') = 'number'
        AND (document ->> 'version') IS NOT DISTINCT FROM '2'
    );

    INSERT INTO public.sitcon_state (document) VALUES (
        '{"version": 2, "players": {}, "audit": [], "phase": "before", "parameters": {}, "stations": {}, "bindings": {}, "bindingConflicts": []}'
    );
END;
$$;

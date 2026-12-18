BEGIN;

-- Like the ledger, Connect is only reachable through the authenticated API.
-- Supabase may have granted privileges when the tables were created.
DO $$
DECLARE
    app_table text;
    client_role text;
BEGIN
    FOREACH app_table IN ARRAY ARRAY['AgentConnection','AgentToken','AgentAction','AgentActivity','ConnectWindow'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', app_table);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', app_table);
        FOR client_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', app_table, client_role);
        END LOOP;
    END LOOP;
END $$;

COMMIT;

BEGIN;

-- Some existing databases predate the generated text ID default.
ALTER TABLE public."UserAssetType" ALTER COLUMN id SET DEFAULT gen_random_uuid();

-- Prisma connects as the table owner. Supabase client roles must use the API.
DO $$
DECLARE
    app_table text;
    client_role text;
BEGIN
    FOREACH app_table IN ARRAY ARRAY[
        'Asset', 'AuditLog', 'Contact', 'Debt', 'Goal', 'IncomeSource', 'Notification',
        'PlannedExpense', 'RefreshToken', 'Transaction', 'User', 'UserAssetType',
        'UserCategory', '_prisma_migrations', 'Journal', 'LedgerEntry', 'FinancialOperation',
        'ScheduleOccurrence', 'OutboxEvent', 'Currency', 'Country', 'CountryCurrency'
    ] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', app_table);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', app_table);
        FOR client_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', app_table, client_role);
        END LOOP;
    END LOOP;
END $$;

COMMIT;

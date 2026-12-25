-- ============================================================
-- KALP Tailoring Suite — Supabase Free Tier Schema Extension
-- Run once in: Supabase Dashboard → SQL Editor → New query
-- Safe & additive: NEVER modifies or deletes existing kalp_bills / kalp_store
-- ============================================================

-- 1) Master Customer / Contacts Directory
CREATE TABLE IF NOT EXISTS public.kalp_customers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT,
    alt_phone TEXT,
    email TEXT,
    address TEXT,
    family_group TEXT,
    notes TEXT,
    source TEXT DEFAULT 'manual', -- 'bill' | 'billing' | 'tailor' | 'manual'
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kalp_customers_phone ON public.kalp_customers (phone);
CREATE INDEX IF NOT EXISTS idx_kalp_customers_name ON public.kalp_customers (name);
CREATE INDEX IF NOT EXISTS idx_kalp_customers_family ON public.kalp_customers (family_group);

ALTER TABLE public.kalp_customers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow anonymous read/write on customers" ON public.kalp_customers;
CREATE POLICY "Allow anonymous read/write on customers"
  ON public.kalp_customers FOR ALL USING (true) WITH CHECK (true);

-- 2) Tailors / Masters Directory
CREATE TABLE IF NOT EXISTS public.kalp_tailors (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT,
    role TEXT DEFAULT 'Master', -- 'Master' | 'Cutter' | 'Stitcher' | 'Embroidery'
    daily_capacity INT DEFAULT 8,
    active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.kalp_tailors ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow anonymous read/write on tailors" ON public.kalp_tailors;
CREATE POLICY "Allow anonymous read/write on tailors"
  ON public.kalp_tailors FOR ALL USING (true) WITH CHECK (true);

-- Seed default master shown on KALP Order Form
INSERT INTO public.kalp_tailors (id, name, phone, role, daily_capacity, active)
VALUES ('tailor-muzammil', 'Muzammil', '8147487443', 'Master', 10, true)
ON CONFLICT (id) DO NOTHING;

-- 3) Bill Persons (Multiple people per single bill, or walk-in before billing)
CREATE TABLE IF NOT EXISTS public.kalp_bill_persons (
    id TEXT PRIMARY KEY,
    bill_id BIGINT,
    bill_number BIGINT,
    order_number TEXT,
    customer_id TEXT REFERENCES public.kalp_customers(id) ON DELETE SET NULL,
    person_name TEXT NOT NULL,
    phone TEXT,
    relation_label TEXT, -- e.g. 'Self', 'Groom', 'Brother', 'Father'
    trial_date DATE,
    delivery_date DATE,
    trial_signed_at TIMESTAMPTZ,
    trial_signature TEXT, -- compact SVG/PNG data URL (<15 KB)
    swatch_url TEXT,      -- compressed photo URL in Supabase Storage (tailor-media)
    swatch_thumb_url TEXT,
    swatch_notes TEXT,
    status TEXT DEFAULT 'pending_measurement', -- pending_measurement | measured | cut | stitching | trial_ready | alteration | ready | delivered
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kalp_bp_bill ON public.kalp_bill_persons (bill_number DESC);
CREATE INDEX IF NOT EXISTS idx_kalp_bp_customer ON public.kalp_bill_persons (customer_id);
CREATE INDEX IF NOT EXISTS idx_kalp_bp_phone ON public.kalp_bill_persons (phone);
CREATE INDEX IF NOT EXISTS idx_kalp_bp_trial ON public.kalp_bill_persons (trial_date);
CREATE INDEX IF NOT EXISTS idx_kalp_bp_delivery ON public.kalp_bill_persons (delivery_date);

ALTER TABLE public.kalp_bill_persons ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow anonymous read/write on bill_persons" ON public.kalp_bill_persons;
CREATE POLICY "Allow anonymous read/write on bill_persons"
  ON public.kalp_bill_persons FOR ALL USING (true) WITH CHECK (true);

-- 4) Garment Measurement Profiles (Many profiles per person: e.g. Formal Shirt, Wedding Suit)
CREATE TABLE IF NOT EXISTS public.kalp_measurements (
    id TEXT PRIMARY KEY,
    customer_id TEXT REFERENCES public.kalp_customers(id) ON DELETE SET NULL,
    bill_person_id TEXT REFERENCES public.kalp_bill_persons(id) ON DELETE SET NULL,
    bill_id BIGINT,
    bill_number BIGINT,
    order_number TEXT,
    person_name TEXT NOT NULL,
    phone TEXT,
    garment_type TEXT NOT NULL, -- 'Shirt' | 'Trouser' | 'Suit' | 'Jacket' | 'Bandi' | 'Sherwani' | 'Jodhpuri' | 'Kurta Payjama' | 'Pathani' | 'Safari' | custom
    profile_label TEXT,         -- e.g. 'Formal Slim', 'Wedding 3-Piece', 'Casual Loose'
    fabric_category TEXT,       -- e.g. 'Cotton', 'Linen', 'Suiting', 'Silk', 'Ethnic'
    qty INT DEFAULT 1,
    unit TEXT DEFAULT 'in',     -- 'in' | 'cm'
    values JSONB NOT NULL DEFAULT '{}'::jsonb, -- exact Order Form fields
    style_details TEXT,
    fit_notes TEXT,             -- plain text fit notes (suggestion #3 text-only)
    swatch_url TEXT,            -- compressed ~25-45 KB WebP/JPEG in Storage
    swatch_notes TEXT,
    trial_date DATE,
    delivery_date DATE,
    assigned_tailor_id TEXT REFERENCES public.kalp_tailors(id) ON DELETE SET NULL,
    assigned_tailor_name TEXT,
    status TEXT DEFAULT 'measured', -- pending_measurement | measured | cut | stitching | trial_ready | alteration | ready | delivered
    cloned_from_id TEXT,
    version INT DEFAULT 1,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kalp_meas_bill ON public.kalp_measurements (bill_number DESC);
CREATE INDEX IF NOT EXISTS idx_kalp_meas_customer ON public.kalp_measurements (customer_id);
CREATE INDEX IF NOT EXISTS idx_kalp_meas_person ON public.kalp_measurements (bill_person_id);
CREATE INDEX IF NOT EXISTS idx_kalp_meas_phone ON public.kalp_measurements (phone);
CREATE INDEX IF NOT EXISTS idx_kalp_meas_garment ON public.kalp_measurements (garment_type);
CREATE INDEX IF NOT EXISTS idx_kalp_meas_tailor ON public.kalp_measurements (assigned_tailor_id);
CREATE INDEX IF NOT EXISTS idx_kalp_meas_delivery ON public.kalp_measurements (delivery_date);
CREATE INDEX IF NOT EXISTS idx_kalp_meas_trial ON public.kalp_measurements (trial_date);

ALTER TABLE public.kalp_measurements ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow anonymous read/write on measurements" ON public.kalp_measurements;
CREATE POLICY "Allow anonymous read/write on measurements"
  ON public.kalp_measurements FOR ALL USING (true) WITH CHECK (true);

-- 5) Alterations Log (Linked OR Standalone Walk-in)
CREATE TABLE IF NOT EXISTS public.kalp_alterations (
    id TEXT PRIMARY KEY,
    measurement_id TEXT REFERENCES public.kalp_measurements(id) ON DELETE SET NULL,
    customer_id TEXT REFERENCES public.kalp_customers(id) ON DELETE SET NULL,
    bill_id BIGINT,
    bill_number BIGINT,
    order_number TEXT,
    person_name TEXT NOT NULL,
    phone TEXT,
    garment_type TEXT NOT NULL,
    is_standalone BOOLEAN DEFAULT FALSE, -- TRUE if walk-in with no previous measurement
    assigned_tailor_id TEXT REFERENCES public.kalp_tailors(id) ON DELETE SET NULL,
    assigned_tailor_name TEXT,
    reason TEXT DEFAULT 'Tailor Error',  -- 'Tailor Error' | 'Stitching Error' | 'Customer Weight Change' | 'Customer Fit Preference' | 'Style Change'
    is_tailor_fault BOOLEAN DEFAULT TRUE,
    actual_values JSONB NOT NULL DEFAULT '{}'::jsonb,
    previous_values JSONB NOT NULL DEFAULT '{}'::jsonb,
    diff_values JSONB NOT NULL DEFAULT '{}'::jsonb,
    notes TEXT,
    status TEXT DEFAULT 'pending', -- 'pending' | 'in_progress' | 'done'
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kalp_alt_bill ON public.kalp_alterations (bill_number DESC);
CREATE INDEX IF NOT EXISTS idx_kalp_alt_meas ON public.kalp_alterations (measurement_id);
CREATE INDEX IF NOT EXISTS idx_kalp_alt_tailor ON public.kalp_alterations (assigned_tailor_id);
CREATE INDEX IF NOT EXISTS idx_kalp_alt_fault ON public.kalp_alterations (is_tailor_fault);

ALTER TABLE public.kalp_alterations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow anonymous read/write on alterations" ON public.kalp_alterations;
CREATE POLICY "Allow anonymous read/write on alterations"
  ON public.kalp_alterations FOR ALL USING (true) WITH CHECK (true);

-- 6) Safe Non-Financial Queue View for Tailor Tablet
-- Exposes ONLY non-financial columns from kalp_bills (NO grand_total, GST, payments, discounts, internalNotes!)
CREATE OR REPLACE VIEW public.kalp_tailor_queue AS
SELECT
    id AS bill_id,
    bill_number,
    COALESCE(raw_data->>'orderNumber', '') AS order_number,
    COALESCE(customer_name, raw_data->>'customerName', 'Walk-in Customer') AS customer_name,
    COALESCE(phone, raw_data->>'phone', '') AS phone,
    COALESCE(raw_data->>'email', '') AS email,
    date,
    NULLIF(raw_data->>'deliveryDate', '') AS delivery_date,
    NULLIF(raw_data->>'eventDate', '') AS event_date,
    COALESCE(raw_data->'outfitOptions', '[]'::jsonb) AS outfit_options,
    COALESCE((raw_data->>'fabricCut')::boolean, false) AS fabric_cut,
    COALESCE((raw_data->>'noTailoring')::boolean, false) AS no_tailoring,
    COALESCE(raw_data->>'notes', '') AS order_notes,
    updated_at
FROM public.kalp_bills
WHERE COALESCE((raw_data->>'noTailoring')::boolean, false) = false;

-- 7) Tailor App Settings (PIN & Daily Capacity stored in kalp_store or dedicated small config)
-- Note: Tailor PIN defaults to '1234' inside app until changed in Tailor Settings.

-- 8) Storage Bucket for Compressed Fabric Swatch Photos (Free Tier friendly: max 640px WebP ~25-45 KB)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'tailor-media',
    'tailor-media',
    true,
    524288, -- Hard cap: 512 KB per upload (app compresses to ~35 KB)
    ARRAY['image/webp', 'image/jpeg', 'image/png']
)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Allow public read on tailor-media" ON storage.objects;
CREATE POLICY "Allow public read on tailor-media"
  ON storage.objects FOR SELECT USING (bucket_id = 'tailor-media');

DROP POLICY IF EXISTS "Allow anon upload on tailor-media" ON storage.objects;
CREATE POLICY "Allow anon upload on tailor-media"
  ON storage.objects FOR INSERT WITH CHECK (bucket_id = 'tailor-media');

DROP POLICY IF EXISTS "Allow anon delete on tailor-media" ON storage.objects;
CREATE POLICY "Allow anon delete on tailor-media"
  ON storage.objects FOR DELETE USING (bucket_id = 'tailor-media');

-- 9) Realtime Publications
DO $$ BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.kalp_customers; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.kalp_tailors; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.kalp_bill_persons; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.kalp_measurements; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.kalp_alterations; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 10) Grants
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT ALL ON public.kalp_customers TO anon, authenticated;
GRANT ALL ON public.kalp_tailors TO anon, authenticated;
GRANT ALL ON public.kalp_bill_persons TO anon, authenticated;
GRANT ALL ON public.kalp_measurements TO anon, authenticated;
GRANT ALL ON public.kalp_alterations TO anon, authenticated;
GRANT SELECT ON public.kalp_tailor_queue TO anon, authenticated;

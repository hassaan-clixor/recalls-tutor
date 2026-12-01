-- PRD 7.2: bundles (e.g. MRCOG Part 1 + Part 2) use the same three durations. A bundle plan is a plan with a bundle_id; its
-- exam_id is the bundle's first exam, and the subscription grants an entitlement for every exam in the bundle.
CREATE TABLE bundles (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, slug text NOT NULL UNIQUE, stripe_product_id text UNIQUE,
 active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE bundle_exams (
 bundle_id uuid NOT NULL REFERENCES bundles(id) ON DELETE CASCADE, exam_id uuid NOT NULL REFERENCES exams(id), position integer NOT NULL,
 PRIMARY KEY(bundle_id,exam_id)
);
ALTER TABLE plans ADD COLUMN bundle_id uuid REFERENCES bundles(id);
DROP INDEX plan_active_duration;
CREATE UNIQUE INDEX plan_active_duration ON plans(exam_id,months,kind,COALESCE(bundle_id,'00000000-0000-0000-0000-000000000000'::uuid)) WHERE active;

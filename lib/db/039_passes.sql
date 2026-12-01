-- PRD 7.2: one-time (non-renewing) passes. A pass is a plan with kind 'pass', bought in Checkout payment mode.
ALTER TABLE plans ADD COLUMN kind text NOT NULL DEFAULT 'subscription' CHECK(kind IN ('subscription','pass'));
DROP INDEX plan_active_duration;
CREATE UNIQUE INDEX plan_active_duration ON plans(exam_id,months,kind) WHERE active;
CREATE TABLE pass_purchases (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES app_users(id), exam_id uuid NOT NULL REFERENCES exams(id),
 plan_id uuid NOT NULL REFERENCES plans(id), stripe_session_id text NOT NULL UNIQUE, stripe_payment_intent text, stripe_charge_id text,
 amount_cents integer NOT NULL, entitlement_id uuid REFERENCES entitlements(id), refunded boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pass_owner ON pass_purchases(user_id,exam_id);
CREATE INDEX pass_charge ON pass_purchases(stripe_charge_id);

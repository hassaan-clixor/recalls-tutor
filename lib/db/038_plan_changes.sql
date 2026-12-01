-- Plan changes: a scheduled downgrade (applied at renewal) and a pause (a free stretch added by a Stripe trial).
ALTER TABLE subscriptions ADD COLUMN pending_plan_id uuid REFERENCES plans(id);
ALTER TABLE subscriptions ADD COLUMN schedule_id text;
ALTER TABLE subscriptions ADD COLUMN paused_until timestamptz;
ALTER TABLE subscriptions ADD COLUMN paused_access_until timestamptz;
ALTER TABLE subscriptions ADD COLUMN last_paused_at timestamptz;

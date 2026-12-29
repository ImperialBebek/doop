-- schema.ts no longer has the billing columns of workspaces that 0091 copied to tables of their own. They stay for one
-- more release: the server before this one still names them in every insert, so nobody could make a workspace on it.
-- Then drop: status, plan, interval, seats, stripe_customer_id, stripe_subscription_id, current_period_end,
-- cancel_at_period_end, billing_event_at.
SELECT 1;

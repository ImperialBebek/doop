CREATE TABLE "stripe_customers" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"stripe_id" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stripe_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"interval" text,
	"quantity" integer NOT NULL,
	"current_period_end" bigint,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_subscriptions" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"plan" text NOT NULL,
	"stripe_subscription_id" text,
	"granted_by" text,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "stripe_customers" ADD CONSTRAINT "stripe_customers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_subscriptions" ADD CONSTRAINT "workspace_subscriptions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_subscriptions" ADD CONSTRAINT "workspace_subscriptions_stripe_subscription_id_stripe_subscriptions_id_fk" FOREIGN KEY ("stripe_subscription_id") REFERENCES "public"."stripe_subscriptions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_subscriptions_stripe_idx" ON "workspace_subscriptions" USING btree ("workspace_id","stripe_subscription_id");--> statement-breakpoint
-- Copy what the billing columns of "workspaces" say. The columns stay for one release.
INSERT INTO "stripe_customers" ("workspace_id", "stripe_id", "created_at")
SELECT "id", "stripe_customer_id", "updated_at" FROM "workspaces" WHERE "stripe_customer_id" IS NOT NULL;--> statement-breakpoint
-- 'inactive' stood for a subscription nothing was paid for yet, which Stripe calls 'incomplete'.
INSERT INTO "stripe_subscriptions" ("id", "status", "interval", "quantity", "current_period_end", "cancel_at_period_end")
SELECT DISTINCT ON ("stripe_subscription_id") "stripe_subscription_id",
	CASE "status" WHEN 'inactive' THEN 'incomplete' ELSE "status" END,
	"interval", "seats", "current_period_end", "cancel_at_period_end"
FROM "workspaces" WHERE "stripe_subscription_id" IS NOT NULL ORDER BY "stripe_subscription_id", "updated_at" DESC;--> statement-breakpoint
-- A workspace that is live without a subscription was given its plan by hand, and keeps it.
INSERT INTO "workspace_subscriptions" ("workspace_id", "plan", "stripe_subscription_id", "created_at")
SELECT "id", coalesce("plan", 'team'), "stripe_subscription_id", "updated_at"
FROM "workspaces" WHERE "stripe_subscription_id" IS NOT NULL OR "status" IN ('active', 'trialing', 'past_due');

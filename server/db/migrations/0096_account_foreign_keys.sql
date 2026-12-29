-- The server before this one still runs: until the keys are there, no account is deleted and nothing is added to one.
-- Tables it writes together are locked in the order it writes them.
LOCK TABLE "user", "automations", "automation_runs", "automation_approvals", "slack_sessions", "slack_installations", "linear_sessions", "linear_installations", "agent_defaults", "agent_feedback", "agent_keys", "cli_agent_preferences", "feature_flags", "image_description_prefs", "image_prefs", "integrations", "linear_oauth_states", "live_activities", "live_activity_starters", "local_agent_preferences", "model_accounts", "notification_prefs", "oauth_access_token", "oauth_application", "oauth_consent", "onboarding_profiles", "resident_usage", "slack_oauth_states", "webhooks" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
-- What an account deleted earlier left behind goes first: the keys below would refuse it.
DELETE FROM "agent_defaults" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "agent_defaults"."user_id");--> statement-breakpoint
UPDATE "agent_feedback" SET "user_id" = NULL WHERE "user_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "agent_feedback"."user_id");--> statement-breakpoint
DELETE FROM "agent_keys" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "agent_keys"."user_id");--> statement-breakpoint
DELETE FROM "automations" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "automations"."owner_id");--> statement-breakpoint
DELETE FROM "cli_agent_preferences" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "cli_agent_preferences"."user_id");--> statement-breakpoint
DELETE FROM "feature_flags" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "feature_flags"."user_id");--> statement-breakpoint
DELETE FROM "image_description_prefs" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "image_description_prefs"."user_id");--> statement-breakpoint
DELETE FROM "image_prefs" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "image_prefs"."user_id");--> statement-breakpoint
DELETE FROM "integrations" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "integrations"."user_id");--> statement-breakpoint
DELETE FROM "linear_installations" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "linear_installations"."user_id");--> statement-breakpoint
DELETE FROM "linear_oauth_states" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "linear_oauth_states"."user_id");--> statement-breakpoint
DELETE FROM "linear_sessions" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "linear_sessions"."user_id");--> statement-breakpoint
DELETE FROM "live_activities" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "live_activities"."user_id");--> statement-breakpoint
DELETE FROM "live_activity_starters" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "live_activity_starters"."user_id");--> statement-breakpoint
DELETE FROM "local_agent_preferences" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "local_agent_preferences"."user_id");--> statement-breakpoint
DELETE FROM "model_accounts" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "model_accounts"."user_id");--> statement-breakpoint
DELETE FROM "notification_prefs" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "notification_prefs"."user_id");--> statement-breakpoint
DELETE FROM "oauth_access_token" WHERE "user_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "oauth_access_token"."user_id");--> statement-breakpoint
DELETE FROM "oauth_application" WHERE "user_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "oauth_application"."user_id");--> statement-breakpoint
DELETE FROM "oauth_consent" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "oauth_consent"."user_id");--> statement-breakpoint
DELETE FROM "onboarding_profiles" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "onboarding_profiles"."user_id");--> statement-breakpoint
DELETE FROM "resident_usage" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "resident_usage"."user_id");--> statement-breakpoint
DELETE FROM "slack_installations" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "slack_installations"."user_id");--> statement-breakpoint
DELETE FROM "slack_oauth_states" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "slack_oauth_states"."user_id");--> statement-breakpoint
DELETE FROM "slack_sessions" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "slack_sessions"."user_id");--> statement-breakpoint
DELETE FROM "webhooks" WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "webhooks"."user_id");--> statement-breakpoint
DELETE FROM "automation_approvals" WHERE NOT EXISTS (SELECT 1 FROM "automations" WHERE "automations"."id" = "automation_approvals"."automation_id");--> statement-breakpoint
DELETE FROM "automation_runs" WHERE NOT EXISTS (SELECT 1 FROM "automations" WHERE "automations"."id" = "automation_runs"."automation_id");--> statement-breakpoint
ALTER TABLE "agent_defaults" ADD CONSTRAINT "agent_defaults_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_feedback" ADD CONSTRAINT "agent_feedback_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_keys" ADD CONSTRAINT "agent_keys_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_approvals" ADD CONSTRAINT "automation_approvals_automation_id_automations_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."automations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_automation_id_automations_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."automations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cli_agent_preferences" ADD CONSTRAINT "cli_agent_preferences_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_flags" ADD CONSTRAINT "feature_flags_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_description_prefs" ADD CONSTRAINT "image_description_prefs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_prefs" ADD CONSTRAINT "image_prefs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_installations" ADD CONSTRAINT "linear_installations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_oauth_states" ADD CONSTRAINT "linear_oauth_states_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_sessions" ADD CONSTRAINT "linear_sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_activities" ADD CONSTRAINT "live_activities_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_activity_starters" ADD CONSTRAINT "live_activity_starters_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "local_agent_preferences" ADD CONSTRAINT "local_agent_preferences_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_accounts" ADD CONSTRAINT "model_accounts_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_prefs" ADD CONSTRAINT "notification_prefs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_profiles" ADD CONSTRAINT "onboarding_profiles_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resident_usage" ADD CONSTRAINT "resident_usage_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_installations" ADD CONSTRAINT "slack_installations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_oauth_states" ADD CONSTRAINT "slack_oauth_states_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_sessions" ADD CONSTRAINT "slack_sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_application" ADD CONSTRAINT "oauth_application_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_consent" ADD CONSTRAINT "oauth_consent_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_feedback_user_idx" ON "agent_feedback" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "linear_sessions_user_idx" ON "linear_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "slack_sessions_user_idx" ON "slack_sessions" USING btree ("user_id");
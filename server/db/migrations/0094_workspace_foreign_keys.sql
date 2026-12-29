-- The server before this one still runs: until the keys are there, nothing is added to a workspace or deleted.
LOCK TABLE "workspaces" IN EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "folder_grants", "folders", "user_group_members", "user_groups", "workspace_invites", "workspace_members", "fonts", "custom_agents", "agent_overrides", "skills" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
-- What a workspace deleted earlier left behind goes first: the keys below would refuse it.
DELETE FROM "folders" WHERE NOT EXISTS (SELECT 1 FROM "workspaces" WHERE "workspaces"."id" = "folders"."workspace_id");--> statement-breakpoint
DELETE FROM "user_groups" WHERE NOT EXISTS (SELECT 1 FROM "workspaces" WHERE "workspaces"."id" = "user_groups"."workspace_id");--> statement-breakpoint
DELETE FROM "workspace_invites" WHERE NOT EXISTS (SELECT 1 FROM "workspaces" WHERE "workspaces"."id" = "workspace_invites"."workspace_id");--> statement-breakpoint
DELETE FROM "workspace_members" WHERE NOT EXISTS (SELECT 1 FROM "workspaces" WHERE "workspaces"."id" = "workspace_members"."workspace_id");--> statement-breakpoint
DELETE FROM "fonts" WHERE "workspace_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "workspaces" WHERE "workspaces"."id" = "fonts"."workspace_id");--> statement-breakpoint
DELETE FROM "folder_grants" WHERE NOT EXISTS (SELECT 1 FROM "folders" WHERE "folders"."id" = "folder_grants"."folder_id");--> statement-breakpoint
DELETE FROM "user_group_members" WHERE NOT EXISTS (SELECT 1 FROM "user_groups" WHERE "user_groups"."id" = "user_group_members"."group_id");--> statement-breakpoint
ALTER TABLE "agent_overrides" ADD COLUMN "workspace_id" text GENERATED ALWAYS AS (case when scope like 'ws:%' then substr(scope, 4) end) STORED;--> statement-breakpoint
ALTER TABLE "custom_agents" ADD COLUMN "workspace_id" text GENERATED ALWAYS AS (case when scope like 'ws:%' then substr(scope, 4) end) STORED;--> statement-breakpoint
ALTER TABLE "skills" ADD COLUMN "workspace_id" text GENERATED ALWAYS AS (case when scope like 'ws:%' then substr(scope, 4) end) STORED;--> statement-breakpoint
DELETE FROM "agent_overrides" WHERE "workspace_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "workspaces" WHERE "workspaces"."id" = "agent_overrides"."workspace_id");--> statement-breakpoint
DELETE FROM "custom_agents" WHERE "workspace_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "workspaces" WHERE "workspaces"."id" = "custom_agents"."workspace_id");--> statement-breakpoint
DELETE FROM "skills" WHERE "workspace_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "workspaces" WHERE "workspaces"."id" = "skills"."workspace_id");--> statement-breakpoint
ALTER TABLE "agent_overrides" ADD CONSTRAINT "agent_overrides_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_agents" ADD CONSTRAINT "custom_agents_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder_grants" ADD CONSTRAINT "folder_grants_folder_id_folders_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."folders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folders" ADD CONSTRAINT "folders_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fonts" ADD CONSTRAINT "fonts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_group_members" ADD CONSTRAINT "user_group_members_group_id_user_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."user_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_groups" ADD CONSTRAINT "user_groups_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_overrides_workspace_idx" ON "agent_overrides" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "custom_agents_workspace_idx" ON "custom_agents" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "skills_workspace_idx" ON "skills" USING btree ("workspace_id");
-- The server before this one still runs: until the keys are there, no workspace or folder is deleted and no canvas is filed.
LOCK TABLE "workspaces" IN EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "folders", "canvases" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
-- A canvas left in a workspace or folder that is gone goes back to its owner's space, or to the top of its workspace.
UPDATE "canvases" SET "workspace_id" = NULL, "folder_id" = NULL WHERE "workspace_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "workspaces" WHERE "workspaces"."id" = "canvases"."workspace_id");--> statement-breakpoint
UPDATE "canvases" SET "folder_id" = NULL WHERE "folder_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "folders" WHERE "folders"."id" = "canvases"."folder_id");--> statement-breakpoint
ALTER TABLE "canvases" ADD CONSTRAINT "canvases_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "canvases" ADD CONSTRAINT "canvases_folder_id_folders_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."folders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "canvases_folder_idx" ON "canvases" USING btree ("folder_id");
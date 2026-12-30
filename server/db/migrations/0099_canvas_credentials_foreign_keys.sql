-- The server before this one still runs: until the keys are there, no canvas is deleted and nothing is connected to one.
-- The tables are locked in the order a deletion takes them.
LOCK TABLE "canvases", "github_connections", "sync_keys", "sync_links", "sync_edges" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
-- What a canvas deleted earlier left behind goes first, its credentials included: the keys below would refuse it.
DELETE FROM "github_connections" WHERE NOT EXISTS (SELECT 1 FROM "canvases" WHERE "canvases"."id" = "github_connections"."canvas_id");--> statement-breakpoint
DELETE FROM "sync_keys" WHERE NOT EXISTS (SELECT 1 FROM "canvases" WHERE "canvases"."id" = "sync_keys"."canvas_id");--> statement-breakpoint
DELETE FROM "sync_links" WHERE NOT EXISTS (SELECT 1 FROM "sync_keys" WHERE "sync_keys"."id" = "sync_links"."key_id");--> statement-breakpoint
DELETE FROM "sync_edges" WHERE NOT EXISTS (SELECT 1 FROM "sync_keys" WHERE "sync_keys"."id" = "sync_edges"."key_id");--> statement-breakpoint
ALTER TABLE "github_connections" ADD CONSTRAINT "github_connections_canvas_id_canvases_id_fk" FOREIGN KEY ("canvas_id") REFERENCES "public"."canvases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_edges" ADD CONSTRAINT "sync_edges_key_id_sync_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."sync_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_keys" ADD CONSTRAINT "sync_keys_canvas_id_canvases_id_fk" FOREIGN KEY ("canvas_id") REFERENCES "public"."canvases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_links" ADD CONSTRAINT "sync_links_key_id_sync_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."sync_keys"("id") ON DELETE cascade ON UPDATE no action;
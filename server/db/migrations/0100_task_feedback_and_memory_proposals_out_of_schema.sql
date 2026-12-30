-- schema.ts no longer has feedback, memory_proposals and decisions.distilled_at. They stay for one more release: the
-- server before this one reads all three whenever somebody opens a canvas, so no canvas would open on it without them.
-- Until the tables go, Postgres deletes their rows with the canvas, since the code no longer does.
-- Then: DROP TABLE "feedback"; DROP TABLE "memory_proposals"; ALTER TABLE "decisions" DROP COLUMN "distilled_at";
-- The tables are locked in the order a deletion takes them.
LOCK TABLE "canvases", "feedback", "memory_proposals" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
DELETE FROM "feedback" WHERE NOT EXISTS (SELECT 1 FROM "canvases" WHERE "canvases"."id" = "feedback"."canvas_id");--> statement-breakpoint
DELETE FROM "memory_proposals" WHERE NOT EXISTS (SELECT 1 FROM "canvases" WHERE "canvases"."id" = "memory_proposals"."canvas_id");--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_canvas_id_canvases_id_fk" FOREIGN KEY ("canvas_id") REFERENCES "public"."canvases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_proposals" ADD CONSTRAINT "memory_proposals_canvas_id_canvases_id_fk" FOREIGN KEY ("canvas_id") REFERENCES "public"."canvases"("id") ON DELETE cascade ON UPDATE no action;

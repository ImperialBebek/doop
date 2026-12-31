-- Nothing reads or writes these since 0100, which kept them for the server before it.
DROP TABLE "feedback";--> statement-breakpoint
DROP TABLE "memory_proposals";--> statement-breakpoint
ALTER TABLE "decisions" DROP COLUMN "distilled_at";

ALTER TABLE "tasks" ADD COLUMN "run_started_at" bigint;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "progress_done" integer;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "progress_total" integer;
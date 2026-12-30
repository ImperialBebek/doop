CREATE TABLE "component_dependencies" (
	"canvas_id" text NOT NULL,
	"parent_id" text NOT NULL,
	"reference" text NOT NULL,
	CONSTRAINT "component_dependencies_canvas_id_parent_id_reference_pk" PRIMARY KEY("canvas_id","parent_id","reference")
);
--> statement-breakpoint
ALTER TABLE "component_dependencies" ADD CONSTRAINT "component_dependencies_canvas_id_parent_id_components_canvas_id_id_fk" FOREIGN KEY ("canvas_id","parent_id") REFERENCES "public"."components"("canvas_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "component_dependencies_reference_idx" ON "component_dependencies" USING btree ("canvas_id","reference");--> statement-breakpoint
CREATE INDEX "component_refs_component_idx" ON "component_refs" USING btree ("component_id","frame_id");
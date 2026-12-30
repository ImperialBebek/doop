CREATE TABLE `component_dependencies` (
	`parentId` text NOT NULL,
	`reference` text NOT NULL,
	PRIMARY KEY(`parentId`, `reference`)
);
--> statement-breakpoint
CREATE INDEX `component_dependencies_reference_idx` ON `component_dependencies` (`reference`);--> statement-breakpoint
CREATE TABLE `frame_component_refs` (
	`frameId` text NOT NULL,
	`reference` text NOT NULL,
	`lookup` text NOT NULL,
	`markers` integer NOT NULL,
	`placements` integer NOT NULL,
	PRIMARY KEY(`frameId`, `reference`)
);
--> statement-breakpoint
CREATE INDEX `frame_component_refs_lookup_idx` ON `frame_component_refs` (`lookup`);
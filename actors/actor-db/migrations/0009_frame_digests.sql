CREATE TABLE `frame_digests` (
	`frameId` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`components` text NOT NULL,
	`digest` text NOT NULL,
	`chars` integer NOT NULL
);

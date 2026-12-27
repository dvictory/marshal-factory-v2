ALTER TABLE "attempts" ADD COLUMN "base_branch" text DEFAULT 'main' NOT NULL;--> statement-breakpoint
ALTER TABLE "repo_recipes" ADD COLUMN "branch" text DEFAULT 'main' NOT NULL;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "default_branch" text DEFAULT 'main' NOT NULL;
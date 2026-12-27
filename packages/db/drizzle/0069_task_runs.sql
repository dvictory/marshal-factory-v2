CREATE TYPE "public"."task_run_state" AS ENUM('pending', 'running', 'succeeded', 'failed', 'canceled');--> statement-breakpoint
CREATE TABLE "task_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"task" text NOT NULL,
	"args" jsonb NOT NULL,
	"idempotency_key" text,
	"state" "task_run_state" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"lease_owner" text,
	"lease_until" timestamp with time zone,
	"result" jsonb,
	"error" text,
	CONSTRAINT "task_runs_idempotency_key" UNIQUE("idempotency_key"),
	CONSTRAINT "task_runs_lease" CHECK ((state = 'running') = (lease_owner is not null and lease_until is not null))
);
--> statement-breakpoint
CREATE INDEX "task_runs_pending" ON "task_runs" USING btree ("run_after","created_at") WHERE state = 'pending';--> statement-breakpoint
CREATE INDEX "task_runs_running" ON "task_runs" USING btree ("lease_until") WHERE state = 'running';--> statement-breakpoint
CREATE INDEX "task_runs_finished" ON "task_runs" USING btree ("finished_at") WHERE finished_at is not null;
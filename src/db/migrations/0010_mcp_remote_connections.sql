ALTER TABLE "mcp_connections" ADD COLUMN "label" varchar(60) DEFAULT 'Pilot lokal' NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD COLUMN "remote" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_mcp_connections_user" ON "mcp_connections" USING btree ("user_id","remote");--> statement-breakpoint
CREATE INDEX "idx_mcp_drafts_owner_expiry" ON "mcp_drafts" USING btree ("user_id","expires_at");
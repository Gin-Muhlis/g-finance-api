-- Reconcile columns from the older SQL file that was not in the migration journal.
ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "wallets" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "wallet_name" varchar(255);--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "category_name" varchar(255);--> statement-breakpoint
UPDATE "transactions" AS t SET "wallet_name" = w."name" FROM "wallets" AS w WHERE t."wallet_id" = w."id" AND t."wallet_name" IS NULL;--> statement-breakpoint
UPDATE "transactions" AS t SET "category_name" = c."name" FROM "categories" AS c WHERE t."category_id" = c."id" AND t."category_name" IS NULL;--> statement-breakpoint
CREATE TABLE "mcp_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"can_read_history" boolean DEFAULT false NOT NULL,
	"can_draft" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "mcp_connections_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "mcp_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"input" jsonb NOT NULL,
	"wallet_name" varchar(255) NOT NULL,
	"currency" varchar(10) NOT NULL,
	"category_name" varchar(255) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"transaction_id" uuid,
	"committed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_drafts" ADD CONSTRAINT "mcp_drafts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_drafts" ADD CONSTRAINT "mcp_drafts_connection_id_mcp_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."mcp_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_mcp_drafts_expiry" ON "mcp_drafts" USING btree ("expires_at");
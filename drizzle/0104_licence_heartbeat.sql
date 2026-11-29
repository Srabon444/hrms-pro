CREATE TABLE "licence_revoked_kids" (
	"kid" text PRIMARY KEY NOT NULL,
	"revoked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "licence_leases" ADD COLUMN "pending_request" uuid;--> statement-breakpoint
ALTER TABLE "licence_leases" ADD COLUMN "contact_at" timestamp with time zone DEFAULT now() NOT NULL;
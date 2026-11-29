CREATE TABLE "licence_leases" (
	"licence_id" uuid PRIMARY KEY NOT NULL,
	"seq" integer NOT NULL,
	"document" text NOT NULL,
	"token" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "licence_leases_seq_ck" CHECK ("licence_leases"."seq" > 0)
);

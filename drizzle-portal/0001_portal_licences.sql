CREATE TABLE "customers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"contact" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "licence_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"licence_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"payload" jsonb NOT NULL,
	"request" jsonb,
	"needs_approval" boolean NOT NULL,
	"clock_reset" boolean DEFAULT false NOT NULL,
	"document" text,
	"document_hash" text,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	CONSTRAINT "licence_versions_licenceId_version_unique" UNIQUE("licence_id","version"),
	CONSTRAINT "licence_versions_status_known" CHECK ("licence_versions"."status" in ('pending','signed','rejected')),
	CONSTRAINT "licence_versions_signed_has_document" CHECK (("licence_versions"."status" = 'signed') = ("licence_versions"."document" is not null and "licence_versions"."document_hash" is not null))
);
--> statement-breakpoint
CREATE TABLE "licences" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"instance_id" text NOT NULL,
	"tenant_id" uuid,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "licences_scope_known" CHECK ("licences"."scope" in ('instance','tenant'))
);
--> statement-breakpoint
ALTER TABLE "licence_versions" ADD CONSTRAINT "licence_versions_licence_id_licences_id_fk" FOREIGN KEY ("licence_id") REFERENCES "public"."licences"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "licence_versions" ADD CONSTRAINT "licence_versions_requested_by_staff_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."staff"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "licence_versions" ADD CONSTRAINT "licence_versions_decided_by_staff_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."staff"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "licences" ADD CONSTRAINT "licences_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "customers_name_key" ON "customers" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "licence_versions_one_pending" ON "licence_versions" USING btree ("licence_id") WHERE "licence_versions"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "licence_versions_decided_by_decided_at_index" ON "licence_versions" USING btree ("decided_by","decided_at");--> statement-breakpoint
CREATE INDEX "licences_customer_id_index" ON "licences" USING btree ("customer_id");
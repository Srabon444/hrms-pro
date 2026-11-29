CREATE TABLE "licences" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"bound_tenant_id" uuid,
	"licence_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"document" text NOT NULL,
	"installed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "licences_version_uq" UNIQUE("licence_id","version"),
	CONSTRAINT "licences_scope_ck" CHECK (("licences"."scope" = 'instance' and "licences"."bound_tenant_id" is null) or ("licences"."scope" = 'tenant' and "licences"."bound_tenant_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "licences" ADD CONSTRAINT "licences_bound_tenant_id_tenants_id_fk" FOREIGN KEY ("bound_tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "licences_live_idx" ON "licences" USING btree ("bound_tenant_id") WHERE "licences"."removed_at" is null;
CREATE TABLE "activations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"licence_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"instance_id" text,
	"app_url" text,
	"app_version" text,
	"seq" integer,
	"lease" text,
	"token_sealed" text,
	"activated_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "activations_codeHash_unique" UNIQUE("code_hash"),
	CONSTRAINT "activations_used" CHECK (("activations"."activated_at" is null) = ("activations"."lease" is null) and ("activations"."lease" is null) = ("activations"."token_sealed" is null) and ("activations"."lease" is null) = ("activations"."seq" is null) and ("activations"."lease" is null) = ("activations"."instance_id" is null))
);
--> statement-breakpoint
ALTER TABLE "activations" ADD CONSTRAINT "activations_licence_id_licences_id_fk" FOREIGN KEY ("licence_id") REFERENCES "public"."licences"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activations" ADD CONSTRAINT "activations_created_by_staff_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."staff"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activations_licence_id_index" ON "activations" USING btree ("licence_id");
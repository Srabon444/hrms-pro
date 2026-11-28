CREATE TABLE "attrition_scores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"employee_id" uuid NOT NULL,
	"score" smallint NOT NULL,
	"factors" text[] NOT NULL,
	"computed_on" date NOT NULL,
	CONSTRAINT "attrition_scores_tenant_id_id_uq" UNIQUE("tenant_id","id"),
	CONSTRAINT "attrition_scores_employee_uq" UNIQUE("tenant_id","employee_id"),
	CONSTRAINT "attrition_scores_score_ck" CHECK ("attrition_scores"."score" between 0 and 100)
);
--> statement-breakpoint
ALTER TABLE "attrition_scores" ADD CONSTRAINT "attrition_scores_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attrition_scores" ADD CONSTRAINT "attrition_scores_employee_fk" FOREIGN KEY ("tenant_id","employee_id") REFERENCES "public"."employees"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attrition_scores_score_idx" ON "attrition_scores" USING btree ("tenant_id","score");
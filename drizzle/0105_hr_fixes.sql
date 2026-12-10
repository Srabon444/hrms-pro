ALTER TABLE "tenant_settings" ADD COLUMN "absence_unpaid" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "leave_types" ADD COLUMN "backdate_days" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "leave_types" ADD CONSTRAINT "leave_types_backdate_ck" CHECK ("leave_types"."backdate_days" between 0 and 365);--> statement-breakpoint
UPDATE "leave_types" SET "backdate_days" = 30 WHERE "code" = 'sick' AND "min_notice_days" = 0;--> statement-breakpoint
UPDATE "tenant_settings" SET "absence_unpaid" = true
WHERE EXISTS (SELECT 1 FROM "attendance_punches" p WHERE p."tenant_id" = "tenant_settings"."tenant_id");

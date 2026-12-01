ALTER TABLE "confirmations" DROP CONSTRAINT "confirmations_kind_known";--> statement-breakpoint
ALTER TABLE "activations" ALTER COLUMN "created_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "licence_versions" ALTER COLUMN "requested_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "licences" ADD COLUMN "moved_from" uuid;--> statement-breakpoint
ALTER TABLE "licences" ADD CONSTRAINT "licences_moved_from_licences_id_fk" FOREIGN KEY ("moved_from") REFERENCES "public"."licences"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmations" ADD CONSTRAINT "confirmations_kind_known" CHECK ("confirmations"."kind" in ('address','restore','move'));
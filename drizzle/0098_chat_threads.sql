CREATE TABLE "chat_exports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requested_by_membership_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"people" uuid[] NOT NULL,
	"from_date" date NOT NULL,
	"to_date" date NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by_user_id" uuid,
	"decided_at" timestamp with time zone,
	CONSTRAINT "chat_exports_tenant_id_id_uq" UNIQUE("tenant_id","id"),
	CONSTRAINT "chat_exports_status_ck" CHECK ("chat_exports"."status" in ('pending','approved','rejected')),
	CONSTRAINT "chat_exports_reason_ck" CHECK (length("chat_exports"."reason") between 10 and 500),
	CONSTRAINT "chat_exports_people_ck" CHECK (cardinality("chat_exports"."people") between 1 and 50),
	CONSTRAINT "chat_exports_range_ck" CHECK ("chat_exports"."to_date" >= "chat_exports"."from_date"),
	CONSTRAINT "chat_exports_decided_ck" CHECK (("chat_exports"."status" = 'pending') = ("chat_exports"."decided_at" is null) and ("chat_exports"."decided_at" is null) = ("chat_exports"."decided_by_user_id" is null))
);
--> statement-breakpoint
CREATE TABLE "chat_reactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"message_id" uuid NOT NULL,
	"membership_id" uuid NOT NULL,
	"emoji" text NOT NULL,
	CONSTRAINT "chat_reactions_tenant_id_id_uq" UNIQUE("tenant_id","id"),
	CONSTRAINT "chat_reactions_uq" UNIQUE("tenant_id","message_id","membership_id","emoji"),
	CONSTRAINT "chat_reactions_emoji_ck" CHECK ("chat_reactions"."emoji" in ('👍','❤️','😂','🎉','😮','😢','👀','✅'))
);
--> statement-breakpoint
CREATE TABLE "chat_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"message_id" uuid NOT NULL,
	"reporter_membership_id" uuid NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by_user_id" uuid,
	"outcome" text,
	CONSTRAINT "chat_reports_tenant_id_id_uq" UNIQUE("tenant_id","id"),
	CONSTRAINT "chat_reports_uq" UNIQUE("tenant_id","message_id","reporter_membership_id"),
	CONSTRAINT "chat_reports_outcome_ck" CHECK (("chat_reports"."resolved_at" is null) = ("chat_reports"."outcome" is null) and ("chat_reports"."outcome" is null or "chat_reports"."outcome" in ('removed','dismissed')))
);
--> statement-breakpoint
DROP INDEX "chat_messages_author_idx";--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "parent_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "original_body" text;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "deleted_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_exports" ADD CONSTRAINT "chat_exports_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_exports" ADD CONSTRAINT "chat_exports_requester_fk" FOREIGN KEY ("tenant_id","requested_by_membership_id") REFERENCES "public"."memberships"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_reactions" ADD CONSTRAINT "chat_reactions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_reactions" ADD CONSTRAINT "chat_reactions_message_fk" FOREIGN KEY ("tenant_id","message_id") REFERENCES "public"."chat_messages"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_reactions" ADD CONSTRAINT "chat_reactions_membership_fk" FOREIGN KEY ("tenant_id","membership_id") REFERENCES "public"."memberships"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_reports" ADD CONSTRAINT "chat_reports_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_reports" ADD CONSTRAINT "chat_reports_message_fk" FOREIGN KEY ("tenant_id","message_id") REFERENCES "public"."chat_messages"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_reports" ADD CONSTRAINT "chat_reports_reporter_fk" FOREIGN KEY ("tenant_id","reporter_membership_id") REFERENCES "public"."memberships"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_exports_created_idx" ON "chat_exports" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "chat_exports_requester_idx" ON "chat_exports" USING btree ("tenant_id","requested_by_membership_id");--> statement-breakpoint
CREATE INDEX "chat_reactions_membership_idx" ON "chat_reactions" USING btree ("tenant_id","membership_id");--> statement-breakpoint
CREATE INDEX "chat_reports_open_idx" ON "chat_reports" USING btree ("tenant_id","created_at") WHERE "chat_reports"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "chat_reports_reporter_idx" ON "chat_reports" USING btree ("tenant_id","reporter_membership_id");--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_parent_fk" FOREIGN KEY ("tenant_id","parent_id") REFERENCES "public"."chat_messages"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_messages_parent_idx" ON "chat_messages" USING btree ("tenant_id","parent_id","created_at") WHERE "chat_messages"."parent_id" is not null;--> statement-breakpoint
CREATE INDEX "chat_messages_author_idx" ON "chat_messages" USING btree ("tenant_id","author_membership_id","created_at");--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_original_ck" CHECK (length("chat_messages"."original_body") between 1 and 4000);
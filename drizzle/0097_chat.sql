CREATE TABLE "chat_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"name" "citext",
	"source_key" text,
	"created_by_membership_id" uuid,
	"archived_at" timestamp with time zone,
	CONSTRAINT "chat_channels_tenant_id_id_uq" UNIQUE("tenant_id","id"),
	CONSTRAINT "chat_channels_source_uq" UNIQUE("tenant_id","kind","source_key"),
	CONSTRAINT "chat_channels_kind_ck" CHECK ("chat_channels"."kind" in ('dm','group','public','private','department','project','branch','onboarding','record')),
	CONSTRAINT "chat_channels_name_ck" CHECK (("chat_channels"."kind" = 'dm') = ("chat_channels"."name" is null) and length("chat_channels"."name") <= 80),
	CONSTRAINT "chat_channels_source_ck" CHECK (("chat_channels"."kind" in ('department','project','branch','onboarding','dm','record')) = ("chat_channels"."source_key" is not null))
);
--> statement-breakpoint
CREATE TABLE "chat_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"channel_id" uuid NOT NULL,
	"membership_id" uuid NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"last_read_at" timestamp with time zone DEFAULT now() NOT NULL,
	"muted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "chat_members_tenant_id_id_uq" UNIQUE("tenant_id","id"),
	CONSTRAINT "chat_members_uq" UNIQUE("tenant_id","channel_id","membership_id"),
	CONSTRAINT "chat_members_role_ck" CHECK ("chat_members"."role" in ('member','admin'))
);
--> statement-breakpoint
CREATE TABLE "chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"channel_id" uuid NOT NULL,
	"author_membership_id" uuid,
	"body" text NOT NULL,
	"mentions" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "chat_messages_tenant_id_id_uq" UNIQUE("tenant_id","id"),
	CONSTRAINT "chat_messages_body_ck" CHECK (length("chat_messages"."body") between 1 and 4000),
	CONSTRAINT "chat_messages_mentions_ck" CHECK (cardinality("chat_messages"."mentions") <= 10)
);
--> statement-breakpoint
ALTER TABLE "files" DROP CONSTRAINT "files_owner_type_ck";--> statement-breakpoint
ALTER TABLE "chat_channels" ADD CONSTRAINT "chat_channels_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_channels" ADD CONSTRAINT "chat_channels_creator_fk" FOREIGN KEY ("tenant_id","created_by_membership_id") REFERENCES "public"."memberships"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_channel_fk" FOREIGN KEY ("tenant_id","channel_id") REFERENCES "public"."chat_channels"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_membership_fk" FOREIGN KEY ("tenant_id","membership_id") REFERENCES "public"."memberships"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_channel_fk" FOREIGN KEY ("tenant_id","channel_id") REFERENCES "public"."chat_channels"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_author_fk" FOREIGN KEY ("tenant_id","author_membership_id") REFERENCES "public"."memberships"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_channels_name_uq" ON "chat_channels" USING btree ("tenant_id","name") WHERE "chat_channels"."kind" in ('public','private');--> statement-breakpoint
CREATE INDEX "chat_members_membership_idx" ON "chat_members" USING btree ("tenant_id","membership_id");--> statement-breakpoint
CREATE INDEX "chat_messages_channel_idx" ON "chat_messages" USING btree ("tenant_id","channel_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "chat_messages_author_idx" ON "chat_messages" USING btree ("tenant_id","author_membership_id");--> statement-breakpoint
CREATE INDEX "chat_messages_search_idx" ON "chat_messages" USING gin ("tenant_id",("body"::text) gin_trgm_ops);--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_owner_type_ck" CHECK ("files"."owner_type" in ('leave_request','ticket','resignation','asset','candidate','offer','interview_feedback','checklist_item','change_request','attendance_request','loan','ticket_comment','announcement','salary_change','review','goal','project','meal_bill','education','experience','course_lesson','certification','form_submission','chat_message'));
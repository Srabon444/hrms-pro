ALTER TABLE "chat_channels" ADD COLUMN "ticket_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_channels" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_channels" ADD COLUMN "candidate_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_channels" ADD COLUMN "expense_claim_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_channels" ADD CONSTRAINT "chat_channels_ticket_fk" FOREIGN KEY ("tenant_id","ticket_id") REFERENCES "public"."tickets"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_channels" ADD CONSTRAINT "chat_channels_project_fk" FOREIGN KEY ("tenant_id","project_id") REFERENCES "public"."projects"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_channels" ADD CONSTRAINT "chat_channels_candidate_fk" FOREIGN KEY ("tenant_id","candidate_id") REFERENCES "public"."candidates"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_channels" ADD CONSTRAINT "chat_channels_expense_fk" FOREIGN KEY ("tenant_id","expense_claim_id") REFERENCES "public"."expense_claims"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_channels_ticket_idx" ON "chat_channels" USING btree ("tenant_id","ticket_id") WHERE "chat_channels"."ticket_id" is not null;--> statement-breakpoint
CREATE INDEX "chat_channels_project_idx" ON "chat_channels" USING btree ("tenant_id","project_id") WHERE "chat_channels"."project_id" is not null;--> statement-breakpoint
CREATE INDEX "chat_channels_candidate_idx" ON "chat_channels" USING btree ("tenant_id","candidate_id") WHERE "chat_channels"."candidate_id" is not null;--> statement-breakpoint
CREATE INDEX "chat_channels_expense_idx" ON "chat_channels" USING btree ("tenant_id","expense_claim_id") WHERE "chat_channels"."expense_claim_id" is not null;--> statement-breakpoint
ALTER TABLE "chat_channels" ADD CONSTRAINT "chat_channels_record_ck" CHECK (("chat_channels"."kind" = 'record') = (num_nonnulls("chat_channels"."ticket_id", "chat_channels"."project_id", "chat_channels"."candidate_id", "chat_channels"."expense_claim_id") = 1));
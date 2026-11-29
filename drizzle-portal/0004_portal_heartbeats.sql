CREATE TABLE "activation_tokens" (
	"hash" text PRIMARY KEY NOT NULL,
	"activation_id" uuid NOT NULL,
	"lineage" text NOT NULL,
	"used" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "activation_tokens_lineage" CHECK ("activation_tokens"."lineage" in ('primary','clone'))
);
--> statement-breakpoint
CREATE TABLE "heartbeats" (
	"request_id" uuid PRIMARY KEY NOT NULL,
	"activation_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"lease" text NOT NULL,
	"token_sealed" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "activations" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "activations" ADD COLUMN "last_seats" integer;--> statement-breakpoint
ALTER TABLE "activations" ADD COLUMN "diverged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "activations" ADD COLUMN "clone_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "activation_tokens" ADD CONSTRAINT "activation_tokens_activation_id_activations_id_fk" FOREIGN KEY ("activation_id") REFERENCES "public"."activations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "heartbeats" ADD CONSTRAINT "heartbeats_activation_id_activations_id_fk" FOREIGN KEY ("activation_id") REFERENCES "public"."activations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activation_tokens_activation_id_index" ON "activation_tokens" USING btree ("activation_id");--> statement-breakpoint
CREATE INDEX "heartbeats_activation_id_created_at_index" ON "heartbeats" USING btree ("activation_id","created_at");
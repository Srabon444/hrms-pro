ALTER TABLE "instance" ADD COLUMN "time_high_water" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "instance" ADD COLUMN "raised_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "seats_over_since" timestamp with time zone;
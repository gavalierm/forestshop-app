ALTER TYPE "public"."upozornenie_type" ADD VALUE 'velkost_vypnuta';--> statement-breakpoint
ALTER TABLE "variant" ADD COLUMN "manual_off_at" timestamp with time zone;
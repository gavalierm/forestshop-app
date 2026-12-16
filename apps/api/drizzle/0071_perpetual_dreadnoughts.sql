ALTER TYPE "public"."upozornenie_type" ADD VALUE 'velkost_vypnuta';--> statement-breakpoint
ALTER TYPE "public"."upozornenie_type" ADD VALUE 'predaj_skoncil_kusy';--> statement-breakpoint
CREATE TABLE "restock_manual_off_baseline" (
	"id" text PRIMARY KEY NOT NULL,
	"done_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "variant" ADD COLUMN "variant_visibility" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "variant" ADD COLUMN "export_row" integer;--> statement-breakpoint
ALTER TABLE "variant" ADD COLUMN "manual_off_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "variant" ADD COLUMN "manual_off_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "variant" ADD COLUMN "app_off_written_at" timestamp with time zone;
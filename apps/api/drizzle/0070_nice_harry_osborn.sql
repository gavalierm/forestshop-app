ALTER TABLE "variant" ADD COLUMN "variant_visibility" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "variant" ADD COLUMN "export_row" integer;
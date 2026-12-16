ALTER TYPE "public"."upozornenie_type" ADD VALUE 'sklad_dodavatelov';--> statement-breakpoint
CREATE TABLE "supplier_warehouse_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "catalog_snapshot" ADD COLUMN "stock_warehouses" jsonb;--> statement-breakpoint
ALTER TABLE "variant" ADD COLUMN "stock_by_warehouse" jsonb;
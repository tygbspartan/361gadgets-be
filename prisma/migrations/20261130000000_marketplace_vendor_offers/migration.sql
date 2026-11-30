-- AlterTable
ALTER TABLE "users" ADD COLUMN     "is_authorized" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "map_url" TEXT,
ADD COLUMN     "shop_address" TEXT,
ADD COLUMN     "vendor_slug" TEXT;

-- AlterTable
ALTER TABLE "products" ALTER COLUMN "price" SET DEFAULT 0;

-- AlterTable
ALTER TABLE "cart_items" ADD COLUMN     "offer_id" INTEGER;

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN     "offer_id" INTEGER,
ADD COLUMN     "vendor_id" INTEGER;

-- CreateTable
CREATE TABLE "vendor_offers" (
    "id" SERIAL NOT NULL,
    "product_id" INTEGER NOT NULL,
    "vendor_id" INTEGER NOT NULL,
    "price" DECIMAL(10,2) NOT NULL,
    "original_price" DECIMAL(10,2),
    "stock_quantity" INTEGER NOT NULL DEFAULT 0,
    "low_stock_threshold" INTEGER NOT NULL DEFAULT 5,
    "sku" TEXT,
    "delivery_note" TEXT,
    "warranty_note" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sponsored_until" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_offer_colors" (
    "id" SERIAL NOT NULL,
    "offer_id" INTEGER NOT NULL,
    "color_id" INTEGER NOT NULL,
    "stock_quantity" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "vendor_offer_colors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "boost_requests" (
    "id" SERIAL NOT NULL,
    "offer_id" INTEGER NOT NULL,
    "vendor_id" INTEGER NOT NULL,
    "days" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "note" TEXT,
    "starts_at" TIMESTAMP(3),
    "ends_at" TIMESTAMP(3),
    "reviewed_by_id" INTEGER,
    "reviewed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "boost_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "vendor_offers_vendor_id_idx" ON "vendor_offers"("vendor_id");

-- CreateIndex
CREATE INDEX "vendor_offers_product_id_is_active_idx" ON "vendor_offers"("product_id", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_offers_product_id_vendor_id_key" ON "vendor_offers"("product_id", "vendor_id");

-- CreateIndex
CREATE INDEX "vendor_offer_colors_color_id_idx" ON "vendor_offer_colors"("color_id");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_offer_colors_offer_id_color_id_key" ON "vendor_offer_colors"("offer_id", "color_id");

-- CreateIndex
CREATE INDEX "boost_requests_status_idx" ON "boost_requests"("status");

-- CreateIndex
CREATE INDEX "boost_requests_vendor_id_idx" ON "boost_requests"("vendor_id");

-- CreateIndex
CREATE UNIQUE INDEX "users_vendor_slug_key" ON "users"("vendor_slug");

-- CreateIndex
CREATE INDEX "cart_items_offer_id_idx" ON "cart_items"("offer_id");

-- CreateIndex
CREATE INDEX "order_items_vendor_id_idx" ON "order_items"("vendor_id");

-- AddForeignKey
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_offer_colors" ADD CONSTRAINT "vendor_offer_colors_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "vendor_offers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_offer_colors" ADD CONSTRAINT "vendor_offer_colors_color_id_fkey" FOREIGN KEY ("color_id") REFERENCES "product_colors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "boost_requests" ADD CONSTRAINT "boost_requests_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "vendor_offers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "boost_requests" ADD CONSTRAINT "boost_requests_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "vendor_offers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "vendor_offers"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ============================================================================
-- DATA: move from "each product belongs to one vendor" to vendor offers.
-- Runs in the same transaction as the schema change above.
-- ============================================================================

-- 1. Every existing order line keeps its vendor: the product's owner at the
--    time of this migration (that is who vendor order lists and payouts
--    attributed it to until now).
UPDATE "order_items" oi
SET "vendor_id" = p."owner_id"
FROM "products" p
WHERE oi."product_id" = p."id" AND oi."vendor_id" IS NULL AND p."owner_id" IS NOT NULL;

-- 2. Each vendor-owned product becomes an offer from that vendor, with the
--    same price, "was" price, stock and low-stock threshold.
INSERT INTO "vendor_offers"
  ("product_id", "vendor_id", "price", "original_price", "stock_quantity",
   "low_stock_threshold", "is_active", "created_at", "updated_at")
SELECT p."id", p."owner_id", p."price", p."original_price", p."stock_quantity",
       p."low_stock_threshold", true, NOW(), NOW()
FROM "products" p
JOIN "users" u ON u."id" = p."owner_id"
WHERE p."owner_id" IS NOT NULL
ON CONFLICT ("product_id", "vendor_id") DO NOTHING;

-- 3. Per-colour stock moves onto the offer.
INSERT INTO "vendor_offer_colors" ("offer_id", "color_id", "stock_quantity")
SELECT o."id", c."id", c."stock_quantity"
FROM "product_colors" c
JOIN "vendor_offers" o ON o."product_id" = c."product_id"
ON CONFLICT ("offer_id", "color_id") DO NOTHING;

-- 4. Cart lines and past order lines point at that offer.
UPDATE "cart_items" ci
SET "offer_id" = o."id"
FROM "vendor_offers" o
WHERE o."product_id" = ci."product_id" AND ci."offer_id" IS NULL;

UPDATE "order_items" oi
SET "offer_id" = o."id"
FROM "vendor_offers" o
WHERE o."product_id" = oi."product_id" AND o."vendor_id" = oi."vendor_id" AND oi."offer_id" IS NULL;

-- 5. Products and brands now belong to the catalogue (superadmin). Any vendor
--    can sell any brand.
UPDATE "products" SET "owner_id" = NULL WHERE "owner_id" IS NOT NULL;
UPDATE "brands" SET "owner_id" = NULL WHERE "owner_id" IS NOT NULL;

-- 6. No commission is taken.
UPDATE "platform_settings" SET "commission_rate" = 0;

-- 7. Public page names for vendors: the company name as a slug, with the user
--    id appended only where two vendors would get the same one.
WITH base AS (
  SELECT "id",
         NULLIF(TRIM(BOTH '-' FROM LOWER(REGEXP_REPLACE(
           COALESCE(NULLIF("company_name", ''), NULLIF("first_name", ''), 'vendor'),
           '[^a-zA-Z0-9]+', '-', 'g'))), '') AS slug
  FROM "users"
  WHERE "role" = 'admin' AND "vendor_slug" IS NULL
), ranked AS (
  SELECT "id", COALESCE(slug, 'vendor') AS slug,
         COUNT(*) OVER (PARTITION BY COALESCE(slug, 'vendor')) AS n
  FROM base
)
UPDATE "users" u
SET "vendor_slug" = CASE WHEN r.n > 1 OR EXISTS (
                      SELECT 1 FROM "users" x WHERE x."vendor_slug" = r.slug)
                    THEN r.slug || '-' || r."id" ELSE r.slug END
FROM ranked r
WHERE u."id" = r."id";

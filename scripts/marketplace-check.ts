/**
 * Checks the marketplace migration (20261130000000_marketplace_vendor_offers)
 * didn't change anything customers or vendors can see.
 *
 *   1. BEFORE migrating (old schema), save a snapshot:
 *        npx ts-node scripts/marketplace-check.ts snapshot before.json
 *   2. Run the migration (npx prisma migrate deploy).
 *   3. AFTER, compare:
 *        npx ts-node scripts/marketplace-check.ts verify before.json
 *
 * It compares, per product: price, "was" price, stock and per-colour stock
 * (now held on the vendor's offer); per vendor: number of order lines, units
 * and sales (now attributed through order_items.vendor_id); and that cart
 * lines all point at an offer. Read-only: it never writes to the database.
 * Uses plain SQL so the snapshot works on the old schema too.
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const [command, file] = process.argv.slice(2);

type ProductRow = { id: number; owner_id: number | null; price: string; original_price: string | null; stock: number };
type ColorRow = { id: number; product_id: number; stock: number };
type VendorSales = { vendor_id: number; lines: number; units: number; sales: string };

interface Snapshot {
  takenAt: string;
  products: ProductRow[];
  colors: ColorRow[];
  vendorSales: VendorSales[];
  cartLines: number;
}

async function snapshot(out: string) {
  const products = await prisma.$queryRawUnsafe<ProductRow[]>(
    `SELECT id, owner_id, price::text, original_price::text, stock_quantity AS stock FROM products ORDER BY id`,
  );
  const colors = await prisma.$queryRawUnsafe<ColorRow[]>(
    `SELECT id, product_id, stock_quantity AS stock FROM product_colors ORDER BY id`,
  );
  // Old attribution: the product's owner.
  const vendorSales = await prisma.$queryRawUnsafe<VendorSales[]>(
    `SELECT p.owner_id AS vendor_id, COUNT(*)::int AS lines, SUM(oi.quantity)::int AS units, SUM(oi.subtotal)::text AS sales
       FROM order_items oi JOIN products p ON p.id = oi.product_id
      WHERE p.owner_id IS NOT NULL
      GROUP BY p.owner_id ORDER BY p.owner_id`,
  );
  const [{ n }] = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM cart_items`);
  const snap: Snapshot = { takenAt: new Date().toISOString(), products, colors, vendorSales, cartLines: n };
  writeFileSync(out, JSON.stringify(snap, null, 2));
  const owned = products.filter((p) => p.owner_id != null).length;
  console.log(`Saved ${out}: ${products.length} products (${owned} vendor-owned), ${colors.length} colours, ${vendorSales.length} vendors with sales, ${n} cart lines.`);
  if (owned < products.length) {
    console.log(`Note: ${products.length - owned} products have no vendor. They get no offer and will be hidden from the store until a vendor adds one.`);
  }
}

async function verify(input: string) {
  const before = JSON.parse(readFileSync(input, "utf8")) as Snapshot;
  const problems: string[] = [];
  const money = (v: string | null) => (v == null ? null : Number(v).toFixed(2));

  // Offers created for every vendor-owned product, with the same numbers.
  const offers = await prisma.$queryRawUnsafe<
    { product_id: number; vendor_id: number; price: string; original_price: string | null; stock: number }[]
  >(`SELECT product_id, vendor_id, price::text, original_price::text, stock_quantity AS stock FROM vendor_offers`);
  const offerByProduct = new Map(offers.map((o) => [o.product_id, o]));

  for (const p of before.products) {
    if (p.owner_id == null) continue;
    const o = offerByProduct.get(p.id);
    if (!o) { problems.push(`product ${p.id}: no offer was created`); continue; }
    if (o.vendor_id !== p.owner_id) problems.push(`product ${p.id}: offer vendor ${o.vendor_id}, was owner ${p.owner_id}`);
    if (money(o.price) !== money(p.price)) problems.push(`product ${p.id}: offer price ${money(o.price)}, was ${money(p.price)}`);
    if (money(o.original_price) !== money(p.original_price)) problems.push(`product ${p.id}: offer "was" price ${money(o.original_price)}, was ${money(p.original_price)}`);
    if (o.stock !== p.stock) problems.push(`product ${p.id}: offer stock ${o.stock}, was ${p.stock}`);
  }

  // Product summary rows unchanged (price/stock), and products now unowned.
  const nowProducts = await prisma.$queryRawUnsafe<ProductRow[]>(
    `SELECT id, owner_id, price::text, original_price::text, stock_quantity AS stock FROM products`,
  );
  const nowById = new Map(nowProducts.map((p) => [p.id, p]));
  for (const p of before.products) {
    const n = nowById.get(p.id);
    if (!n) { problems.push(`product ${p.id}: missing after migration`); continue; }
    if (n.owner_id != null) problems.push(`product ${p.id}: still has owner ${n.owner_id}`);
    if (money(n.price) !== money(p.price) || n.stock !== p.stock) {
      problems.push(`product ${p.id}: summary changed (price ${money(p.price)}→${money(n.price)}, stock ${p.stock}→${n.stock})`);
    }
  }

  // Per-colour stock moved onto the offer.
  const offerColors = await prisma.$queryRawUnsafe<{ color_id: number; stock: number }[]>(
    `SELECT color_id, SUM(stock_quantity)::int AS stock FROM vendor_offer_colors GROUP BY color_id`,
  );
  const colorStock = new Map(offerColors.map((c) => [c.color_id, c.stock]));
  for (const c of before.colors) {
    const owner = before.products.find((p) => p.id === c.product_id)?.owner_id;
    if (owner == null) continue;
    const s = colorStock.get(c.id);
    if (s !== c.stock) problems.push(`colour ${c.id} (product ${c.product_id}): offer stock ${s ?? "missing"}, was ${c.stock}`);
  }

  // Vendor sales: same lines, units and amount, now through order_items.vendor_id.
  const nowSales = await prisma.$queryRawUnsafe<VendorSales[]>(
    `SELECT vendor_id, COUNT(*)::int AS lines, SUM(quantity)::int AS units, SUM(subtotal)::text AS sales
       FROM order_items WHERE vendor_id IS NOT NULL GROUP BY vendor_id`,
  );
  const salesBy = new Map(nowSales.map((s) => [s.vendor_id, s]));
  for (const s of before.vendorSales) {
    const n = salesBy.get(s.vendor_id);
    if (!n || n.lines !== s.lines || n.units !== s.units || money(n.sales) !== money(s.sales)) {
      problems.push(`vendor ${s.vendor_id}: sales were ${s.lines} lines / ${s.units} units / Rs ${money(s.sales)}, now ${n ? `${n.lines} / ${n.units} / Rs ${money(n.sales)}` : "none"}`);
    }
  }

  // Cart lines all point at an offer; brands unowned; commission 0; vendors have page names.
  const [{ orphans }] = await prisma.$queryRawUnsafe<{ orphans: number }[]>(
    `SELECT COUNT(*)::int AS orphans FROM cart_items WHERE offer_id IS NULL`,
  );
  if (orphans) problems.push(`${orphans} cart lines have no offer (their product had no vendor)`);
  const [{ owned }] = await prisma.$queryRawUnsafe<{ owned: number }[]>(`SELECT COUNT(*)::int AS owned FROM brands WHERE owner_id IS NOT NULL`);
  if (owned) problems.push(`${owned} brands still have an owner`);
  const [{ rate }] = await prisma.$queryRawUnsafe<{ rate: string }[]>(`SELECT COALESCE(MAX(commission_rate), 0)::text AS rate FROM platform_settings`);
  if (Number(rate) !== 0) problems.push(`commission rate is ${rate}, expected 0`);
  const [{ noslug }] = await prisma.$queryRawUnsafe<{ noslug: number }[]>(
    `SELECT COUNT(*)::int AS noslug FROM users WHERE role = 'admin' AND vendor_slug IS NULL`,
  );
  if (noslug) problems.push(`${noslug} vendors have no public page name`);

  console.log(`Snapshot from ${before.takenAt}: ${before.products.length} products, ${offers.length} offers now.`);
  if (problems.length) {
    console.log(`\n${problems.length} problem(s):\n  ${problems.slice(0, 100).join("\n  ")}`);
    process.exitCode = 1;
  } else {
    console.log("All checks passed: prices, stock, colour stock, vendor sales and carts match.");
  }
}

(command === "snapshot" && file ? snapshot(file) : command === "verify" && file ? verify(file) : Promise.reject(
  new Error("Usage: marketplace-check.ts snapshot <file> | verify <file>"),
))
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit();
  });

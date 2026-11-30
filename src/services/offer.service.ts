import { Prisma } from "@prisma/client";
import prisma from "../config/database.config";

/*
 * Vendor offers (marketplace). A product is a catalogue item; vendors sell it
 * through offers, each with its own price and stock. The product row keeps a
 * SUMMARY (price, originalPrice, stockQuantity, and each colour's
 * stockQuantity) so listings, filters, sorting and dashboards keep working —
 * syncProduct() is the only thing that should write those fields.
 */

type Db = Prisma.TransactionClient | typeof prisma;

/** An offer customers can see and buy from: active, from an active vendor. */
export const SELLABLE_OFFER = { isActive: true, vendor: { isActive: true } } satisfies Prisma.VendorOfferWhereInput;

/** Vendor fields that are safe to show customers next to an offer. */
export const PUBLIC_VENDOR_SELECT = {
  id: true,
  companyName: true,
  firstName: true,
  logoUrl: true,
  vendorSlug: true,
  isAuthorized: true,
  shopAddress: true,
  mapUrl: true,
  phone: true,
} satisfies Prisma.UserSelect;

/** An offer as customers see it (product page, cart). */
export const PUBLIC_OFFER_SELECT = {
  id: true,
  productId: true,
  vendorId: true,
  price: true,
  originalPrice: true,
  stockQuantity: true,
  lowStockThreshold: true,
  deliveryNote: true,
  warrantyNote: true,
  sponsoredUntil: true,
  isActive: true,
  colorStocks: { select: { colorId: true, stockQuantity: true } },
  vendor: { select: PUBLIC_VENDOR_SELECT },
} satisfies Prisma.VendorOfferSelect;

type RankableOffer = {
  price: Prisma.Decimal | number | string;
  stockQuantity: number;
  sponsoredUntil: Date | null;
  id: number;
};

export const isSponsored = (o: { sponsoredUntil: Date | null }, now = new Date()) =>
  !!o.sponsoredUntil && o.sponsoredUntil > now;

/**
 * Display order for a product's offers: sponsored in-stock offers first
 * (cheapest first), then the other in-stock offers (cheapest first), then
 * out-of-stock offers — out of stock is always last, sponsored or not.
 */
export function rankOffers<T extends RankableOffer>(offers: T[], now = new Date()): T[] {
  const tier = (o: T) => (o.stockQuantity <= 0 ? 2 : isSponsored(o, now) ? 0 : 1);
  return [...offers].sort(
    (a, b) => tier(a) - tier(b) || Number(a.price) - Number(b.price) || a.id - b.id,
  );
}

/** Stock of an offer for a colour (or the offer's total when no colour). */
export function offerStock(
  offer: { stockQuantity: number; colorStocks?: { colorId: number; stockQuantity: number }[] },
  colorId?: number | null,
): number {
  if (colorId == null) return offer.stockQuantity;
  return offer.colorStocks?.find((c) => c.colorId === colorId)?.stockQuantity ?? 0;
}

export const OfferService = {
  /**
   * Recompute a product's summary from its active offers:
   *   price / originalPrice  ← cheapest active in-stock offer (or cheapest
   *                            active offer when all are out of stock; left
   *                            unchanged when there are no active offers)
   *   stockQuantity          ← total stock of active offers
   *   colour stockQuantity   ← total per colour across active offers
   */
  async syncProduct(db: Db, productId: number): Promise<void> {
    const offers = await db.vendorOffer.findMany({
      where: { productId, ...SELLABLE_OFFER },
      select: {
        id: true,
        price: true,
        originalPrice: true,
        stockQuantity: true,
        colorStocks: { select: { colorId: true, stockQuantity: true } },
      },
    });

    const inStock = offers.filter((o) => o.stockQuantity > 0);
    const pool = inStock.length ? inStock : offers;
    const best = [...pool].sort((a, b) => Number(a.price) - Number(b.price) || a.id - b.id)[0];

    await db.product.update({
      where: { id: productId },
      data: {
        stockQuantity: offers.reduce((sum, o) => sum + Math.max(0, o.stockQuantity), 0),
        ...(best ? { price: best.price, originalPrice: best.originalPrice } : {}),
      },
    });

    const colors = await db.productColor.findMany({ where: { productId }, select: { id: true } });
    for (const color of colors) {
      const total = offers.reduce(
        (sum, o) => sum + Math.max(0, o.colorStocks.find((c) => c.colorId === color.id)?.stockQuantity ?? 0),
        0,
      );
      await db.productColor.update({ where: { id: color.id }, data: { stockQuantity: total } });
    }
  },

  /** For a product with colours, the offer's stock is the sum of its colour stock. */
  async syncOfferStock(db: Db, offerId: number): Promise<void> {
    const rows = await db.vendorOfferColor.findMany({ where: { offerId }, select: { stockQuantity: true } });
    if (!rows.length) return;
    await db.vendorOffer.update({
      where: { id: offerId },
      data: { stockQuantity: rows.reduce((s, r) => s + Math.max(0, r.stockQuantity), 0) },
    });
  },

  /**
   * Put cancelled order lines' stock back on the offers they were sold from
   * (and their colour), then refresh the product summaries. Lines whose offer
   * has since been deleted have nowhere to go and are skipped.
   */
  async restock(
    db: Db,
    lines: { productId: number; offerId: number | null; colorId: number | null; quantity: number }[],
  ): Promise<void> {
    const products = new Set<number>();
    for (const line of lines) {
      if (!line.offerId) continue;
      products.add(line.productId);
      if (line.colorId) {
        await db.vendorOfferColor.updateMany({
          where: { offerId: line.offerId, colorId: line.colorId },
          data: { stockQuantity: { increment: line.quantity } },
        });
        await this.syncOfferStock(db, line.offerId);
      } else {
        await db.vendorOffer.updateMany({
          where: { id: line.offerId },
          data: { stockQuantity: { increment: line.quantity } },
        });
      }
    }
    for (const productId of products) await this.syncProduct(db, productId);
  },

  /** A product's active offers, ranked for display. */
  async rankedOffers(db: Db, productId: number) {
    const offers = await db.vendorOffer.findMany({
      where: { productId, ...SELLABLE_OFFER },
      select: PUBLIC_OFFER_SELECT,
    });
    return rankOffers(offers);
  },

  /**
   * The offer a cart/checkout line buys from: the given one if it is active
   * and belongs to the product, otherwise the product's CHEAPEST offer in
   * stock for the colour (cheapest overall if none has stock) — the price
   * product cards show as "From Rs X". The product page's main button sends
   * its (possibly sponsored) top offer explicitly. Null when nothing sells it.
   */
  async resolveOffer(
    db: Db,
    productId: number,
    offerId?: number | null,
    colorId?: number | null,
  ) {
    if (offerId) {
      const offer = await db.vendorOffer.findFirst({
        where: { id: offerId, productId, isActive: true, vendor: { isActive: true } },
        select: PUBLIC_OFFER_SELECT,
      });
      return offer;
    }
    const offers = await db.vendorOffer.findMany({
      where: { productId, ...SELLABLE_OFFER },
      select: PUBLIC_OFFER_SELECT,
    });
    const byPrice = offers.sort((a, b) => Number(a.price) - Number(b.price) || a.id - b.id);
    return byPrice.find((o) => offerStock(o, colorId) > 0) ?? byPrice[0] ?? null;
  },
};

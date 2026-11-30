import { Request, Response, NextFunction } from "express";
import { Prisma } from "@prisma/client";
import prisma from "../config/database.config";
import { ResponseUtil } from "../utils/response.util";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../utils/customError.util";
import { parseId } from "../utils/parseId.util";
import { parsePagination } from "../utils/pagination.util";
import { JwtPayload } from "../types/auth.types";
import { ROLES } from "../constants/roles.constants";
import { CacheService } from "../services/cache.service";
import { OfferService, PUBLIC_VENDOR_SELECT } from "../services/offer.service";

/*
 * Vendor offers: a vendor's price, stock and terms for a catalogue product.
 *   Vendors   — list, add, edit and remove their own offers.
 *   Superadmin — list every offer and edit or hide any of them.
 *   Public    — a product's active offers, ranked (product page "See all").
 */

type ColorStock = { colorId: number; stockQuantity: number };

interface OfferBody {
  productId?: number;
  price?: number;
  originalPrice?: number | null;
  stockQuantity?: number;
  lowStockThreshold?: number;
  colorStocks?: ColorStock[];
  sku?: string | null;
  deliveryNote?: string | null;
  warrantyNote?: string | null;
  isActive?: boolean;
}

const user = (req: Request) => (req as any).jwtPayload as JwtPayload;
const isSuper = (req: Request) => user(req).role === ROLES.SUPERADMIN;

/** Fields shown in a vendor's or the superadmin's offer list. */
const MANAGE_SELECT = {
  id: true,
  productId: true,
  vendorId: true,
  price: true,
  originalPrice: true,
  stockQuantity: true,
  lowStockThreshold: true,
  sku: true,
  deliveryNote: true,
  warrantyNote: true,
  isActive: true,
  sponsoredUntil: true,
  createdAt: true,
  updatedAt: true,
  colorStocks: { select: { colorId: true, stockQuantity: true } },
  vendor: { select: { id: true, companyName: true, email: true, vendorSlug: true, isAuthorized: true } },
  product: {
    select: {
      id: true,
      name: true,
      slug: true,
      isActive: true,
      price: true,
      brand: { select: { id: true, name: true } },
      category: { select: { id: true, name: true } },
      images: { where: { isPrimary: true }, take: 1, select: { imageUrl: true } },
      colors: { orderBy: { displayOrder: "asc" }, select: { id: true, name: true, hexCode: true } },
      _count: { select: { offers: { where: { isActive: true } } } },
    },
  },
} satisfies Prisma.VendorOfferSelect;

/** Check colour stock against the product's colours. */
function checkColorStocks(productColorIds: number[], colorStocks: ColorStock[] | undefined) {
  if (!colorStocks?.length) return;
  if (!productColorIds.length) {
    throw new BadRequestError("This product has no colours, so set one stock number instead.");
  }
  const allowed = new Set(productColorIds);
  const seen = new Set<number>();
  for (const c of colorStocks) {
    if (!allowed.has(c.colorId)) throw new BadRequestError("A colour in the stock list doesn't belong to this product.");
    if (seen.has(c.colorId)) throw new BadRequestError("Each colour can only be listed once.");
    seen.add(c.colorId);
  }
}

async function writeColorStocks(tx: Prisma.TransactionClient, offerId: number, colorStocks: ColorStock[]) {
  for (const c of colorStocks) {
    await tx.vendorOfferColor.upsert({
      where: { offerId_colorId: { offerId, colorId: c.colorId } },
      create: { offerId, colorId: c.colorId, stockQuantity: c.stockQuantity },
      update: { stockQuantity: c.stockQuantity },
    });
  }
}

const nullIfBlank = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);

export class OfferController {
  /** Public: a product's active offers, ranked (sponsored, cheapest in stock, out of stock last). */
  static async getForProduct(req: Request, res: Response, next: NextFunction) {
    try {
      const productId = parseId(req.params.productId, "product id");
      const offers = await OfferService.rankedOffers(prisma, productId);
      return ResponseUtil.success(res, offers);
    } catch (error) {
      next(error);
    }
  }

  /** Vendor: their own offers. Superadmin: every offer (optionally one vendor's). */
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      const { pageNum: page, limitNum: limit, skip } = parsePagination(req.query.page, req.query.limit, 20);
      const q = String(req.query.q ?? "").trim();
      const status = String(req.query.status ?? "");
      const where: Prisma.VendorOfferWhereInput = {};

      if (isSuper(req)) {
        if (req.query.vendorId) where.vendorId = parseId(req.query.vendorId, "vendor id");
      } else {
        where.vendorId = user(req).userId;
      }
      if (req.query.productId) where.productId = parseId(req.query.productId, "product id");
      if (q) where.product = { name: { contains: q, mode: "insensitive" } };
      if (status === "active") where.isActive = true;
      if (status === "hidden") where.isActive = false;
      if (status === "out_of_stock") where.stockQuantity = { lte: 0 };
      if (status === "low_stock") where.AND = [{ stockQuantity: { gt: 0 } }, { stockQuantity: { lte: 5 } }];
      // Boosted: sponsored right now.
      if (status === "sponsored") where.sponsoredUntil = { gt: new Date() };

      const [offers, total] = await Promise.all([
        prisma.vendorOffer.findMany({ where, select: MANAGE_SELECT, orderBy: { updatedAt: "desc" }, skip, take: limit }),
        prisma.vendorOffer.count({ where }),
      ]);
      return ResponseUtil.success(res, {
        offers,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      });
    } catch (error) {
      next(error);
    }
  }

  /** Vendor: add their offer for a product (one per product). */
  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      if (user(req).role !== ROLES.ADMIN) {
        throw new ForbiddenError("Only vendors can add offers.");
      }
      const vendorId = user(req).userId;
      const body = req.body as OfferBody;
      const productId = body.productId as number;

      const product = await prisma.product.findUnique({
        where: { id: productId },
        select: { id: true, colors: { select: { id: true } } },
      });
      if (!product) throw new NotFoundError("Product not found");
      const colorIds = product.colors.map((c) => c.id);
      checkColorStocks(colorIds, body.colorStocks);

      const existing = await prisma.vendorOffer.findUnique({
        where: { productId_vendorId: { productId, vendorId } },
        select: { id: true },
      });
      if (existing) throw new ConflictError("You already have an offer for this product. Edit it instead.");

      const offer = await prisma.$transaction(async (tx) => {
        const created = await tx.vendorOffer.create({
          data: {
            productId,
            vendorId,
            price: body.price as number,
            originalPrice: body.originalPrice ?? null,
            stockQuantity: colorIds.length ? 0 : body.stockQuantity ?? 0,
            lowStockThreshold: body.lowStockThreshold ?? 5,
            sku: nullIfBlank(body.sku),
            deliveryNote: nullIfBlank(body.deliveryNote),
            warrantyNote: nullIfBlank(body.warrantyNote),
            isActive: body.isActive ?? true,
          },
          select: { id: true },
        });
        if (colorIds.length) {
          // Every colour gets a row (0 unless given), so the vendor's form lists them all.
          const given = new Map((body.colorStocks ?? []).map((c) => [c.colorId, c.stockQuantity]));
          await writeColorStocks(tx, created.id, colorIds.map((colorId) => ({ colorId, stockQuantity: given.get(colorId) ?? 0 })));
          await OfferService.syncOfferStock(tx, created.id);
        }
        await OfferService.syncProduct(tx, productId);
        return tx.vendorOffer.findUniqueOrThrow({ where: { id: created.id }, select: MANAGE_SELECT });
      });

      await CacheService.invalidatePattern("products:*");
      return ResponseUtil.success(res, offer, "Offer added", 201);
    } catch (error) {
      next(error);
    }
  }

  /** Vendor (own offer) or superadmin: change price, stock, terms or visibility. */
  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const id = parseId(req.params.id, "offer id");
      const body = req.body as OfferBody;
      const current = await prisma.vendorOffer.findUnique({
        where: { id },
        select: { id: true, vendorId: true, productId: true, price: true, product: { select: { colors: { select: { id: true } } } } },
      });
      if (!current) throw new NotFoundError("Offer not found");
      if (!isSuper(req) && current.vendorId !== user(req).userId) {
        throw new ForbiddenError("You can only edit your own offers.");
      }
      const colorIds = current.product.colors.map((c) => c.id);
      checkColorStocks(colorIds, body.colorStocks);

      // The "was" price must stay above the price, also when only one of them changes.
      const price = body.price ?? Number(current.price);
      if (body.originalPrice != null && body.originalPrice <= price) {
        throw new BadRequestError('The "was" price must be higher than the price');
      }

      const offer = await prisma.$transaction(async (tx) => {
        await tx.vendorOffer.update({
          where: { id },
          data: {
            ...(body.price !== undefined && { price: body.price }),
            ...(body.originalPrice !== undefined && { originalPrice: body.originalPrice }),
            ...(body.stockQuantity !== undefined && !colorIds.length && { stockQuantity: body.stockQuantity }),
            ...(body.lowStockThreshold !== undefined && { lowStockThreshold: body.lowStockThreshold }),
            ...(body.sku !== undefined && { sku: nullIfBlank(body.sku) }),
            ...(body.deliveryNote !== undefined && { deliveryNote: nullIfBlank(body.deliveryNote) }),
            ...(body.warrantyNote !== undefined && { warrantyNote: nullIfBlank(body.warrantyNote) }),
            ...(body.isActive !== undefined && { isActive: body.isActive }),
          },
        });
        // A lowered price can leave the old "was" price below it; drop it then.
        if (body.price !== undefined && body.originalPrice === undefined) {
          await tx.vendorOffer.updateMany({
            where: { id, originalPrice: { lte: body.price } },
            data: { originalPrice: null },
          });
        }
        if (body.colorStocks?.length) {
          await writeColorStocks(tx, id, body.colorStocks);
          await OfferService.syncOfferStock(tx, id);
        }
        await OfferService.syncProduct(tx, current.productId);
        return tx.vendorOffer.findUniqueOrThrow({ where: { id }, select: MANAGE_SELECT });
      });

      await CacheService.invalidatePattern("products:*");
      return ResponseUtil.success(res, offer, "Offer updated");
    } catch (error) {
      next(error);
    }
  }

  /** Vendor (own offer) or superadmin: remove an offer. Past orders keep their record. */
  static async remove(req: Request, res: Response, next: NextFunction) {
    try {
      const id = parseId(req.params.id, "offer id");
      const current = await prisma.vendorOffer.findUnique({ where: { id }, select: { vendorId: true, productId: true } });
      if (!current) throw new NotFoundError("Offer not found");
      if (!isSuper(req) && current.vendorId !== user(req).userId) {
        throw new ForbiddenError("You can only remove your own offers.");
      }
      await prisma.$transaction(async (tx) => {
        await tx.vendorOffer.delete({ where: { id } });
        await OfferService.syncProduct(tx, current.productId);
      });
      await CacheService.invalidatePattern("products:*");
      return ResponseUtil.success(res, null, "Offer removed");
    } catch (error) {
      next(error);
    }
  }

  /** Public vendor info is exposed through offers; keep the select in one place. */
  static readonly publicVendorSelect = PUBLIC_VENDOR_SELECT;
}

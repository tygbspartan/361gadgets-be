import { Request, Response, NextFunction } from "express";
import { Prisma } from "@prisma/client";
import prisma from "../config/database.config";
import { ResponseUtil } from "../utils/response.util";
import { NotFoundError } from "../utils/customError.util";
import { parsePagination } from "../utils/pagination.util";
import { ROLES } from "../constants/roles.constants";
import { isSponsored } from "../services/offer.service";

/*
 * Public vendor pages: the directory (/vendors) and each vendor's page
 * (/vendors/<slug>) with their shop details, map and everything they sell.
 * Only active vendors with at least one live offer are listed.
 */

/** A live offer: shown in the store (offer active, product active). */
const LIVE_OFFER = { isActive: true, product: { isActive: true } } satisfies Prisma.VendorOfferWhereInput;

const PUBLIC_VENDOR = {
  id: true,
  companyName: true,
  firstName: true,
  logoUrl: true,
  vendorSlug: true,
  isAuthorized: true,
  shopAddress: true,
  mapUrl: true,
  phone: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

const vendorWhere = (extra: Prisma.UserWhereInput = {}): Prisma.UserWhereInput => ({
  role: ROLES.ADMIN,
  isActive: true,
  vendorSlug: { not: null },
  vendorOffers: { some: LIVE_OFFER },
  ...extra,
});

export class VendorController {
  /** Directory: ?q= (name or address), ?authorized=true, ?page=, ?limit=. */
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      const { pageNum, limitNum, skip } = parsePagination(req.query.page, req.query.limit, 24);
      const q = String(req.query.q ?? "").trim();
      const where = vendorWhere({
        ...(req.query.authorized === "true" ? { isAuthorized: true } : {}),
        ...(q
          ? {
              OR: [
                { companyName: { contains: q, mode: "insensitive" } },
                { shopAddress: { contains: q, mode: "insensitive" } },
              ],
            }
          : {}),
      });

      const [vendors, total] = await Promise.all([
        prisma.user.findMany({
          where,
          select: { ...PUBLIC_VENDOR, _count: { select: { vendorOffers: { where: LIVE_OFFER } } } },
          // Authorised vendors first, then by name.
          orderBy: [{ isAuthorized: "desc" }, { companyName: "asc" }],
          skip,
          take: limitNum,
        }),
        prisma.user.count({ where }),
      ]);

      return ResponseUtil.success(res, {
        vendors: vendors.map(({ _count, ...v }) => ({ ...v, offerCount: _count.vendorOffers })),
        pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) },
      });
    } catch (error) {
      next(error);
    }
  }

  /** One vendor's page: profile plus their live offers (?q=, ?page=, ?limit=). */
  static async getBySlug(req: Request, res: Response, next: NextFunction) {
    try {
      // Any active vendor has a page (even before they list products); the
      // directory only lists vendors with live offers. Page names match
      // case-insensitively; the storefront redirects to the exact one.
      const vendor = await prisma.user.findFirst({
        where: {
          role: ROLES.ADMIN,
          isActive: true,
          vendorSlug: { equals: String(req.params.slug), mode: "insensitive" },
        },
        select: PUBLIC_VENDOR,
      });
      if (!vendor) throw new NotFoundError("Vendor not found");

      const { pageNum, limitNum, skip } = parsePagination(req.query.page, req.query.limit, 24);
      const q = String(req.query.q ?? "").trim();
      const where: Prisma.VendorOfferWhereInput = {
        vendorId: vendor.id,
        ...LIVE_OFFER,
        ...(q ? { product: { isActive: true, name: { contains: q, mode: "insensitive" } } } : {}),
      };

      const [offers, total] = await Promise.all([
        prisma.vendorOffer.findMany({
          where,
          select: {
            id: true,
            price: true,
            originalPrice: true,
            stockQuantity: true,
            sponsoredUntil: true,
            deliveryNote: true,
            warrantyNote: true,
            // This seller's stock per colour, for the card's colour dots.
            colorStocks: { select: { colorId: true, stockQuantity: true } },
            product: {
              select: {
                id: true,
                name: true,
                slug: true,
                brand: { select: { name: true, slug: true } },
                category: { select: { name: true, slug: true } },
                images: { orderBy: [{ isPrimary: "desc" }, { displayOrder: "asc" }], take: 1, select: { imageUrl: true, altText: true } },
                colors: { orderBy: { displayOrder: "asc" }, select: { id: true, name: true, hexCode: true, imageUrl: true } },
              },
            },
          },
          // In-stock first, then by product name.
          orderBy: [{ stockQuantity: "desc" }, { product: { name: "asc" } }],
          skip,
          take: limitNum,
        }),
        prisma.vendorOffer.count({ where }),
      ]);

      return ResponseUtil.success(res, {
        vendor,
        offers: offers.map((o) => ({ ...o, sponsored: isSponsored(o) })),
        pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) },
      });
    } catch (error) {
      next(error);
    }
  }

  /** Page names of every listed vendor (for the sitemap). */
  static async slugs(_req: Request, res: Response, next: NextFunction) {
    try {
      const vendors = await prisma.user.findMany({
        where: vendorWhere(),
        select: { vendorSlug: true, updatedAt: true },
      });
      return ResponseUtil.success(res, vendors);
    } catch (error) {
      next(error);
    }
  }
}

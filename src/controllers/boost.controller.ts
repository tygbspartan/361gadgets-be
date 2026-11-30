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

/*
 * Boosts (sponsored offers). A vendor asks to boost one of their offers for 7,
 * 15 or 30 days; payment is arranged with the store outside the site. The
 * superadmin approves (the offer shows as "Sponsored", first among in-stock
 * offers, until the end date), rejects, or stops a running boost early.
 * Expiry needs no job: an offer is sponsored only while sponsoredUntil is in
 * the future.
 */

export const BOOST_DAYS = [7, 15, 30] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

const user = (req: Request) => (req as any).jwtPayload as JwtPayload;
const isSuper = (req: Request) => user(req).role === ROLES.SUPERADMIN;

const BOOST_SELECT = {
  id: true,
  offerId: true,
  vendorId: true,
  days: true,
  status: true,
  note: true,
  startsAt: true,
  endsAt: true,
  reviewedAt: true,
  createdAt: true,
  vendor: { select: { id: true, companyName: true, email: true } },
  offer: {
    select: {
      id: true,
      price: true,
      stockQuantity: true,
      isActive: true,
      sponsoredUntil: true,
      product: { select: { id: true, name: true, slug: true } },
    },
  },
} satisfies Prisma.BoostRequestSelect;

async function loadPending(id: number) {
  const boost = await prisma.boostRequest.findUnique({
    where: { id },
    select: { id: true, status: true, days: true, vendorId: true, offerId: true, offer: { select: { sponsoredUntil: true } } },
  });
  if (!boost) throw new NotFoundError("Boost request not found");
  if (boost.status !== "pending") throw new BadRequestError(`This request is already ${boost.status}.`);
  return boost;
}

export class BoostController {
  /** Vendor: request a boost for one of their offers. */
  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      if (user(req).role !== ROLES.ADMIN) throw new ForbiddenError("Only vendors can request a boost.");
      const { offerId, days, note } = req.body as { offerId: number; days: number; note?: string };

      const offer = await prisma.vendorOffer.findUnique({
        where: { id: offerId },
        select: { vendorId: true, isActive: true, product: { select: { isActive: true } } },
      });
      if (!offer || offer.vendorId !== user(req).userId) throw new NotFoundError("Offer not found");
      if (!offer.isActive || !offer.product.isActive) {
        throw new BadRequestError("Only offers showing in the store can be boosted.");
      }
      const pending = await prisma.boostRequest.findFirst({ where: { offerId, status: "pending" }, select: { id: true } });
      if (pending) throw new ConflictError("This offer already has a boost request waiting for approval.");

      const boost = await prisma.boostRequest.create({
        data: { offerId, vendorId: user(req).userId, days, note: note?.trim() || null },
        select: BOOST_SELECT,
      });
      return ResponseUtil.success(res, boost, "Boost requested. The store will review it.", 201);
    } catch (error) {
      next(error);
    }
  }

  /** Vendor: their requests. Superadmin: all (?status=, ?vendorId=). */
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      const { pageNum, limitNum, skip } = parsePagination(req.query.page, req.query.limit, 20);
      const where: Prisma.BoostRequestWhereInput = {};
      if (isSuper(req)) {
        if (req.query.vendorId) where.vendorId = parseId(req.query.vendorId, "vendor id");
      } else {
        where.vendorId = user(req).userId;
      }
      const status = String(req.query.status ?? "");
      if (["pending", "approved", "rejected", "cancelled"].includes(status)) where.status = status;

      const [boosts, total] = await Promise.all([
        prisma.boostRequest.findMany({
          where,
          select: BOOST_SELECT,
          // Waiting requests first, newest first.
          orderBy: [{ status: "desc" }, { createdAt: "desc" }],
          skip,
          take: limitNum,
        }),
        prisma.boostRequest.count({ where }),
      ]);
      return ResponseUtil.success(res, {
        boosts,
        pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) },
      });
    } catch (error) {
      next(error);
    }
  }

  /** Superadmin: approve. Starts now, or when a running boost on the offer ends. */
  static async approve(req: Request, res: Response, next: NextFunction) {
    try {
      const boost = await loadPending(parseId(req.params.id, "boost id"));
      const now = new Date();
      const running = boost.offer.sponsoredUntil && boost.offer.sponsoredUntil > now ? boost.offer.sponsoredUntil : null;
      const startsAt = running ?? now;
      const endsAt = new Date(startsAt.getTime() + boost.days * DAY_MS);

      const updated = await prisma.$transaction(async (tx) => {
        await tx.vendorOffer.update({ where: { id: boost.offerId }, data: { sponsoredUntil: endsAt } });
        return tx.boostRequest.update({
          where: { id: boost.id },
          data: { status: "approved", startsAt, endsAt, reviewedById: user(req).userId, reviewedAt: now },
          select: BOOST_SELECT,
        });
      });
      await CacheService.invalidatePattern("products:*");
      return ResponseUtil.success(res, updated, "Boost approved");
    } catch (error) {
      next(error);
    }
  }

  /** Superadmin: reject, with an optional reason the vendor sees. */
  static async reject(req: Request, res: Response, next: NextFunction) {
    try {
      const boost = await loadPending(parseId(req.params.id, "boost id"));
      const reason = String((req.body as { note?: string })?.note ?? "").trim().slice(0, 300);
      const updated = await prisma.boostRequest.update({
        where: { id: boost.id },
        data: { status: "rejected", note: reason || null, reviewedById: user(req).userId, reviewedAt: new Date() },
        select: BOOST_SELECT,
      });
      return ResponseUtil.success(res, updated, "Boost rejected");
    } catch (error) {
      next(error);
    }
  }

  /** Vendor: withdraw a request that hasn't been reviewed yet. */
  static async cancel(req: Request, res: Response, next: NextFunction) {
    try {
      const boost = await loadPending(parseId(req.params.id, "boost id"));
      if (!isSuper(req) && boost.vendorId !== user(req).userId) throw new NotFoundError("Boost request not found");
      const updated = await prisma.boostRequest.update({
        where: { id: boost.id },
        data: { status: "cancelled" },
        select: BOOST_SELECT,
      });
      return ResponseUtil.success(res, updated, "Boost request withdrawn");
    } catch (error) {
      next(error);
    }
  }

  /** Superadmin: end an offer's running boost now. */
  static async stop(req: Request, res: Response, next: NextFunction) {
    try {
      const offerId = parseId(req.params.offerId, "offer id");
      const offer = await prisma.vendorOffer.findUnique({ where: { id: offerId }, select: { id: true } });
      if (!offer) throw new NotFoundError("Offer not found");
      await prisma.vendorOffer.update({ where: { id: offerId }, data: { sponsoredUntil: null } });
      await CacheService.invalidatePattern("products:*");
      return ResponseUtil.success(res, null, "Boost stopped");
    } catch (error) {
      next(error);
    }
  }
}

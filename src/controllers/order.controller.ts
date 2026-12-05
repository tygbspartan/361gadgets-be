import crypto from "crypto";
import { EmailService } from "./../services/email.service";
import { SettingsService } from "../services/settings.service";
import { writeAudit } from "../utils/audit.util";
import { withTxRetry } from "../utils/retryTransaction.util";
import { logger } from "../utils/logger.util";
import { Request, Response, NextFunction } from "express";
import prisma from "../config/database.config";
import { ResponseUtil } from "../utils/response.util";
import { parseId } from "../utils/parseId.util";
import {
  BadRequestError,
  NotFoundError,
  ConflictError,
  DiscountError,
} from "../utils/customError.util";
import { evaluateDiscount } from "../services/discount.service";
import {
  CheckoutRequest,
  UpdateOrderStatusRequest,
  UpdatePaymentStatusRequest,
} from "../types/order.types";
import { isInsideValley } from "../constants/nepal.constants";
import { JwtPayload } from "../types/auth.types";
import { ROLES } from "../constants/roles.constants";
import {
  ORDER_STATUS,
  PAYMENT_METHODS,
  requiresTransactionNumber,
} from "../constants/payment.constants";
import {
  generateCustomerOrderEmail,
  generateAdminOrderNotification,
  type OrderEmailData,
} from "../templates/orderEmails";
import { config } from "../config/env.config";
import { parsePagination } from "../utils/pagination.util";
import { Prisma } from "@prisma/client";
import { CacheService } from "../services/cache.service";
import { OfferService, SELLABLE_OFFER, offerStock } from "../services/offer.service";

// What checkout needs of an offer: price, stock (per colour) and its vendor.
const CHECKOUT_OFFER_SELECT = {
  id: true,
  vendorId: true,
  price: true,
  stockQuantity: true,
  isActive: true,
  colorStocks: { select: { colorId: true, stockQuantity: true } },
  // A deactivated vendor's offers can't be bought, even if already in a cart.
  vendor: { select: { isActive: true } },
} satisfies Prisma.VendorOfferSelect;

/*
 * What a vendor sees of an order. The platform delivers, so vendors need to
 * know what to prepare, not who it goes to: no customer name, phone, email,
 * address, account, notes or payment reference, and no order-wide totals
 * (those include other vendors' items and the platform's shipping).
 * Built as a whitelist so new Order columns stay hidden by default.
 */
function toVendorOrderView<
  O extends {
    id: number;
    orderNumber: string;
    status: string;
    paymentStatus: string;
    paymentMethod: string;
    shippingCity: string;
    shippingProvince: string | null;
    createdAt: Date;
    updatedAt: Date;
  },
  I extends { subtotal: unknown; vendorDiscount: unknown },
>(order: O, vendorItems: I[]) {
  const sum = (pick: (item: I) => unknown) =>
    vendorItems.reduce((total, item) => total + Number(pick(item)), 0);
  const subtotal = sum((item) => item.subtotal);
  // Only the vendor's own discount codes; platform codes don't touch this.
  const discount = sum((item) => item.vendorDiscount);
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    // Delivery area only, for regional demand.
    shippingCity: order.shippingCity,
    shippingProvince: order.shippingProvince,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    items: vendorItems,
    vendorSubtotal: subtotal.toFixed(2),
    vendorDiscount: discount.toFixed(2),
    vendorNet: (subtotal - discount).toFixed(2),
  };
}

export class OrderController {
  // Checkout - Create order from cart
  static async checkout(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        shippingInfo,
        paymentMethod,
        transactionNumber,
        customerNote,
        discountCode,
        cartItemIds,
        items: guestItems,
      }: CheckoutRequest = req.body;

      const jwtPayload = (req as any).jwtPayload as JwtPayload | undefined;

      // Idempotent checkout: a retry/double-submit with the same Idempotency-Key
      // returns the original order instead of creating a duplicate.
      const idempotencyKey =
        (req.headers["idempotency-key"] as string | undefined)?.trim() || null;
      if (idempotencyKey) {
        const prior = await prisma.idempotencyKey.findUnique({
          where: { key: idempotencyKey },
        });
        if (prior?.orderId) {
          const existingOrder = await prisma.order.findUnique({
            where: { id: prior.orderId },
            include: { items: true, appliedDiscount: true },
          });
          return ResponseUtil.success(
            res,
            existingOrder,
            "Order placed successfully",
            201,
          );
        }
      }

      // Validation - Shipping Info
      if (
        !shippingInfo ||
        !shippingInfo.fullName ||
        !shippingInfo.phone ||
        !shippingInfo.email ||
        !shippingInfo.addressLine1 ||
        !shippingInfo.city ||
        !shippingInfo.postalCode
      ) {
        throw new BadRequestError(
          "Full name, phone, email, address, city, and postal code are required",
        );
      }

      // Validation - Payment Method
      if (!paymentMethod) {
        throw new BadRequestError("Payment method is required");
      }

      const validPaymentMethods = Object.values(PAYMENT_METHODS);
      if (!validPaymentMethods.includes(paymentMethod as any)) {
        throw new BadRequestError(
          `Invalid payment method. Must be one of: ${validPaymentMethods.join(
            ", ",
          )}`,
        );
      }

      // Validation - Transaction Number (required for online payments)
      if (requiresTransactionNumber(paymentMethod)) {
        if (!transactionNumber || transactionNumber.trim() === "") {
          throw new BadRequestError(
            "Transaction number is required for online payments (eSewa, Khalti, Bank Transfer)",
          );
        }

        // One payment can only pay for one order. Cancelled orders free their
        // number up again (e.g. the customer re-orders after a cancellation).
        const reused = await prisma.order.findFirst({
          where: {
            transactionNumber: { equals: transactionNumber.trim(), mode: "insensitive" },
            status: { not: ORDER_STATUS.CANCELLED },
          },
          select: { id: true },
        });
        if (reused) {
          throw new ConflictError(
            "This transaction number has already been used for another order. If you think this is a mistake, please contact us.",
          );
        }
      }

      // Build a unified list of line items for both logged-in and guest flows.
      // For logged-in users, cartItemIds carries the originating CartItem ids so
      // they can be deleted after checkout; for guests it stays empty.
      type LineOffer = {
        id: number;
        vendorId: number;
        price: Prisma.Decimal;
        stockQuantity: number;
        isActive: boolean;
        colorStocks: { colorId: number; stockQuantity: number }[];
        vendor: { isActive: boolean };
      };
      type LineItem = {
        product: any;
        quantity: number;
        color: { id: number; name: string } | null;
        cartItemId: number | null;
        offer: LineOffer | null;
      };
      let lineItems: LineItem[] = [];
      const checkedOutCartItemIds: number[] = [];

      if (jwtPayload) {
        // ===== Logged-in: source items from the DB cart =====
        const cartWhere: any = { userId: jwtPayload.userId };
        if (cartItemIds && cartItemIds.length > 0) {
          cartWhere.id = { in: cartItemIds };
        }

        // Get selected (or all) cart items
        const cartItems = await prisma.cartItem.findMany({
          where: cartWhere,
          include: {
            color: true,
            offer: { select: CHECKOUT_OFFER_SELECT },
            product: {
              include: {
                images: {
                  where: { isPrimary: true },
                  take: 1,
                },
              },
            },
          },
        });

        if (cartItems.length === 0) {
          throw new BadRequestError(
            cartItemIds && cartItemIds.length > 0
              ? "None of the selected cart items were found."
              : "Cart is empty. Add items before checkout.",
          );
        }

        // Guard: ensure every requested ID actually belongs to this user
        if (cartItemIds && cartItemIds.length > 0) {
          const foundIds = new Set(cartItems.map((c) => c.id));
          const missing = cartItemIds.filter((id) => !foundIds.has(id));
          if (missing.length > 0) {
            throw new BadRequestError(
              `Cart item(s) not found: ${missing.join(", ")}`,
            );
          }
        }

        lineItems = cartItems.map((item) => ({
          product: item.product,
          quantity: item.quantity,
          color: item.color ? { id: item.color.id, name: item.color.name } : null,
          cartItemId: item.id,
          offer: item.offer,
        }));
        checkedOutCartItemIds.push(...cartItems.map((c) => c.id));
      } else {
        // ===== Guest: source items from the request body =====
        if (!guestItems || guestItems.length === 0) {
          throw new BadRequestError("No items to checkout");
        }

        const productIds = guestItems.map((i) => i.productId);
        const products = await prisma.product.findMany({
          where: { id: { in: productIds } },
          include: {
            colors: true,
            images: {
              where: { isPrimary: true },
              take: 1,
            },
          },
        });
        const productMap = new Map(products.map((p) => [p.id, p]));

        for (const gi of guestItems) {
          const product = productMap.get(gi.productId);
          if (!product) {
            throw new BadRequestError(`Product not found: ${gi.productId}`);
          }
          if (!gi.quantity || gi.quantity < 1) {
            throw new BadRequestError(
              `Invalid quantity for product "${product.name}"`,
            );
          }

          // Resolve color variant (required when the product has colors).
          let color: LineItem["color"] = null;
          if (product.colors.length > 0) {
            if (!gi.colorId) {
              throw new BadRequestError(
                `Please select a color for "${product.name}". Available: ${product.colors
                  .map((c) => c.name)
                  .join(", ")}`,
              );
            }
            const c = product.colors.find((col) => col.id === gi.colorId);
            if (!c) {
              throw new BadRequestError(
                `Invalid color for product "${product.name}"`,
              );
            }
            color = { id: c.id, name: c.name };
          }

          // The offer the guest picked, or the product's top offer.
          const resolved = await OfferService.resolveOffer(prisma, product.id, gi.offerId, color?.id ?? null);
          const offer = resolved
            ? await prisma.vendorOffer.findUnique({ where: { id: resolved.id }, select: CHECKOUT_OFFER_SELECT })
            : null;

          lineItems.push({
            product,
            quantity: gi.quantity,
            color,
            cartItemId: null,
            offer,
          });
        }
      }

      // Validate the offer and its stock (per colour when a colour was selected)
      for (const item of lineItems) {
        if (!item.product.isActive) {
          throw new BadRequestError(
            `Product "${item.product.name}" is no longer available`,
          );
        }
        if (!item.offer || !item.offer.isActive || !item.offer.vendor.isActive) {
          throw new BadRequestError(
            `"${item.product.name}" is no longer available from this seller. Remove it or choose another offer.`,
          );
        }

        const availableStock = offerStock(item.offer, item.color?.id ?? null);
        if (availableStock < item.quantity) {
          const label = item.color
            ? `"${item.product.name}" (${item.color.name})`
            : `"${item.product.name}"`;
          throw new BadRequestError(
            `Insufficient stock for ${label}. Only ${availableStock} available.`,
          );
        }
      }

      // Calculate totals
      let subtotal = 0;
      // Every line has a validated offer from here on.
      const linePrice = (item: LineItem) => Number(item.offer!.price);
      lineItems.forEach((item) => {
        subtotal += linePrice(item) * item.quantity;
      });

      // Calculate shipping cost from editable platform settings (no hardcoding).
      const settings = await SettingsService.get();
      let shippingCost = 0;

      if (subtotal >= Number(settings.freeShippingThreshold)) {
        shippingCost = 0;
      } else {
        // city is a district name, already checked against the list (schema).
        shippingCost = isInsideValley(shippingInfo.city)
          ? Number(settings.shippingInsideValley)
          : Number(settings.shippingOutsideValley);
      }

      // Apply the discount code, if any. A code that no longer applies (expired,
      // limit reached, already used...) rejects the order rather than being
      // dropped, so the customer is never charged more than the total they saw.
      let discount = 0;
      let discountId: number | null = null;
      let discountCodeUsed: string | null = null;
      let discountUsageLimit: number | null = null;
      let discountOncePerUser = false;
      // Per line (same order as lineItems): the vendor-paid part of the
      // discount, stored on each order item for vendor earnings.
      let vendorDiscounts: number[] = lineItems.map(() => 0);

      if (discountCode) {
        const result = await evaluateDiscount(
          discountCode,
          lineItems.map((item) => ({
            productId: item.product.id,
            // A vendor's own code applies to the lines that vendor sells.
            ownerId: item.offer!.vendorId,
            subtotal: linePrice(item) * item.quantity,
          })),
          jwtPayload?.userId ?? null,
        );
        if (!result.ok) {
          throw new DiscountError(result.message);
        }

        discount = result.amount;
        discountId = result.discount.id;
        discountCodeUsed = result.discount.code;
        discountUsageLimit = result.discount.usageLimit || null;
        discountOncePerUser = result.discount.oncePerUser;
        if (result.vendorFunded) vendorDiscounts = result.allocations;
      }

      const tax = 0;
      const total = subtotal + shippingCost + tax - discount;

      // Generate order number
      const orderNumber = await OrderController.generateOrderNumber();

      // Create order with items in transaction.
      // Retried on transient contention (pool exhaustion / deadlock) so a burst
      // of simultaneous checkouts self-heals instead of surfacing a 500. The
      // read-back of the finished order is done AFTER commit (outside the tx) to
      // keep the connection held for as short a time as possible.
      let order;
      try {
        const createdId = await withTxRetry(() =>
          prisma.$transaction(
            async (tx) => {
        // 1. Create order
        const newOrder = await tx.order.create({
          data: {
            orderNumber,
            userId: jwtPayload ? jwtPayload.userId : null,
            status: "pending",
            subtotal,
            shippingCost,
            tax,
            discount,
            total,
            shippingFullName: shippingInfo.fullName,
            shippingPhone: shippingInfo.phone,
            shippingEmail: shippingInfo.email,
            shippingAddressLine1: shippingInfo.addressLine1,
            shippingAddressLine2: shippingInfo.addressLine2,
            shippingLandmark: shippingInfo.landmark,
            shippingCity: shippingInfo.city,
            shippingProvince: shippingInfo.province,
            shippingPostalCode: shippingInfo.postalCode,
            shippingCountry: shippingInfo.country || "Nepal",
            paymentMethod,
            paymentStatus: "pending",
            transactionNumber:
              paymentMethod === PAYMENT_METHODS.COD ? null : transactionNumber,
            discountId,
            discountCode: discountCodeUsed,
            customerNote,
          },
        });

        // 1b. Seed the status-history audit trail.
        await tx.orderStatusHistory.create({
          data: {
            orderId: newOrder.id,
            fromStatus: null,
            toStatus: "pending",
            changedById: jwtPayload?.userId ?? null,
            note: "Order placed",
          },
        });

        // 2a. Atomically decrement the offer's stock with a guard, so
        // concurrent checkouts can't oversell. If no row matched, the seller
        // just ran out (or hid the offer).
        for (const item of lineItems) {
          const offerId = item.offer!.id;
          if (item.color) {
            const colorDec = await tx.vendorOfferColor.updateMany({
              where: {
                offerId,
                colorId: item.color.id,
                stockQuantity: { gte: item.quantity },
                // Re-checked inside the transaction: offer live, vendor active.
                offer: SELLABLE_OFFER,
              },
              data: { stockQuantity: { decrement: item.quantity } },
            });
            if (colorDec.count === 0) {
              throw new ConflictError(
                `"${item.product.name}" (${item.color.name}) just went out of stock at this seller.`,
              );
            }
            // The offer's total is the sum of its colours (guaranteed ≥ 0).
            await tx.vendorOffer.update({
              where: { id: offerId },
              data: { stockQuantity: { decrement: item.quantity } },
            });
          } else {
            const offerDec = await tx.vendorOffer.updateMany({
              where: { id: offerId, ...SELLABLE_OFFER, stockQuantity: { gte: item.quantity } },
              data: { stockQuantity: { decrement: item.quantity } },
            });
            if (offerDec.count === 0) {
              throw new ConflictError(
                `"${item.product.name}" just went out of stock at this seller.`,
              );
            }
          }
        }
        // Product price/stock summaries follow the offers.
        for (const productId of new Set(lineItems.map((i) => i.product.id as number))) {
          await OfferService.syncProduct(tx, productId);
        }

        // 2b. Insert all order items in a single round-trip (snapshot of each
        // product at time of order). Batching keeps the transaction — and the
        // connection it holds — as short as possible under concurrency.
        await tx.orderItem.createMany({
          data: lineItems.map((item, i) => ({
            orderId: newOrder.id,
            productId: item.product.id,
            productName: item.product.name,
            productSku: item.product.sku,
            productImage: item.product.images[0]?.imageUrl || null,
            colorName: item.color?.name ?? null,
            colorId: item.color?.id ?? null,
            price: item.offer!.price,
            quantity: item.quantity,
            subtotal: linePrice(item) * item.quantity,
            vendorDiscount: vendorDiscounts[i],
            vendorId: item.offer!.vendorId,
            offerId: item.offer!.id,
          })),
        });

        // 3. Remove only the checked-out items from cart (leave others untouched).
        //    Guests have no DB cart, so nothing to delete.
        if (checkedOutCartItemIds.length > 0) {
          await tx.cartItem.deleteMany({
            where: { id: { in: checkedOutCartItemIds } },
          });
        }

        // 4. Increment discount usage — atomically guarded by the usage limit.
        if (discountId) {
          const discDec = await tx.discount.updateMany({
            where: {
              id: discountId,
              ...(discountUsageLimit != null
                ? { usedCount: { lt: discountUsageLimit } }
                : {}),
            },
            data: { usedCount: { increment: 1 } },
          });
          if (discDec.count === 0) {
            throw new DiscountError(
              "This discount code has reached its usage limit.",
            );
          }

          // Record the per-user redemption. The unique (discount, user) pair is
          // the binding once-per-customer check: if a parallel order got there
          // first, nothing is inserted and this order is rolled back.
          if (discountOncePerUser && jwtPayload) {
            const redeemed = await tx.discountRedemption.createMany({
              data: {
                discountId,
                userId: jwtPayload.userId,
                orderId: newOrder.id,
              },
              skipDuplicates: true,
            });
            if (redeemed.count === 0) {
              throw new DiscountError("You've already used this discount code.");
            }
          }
        }

        // 5. Record the idempotency key so a retry returns this same order.
        if (idempotencyKey) {
          await tx.idempotencyKey.create({
            data: {
              key: idempotencyKey,
              orderId: newOrder.id,
              userId: jwtPayload?.userId ?? null,
            },
          });
        }

        // 6. Hand back just the id — the full order is read after commit.
        return newOrder.id;
            },
            { maxWait: 5000, timeout: 15000 },
          ),
        );

        // Read the committed order (outside the transaction, so it doesn't
        // extend the connection hold) for the response payload.
        order = await prisma.order.findUnique({
          where: { id: createdId },
          include: {
            items: true,
            appliedDiscount: true, // ✅ Include discount details
          },
        });
      } catch (e: any) {
        // Lost the idempotency-key race → return the order the winner created.
        if (idempotencyKey && e?.code === "P2002") {
          const prior = await prisma.idempotencyKey.findUnique({
            where: { key: idempotencyKey },
          });
          if (prior?.orderId) {
            const dupOrder = await prisma.order.findUnique({
              where: { id: prior.orderId },
              include: { items: true, appliedDiscount: true },
            });
            return ResponseUtil.success(
              res,
              dupOrder,
              "Order placed successfully",
              201,
            );
          }
        }
        // Lost a race on the same transaction number (unique among live orders).
        if (e?.code === "P2002" && String(e?.meta?.target ?? "").includes("transaction_number")) {
          throw new ConflictError(
            "This transaction number has already been used for another order. If you think this is a mistake, please contact us.",
          );
        }
        throw e;
      }
      // Stock (and maybe the lowest price) changed: refresh catalogue caches.
      void CacheService.invalidatePattern("products:*");

      // Send emails in background — don't block the response
      if (order) {
        // Shown in the store's local time; the server may run in UTC.
        const orderDate = new Date(order.createdAt).toLocaleString("en-GB", {
          day: "numeric",
          month: "short",
          year: "numeric",
          hour: "numeric",
          minute: "2-digit",
          timeZone: "Asia/Kathmandu",
        });

        const addressLines = [
          order.shippingAddressLine1,
          order.shippingAddressLine2,
          order.shippingLandmark,
          [order.shippingCity, order.shippingProvince].filter(Boolean).join(", "),
          [order.shippingPostalCode, order.shippingCountry].filter(Boolean).join(", "),
        ].filter((line): line is string => !!line);

        const emailData: OrderEmailData = {
          orderId: order.id,
          orderNumber: order.orderNumber,
          orderDate,
          customerName: order.shippingFullName,
          customerEmail: order.shippingEmail,
          customerPhone: order.shippingPhone,
          items: order.items.map((item) => ({
            name: item.colorName ? `${item.productName} (${item.colorName})` : item.productName,
            quantity: item.quantity,
            price: parseFloat(item.price.toString()),
          })),
          subtotal: parseFloat(order.subtotal.toString()),
          shippingCost: parseFloat(order.shippingCost.toString()),
          discount: parseFloat(order.discount.toString()),
          discountCode: order.discountCode,
          total: parseFloat(order.total.toString()),
          paymentMethod: order.paymentMethod,
          transactionNumber: order.transactionNumber,
          customerNote: order.customerNote,
          addressLines,
        };

        // Fire-and-forget both emails — order is saved, no reason to block customer
        void EmailService.sendEmail({
          to: order.shippingEmail,
          subject: `Order Confirmation - ${order.orderNumber}`,
          html: generateCustomerOrderEmail(emailData),
        }).catch((err) =>
          logger.warn({ err: err?.message }, "customer order email failed"),
        );

        void EmailService.sendEmail({
          to: config.adminNotificationEmail,
          subject: `New Order Received - ${order.orderNumber}`,
          html: generateAdminOrderNotification(emailData),
        }).catch((err) =>
          logger.warn({ err: err?.message }, "admin order email failed"),
        );
      }

      return ResponseUtil.success(res, order, "Order placed successfully", 201);
    } catch (error) {
      next(error);
    }
  }

  // Get user's orders
  static async getUserOrders(req: Request, res: Response, next: NextFunction) {
    try {
      const { status, paymentStatus, page = 1, limit = 20, search } = req.query;
      const { pageNum, limitNum, skip } = parsePagination(page, limit);
      const jwtPayload = (req as any).jwtPayload as JwtPayload;

      const where: any = { userId: jwtPayload.userId };

      if (status) {
        where.status = status;
      }

      if (paymentStatus) {
        where.paymentStatus = paymentStatus;
      }

      if (search) {
        where.OR = [
          { orderNumber: { contains: search as string, mode: "insensitive" } },
          {
            shippingFullName: {
              contains: search as string,
              mode: "insensitive",
            },
          },
          {
            shippingPhone: {
              contains: search as string,
              mode: "insensitive",
            },
          },
        ];
      }

      const [orders, total] = await Promise.all([
        prisma.order.findMany({
          where,
          include: {
            items: {
              include: {
                product: {
                  include: { brand: true },
                },
              },
            },
            user: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
          },
          skip,
          take: limitNum,
          orderBy: { createdAt: "desc" },
        }),
        prisma.order.count({ where }),
      ]);

      return ResponseUtil.success(
        res,
        {
          data: orders,
          pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages: Math.ceil(total / limitNum),
          },
        },
        "Orders retrieved successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Get single order by order number
  static async getOrderByNumber(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { orderNumber } = req.params;
      const jwtPayload = (req as any).jwtPayload as JwtPayload | undefined;
      const { email } = req.query;

      const order = await prisma.order.findUnique({
        where: { orderNumber },
        include: {
          items: true,
        },
      });

      if (!order) {
        throw new NotFoundError("Order not found");
      }

      if (order.userId !== null) {
        // Owned order — only the owner may view it.
        if (!jwtPayload || jwtPayload.userId !== order.userId) {
          throw new NotFoundError("Order not found");
        }
      } else {
        // Guest order — the order number alone isn't a secret (it appears in
        // emails, screenshots, support chats), so the shipping email must match
        // too. Without it anyone could read the guest's name, phone and address.
        if (
          typeof email !== "string" ||
          email.trim().toLowerCase() !== order.shippingEmail.toLowerCase()
        ) {
          throw new NotFoundError("Order not found");
        }
      }

      return ResponseUtil.success(res, order, "Order retrieved successfully");
    } catch (error) {
      next(error);
    }
  }

  // ==================== ADMIN ENDPOINTS ====================

  // Get all orders (Admin). Superadmin sees every order; a vendor sees only
  // orders containing their products, with the order trimmed to their own items.
  static async getAllOrders(req: Request, res: Response, next: NextFunction) {
    try {
      const { status, paymentStatus, page = 1, limit = 20, search } = req.query;
      const jwtPayload = (req as any).jwtPayload as JwtPayload;
      const isSuper = jwtPayload.role === ROLES.SUPERADMIN;
      const ownerId = jwtPayload.userId;

      const { pageNum, limitNum, skip } = parsePagination(page, limit);

      // Build filter
      const where: any = {};

      if (status) {
        where.status = status;
      }

      if (paymentStatus) {
        where.paymentStatus = paymentStatus;
      }

      // Vendors can search by order number only: matching on customer name or
      // phone would let them look up whether someone is a customer.
      if (search && !isSuper) {
        where.orderNumber = { contains: search as string, mode: "insensitive" };
      } else if (search) {
        where.OR = [
          { orderNumber: { contains: search as string, mode: "insensitive" } },
          {
            shippingFullName: {
              contains: search as string,
              mode: "insensitive",
            },
          },
          {
            shippingPhone: {
              contains: search as string,
              mode: "insensitive",
            },
          },
        ];
      }

      // Vendors only see orders with at least one line they sold.
      if (!isSuper) {
        where.items = { some: { vendorId: ownerId } };
      }

      // Get orders with pagination
      const [orders, total] = await Promise.all([
        prisma.order.findMany({
          where,
          include: {
            // For a vendor, only return their own line items.
            items: {
              where: isSuper ? undefined : { vendorId: ownerId },
              include: {
                product: {
                  include: { brand: true },
                },
              },
            },
            user: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
          },
          skip,
          take: limitNum,
          orderBy: { createdAt: "desc" },
        }),
        prisma.order.count({ where }),
      ]);

      // Vendors get the trimmed view (their items, their share, no customer
      // contact). The where above already limited items to theirs.
      const data = isSuper
        ? orders
        : orders.map((order) => toVendorOrderView(order, order.items));

      return ResponseUtil.success(
        res,
        {
          data,
          pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages: Math.ceil(total / limitNum),
          },
        },
        "Orders retrieved successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Get single order by ID (Admin). Superadmin sees the full order; a vendor
  // sees it only if it contains their products, trimmed to their own items.
  static async getOrderById(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const orderId = parseId(id);
      const jwtPayload = (req as any).jwtPayload as JwtPayload;
      const isSuper = jwtPayload.role === ROLES.SUPERADMIN;
      const ownerId = jwtPayload.userId;

      const order = await prisma.order.findUnique({
        where: { id: orderId },
        include: {
          items: {
            include: {
              product: { select: { id: true } },
            },
          },
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              phone: true,
            },
          },
        },
      });

      if (!order) {
        throw new NotFoundError("Order not found");
      }

      if (isSuper) {
        return ResponseUtil.success(res, order, "Order retrieved successfully");
      }

      // Vendor view: keep only their items; if none, hide the order's existence.
      const vendorItems = order.items.filter((item) => item.vendorId === ownerId);

      if (vendorItems.length === 0) {
        throw new NotFoundError("Order not found");
      }

      return ResponseUtil.success(
        res,
        toVendorOrderView(order, vendorItems),
        "Order retrieved successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Update order status (Admin)
  static async updateOrderStatus(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { id } = req.params;
      const { status, adminNote }: UpdateOrderStatusRequest = req.body;

      const orderId = parseId(id);

      if (!status) {
        throw new BadRequestError("Status is required");
      }

      const validStatuses = [
        "pending",
        "confirmed",
        "processing",
        "shipped",
        "delivered",
        "cancelled",
      ];

      if (!validStatuses.includes(status)) {
        throw new BadRequestError(
          `Invalid status. Must be one of: ${validStatuses.join(", ")}`,
        );
      }

      // Check if order exists
      const existingOrder = await prisma.order.findUnique({
        where: { id: orderId },
        include: {
          items: true,
        },
      });

      if (!existingOrder) {
        throw new NotFoundError("Order not found");
      }

      // Check if order is already cancelled
      if (existingOrder.status === "cancelled" && status === "cancelled") {
        throw new BadRequestError("Order is already cancelled");
      }

      // ✅ NEW: If cancelling order, restore stock and discount usage
      if (status === "cancelled" && existingOrder.status !== "cancelled") {
        await prisma.$transaction(async (tx) => {
          // 1. Put the stock back on the offers (and colours) it was sold from
          await OfferService.restock(tx, existingOrder.items);

          // 2. Decrement discount usage count (if discount was used)
          // (once-per-customer redemptions are kept: a cancelled order still
          // counts as that customer having used the code). Never below 0.
          if (existingOrder.discountId) {
            await tx.discount.updateMany({
              where: { id: existingOrder.discountId, usedCount: { gt: 0 } },
              data: { usedCount: { decrement: 1 } },
            });
          }

          // 3. Update order status
          await tx.order.update({
            where: { id: orderId },
            data: {
              status,
              adminNote: adminNote || existingOrder.adminNote,
            },
          });
        });
      } else {
        // Normal status update (not cancelling)
        await prisma.order.update({
          where: { id: orderId },
          data: {
            status,
            adminNote: adminNote || existingOrder.adminNote,
          },
        });
      }

      // Record the transition in the audit trail.
      if (status !== existingOrder.status) {
        await prisma.orderStatusHistory.create({
          data: {
            orderId,
            fromStatus: existingOrder.status,
            toStatus: status,
            changedById: (req as any).jwtPayload?.userId ?? null,
            note: adminNote || null,
          },
        });
      }

      // Fetch updated order with items
      const order = await prisma.order.findUnique({
        where: { id: orderId },
        include: {
          items: true,
          appliedDiscount: true,
        },
      });

      return ResponseUtil.success(
        res,
        order,
        "Order status updated successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Update payment status (Admin)
  static async updatePaymentStatus(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { id } = req.params;
      const { paymentStatus, adminNote }: UpdatePaymentStatusRequest = req.body;

      const orderId = parseId(id);

      if (!paymentStatus) {
        throw new BadRequestError("Payment status is required");
      }

      const validStatuses = ["pending", "paid", "failed"];

      if (!validStatuses.includes(paymentStatus)) {
        throw new BadRequestError(
          `Invalid payment status. Must be one of: ${validStatuses.join(", ")}`,
        );
      }

      // Check if order exists
      const existingOrder = await prisma.order.findUnique({
        where: { id: orderId },
      });

      if (!existingOrder) {
        throw new NotFoundError("Order not found");
      }

      // Update payment status
      const order = await prisma.order.update({
        where: { id: orderId },
        data: {
          paymentStatus,
          adminNote: adminNote || existingOrder.adminNote,
        },
        include: {
          items: true,
        },
      });

      return ResponseUtil.success(
        res,
        order,
        "Payment status updated successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Cancel own order (Customer). Only before it ships; restores stock/discount.
  static async cancelOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const orderId = parseId(req.params.id);
      const jwtPayload = (req as any).jwtPayload as JwtPayload;
      const { reason } = req.body as { reason?: string };

      const order = await prisma.order.findUnique({
        where: { id: orderId },
        include: { items: true },
      });
      if (!order || order.userId !== jwtPayload.userId) {
        throw new NotFoundError("Order not found");
      }

      const cancellable = ["pending", "confirmed", "processing"];
      if (!cancellable.includes(order.status)) {
        throw new BadRequestError(
          `This order can no longer be cancelled (status: ${order.status}).`,
        );
      }

      await prisma.$transaction(async (tx) => {
        // Put the stock back on the offers (and colours) it was sold from.
        await OfferService.restock(tx, order.items);
        // Return the discount to the pool.
        // The once-per-customer redemption is kept on purpose. Never below 0.
        if (order.discountId) {
          await tx.discount.updateMany({
            where: { id: order.discountId, usedCount: { gt: 0 } },
            data: { usedCount: { decrement: 1 } },
          });
        }
        await tx.order.update({
          where: { id: orderId },
          data: { status: "cancelled" },
        });
        await tx.orderStatusHistory.create({
          data: {
            orderId,
            fromStatus: order.status,
            toStatus: "cancelled",
            changedById: jwtPayload.userId,
            note: reason || "Cancelled by customer",
          },
        });
      });

      const updated = await prisma.order.findUnique({
        where: { id: orderId },
        include: { items: true },
      });
      return ResponseUtil.success(res, updated, "Order cancelled successfully");
    } catch (error) {
      next(error);
    }
  }

  // Refund an order (Superadmin) — only for confirmed-fake products. Records a
  // manual refund (no payment provider) and marks the order refunded.
  static async refundOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const orderId = parseId(req.params.id);
      const jwtPayload = (req as any).jwtPayload as JwtPayload;
      const { reason, amount } = req.body as {
        reason: string;
        amount?: number;
      };

      const order = await prisma.order.findUnique({
        where: { id: orderId },
      });
      if (!order) {
        throw new NotFoundError("Order not found");
      }
      if (order.status === "refunded") {
        throw new BadRequestError("Order has already been refunded.");
      }

      const refundAmount = amount ?? Number(order.total);

      const refund = await prisma.$transaction(async (tx) => {
        const created = await tx.refund.create({
          data: {
            orderId,
            amount: refundAmount,
            reason, // e.g. "fake product"
            createdById: jwtPayload.userId,
          },
        });
        await tx.order.update({
          where: { id: orderId },
          data: { status: "refunded", paymentStatus: "failed" },
        });
        await tx.orderStatusHistory.create({
          data: {
            orderId,
            fromStatus: order.status,
            toStatus: "refunded",
            changedById: jwtPayload.userId,
            note: `Refund: ${reason}`,
          },
        });
        return created;
      });

      await writeAudit({
        actorId: jwtPayload.userId,
        action: "order.refund",
        entity: "order",
        entityId: orderId,
        meta: { amount: refundAmount, reason },
      });

      return ResponseUtil.success(res, refund, "Refund recorded successfully");
    } catch (error) {
      next(error);
    }
  }

  // ==================== HELPER METHODS ====================

  // Generate a hard-to-guess unique order number. Sequential numbers let anyone
  // enumerate guest orders via the public lookup, so we use a random suffix
  // (no ambiguous chars) and retry on the rare collision.
  private static async generateOrderNumber(): Promise<string> {
    const year = new Date().getFullYear();
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

    for (let attempt = 0; attempt < 5; attempt++) {
      let token = "";
      const bytes = crypto.randomBytes(10);
      for (let i = 0; i < 10; i++) token += alphabet[bytes[i] % alphabet.length];
      const orderNumber = `ORD-${year}-${token}`;

      const clash = await prisma.order.findUnique({ where: { orderNumber } });
      if (!clash) return orderNumber;
    }
    // Extremely unlikely; fall back to a timestamp-based token.
    return `ORD-${year}-${Date.now().toString(36).toUpperCase()}`;
  }
}

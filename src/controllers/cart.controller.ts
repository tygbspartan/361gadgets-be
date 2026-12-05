import { Request, Response, NextFunction } from "express";
import prisma from "../config/database.config";
import { ResponseUtil } from "../utils/response.util";
import { parseId } from "../utils/parseId.util";
import { BadRequestError, NotFoundError } from "../utils/customError.util";
import { AddToCartRequest, UpdateCartItemRequest } from "../types/cart.types";
import { JwtPayload } from "../types/auth.types";
import { OfferService, PUBLIC_OFFER_SELECT, PUBLIC_VENDOR_SELECT, offerStock } from "../services/offer.service";

/*
 * Cart. Each line buys a product (and colour) from one vendor offer: price and
 * stock come from that offer. A line whose offer was removed or hidden stays
 * (or whose vendor was deactivated) stays
 * in the cart flagged `unavailable` ("no longer available from this seller")
 * and is skipped at checkout.
 */

const LINE_INCLUDE = {
  color: true,
  // The vendor's account status too: a deactivated vendor's offers stop selling.
  offer: {
    select: { ...PUBLIC_OFFER_SELECT, vendor: { select: { ...PUBLIC_VENDOR_SELECT, isActive: true } } },
  },
  product: {
    include: {
      images: { where: { isPrimary: true }, take: 1 },
      brand: true,
      colors: { select: { id: true } },
    },
  },
} as const;

type LineWithRelations = Awaited<ReturnType<typeof loadLine>>;
const loadLine = (id: number) =>
  prisma.cartItem.findUniqueOrThrow({ where: { id }, include: LINE_INCLUDE });

/**
 * A cart line as the storefront reads it. The product's price/stock fields
 * (and the colour's stock) are those of the line's offer, so a cart UI that
 * reads product.price keeps showing what this line actually costs.
 */
function presentLine(item: LineWithRelations) {
  // Sellable = the offer is live and its vendor's account is active.
  const offer = item.offer && item.offer.isActive && item.offer.vendor?.isActive ? item.offer : null;
  const unavailable = !offer || !item.product.isActive;
  const stock = offer ? offerStock(offer, item.colorId) : 0;
  const price = offer ? offer.price : item.product.price;
  const originalPrice = offer ? offer.originalPrice : null;

  let stockStatus: "in_stock" | "low_stock" | "out_of_stock" = "in_stock";
  if (unavailable || stock <= 0) stockStatus = "out_of_stock";
  else if (stock <= (offer?.lowStockThreshold ?? item.product.lowStockThreshold)) stockStatus = "low_stock";

  const { colors: _colors, ...product } = item.product;
  return {
    ...item,
    unavailable,
    product: { ...product, price, originalPrice, stockQuantity: stock, stockStatus },
    color: item.color ? { ...item.color, stockQuantity: stock } : null,
  };
}

/** Product + colour + offer for an add, with the stock that offer has for it. */
async function resolveLine(productId: number, colorId: number | undefined, offerId: number | undefined) {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    include: { colors: { select: { id: true, name: true } } },
  });
  if (!product || !product.isActive) throw new NotFoundError("Product not found or unavailable");

  let selectedColorId: number | null = null;
  if (product.colors.length > 0) {
    if (!colorId) {
      throw new BadRequestError(`Please select a color. Available: ${product.colors.map((c) => c.name).join(", ")}`);
    }
    if (!product.colors.some((c) => c.id === colorId)) throw new BadRequestError("Invalid color for this product");
    selectedColorId = colorId;
  }

  const offer = await OfferService.resolveOffer(prisma, productId, offerId, selectedColorId);
  if (!offer) {
    throw new BadRequestError(
      offerId ? "This seller no longer offers this product. Please choose another offer." : "No seller currently offers this product.",
    );
  }
  return { offer, selectedColorId, available: offerStock(offer, selectedColorId) };
}

export class CartController {
  // Add item to cart (optionally from a specific offer; default: the top offer)
  static async addToCart(req: Request, res: Response, next: NextFunction) {
    try {
      const { productId, quantity = 1, colorId, offerId }: AddToCartRequest = req.body;
      const jwtPayload = (req as any).jwtPayload as JwtPayload;

      if (!productId) throw new BadRequestError("Product ID is required");
      if (quantity < 1) throw new BadRequestError("Quantity must be at least 1");

      const { offer, selectedColorId, available } = await resolveLine(productId, colorId, offerId);
      if (available < quantity) {
        throw new BadRequestError(available > 0 ? `Only ${available} units available from this seller` : "This seller is out of stock");
      }

      // Same product + colour from the same offer = one line.
      const existing = await prisma.cartItem.findFirst({
        where: { userId: jwtPayload.userId, productId, colorId: selectedColorId, offerId: offer.id },
      });

      let id: number;
      if (existing) {
        const newQuantity = existing.quantity + quantity;
        if (available < newQuantity) {
          throw new BadRequestError(`Cannot add more. Only ${available} units available from this seller`);
        }
        id = (await prisma.cartItem.update({ where: { id: existing.id }, data: { quantity: newQuantity } })).id;
      } else {
        id = (
          await prisma.cartItem.create({
            data: { userId: jwtPayload.userId, productId, quantity, colorId: selectedColorId, offerId: offer.id },
          })
        ).id;
      }

      return ResponseUtil.success(res, presentLine(await loadLine(id)), "Item added to cart successfully", 201);
    } catch (error) {
      next(error);
    }
  }

  // Get user's cart
  static async getCart(req: Request, res: Response, next: NextFunction) {
    try {
      const jwtPayload = (req as any).jwtPayload as JwtPayload;

      const cartItems = await prisma.cartItem.findMany({
        where: { userId: jwtPayload.userId },
        include: LINE_INCLUDE,
        orderBy: { createdAt: "desc" },
      });

      const items = cartItems.map(presentLine);
      let subtotal = 0;
      let totalItems = 0;
      for (const item of items) {
        if (item.unavailable) continue;
        subtotal += Number(item.product.price) * item.quantity;
        totalItems += item.quantity;
      }

      return ResponseUtil.success(
        res,
        { items, summary: { totalItems, subtotal, estimatedTotal: subtotal } },
        "Cart retrieved successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Update cart item quantity
  static async updateCartItem(req: Request, res: Response, next: NextFunction) {
    try {
      const { quantity }: UpdateCartItemRequest = req.body;
      const jwtPayload = (req as any).jwtPayload as JwtPayload;
      const cartItemId = parseId(req.params.id);

      if (!quantity || quantity < 1) throw new BadRequestError("Valid quantity is required");

      const cartItem = await prisma.cartItem.findUnique({ where: { id: cartItemId }, include: LINE_INCLUDE });
      if (!cartItem || cartItem.userId !== jwtPayload.userId) throw new NotFoundError("Cart item not found");

      const line = presentLine(cartItem);
      if (line.unavailable) {
        throw new BadRequestError("This item is no longer available from this seller. Remove it or choose another offer.");
      }
      if (line.product.stockQuantity < quantity) {
        throw new BadRequestError(`Only ${line.product.stockQuantity} units available from this seller`);
      }

      await prisma.cartItem.update({ where: { id: cartItemId }, data: { quantity } });
      return ResponseUtil.success(res, presentLine(await loadLine(cartItemId)), "Cart item updated successfully");
    } catch (error) {
      next(error);
    }
  }

  // Remove item from cart
  static async removeFromCart(req: Request, res: Response, next: NextFunction) {
    try {
      const jwtPayload = (req as any).jwtPayload as JwtPayload;
      const cartItemId = parseId(req.params.id);

      const cartItem = await prisma.cartItem.findUnique({ where: { id: cartItemId } });
      if (!cartItem || cartItem.userId !== jwtPayload.userId) throw new NotFoundError("Cart item not found");

      await prisma.cartItem.delete({ where: { id: cartItemId } });
      return ResponseUtil.success(res, null, "Item removed from cart");
    } catch (error) {
      next(error);
    }
  }

  // Merge a guest cart into the logged-in user's cart, right after login.
  // Best-effort: lines whose product/offer is unavailable or out of stock are
  // skipped, so the shopper never loses their session over one stale item.
  static async mergeCart(req: Request, res: Response, next: NextFunction) {
    try {
      const jwtPayload = (req as any).jwtPayload as JwtPayload;
      const { items } = req.body as {
        items: { productId: number; quantity: number; colorId?: number; offerId?: number }[];
      };

      for (const line of items) {
        let resolved;
        try {
          resolved = await resolveLine(line.productId, line.colorId, line.offerId);
        } catch {
          continue;
        }
        const { offer, selectedColorId, available } = resolved;
        if (available < 1) continue;

        const existing = await prisma.cartItem.findFirst({
          where: { userId: jwtPayload.userId, productId: line.productId, colorId: selectedColorId, offerId: offer.id },
        });
        const quantity = Math.min((existing?.quantity ?? 0) + line.quantity, available);
        if (quantity < 1) continue;

        if (existing) {
          await prisma.cartItem.update({ where: { id: existing.id }, data: { quantity } });
        } else {
          await prisma.cartItem.create({
            data: { userId: jwtPayload.userId, productId: line.productId, quantity, colorId: selectedColorId, offerId: offer.id },
          });
        }
      }

      return CartController.getCart(req, res, next);
    } catch (error) {
      next(error);
    }
  }

  // Clear entire cart
  static async clearCart(req: Request, res: Response, next: NextFunction) {
    try {
      const jwtPayload = (req as any).jwtPayload as JwtPayload;
      await prisma.cartItem.deleteMany({ where: { userId: jwtPayload.userId } });
      return ResponseUtil.success(res, null, "Cart cleared successfully");
    } catch (error) {
      next(error);
    }
  }
}

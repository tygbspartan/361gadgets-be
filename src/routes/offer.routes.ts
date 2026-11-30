import { Router } from "express";
import { OfferController } from "../controllers/offer.controller";
import { authenticate, isAdmin } from "../middleware/auth.middleware";
import { writeLimiter } from "../middleware/rateLimit";
import { validateBody } from "../middleware/validate";
import { createOfferSchema, updateOfferSchema } from "../validators/schemas";

const router = Router();

// Public: a product's active offers, ranked.
router.get("/product/:productId", OfferController.getForProduct);

// Vendors see their own offers; the superadmin sees all.
router.get("/", authenticate, isAdmin, OfferController.list);
router.post("/", authenticate, isAdmin, writeLimiter, validateBody(createOfferSchema), OfferController.create);
router.put("/:id", authenticate, isAdmin, validateBody(updateOfferSchema), OfferController.update);
router.delete("/:id", authenticate, isAdmin, OfferController.remove);

export default router;

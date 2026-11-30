import { Router } from "express";
import { BoostController } from "../controllers/boost.controller";
import { authenticate, isAdmin, isSuperadmin } from "../middleware/auth.middleware";
import { writeLimiter } from "../middleware/rateLimit";
import { validateBody } from "../middleware/validate";
import { createBoostSchema } from "../validators/schemas";

const router = Router();

// Vendors request boosts for their offers; the superadmin reviews them.
router.get("/", authenticate, isAdmin, BoostController.list);
router.post("/", authenticate, isAdmin, writeLimiter, validateBody(createBoostSchema), BoostController.create);
router.patch("/:id/cancel", authenticate, isAdmin, BoostController.cancel);
router.patch("/:id/approve", authenticate, isSuperadmin, BoostController.approve);
router.patch("/:id/reject", authenticate, isSuperadmin, BoostController.reject);
router.patch("/offer/:offerId/stop", authenticate, isSuperadmin, BoostController.stop);

export default router;

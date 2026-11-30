import { Request, Response, NextFunction } from "express";
import prisma from "../config/database.config";
import { AuthService } from "../services/auth.service";
import { EmailService } from "../services/email.service";
import { ResponseUtil } from "../utils/response.util";
import {
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  ConflictError,
  NotFoundError,
  TooManyRequestsError,
} from "../utils/customError.util";
import {
  isLoginLocked,
  registerFailedLogin,
  clearLoginFailures,
} from "../middleware/rateLimit";
import {
  RegisterRequest,
  LoginRequest,
  ForgotPasswordRequest,
  ResetPasswordRequest,
  VerifyEmailRequest,
  ChangePasswordRequest,
  UpdateProfileRequest,
  JwtPayload,
} from "../types/auth.types";
import { ROLES } from "../constants/roles.constants";
import { config } from "../config/env.config";
import { cleanMapUrl, cleanText, expandMapUrl } from "../utils/vendorProfile.util";

// Where Google sign-in sends the browser back to: the storefront's handler
// page, with the outcome (token=... or error=...) in the URL fragment.
export const googleResultUrl = (fragment: string) =>
  `${config.clientUrl}/auth/google/success#${fragment}`;

export class AuthController {
  // Register new user
  static async register(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, password, firstName, lastName, phone }: RegisterRequest =
        req.body;

      // Validation
      if (!email || !password) {
        throw new BadRequestError("Email and password are required");
      }

      if (!AuthService.validateEmail(email)) {
        throw new BadRequestError("Invalid email format");
      }

      const passwordValidation = AuthService.validatePassword(password);
      if (!passwordValidation.valid) {
        throw new BadRequestError(
          passwordValidation.message || "Invalid password"
        );
      }

      // Check if user already exists
      const existingUser = await prisma.user.findUnique({
        where: { email: email.toLowerCase() },
      });

      if (existingUser) {
        throw new ConflictError("User with this email already exists");
      }

      // Hash password
      const passwordHash = await AuthService.hashPassword(password);

      // Generate email verification token
      const emailVerificationToken =
        AuthService.generateEmailVerificationToken();

      // Create user
      const user = await prisma.user.create({
        data: {
          email: email.toLowerCase(),
          passwordHash,
          firstName,
          lastName,
          phone,
          emailVerificationToken,
          isEmailVerified: false,
        },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          phone: true,
          role: true,
          isEmailVerified: true,
          createdAt: true,
        },
      });

      // Send verification email (fire-and-forget — DB write is already done)
      void EmailService.sendVerificationEmail(user.email, emailVerificationToken).catch(
        (err) => console.error("Failed to send verification email:", err)
      );

      // Generate JWT token (user can login but can't order until verified)
      const token = AuthService.generateToken({
        userId: user.id,
        email: user.email,
        role: user.role,
        tokenVersion: (user as any).tokenVersion ?? 0,
      });

      return ResponseUtil.success(
        res,
        {
          user,
          token,
          message:
            "Registration successful! Please check your email to verify your account.",
        },
        "User registered successfully",
        201
      );
    } catch (error) {
      next(error);
    }
  }

  // Login user
  static async login(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, password }: LoginRequest = req.body;

      // Validation
      if (!email || !password) {
        throw new BadRequestError("Email and password are required");
      }

      // Per-account lockout after repeated failures (in addition to IP limiting).
      if (await isLoginLocked(email)) {
        throw new TooManyRequestsError(
          "Too many failed login attempts. Please try again in a few minutes.",
        );
      }

      // Find user
      const user = await prisma.user.findUnique({
        where: { email: email.toLowerCase() },
      });

      if (!user || !user.passwordHash) {
        await registerFailedLogin(email);
        throw new UnauthorizedError("Invalid email or password");
      }

      // Check password
      const isPasswordValid = await AuthService.comparePassword(
        password,
        user.passwordHash
      );

      if (!isPasswordValid) {
        await registerFailedLogin(email);
        throw new UnauthorizedError("Invalid email or password");
      }

      // Block deactivated accounts (e.g. a vendor the superadmin turned off).
      if (!user.isActive) {
        throw new ForbiddenError(
          "Your account has been deactivated. Please contact support.",
        );
      }

      // Successful login — clear the failure counter.
      await clearLoginFailures(email);

      // Generate JWT token
      const token = AuthService.generateToken({
        userId: user.id,
        email: user.email,
        role: user.role,
        tokenVersion: (user as any).tokenVersion ?? 0,
      });

      return ResponseUtil.success(
        res,
        {
          user: {
            id: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            phone: user.phone,
            role: user.role,
            isEmailVerified: user.isEmailVerified,
            // Vendor (company) branding — used by the admin panel header/sidebar.
            companyName: user.companyName,
            logoUrl: user.logoUrl,
            createdAt: user.createdAt,
          },
          token,
        },
        "Login successful"
      );
    } catch (error) {
      next(error);
    }
  }

  // Verify email
  static async verifyEmail(req: Request, res: Response, next: NextFunction) {
    try {
      const { token }: VerifyEmailRequest = req.body;

      if (!token) {
        throw new BadRequestError("Verification token is required");
      }

      // Find user with this token
      const user = await prisma.user.findUnique({
        where: { emailVerificationToken: token },
      });

      if (!user) {
        throw new BadRequestError("Invalid or expired verification token");
      }

      if (user.isEmailVerified) {
        throw new BadRequestError("Email is already verified");
      }

      // Update user
      await prisma.user.update({
        where: { id: user.id },
        data: {
          isEmailVerified: true,
          emailVerificationToken: null, // Clear the token
        },
      });

      // Send welcome email (fire-and-forget — verification is already persisted)
      void EmailService.sendWelcomeEmail(user.email, user.firstName || undefined).catch(
        (err) => console.error("Failed to send welcome email:", err)
      );

      return ResponseUtil.success(
        res,
        null,
        "Email verified successfully! You can now place orders."
      );
    } catch (error) {
      next(error);
    }
  }

  // Resend verification email
  static async resendVerification(
    req: Request,
    res: Response,
    next: NextFunction
  ) {
    try {
      const { email } = req.body;

      if (!email) {
        throw new BadRequestError("Email is required");
      }

      const user = await prisma.user.findUnique({
        where: { email: email.toLowerCase() },
      });

      // Generic response regardless of whether the email exists (prevents user enumeration)
      if (!user || user.isEmailVerified) {
        return ResponseUtil.success(
          res,
          null,
          "If your account exists and is unverified, a verification email has been sent"
        );
      }

      // Generate new token
      const emailVerificationToken =
        AuthService.generateEmailVerificationToken();

      await prisma.user.update({
        where: { id: user.id },
        data: { emailVerificationToken },
      });

      // Send email (fire-and-forget — token is already saved to DB)
      void EmailService.sendVerificationEmail(user.email, emailVerificationToken).catch(
        (err) => console.error("Failed to resend verification email:", err)
      );

      return ResponseUtil.success(
        res,
        null,
        "If your account exists and is unverified, a verification email has been sent"
      );
    } catch (error) {
      next(error);
    }
  }

  // Forgot password
  static async forgotPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { email }: ForgotPasswordRequest = req.body;

      if (!email) {
        throw new BadRequestError("Email is required");
      }

      const user = await prisma.user.findUnique({
        where: { email: email.toLowerCase() },
      });

      // Don't reveal if user exists or not (security)
      if (!user) {
        return ResponseUtil.success(
          res,
          null,
          "If an account exists, a password reset email has been sent"
        );
      }

      // Generate reset token
      const passwordResetToken = AuthService.generatePasswordResetToken();
      const passwordResetExpiry = AuthService.getPasswordResetExpiry();

      // Save token to database
      await prisma.user.update({
        where: { id: user.id },
        data: {
          passwordResetToken,
          passwordResetExpiry,
        },
      });

      // Send email (fire-and-forget — reset token is already saved to DB)
      void EmailService.sendPasswordResetEmail(user.email, passwordResetToken).catch(
        (err) => console.error("Failed to send password reset email:", err)
      );

      return ResponseUtil.success(
        res,
        null,
        "If an account exists, a password reset email has been sent"
      );
    } catch (error) {
      next(error);
    }
  }

  // Reset password
  static async resetPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { token, newPassword }: ResetPasswordRequest = req.body;

      if (!token || !newPassword) {
        throw new BadRequestError("Token and new password are required");
      }

      const passwordValidation = AuthService.validatePassword(newPassword);
      if (!passwordValidation.valid) {
        throw new BadRequestError(
          passwordValidation.message || "Invalid password"
        );
      }

      // Find user with this token
      const user = await prisma.user.findUnique({
        where: { passwordResetToken: token },
      });

      if (!user) {
        throw new BadRequestError("Invalid or expired reset token");
      }

      // Check if token expired
      if (
        !user.passwordResetExpiry ||
        AuthService.isPasswordResetExpired(user.passwordResetExpiry)
      ) {
        throw new BadRequestError("Reset token has expired");
      }

      // Hash new password
      const passwordHash = await AuthService.hashPassword(newPassword);

      // Update password, clear reset token, and revoke existing sessions.
      await prisma.user.update({
        where: { id: user.id },
        data: {
          passwordHash,
          passwordResetToken: null,
          passwordResetExpiry: null,
          tokenVersion: { increment: 1 },
        },
      });

      return ResponseUtil.success(
        res,
        null,
        "Password reset successful! You can now login with your new password."
      );
    } catch (error) {
      next(error);
    }
  }

  /// Get current user (protected route)
  static async getCurrentUser(req: Request, res: Response, next: NextFunction) {
    try {
      // Get JWT payload from middleware
      const jwtPayload = (req as any).jwtPayload as JwtPayload | undefined;

      if (!jwtPayload?.userId) {
        throw new UnauthorizedError("User not authenticated");
      }

      const user = await prisma.user.findUnique({
        where: { id: jwtPayload.userId },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          phone: true,
          role: true,
          isEmailVerified: true,
          // Vendor (company) branding — used by the admin panel header/sidebar.
          companyName: true,
          logoUrl: true,
          // Vendor public profile (marketplace).
          vendorSlug: true,
          shopAddress: true,
          mapUrl: true,
          isAuthorized: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      if (!user) {
        throw new UnauthorizedError("User not found");
      }

      return ResponseUtil.success(res, user, "User retrieved successfully");
    } catch (error) {
      next(error);
    }
  }

  // Change own password (any authenticated user — customer / vendor / superadmin)
  static async changePassword(req: Request, res: Response, next: NextFunction) {
    try {
      const jwtPayload = (req as any).jwtPayload as JwtPayload | undefined;

      if (!jwtPayload?.userId) {
        throw new UnauthorizedError("User not authenticated");
      }

      const { currentPassword, newPassword }: ChangePasswordRequest = req.body;

      if (!currentPassword || !newPassword) {
        throw new BadRequestError(
          "Current password and new password are required"
        );
      }

      const user = await prisma.user.findUnique({
        where: { id: jwtPayload.userId },
      });

      if (!user) {
        throw new NotFoundError("User not found");
      }

      // Google-only accounts have no password to verify against.
      if (!user.passwordHash) {
        throw new BadRequestError(
          "Your account has no password set. Use 'forgot password' to create one."
        );
      }

      const isCurrentValid = await AuthService.comparePassword(
        currentPassword,
        user.passwordHash
      );

      if (!isCurrentValid) {
        throw new UnauthorizedError("Current password is incorrect");
      }

      if (currentPassword === newPassword) {
        throw new BadRequestError(
          "New password must be different from the current password"
        );
      }

      const passwordValidation = AuthService.validatePassword(newPassword);
      if (!passwordValidation.valid) {
        throw new BadRequestError(
          passwordValidation.message || "Invalid password"
        );
      }

      const passwordHash = await AuthService.hashPassword(newPassword);

      // Bump tokenVersion to revoke all existing sessions (this device included,
      // which will be logged out on its next request — standard on password change).
      await prisma.user.update({
        where: { id: user.id },
        data: {
          passwordHash,
          passwordResetToken: null,
          passwordResetExpiry: null,
          tokenVersion: { increment: 1 },
        },
      });

      return ResponseUtil.success(res, null, "Password changed successfully");
    } catch (error) {
      next(error);
    }
  }

  // Update own profile (name / phone, plus company fields for vendors).
  // Email and role are intentionally NOT editable here.
  static async updateProfile(req: Request, res: Response, next: NextFunction) {
    try {
      const jwtPayload = (req as any).jwtPayload as JwtPayload | undefined;

      if (!jwtPayload?.userId) {
        throw new UnauthorizedError("User not authenticated");
      }

      const {
        firstName,
        lastName,
        phone,
        companyName,
        logoUrl,
        shopAddress,
        mapUrl,
      }: UpdateProfileRequest = req.body;

      // A vendor's shop address and map link (shown on their public page and
      // offers). Ignored for other roles. The page name and "Authorised" badge
      // are set by the superadmin only.
      const isVendor = jwtPayload.role === ROLES.ADMIN;
      const profile = isVendor
        ? { shopAddress: cleanText(shopAddress, 200, "Shop address"), mapUrl: await expandMapUrl(cleanMapUrl(mapUrl)) }
        : {};

      // Prisma ignores `undefined` fields, so only provided keys are updated.
      const user = await prisma.user.update({
        where: { id: jwtPayload.userId },
        data: { firstName, lastName, phone, companyName, logoUrl, ...profile },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          phone: true,
          companyName: true,
          logoUrl: true,
          vendorSlug: true,
          shopAddress: true,
          mapUrl: true,
          isAuthorized: true,
          role: true,
          isEmailVerified: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      return ResponseUtil.success(res, user, "Profile updated successfully");
    } catch (error) {
      next(error);
    }
  }

  // Google OAuth callback
  static async googleCallback(req: Request, res: Response, next: NextFunction) {
    try {
      // Passport attaches user to req.user
      const user = (req as any).user;

      if (!user) {
        return res.redirect(googleResultUrl("error=google_failed"));
      }
      // Same rule as password login: a deactivated account gets no token.
      if (!user.isActive) {
        return res.redirect(googleResultUrl("error=account_disabled"));
      }

      // Generate JWT token
      const token = AuthService.generateToken({
        userId: user.id,
        email: user.email,
        role: user.role,
        tokenVersion: (user as any).tokenVersion ?? 0,
      });

      // The token goes in the URL fragment (#), not the query string: browsers
      // never send the fragment to a server, so it stays out of server and
      // proxy logs and Referer headers. The page reads it and clears the URL.
      res.redirect(googleResultUrl(`token=${encodeURIComponent(token)}`));
    } catch (error) {
      next(error);
    }
  }
}

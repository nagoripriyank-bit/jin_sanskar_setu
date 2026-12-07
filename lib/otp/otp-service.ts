import { prisma } from "@/lib/db/prisma";
import crypto from "crypto";
import { normalizeMobile, maskMobile, getMemberCalculatedAge } from "@/lib/validation/family";
import { sendMemberOtpEmail } from "@/lib/email/mailer";
import { logAuditEvent } from "@/lib/audit/logger";

// Strict 1-minute (60 seconds) OTP validity window
export const OTP_EXPIRY_SECONDS = 60;
// Maximum invalid verification attempts allowed per OTP
const MAX_ATTEMPTS = 3;
// Maximum OTP requests allowed per mobile within an hour
const HOURLY_REQUEST_LIMIT = 10;
// PostgreSQL advisory lock key to ensure two concurrent users never receive the same active OTP
const OTP_UNIQUE_LOCK_KEY = 984512345;

function hashOtp(otp: string): string {
  return crypto.createHash("sha256").update(otp.trim()).digest("hex");
}

export function maskEmail(email: string): string {
  const parts = email.trim().split("@");
  if (parts.length !== 2) return "***@***";
  const [local, domain] = parts;
  if (local.length <= 2) {
    return `${local[0] || "*"}***@${domain}`;
  }
  return `${local[0]}${"*".repeat(Math.min(4, local.length - 2))}${local[local.length - 1]}@${domain}`;
}

/**
 * Generates a unique 6-digit OTP guaranteed not to collide with any currently active
 * (unverified and unexpired) OTP across all users in the system.
 */
async function createUniqueOtpRecord({
  mobile,
  familyId,
  ipAddress,
}: {
  mobile: string;
  familyId: string | null;
  ipAddress?: string;
}): Promise<{ otp: string; sessionToken: string; expiresAt: Date; recordId: string }> {
  return await prisma.$transaction(async (tx) => {
    // Serialize active-OTP uniqueness check across concurrent requests
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${OTP_UNIQUE_LOCK_KEY})`;

    const now = new Date();

    // Expire any previous unverified active OTPs for this same mobile so only the latest 1-minute OTP is valid
    await tx.otpVerification.updateMany({
      where: {
        mobile,
        verified: false,
        expiresAt: { gt: now },
      },
      data: {
        expiresAt: now,
      },
    });

    // Fetch all currently active (unverified & unexpired) OTP hashes across ALL users
    const activeOtps = await tx.otpVerification.findMany({
      where: {
        verified: false,
        expiresAt: { gt: now },
      },
      select: { codeHash: true },
    });
    const activeHashes = new Set(activeOtps.map((r) => r.codeHash));

    // Cryptographically random 6-digit OTP that is not currently active for any other user
    let otp = "";
    let codeHash = "";
    for (let attempt = 0; attempt < 50; attempt++) {
      const candidate = crypto.randomInt(100000, 1000000).toString();
      const candidateHash = hashOtp(candidate);
      if (!activeHashes.has(candidateHash)) {
        otp = candidate;
        codeHash = candidateHash;
        break;
      }
    }

    if (!otp || !codeHash) {
      throw new Error("Unable to allocate a unique OTP right now. Please try again.");
    }

    const sessionToken = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(now.getTime() + OTP_EXPIRY_SECONDS * 1000);

    const created = await tx.otpVerification.create({
      data: {
        mobile,
        codeHash,
        sessionToken,
        familyId,
        expiresAt,
        ipAddress: ipAddress || null,
      },
    });

    return { otp, sessionToken, expiresAt, recordId: created.id };
  });
}

export interface RequestEmailOtpResult {
  success: boolean;
  sessionToken?: string;
  maskedEmail?: string;
  expiresInSeconds?: number;
  error?: string;
}

export interface VerifyEmailOtpResult {
  success: boolean;
  sessionToken?: string;
  familyData?: {
    familyId: string;
    headName: string;
    mobile: string;
    address: string;
    area: string;
    sangh: {
      name: string;
      prefix: string;
    };
    members: Array<{
      id: string;
      memberId: string;
      name: string;
      calculatedAge: number;
      gender: string;
      relationship: string;
      interests: string[];
    }>;
  };
  error?: string;
}

/**
 * Initiates a 1-minute (60s) email OTP verification for a registered mobile number.
 * Ensures no two users hold the same active OTP at the same time.
 */
export async function requestMemberEmailOtp(
  rawMobile: string,
  ipAddress?: string
): Promise<RequestEmailOtpResult> {
  const mobile = normalizeMobile(rawMobile);

  if (!mobile || mobile.length < 10) {
    return {
      success: false,
      error: "Please enter a valid 10-digit registered mobile number.",
    };
  }

  // Rate limiting: check recent OTP requests for this mobile within 1 hour
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const recentRequestsCount = await prisma.otpVerification.count({
    where: {
      mobile,
      createdAt: { gte: oneHourAgo },
    },
  });

  if (recentRequestsCount >= HOURLY_REQUEST_LIMIT) {
    return {
      success: false,
      error: "Too many OTP requests for this number. Please wait a few minutes before trying again.",
    };
  }

  // Locate active family by family mobile first, then fallback to active member's phone
  let family = await prisma.family.findFirst({
    where: {
      normalizedMobile: mobile,
      status: "ACTIVE",
    },
    include: {
      sangh: true,
    },
  });

  if (!family) {
    family = await prisma.family.findFirst({
      where: {
        status: "ACTIVE",
        members: {
          some: {
            whatsappNumber: mobile,
            status: "ACTIVE",
          },
        },
      },
      include: {
        sangh: true,
      },
    });
  }

  if (!family) {
    return {
      success: false,
      error:
        "This mobile number is not registered in Jin Sanskar Setu. Please verify your 10-digit number or contact your Sangh volunteer.",
    };
  }

  if (!family.email || !family.email.trim()) {
    return {
      success: false,
      error:
        "No email address is registered for this family. Please ask your Sangh volunteer or Admin to add your email address first.",
    };
  }

  const { otp, sessionToken, recordId } = await createUniqueOtpRecord({
    mobile,
    familyId: family.id,
    ipAddress,
  });

  // Dispatch OTP strictly to the registered family email
  const emailResult = await sendMemberOtpEmail({
    to: family.email.trim(),
    headName: family.headName,
    familyId: family.familyId,
    sanghName: family.sangh.name,
    otp,
    validSeconds: OTP_EXPIRY_SECONDS,
  });

  if (!emailResult.success) {
    // Clean up unused record so failed email delivery doesn't block retries or keep an active OTP
    await prisma.otpVerification.delete({ where: { id: recordId } }).catch(() => {});
    return {
      success: false,
      error: emailResult.error || "Failed to send OTP email. Please try again shortly.",
    };
  }

  await logAuditEvent({
    action: "MEMBER_EMAIL_OTP_SENT",
    entityType: "Family",
    entityId: family.id,
    performedBy: `MEMBER_PORTAL:${maskMobile(mobile)}`,
    metadata: {
      familyId: family.familyId,
      sanghPrefix: family.sangh.prefix,
      expiresInSeconds: OTP_EXPIRY_SECONDS,
      simulated: Boolean(emailResult.simulated),
    },
  });

  return {
    success: true,
    sessionToken,
    maskedEmail: maskEmail(family.email),
    expiresInSeconds: OTP_EXPIRY_SECONDS,
  };
}

/**
 * Validates the submitted 6-digit email OTP (valid for 1 minute only) and loads the family profile.
 */
export async function verifyMemberEmailOtp(
  sessionToken: string,
  enteredOtp: string
): Promise<VerifyEmailOtpResult> {
  if (!sessionToken || !enteredOtp) {
    return { success: false, error: "Session token and 6-digit OTP are required." };
  }

  const cleanOtp = enteredOtp.replace(/\s+/g, "").trim();
  if (!/^\d{6}$/.test(cleanOtp)) {
    return { success: false, error: "Please enter a valid 6-digit numeric OTP." };
  }

  const record = await prisma.otpVerification.findUnique({
    where: { sessionToken },
  });

  if (!record) {
    return { success: false, error: "Invalid verification session. Please request a new OTP." };
  }

  if (record.verified) {
    return { success: false, error: "This OTP has already been used. Please request a fresh OTP." };
  }

  const now = new Date();
  if (now > record.expiresAt) {
    return {
      success: false,
      error: "OTP has expired (valid for 1 minute only). Please click Resend OTP to get a new code.",
    };
  }

  if (record.attempts >= MAX_ATTEMPTS) {
    return {
      success: false,
      error: "Too many incorrect OTP attempts. Please request a new OTP.",
    };
  }

  const enteredHash = hashOtp(cleanOtp);
  if (enteredHash !== record.codeHash) {
    await prisma.otpVerification.update({
      where: { id: record.id },
      data: {
        attempts: { increment: 1 },
        lastAttemptAt: now,
      },
    });
    const remaining = MAX_ATTEMPTS - (record.attempts + 1);
    return {
      success: false,
      error: `Incorrect OTP. ${remaining > 0 ? `${remaining} attempt${remaining > 1 ? "s" : ""} remaining.` : "Please request a new OTP."}`,
    };
  }

  if (!record.familyId) {
    return { success: false, error: "No registered family associated with this verification session." };
  }

  // Atomically mark as verified (prevents replay / race conditions)
  const claimed = await prisma.otpVerification.updateMany({
    where: {
      id: record.id,
      verified: false,
      expiresAt: { gt: now },
    },
    data: {
      verified: true,
      lastAttemptAt: now,
    },
  });

  if (claimed.count === 0) {
    return {
      success: false,
      error: "OTP has expired or already been used. Please request a new OTP.",
    };
  }

  const family = await prisma.family.findUnique({
    where: { id: record.familyId },
    include: {
      sangh: true,
      members: {
        where: { status: "ACTIVE" },
        orderBy: [{ relationship: "asc" }, { createdAt: "asc" }],
      },
    },
  });

  if (!family || family.status !== "ACTIVE") {
    return {
      success: false,
      error: "The family record is currently inactive or archived. Please contact your Sangh desk.",
    };
  }

  await logAuditEvent({
    action: "MEMBER_EMAIL_OTP_VERIFIED",
    entityType: "Family",
    entityId: family.id,
    performedBy: `MEMBER_PORTAL:${maskMobile(record.mobile)}`,
    metadata: {
      familyId: family.familyId,
      sanghPrefix: family.sangh.prefix,
    },
  });

  return {
    success: true,
    sessionToken: record.sessionToken,
    familyData: {
      familyId: family.familyId,
      headName: family.headName,
      mobile: maskMobile(family.mobile),
      address: family.address,
      area: family.area,
      sangh: {
        name: family.sangh.name,
        prefix: family.sangh.prefix,
      },
      members: family.members.map((m) => ({
        id: m.id,
        memberId: m.memberId,
        name: m.name,
        calculatedAge: getMemberCalculatedAge(m),
        gender: m.gender,
        relationship: m.relationship,
        interests: m.interests || [],
      })),
    },
  };
}

// =============================================================================
// LEGACY COMPATIBILITY EXPORTS (used by member-form-actions & test suite)
// =============================================================================

export interface RequestOtpResult {
  success: boolean;
  sessionToken?: string;
  providerConfigured: boolean;
  providerMessage: string;
  demoOtp?: string;
  error?: string;
}

export interface VerifyOtpResult {
  success: boolean;
  sessionToken?: string;
  familySummary?: {
    headName: string;
    sanghName: string;
    sanghPrefix: string;
    currentMemberCount: number;
    currentArea: string;
  };
  error?: string;
}

export async function requestMemberFormOtp(
  rawMobile: string,
  rawHeadName: string
): Promise<RequestOtpResult> {
  const mobile = normalizeMobile(rawMobile);
  const headName = rawHeadName.trim();

  if (!mobile || mobile.length < 10) {
    return {
      success: false,
      providerConfigured: false,
      providerMessage: "",
      error: "Please enter a valid 10-digit registered mobile number.",
    };
  }

  if (!headName || headName.length < 2) {
    return {
      success: false,
      providerConfigured: false,
      providerMessage: "",
      error: "Please enter the Family Head's full name.",
    };
  }

  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const recentRequestsCount = await prisma.otpVerification.count({
    where: {
      mobile,
      createdAt: { gte: oneHourAgo },
    },
  });

  if (recentRequestsCount >= HOURLY_REQUEST_LIMIT) {
    return {
      success: false,
      providerConfigured: false,
      providerMessage: "",
      error: "Too many verification requests. Please wait a few minutes before trying again.",
    };
  }

  const matchingFamilies = await prisma.family.findMany({
    where: {
      normalizedMobile: mobile,
      status: "ACTIVE",
    },
    include: {
      sangh: true,
      members: { where: { status: "ACTIVE" } },
    },
  });

  const matchedFamily = matchingFamilies.find((f) => {
    const fHead = f.headName.toLowerCase().replace(/\s+/g, " ");
    const uHead = headName.toLowerCase().replace(/\s+/g, " ");
    return fHead === uHead || fHead.includes(uHead) || uHead.includes(fHead);
  });

  const { otp, sessionToken } = await createUniqueOtpRecord({
    mobile,
    familyId: matchedFamily ? matchedFamily.id : null,
  });

  if (matchedFamily?.email) {
    await sendMemberOtpEmail({
      to: matchedFamily.email.trim(),
      headName: matchedFamily.headName,
      familyId: matchedFamily.familyId,
      sanghName: matchedFamily.sangh.name,
      otp,
      validSeconds: OTP_EXPIRY_SECONDS,
    }).catch(() => {});

    return {
      success: true,
      sessionToken,
      providerConfigured: true,
      providerMessage: `Verification code sent to your registered email (${maskEmail(matchedFamily.email)}). Valid for 1 minute.`,
    };
  }

  return {
    success: true,
    sessionToken,
    providerConfigured: false,
    providerMessage: "Email/SMS gateway not configured for this record.",
    demoOtp: otp,
  };
}

export async function verifyMemberFormOtp(
  sessionToken: string,
  enteredOtp: string
): Promise<VerifyOtpResult> {
  if (!sessionToken || !enteredOtp) {
    return { success: false, error: "Session token and verification code are required." };
  }

  const record = await prisma.otpVerification.findUnique({
    where: { sessionToken },
  });

  if (!record) {
    return { success: false, error: "Invalid verification session. Please request a new code." };
  }

  if (record.verified) {
    return { success: false, error: "This verification code has already been used." };
  }

  if (new Date() > record.expiresAt) {
    return { success: false, error: "Verification code has expired. Please request a fresh code." };
  }

  if (record.attempts >= MAX_ATTEMPTS) {
    return {
      success: false,
      error: "Too many incorrect attempts. For security, please request a new verification code.",
    };
  }

  const enteredHash = hashOtp(enteredOtp);
  if (enteredHash !== record.codeHash) {
    await prisma.otpVerification.update({
      where: { id: record.id },
      data: { attempts: { increment: 1 } },
    });
    const remaining = MAX_ATTEMPTS - (record.attempts + 1);
    return {
      success: false,
      error: `Incorrect verification code. ${remaining > 0 ? `${remaining} attempts remaining.` : "Please request a new code."}`,
    };
  }

  if (!record.familyId) {
    return {
      success: false,
      error:
        "We could not locate an active registered family matching this mobile number and head of family name. Please check your spelling or contact your local Sangh desk.",
    };
  }

  await prisma.otpVerification.update({
    where: { id: record.id },
    data: { verified: true },
  });

  const family = await prisma.family.findUnique({
    where: { id: record.familyId },
    include: {
      sangh: true,
      members: { where: { status: "ACTIVE" } },
    },
  });

  if (!family || family.status !== "ACTIVE") {
    return {
      success: false,
      error: "The family record is currently inactive or archived. Please contact your Sangh desk.",
    };
  }

  return {
    success: true,
    sessionToken: record.sessionToken,
    familySummary: {
      headName: family.headName,
      sanghName: family.sangh.name,
      sanghPrefix: family.sangh.prefix,
      currentMemberCount: family.members.length,
      currentArea: family.area,
    },
  };
}

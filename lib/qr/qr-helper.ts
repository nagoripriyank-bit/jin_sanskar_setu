import QRCode from "qrcode";
import { getAppBaseUrl } from "@/lib/email/mailer";

export function getPublicMemberAccessUrl(requestOrigin?: string): string {
  const baseUrl = getAppBaseUrl(requestOrigin);
  return `${baseUrl.replace(/\/$/, "")}/member-access`;
}

export function getPublicMemberFormUrl(requestOrigin?: string): string {
  const baseUrl = getAppBaseUrl(requestOrigin);
  return `${baseUrl.replace(/\/$/, "")}/member-form`;
}

export async function generateMemberFormQrCodeDataUrl(url?: string): Promise<string> {
  const targetUrl = url || getPublicMemberFormUrl();
  return await QRCode.toDataURL(targetUrl, {
    width: 400,
    margin: 2,
    color: {
      dark: "#9a3412", // Rich Jin Saffron/Amber brand color
      light: "#ffffff",
    },
    errorCorrectionLevel: "H",
  });
}

export async function generateMemberFormQrCodeSvg(url?: string): Promise<string> {
  const targetUrl = url || getPublicMemberFormUrl();
  return await QRCode.toString(targetUrl, {
    type: "svg",
    margin: 2,
    color: {
      dark: "#9a3412",
      light: "#ffffff",
    },
    errorCorrectionLevel: "H",
  });
}

export async function generateMemberAccessQrCodeDataUrl(url?: string): Promise<string> {
  const targetUrl = url || getPublicMemberAccessUrl();
  return await QRCode.toDataURL(targetUrl, {
    width: 400,
    margin: 2,
    color: {
      dark: "#0f172a",
      light: "#ffffff",
    },
    errorCorrectionLevel: "H",
  });
}

export async function generateMemberAccessQrCodeSvg(url?: string): Promise<string> {
  const targetUrl = url || getPublicMemberAccessUrl();
  return await QRCode.toString(targetUrl, {
    type: "svg",
    margin: 2,
    color: {
      dark: "#0f172a",
      light: "#ffffff",
    },
    errorCorrectionLevel: "H",
  });
}


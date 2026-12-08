/**
 * Verificação server-side de assinaturas do Google Play (Android Publisher API, subscriptionsv2).
 *
 * Configuração:
 *   GOOGLE_PLAY_PACKAGE_NAME            applicationId do app (obrigatório)
 *   GOOGLE_PLAY_SERVICE_ACCOUNT_JSON    JSON da conta de serviço (conteúdo) ou caminho do arquivo
 * Sem isso, a compra é recusada (501). Só em desenvolvimento, ALLOW_UNVERIFIED_PURCHASES=true
 * libera o comportamento antigo (aceitar sem verificar).
 */

import fs from "node:fs";
import { google } from "googleapis";

export class PlayVerificationError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface VerifiedPurchase {
  orderId: string | null;
  productId: string;
  expiresAt: Date | null;
}

const ACTIVE_STATES = new Set(["SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"]);

export function allowUnverified(): boolean {
  return process.env.ALLOW_UNVERIFIED_PURCHASES === "true" && process.env.NODE_ENV !== "production";
}

function credentials(): Record<string, unknown> | null {
  const raw = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw.startsWith("{") ? raw : fs.readFileSync(raw, "utf8"));
  } catch {
    throw new PlayVerificationError(500, "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON inválido");
  }
}

export function isConfigured(): boolean {
  return !!process.env.GOOGLE_PLAY_PACKAGE_NAME && !!process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
}

export async function verifyPlayPurchase(p: {
  packageName: string;
  productId: string;
  purchaseToken: string;
}): Promise<VerifiedPurchase> {
  const expectedPackage = process.env.GOOGLE_PLAY_PACKAGE_NAME;
  const creds = credentials();
  if (!expectedPackage || !creds) {
    throw new PlayVerificationError(501, "Verificação de compras do Google Play não configurada");
  }
  if (p.packageName !== expectedPackage) throw new PlayVerificationError(400, "package_name inválido");

  const auth = new google.auth.GoogleAuth({
    credentials: creds,
    scopes: ["https://www.googleapis.com/auth/androidpublisher"],
  });
  let data;
  try {
    ({ data } = await google
      .androidpublisher({ version: "v3", auth })
      .purchases.subscriptionsv2.get({ packageName: expectedPackage, token: p.purchaseToken }));
  } catch {
    throw new PlayVerificationError(400, "Compra não encontrada ou token inválido no Google Play");
  }

  if (!data.subscriptionState || !ACTIVE_STATES.has(data.subscriptionState)) {
    throw new PlayVerificationError(402, "Assinatura não está ativa no Google Play");
  }
  const item = data.lineItems?.find((l) => l.productId === p.productId);
  if (!item) throw new PlayVerificationError(400, "product_id não corresponde à compra");
  const expiresAt = item.expiryTime ? new Date(item.expiryTime) : null;
  if (expiresAt && expiresAt.getTime() < Date.now()) throw new PlayVerificationError(402, "Assinatura expirada");

  return { orderId: data.latestOrderId ?? null, productId: item.productId!, expiresAt };
}

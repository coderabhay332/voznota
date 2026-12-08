/**
 * Autenticação estrita (JWT com iss/aud/jti + revogação persistente) e limites de taxa.
 */

import crypto from "node:crypto";
import type { Request, RequestHandler } from "express";
import jwt from "jsonwebtoken";
import rateLimit, { type Options } from "express-rate-limit";
import { prisma } from "./db.js";

export const JWT_ISSUER = "voznota-api";
export const JWT_AUDIENCE = "voznota-app";
export const SESSION_TTL_SECONDS = 7 * 86_400;
export const SHORT_TTL_SECONDS = 15 * 60;

export interface TokenClaims {
  sub: string;
  jti: string;
  exp: number;
}

export function signToken(secret: string, userId: string, ttlSeconds = SESSION_TTL_SECONDS): string {
  return jwt.sign({}, secret, {
    subject: userId,
    expiresIn: ttlSeconds,
    algorithm: "HS256",
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    jwtid: crypto.randomUUID(),
  });
}

/** Valida assinatura, emissor, audiência, expiração e presença de sub/jti. Não consulta o banco. */
export function decodeToken(secret: string, token: string): TokenClaims | null {
  try {
    const p = jwt.verify(token, secret, {
      algorithms: ["HS256"],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    if (typeof p === "string" || !p.sub || !p.jti || !p.exp) return null;
    return { sub: p.sub, jti: p.jti, exp: p.exp };
  } catch {
    return null;
  }
}

export async function isRevoked(jti: string): Promise<boolean> {
  return !!(await prisma.revokedToken.findUnique({ where: { jti }, select: { jti: true } }));
}

/** Persiste a revogação (sobrevive a reinícios) e limpa as entradas já expiradas. */
export async function revokeToken(secret: string, token: string): Promise<void> {
  const claims = decodeToken(secret, token);
  if (!claims) return;
  await prisma.revokedToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.revokedToken.upsert({
    where: { jti: claims.jti },
    create: { jti: claims.jti, expiresAt: new Date(claims.exp * 1000) },
    update: {},
  });
}

/** Token válido, não revogado e de usuário que ainda existe. Retorna o id do usuário. */
export async function authenticate(secret: string, token: string): Promise<string | null> {
  const claims = decodeToken(secret, token);
  if (!claims || (await isRevoked(claims.jti))) return null;
  const user = await prisma.user.findUnique({ where: { id: claims.sub }, select: { id: true } });
  return user ? user.id : null;
}

// ---------------------------------------------------------------------------
// Limites de taxa (memória por processo: com várias réplicas, usar um store compartilhado)
// ---------------------------------------------------------------------------

const MIN = 60_000;
const HOUR = 60 * MIN;

type LimiterOpts = Partial<Pick<Options, "skipSuccessfulRequests" | "skip">> & {
  windowMs: number;
  limit: number;
  message: string;
  key?: (req: Request) => string;
};

function limiter(o: LimiterOpts): RequestHandler {
  return rateLimit({
    windowMs: o.windowMs,
    limit: o.limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skipSuccessfulRequests: o.skipSuccessfulRequests,
    skip: o.skip,
    keyGenerator: o.key ?? ((req) => req.ip ?? "unknown"),
    handler: (_req, res) => {
      res.status(429).json({ error: o.message });
    },
  });
}

const userKey = (req: Request) => `u:${(req as Request & { auth?: { sub?: string } }).auth?.sub ?? req.ip}`;
const emailKey = (req: Request) => {
  const e = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 254) : "";
  return `${req.ip}|${e}`;
};

export const limits = {
  /** Teto geral por IP, antes de qualquer rota. */
  global: limiter({ windowMs: MIN, limit: 300, message: "Muitas requisições. Tente novamente em instantes." }),
  /** Cadastro, check_email e reset_password: por IP. */
  authIp: limiter({ windowMs: 15 * MIN, limit: 20, message: "Muitas tentativas. Aguarde alguns minutos." }),
  register: limiter({ windowMs: HOUR, limit: 10, message: "Muitos cadastros deste endereço. Tente mais tarde." }),
  /** Login: conta apenas tentativas que falharam. */
  loginIp: limiter({
    windowMs: 15 * MIN,
    limit: 20,
    skipSuccessfulRequests: true,
    message: "Muitas tentativas de login. Aguarde alguns minutos.",
  }),
  loginAccount: limiter({
    windowMs: 15 * MIN,
    limit: 5,
    skipSuccessfulRequests: true,
    key: emailKey,
    message: "Muitas tentativas de login para esta conta. Aguarde alguns minutos.",
  }),
  /** Por usuário autenticado, depois do JWT. */
  user: limiter({ windowMs: MIN, limit: 600, key: userKey, message: "Muitas requisições. Tente novamente em instantes." }),
  botStart: limiter({
    windowMs: HOUR,
    limit: 15,
    key: userKey,
    skip: (req) => req.body?.action !== "start",
    message: "Limite de entradas de bot por hora atingido.",
  }),
  upload: limiter({ windowMs: 10 * MIN, limit: 20, key: userKey, message: "Muitos uploads. Tente novamente mais tarde." }),
  share: limiter({ windowMs: HOUR, limit: 30, key: userKey, message: "Limite de compartilhamentos por hora atingido." }),
  email: limiter({ windowMs: HOUR, limit: 5, key: userKey, message: "Limite de e-mails por hora atingido." }),
  sensitive: limiter({ windowMs: HOUR, limit: 5, key: userKey, message: "Muitas tentativas. Tente novamente mais tarde." }),
  export: limiter({ windowMs: 10 * MIN, limit: 60, key: userKey, message: "Muitas exportações. Tente novamente mais tarde." }),
  /** Link público de compartilhamento: por IP. */
  publicShare: limiter({ windowMs: MIN, limit: 30, message: "Muitas requisições. Tente novamente em instantes." }),
};

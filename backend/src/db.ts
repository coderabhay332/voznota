import { PrismaClient } from "@prisma/client";

export const prisma = new PrismaClient();

export const PLAN_MINUTES = { free: 300, pro: 1800, team: 6000 } as const;
export type Plan = keyof typeof PLAN_MINUTES;

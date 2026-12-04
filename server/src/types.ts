import type { FastifyRequest } from "fastify";

export type AppUser = {
  id: string;
  name: string;
  username?: string;
  orgId: string;
  role: "OWNER" | "AGENT";
  isActive: boolean;
};

declare module "fastify" {
  interface FastifyRequest {
    user: AppUser;
    session: unknown;
  }
}

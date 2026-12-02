import type { FastifyInstance } from "fastify";
import { prisma } from "../lib/tenant-db";

export async function registerHealthRoutes(app: FastifyInstance) {
  app.get(
    "/api/health",
    {
      schema: {
        tags: ["system"],
        summary: "Liveness plus a real database read",
        response: {
          200: {
            type: "object",
            properties: { status: { type: "string" }, db: { type: "string" }, tenants: { type: "number" } },
          },
          503: {
            type: "object",
            properties: { status: { type: "string" }, db: { type: "string" } },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const [{ count }] = await prisma.$queryRaw<{ count: bigint }[]>`
          SELECT count(*)::bigint AS count FROM "Tenant"`;
        return { status: "ok", db: "ok", tenants: Number(count) };
      } catch (error) {
        request.log.error({ err: error instanceof Error ? error.message : String(error) }, "health check failed");
        return reply.code(503).send({ status: "degraded", db: "unreachable" });
      }
    }
  );
}

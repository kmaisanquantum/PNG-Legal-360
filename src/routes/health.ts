import type { FastifyInstance } from "fastify";
import { Prisma, prisma } from "../lib/tenant-db";

function databaseErrorCode(error: unknown): string {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    if (error.errorCode) return error.errorCode;
    if (/can't reach database server|econnrefused/i.test(error.message)) return "P1001";
    if (/authentication failed/i.test(error.message)) return "P1000";
    return "INIT";
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) return error.code;
  return "UNKNOWN";
}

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
            properties: {
              status: { type: "string" },
              db: { type: "string" },
              code: { type: "string" },
            },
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
        return reply
          .code(503)
          .send({ status: "degraded", db: "unreachable", code: databaseErrorCode(error) });
      }
    }
  );
}

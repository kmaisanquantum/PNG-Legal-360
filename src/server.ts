import path from "node:path";
import Fastify, { type FastifyError } from "fastify";
import fastifyStatic from "@fastify/static";
import { config } from "./lib/config";
import { bearerToken, tokenMatches } from "./lib/auth";
import { Prisma, prisma } from "./lib/tenant-db";
import { registerApi } from "./routes/api";

export function buildServer() {
  const app = Fastify({ logger: { level: config.logLevel }, trustProxy: true });

  app.addHook("onRequest", async (request, reply) => {
    const url = request.raw.url ?? "";
    if (!url.startsWith("/api/") || url.startsWith("/api/health")) return;
    if (!tokenMatches(bearerToken(request.headers.authorization), config.adminToken)) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
  });

  app.register(fastifyStatic, {
    root: path.join(__dirname, "..", "public"),
    prefix: "/",
  });

  app.register(registerApi);

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.validation) {
      return reply.code(400).send({ error: "Invalid request", details: error.validation });
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      // Log the full Prisma error (code, message, target) server-side for
      // debugging, but never send stack traces or internal detail to clients.
      request.log.error(
        { prismaCode: error.code, prismaMessage: error.message, prismaMeta: error.meta },
        "Prisma error"
      );
      if (error.code === "P2002") return reply.code(409).send({ error: "Record already exists" });
      if (error.code === "P2003") return reply.code(400).send({ error: "Referenced record not found" });
      if (error.code === "P2010" || error.code === "P2028") {
        return reply.code(500).send({ error: "Database error" });
      }
      return reply.code(500).send({ error: "Internal server error" });
    }
    const status = error.statusCode ?? 500;
    if (status >= 500) {
      request.log.error({ err: error.message }, "request failed");
    }
    return reply.code(status).send({ error: status >= 500 ? "Internal server error" : error.message });
  });

  app.setNotFoundHandler((request, reply) => {
    if ((request.raw.url ?? "").startsWith("/api/")) {
      return reply.code(404).send({ error: "Not found" });
    }
    return reply.sendFile("index.html");
  });

  return app;
}

async function main() {
  const app = buildServer();
  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down");
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

if (require.main === module) void main();

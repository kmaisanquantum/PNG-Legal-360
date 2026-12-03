import path from "node:path";
import Fastify, { type FastifyError } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyCookie from "@fastify/cookie";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyMultipart from "@fastify/multipart";
import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import { config } from "./lib/config";
import { bearerToken, resolveApiKey, resolveAuthToken } from "./lib/auth";
import { HttpError } from "./lib/errors";
import { Prisma, prisma, withTenant } from "./lib/tenant-db";
import { registerApi } from "./routes";

const PUBLIC_PREFIXES = [
  "/api/health",
  "/api/auth/login",
  "/api/auth/password/forgot",
  "/api/auth/password/reset",
  "/api/onboarding",
  "/api/plans",
  "/api/platform",
  "/api/integrations/payments/webhook",
  "/api/integrations/payments/webhook/",
  "/api/integrations/signatures/webhook",
  "/api/files/signed",
  "/api/documents/signed",
  "/api/docs",
  "/api/openapi.json",
];

function isPublic(url: string): boolean {
  return PUBLIC_PREFIXES.some((prefix) => url.startsWith(prefix));
}

export function buildServer() {
  const app = Fastify({
    logger: { level: config.logLevel, redact: ["req.headers.authorization", "req.headers.cookie"] },
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  });

  app.decorateRequest("auth", null);

  app.register(fastifyCookie);
  app.register(fastifyRateLimit, {
    global: true,
    max: 600,
    timeWindow: "1 minute",
    allowList: (request) => request.url.startsWith("/api/health"),
  });
  app.register(fastifyMultipart, {
    limits: { fileSize: config.uploadMaxBytes, files: 1 },
  });
  app.register(fastifySwagger, {
    openapi: {
      info: {
        title: "DeepsLegal360 API",
        description:
          "Multi-tenant legal practice management and billing API for Papua New Guinea law firms. " +
          "Money is integer toea (PGK). GST, trust and court rules are tenant-configurable.",
        version: "1.0.0",
      },
      servers: [{ url: config.appUrl }],
      components: {
        securitySchemes: {
          cookieAuth: { type: "apiKey", in: "cookie", name: config.cookieName },
          bearerAuth: { type: "http", scheme: "bearer" },
          apiKeyAuth: { type: "apiKey", in: "header", name: "x-api-key" },
        },
      },
    },
  });
  app.register(fastifySwaggerUi, { routePrefix: "/api/docs" });

  app.addHook("onRequest", async (request, reply) => {
    const url = request.raw.url ?? "";
    if (!url.startsWith("/api/") || isPublic(url)) return;

    let auth = null;
    const bearer = bearerToken(request.headers.authorization);
    if (bearer) {
      auth = (await resolveAuthToken(bearer)) ?? (await resolveApiKey(bearer));
    }
    if (!auth) {
      const apiKeyHeader = request.headers["x-api-key"];
      if (typeof apiKeyHeader === "string") auth = await resolveApiKey(apiKeyHeader);
    }
    if (!auth) {
      const cookie = request.cookies?.[config.cookieName];
      if (cookie) auth = await resolveAuthToken(cookie);
    }
    if (!auth) return reply.code(401).send({ error: "Unauthorized" });
    if (auth.tenant.status !== "ACTIVE") {
      return reply.code(403).send({ error: "Firm account suspended" });
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && !url.startsWith("/api/auth/") && !url.startsWith("/api/subscription") && !url.startsWith("/api/support")) {
      const subscription = await withTenant(auth.tenantId, (tx) =>
        tx.subscription.findFirst({ where: { tenantId: auth.tenantId }, orderBy: { createdAt: "desc" } })
      );
      if (subscription?.status === "TRIAL" && subscription.trialEndsAt && subscription.trialEndsAt < new Date()) {
        return reply.code(402).send({ error: "Trial has expired. Choose a plan to continue.", code: "TRIAL_EXPIRED" });
      }
      if (subscription?.status === "SUSPENDED" || subscription?.status === "CANCELLED") {
        return reply.code(403).send({ error: "Subscription is not active", code: "SUBSCRIPTION_INACTIVE" });
      }
    }
    request.auth = auth;
  });

  app.register(fastifyStatic, {
    root: path.join(__dirname, "..", "public"),
    prefix: "/",
  });

  app.register(registerApi);

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof HttpError) {
      return reply
        .code(error.status)
        .send({ error: error.message, code: error.code, details: error.details });
    }
    if (error.validation) {
      return reply.code(400).send({ error: "Invalid request", details: error.validation });
    }
    if (error.statusCode === 429) {
      const reset = Number(reply.getHeader("retry-after") ?? reply.getHeader("x-ratelimit-reset"));
      if (Number.isFinite(reset) && reset > 0) {
        const minutes = Math.ceil(reset / 60);
        const wait =
          reset >= 60
            ? `${minutes} minute${minutes === 1 ? "" : "s"}`
            : `${Math.ceil(reset)} seconds`;
        return reply.code(429).send({
          error: `Too many requests. Try again in ${wait}.`,
          retryAfter: Math.ceil(reset),
        });
      }
      return reply.code(429).send({ error: "Too many requests. Try again later." });
    }
    if (error instanceof Prisma.PrismaClientInitializationError) {
      request.log.error(
        { prismaCode: error.errorCode, prismaMessage: error.message },
        "database unavailable"
      );
      return reply
        .code(503)
        .send({ error: "Database unavailable", code: "DATABASE_UNAVAILABLE" });
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      request.log.error(
        { prismaCode: error.code, prismaMessage: error.message, prismaMeta: error.meta },
        "Prisma error"
      );
      if (error.code === "P2002") return reply.code(409).send({ error: "Record already exists" });
      if (error.code === "P2003") return reply.code(400).send({ error: "Referenced record not found" });
      return reply.code(500).send({ error: "Internal server error" });
    }
    const status = error.statusCode ?? 500;
    if (status >= 500) {
      request.log.error({ err: error.message, stack: error.stack }, "request failed");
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

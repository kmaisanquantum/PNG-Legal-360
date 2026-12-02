import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTenant } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { badRequest, notFound } from "../lib/errors";
import { parse, zUuid } from "../lib/validation";
import { audit, toJson } from "./helpers";
import { decideStep, normaliseSteps, runEscalations, startWorkflow } from "../services/workflows";

const ENTITY_TYPES = ["MATTER_OPEN", "MATTER_CLOSE", "DOCUMENT_REVIEW", "BILLING_APPROVAL", "TRUST_APPROVAL"] as const;
const ROLES = ["ADMIN", "PARTNER", "LAWYER", "PARALEGAL", "FINANCE", "CLIENT"] as const;

export async function registerWorkflowRoutes(app: FastifyInstance) {
  app.get("/api/workflows/definitions", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "workflow:read");
    const query = request.query as Record<string, unknown>;
    const definitions = await withTenant(ctx.tenantId, (tx) =>
      tx.workflowDefinition.findMany({
        where: { ...(query.entityType ? { entityType: String(query.entityType) as never } : {}) },
        orderBy: { name: "asc" },
      })
    );
    return { definitions };
  });

  app.post("/api/workflows/definitions", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "workflow:write");
    const body = parse(
      z.object({
        name: z.string().min(1).max(160),
        entityType: z.enum(ENTITY_TYPES),
        steps: z
          .array(
            z.object({
              name: z.string().min(1).max(160),
              approverRole: z.enum(ROLES).optional(),
              assigneeId: zUuid.optional(),
              dueDays: z.number().int().min(0).max(365).optional(),
            })
          )
          .min(1)
          .max(20),
      }),
      request.body
    );
    const steps = normaliseSteps(body.steps);
    const definition = await withTenant(ctx.tenantId, async (tx) => {
      const created = await tx.workflowDefinition.create({
        data: {
          tenantId: ctx.tenantId,
          name: body.name,
          entityType: body.entityType,
          steps: toJson(steps),
        },
      });
      await audit(tx, request, "WORKFLOW_DEFINITION_CREATED", "WorkflowDefinition", created.id, {
        name: body.name,
        entityType: body.entityType,
      });
      return created;
    });
    return reply.code(201).send({ definition });
  });

  app.get("/api/workflows/instances", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "workflow:read");
    const query = request.query as Record<string, unknown>;
    const instances = await withTenant(ctx.tenantId, (tx) =>
      tx.workflowInstance.findMany({
        where: {
          ...(query.entityType ? { entityType: String(query.entityType) as never } : {}),
          ...(query.entityId ? { entityId: String(query.entityId) } : {}),
          ...(query.status ? { status: String(query.status) as never } : {}),
        },
        include: { steps: { orderBy: { stepNo: "asc" } } },
        orderBy: { createdAt: "desc" },
        take: 200,
      })
    );
    return { instances };
  });

  app.get<{ Params: { id: string } }>("/api/workflows/instances/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "workflow:read");
    const instance = await withTenant(ctx.tenantId, (tx) =>
      tx.workflowInstance.findFirst({
        where: { id: request.params.id },
        include: { steps: { orderBy: { stepNo: "asc" } } },
      })
    );
    if (!instance) throw notFound("Workflow instance not found");
    return { instance };
  });

  app.post("/api/workflows/instances", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "workflow:write");
    const body = parse(
      z.object({
        definitionId: zUuid.optional(),
        entityType: z.enum(ENTITY_TYPES),
        entityId: zUuid,
        context: z.record(z.string(), z.unknown()).optional(),
      }),
      request.body
    );
    const instance = await withTenant(ctx.tenantId, async (tx) => {
      const created = await startWorkflow(tx, ctx, body);
      if (!created) throw badRequest("No active workflow definition for this entity type");
      await audit(tx, request, "WORKFLOW_STARTED", "WorkflowInstance", created.id, {
        entityType: body.entityType,
        entityId: body.entityId,
      });
      return created;
    });
    return reply.code(201).send({ instance });
  });

  app.post<{ Params: { id: string } }>("/api/workflows/steps/:id/decide", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "workflow:write");
    const body = parse(
      z.object({ decision: z.enum(["APPROVE", "REJECT"]), comment: z.string().max(2000).optional() }),
      request.body
    );
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const decided = await decideStep(tx, ctx, request.params.id, body.decision, body.comment);
      await audit(tx, request, `WORKFLOW_STEP_${body.decision}`, "WorkflowStep", request.params.id, {
        instanceId: decided.instance.id,
        comment: body.comment ?? null,
        applied: decided.applied,
      });
      return decided;
    });
    return result;
  });

  app.post("/api/workflows/run-escalations", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "workflow:write");
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const escalated = await runEscalations(tx, ctx);
      await audit(tx, request, "WORKFLOW_ESCALATIONS_RUN", "WorkflowInstance", null, escalated);
      return escalated;
    });
    return result;
  });

  app.get("/api/workflows/my-queue", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "workflow:read");
    const steps = await withTenant(ctx.tenantId, (tx) =>
      tx.workflowStep.findMany({
        where: {
          status: "PENDING",
          OR: [{ assigneeId: ctx.userId ?? undefined }, { approverRole: ctx.role }],
        },
        include: { instance: true },
        orderBy: { createdAt: "asc" },
        take: 100,
      })
    );
    return { steps };
  });
}

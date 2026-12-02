import type { Prisma, WorkflowEntity } from "@prisma/client";
import type { TenantTx } from "../lib/tenant-db";
import type { AuthContext } from "../lib/auth";
import { badRequest, forbidden, notFound } from "../lib/errors";
import { notify } from "../routes/helpers";

export interface WorkflowStepInput {
  name: string;
  approverRole?: string;
  assigneeId?: string;
  dueDays?: number;
}

export function normaliseSteps(raw: unknown): WorkflowStepInput[] {
  if (!Array.isArray(raw) || raw.length === 0) throw badRequest("A workflow needs at least one step");
  return raw.map((step) => {
    if (!step || typeof step !== "object") throw badRequest("Invalid workflow step");
    const row = step as Record<string, unknown>;
    if (typeof row.name !== "string" || row.name.length === 0) throw badRequest("Each step needs a name");
    return {
      name: row.name,
      approverRole: typeof row.approverRole === "string" ? row.approverRole : undefined,
      assigneeId: typeof row.assigneeId === "string" ? row.assigneeId : undefined,
      dueDays: typeof row.dueDays === "number" ? row.dueDays : undefined,
    };
  });
}

async function notifyStep(tx: TenantTx, tenantId: string, step: WorkflowStepInput, title: string) {
  if (step.assigneeId) {
    await notify(tx, {
      tenantId,
      userId: step.assigneeId,
      type: "APPROVAL",
      title,
      body: `Step: ${step.name}`,
    });
    return;
  }
  if (step.approverRole) {
    const members = await tx.membership.findMany({ where: { role: step.approverRole as never, active: true } });
    for (const member of members) {
      await notify(tx, {
        tenantId,
        userId: member.userId,
        type: "APPROVAL",
        title,
        body: `Step: ${step.name}`,
      });
    }
  }
}

export async function startWorkflow(
  tx: TenantTx,
  ctx: AuthContext,
  input: {
    definitionId?: string;
    entityType: WorkflowEntity;
    entityId: string;
    context?: Record<string, unknown>;
  }
) {
  const definition = input.definitionId
    ? await tx.workflowDefinition.findFirst({ where: { id: input.definitionId, active: true } })
    : await tx.workflowDefinition.findFirst({ where: { entityType: input.entityType, active: true } });
  if (!definition) return null;
  if (definition.entityType !== input.entityType) throw badRequest("Definition does not match the entity type");
  const steps = normaliseSteps(definition.steps);
  const dueFor = (days?: number) =>
    days === undefined ? null : new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const firstDue = dueFor(steps[0].dueDays);

  const instance = await tx.workflowInstance.create({
    data: {
      tenantId: ctx.tenantId,
      definitionId: definition.id,
      entityType: input.entityType,
      entityId: input.entityId,
      status: "IN_PROGRESS",
      currentStep: 0,
      context: (input.context ?? {}) as Prisma.InputJsonValue,
      initiatedBy: ctx.userId,
      dueAt: firstDue,
      steps: {
        create: steps.map((step, index) => ({
          tenantId: ctx.tenantId,
          stepNo: index + 1,
          name: step.name,
          approverRole: (step.approverRole as never) ?? null,
          assigneeId: step.assigneeId ?? null,
          dueAt: dueFor(step.dueDays),
        })),
      },
    },
    include: { steps: true },
  });
  await notifyStep(tx, ctx.tenantId, steps[0], `Approval required: ${definition.name}`);
  return instance;
}

async function applySideEffect(
  tx: TenantTx,
  ctx: AuthContext,
  instance: { entityType: WorkflowEntity; entityId: string; context: unknown }
) {
  const context = (instance.context ?? {}) as Record<string, unknown>;
  if (instance.entityType === "MATTER_OPEN") {
    await tx.matter.update({ where: { id: instance.entityId }, data: { status: "OPEN", openedAt: new Date() } });
  } else if (instance.entityType === "MATTER_CLOSE") {
    await tx.matter.update({
      where: { id: instance.entityId },
      data: {
        status: "CLOSED",
        closedAt: new Date(),
        closureSummary: typeof context.summary === "string" ? context.summary : null,
      },
    });
  } else if (instance.entityType === "BILLING_APPROVAL") {
    const invoice = await tx.invoice.findFirst({ where: { id: instance.entityId } });
    if (invoice) {
      if (invoice.createdBy && invoice.createdBy === ctx.userId) {
        throw forbidden("The bill creator cannot approve it (maker-checker)");
      }
      await tx.invoice.update({
        where: { id: invoice.id },
        data: { status: "APPROVED", approvedBy: ctx.userId, approvedAt: new Date() },
      });
    }
  } else if (instance.entityType === "DOCUMENT_REVIEW") {
    const document = await tx.document.findFirst({ where: { id: instance.entityId } });
    if (document && typeof context.visibility === "string") {
      await tx.document.update({
        where: { id: document.id },
        data: { visibility: context.visibility as never },
      });
    }
  }
}

export async function decideStep(
  tx: TenantTx,
  ctx: AuthContext,
  stepId: string,
  decision: "APPROVE" | "REJECT",
  comment?: string
) {
  const step = await tx.workflowStep.findFirst({ where: { id: stepId } });
  if (!step) throw notFound("Workflow step not found");
  const instance = await tx.workflowInstance.findFirst({ where: { id: step.instanceId }, include: { steps: true } });
  if (!instance) throw notFound("Workflow instance not found");
  if (!["IN_PROGRESS", "ESCALATED"].includes(instance.status)) throw badRequest("Workflow is not active");
  if (step.status !== "PENDING") throw badRequest("Step has already been decided");
  if (step.stepNo !== instance.currentStep + 1) throw badRequest("This is not the current step");

  if (step.assigneeId && step.assigneeId !== ctx.userId && ctx.role !== "ADMIN") {
    throw forbidden("This step is assigned to another user");
  }
  if (step.approverRole && step.approverRole !== ctx.role && ctx.role !== "ADMIN") {
    throw forbidden(`This step requires the ${step.approverRole} role`);
  }

  if (decision === "REJECT") {
    await tx.workflowStep.update({
      where: { id: step.id },
      data: { status: "REJECTED", decision: "REJECT", comment: comment ?? null, decidedAt: new Date() },
    });
    const rejected = await tx.workflowInstance.update({
      where: { id: instance.id },
      data: { status: "REJECTED", completedAt: new Date() },
    });
    if (instance.initiatedBy) {
      await notify(tx, {
        tenantId: ctx.tenantId,
        userId: instance.initiatedBy,
        type: "APPROVAL",
        title: "Workflow rejected",
        body: comment ?? undefined,
      });
    }
    return { instance: rejected, step, applied: false };
  }

  await tx.workflowStep.update({
    where: { id: step.id },
    data: { status: "APPROVED", decision: "APPROVE", comment: comment ?? null, decidedAt: new Date() },
  });
  const nextIndex = instance.currentStep + 1;
  if (nextIndex < instance.steps.length) {
    const nextStep = instance.steps.find((s) => s.stepNo === nextIndex + 1);
    const updated = await tx.workflowInstance.update({
      where: { id: instance.id },
      data: {
        currentStep: nextIndex,
        status: "IN_PROGRESS",
        dueAt: nextStep?.dueAt ?? null,
      },
    });
    if (nextStep) {
      await notifyStep(
        tx,
        ctx.tenantId,
        { name: nextStep.name, approverRole: nextStep.approverRole ?? undefined, assigneeId: nextStep.assigneeId ?? undefined },
        "Approval required"
      );
    }
    return { instance: updated, step, applied: false };
  }

  await applySideEffect(tx, ctx, instance);
  const approved = await tx.workflowInstance.update({
    where: { id: instance.id },
    data: { status: "APPROVED", currentStep: instance.steps.length, completedAt: new Date() },
  });
  if (instance.initiatedBy) {
    await notify(tx, {
      tenantId: ctx.tenantId,
      userId: instance.initiatedBy,
      type: "APPROVAL",
      title: "Workflow approved",
      body: comment ?? undefined,
    });
  }
  return { instance: approved, step, applied: true };
}

export async function runEscalations(tx: TenantTx, ctx: AuthContext) {
  const instances = await tx.workflowInstance.findMany({
    where: { status: "IN_PROGRESS", dueAt: { lt: new Date() } },
    include: { steps: true },
  });
  let escalated = 0;
  for (const instance of instances) {
    const current = instance.steps.find((s) => s.stepNo === instance.currentStep + 1);
    if (!current) continue;
    await notifyStep(
      tx,
      ctx.tenantId,
      {
        name: current.name,
        approverRole: current.approverRole ?? undefined,
        assigneeId: current.assigneeId ?? undefined,
      },
      `Overdue approval: ${current.name}`
    );
    await tx.workflowInstance.update({ where: { id: instance.id }, data: { status: "ESCALATED" } });
    await tx.workflowStep.update({
      where: { id: current.id },
      data: { dueAt: new Date(Date.now() + 24 * 60 * 60 * 1000) },
    });
    escalated += 1;
  }
  return { escalated };
}

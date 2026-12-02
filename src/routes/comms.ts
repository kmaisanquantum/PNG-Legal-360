import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTenant } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { getMatterOrThrow, visibleMatterIds } from "../lib/access";
import { badRequest, notFound } from "../lib/errors";
import { parse, zEmail, zUuid } from "../lib/validation";
import { sendEmail } from "../lib/mailer";
import { audit, notify } from "./helpers";

function icalDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function icalEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
}

export async function registerCommsRoutes(app: FastifyInstance) {
  app.get("/api/notifications", async (request) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) return { notifications: [], unread: 0 };
    const notifications = await withTenant(ctx.tenantId, (tx) =>
      tx.notification.findMany({ where: { userId: ctx.userId! }, orderBy: { createdAt: "desc" }, take: 200 })
    );
    return { notifications, unread: notifications.filter((n) => !n.readAt).length };
  });

  app.post<{ Params: { id: string } }>("/api/notifications/:id/read", async (request) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) throw badRequest("Session required");
    await withTenant(ctx.tenantId, (tx) =>
      tx.notification.updateMany({ where: { id: request.params.id, userId: ctx.userId! }, data: { readAt: new Date() } })
    );
    return { ok: true };
  });

  app.post("/api/notifications/read-all", async (request) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) throw badRequest("Session required");
    const result = await withTenant(ctx.tenantId, (tx) =>
      tx.notification.updateMany({ where: { userId: ctx.userId!, readAt: null }, data: { readAt: new Date() } })
    );
    return { updated: result.count };
  });

  app.get("/api/messages", async (request) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) throw badRequest("Session required");
    const box = String((request.query as Record<string, unknown>).box ?? "inbox");
    const messages = await withTenant(ctx.tenantId, (tx) =>
      tx.message.findMany({
        where: box === "sent" ? { senderId: ctx.userId! } : { recipientId: ctx.userId! },
        orderBy: { createdAt: "desc" },
        take: 200,
      })
    );
    return { messages };
  });

  app.post("/api/messages", async (request, reply) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) throw badRequest("Session required");
    const body = parse(
      z.object({
        recipientId: zUuid,
        matterId: zUuid.optional(),
        threadId: zUuid.optional(),
        body: z.string().min(1).max(8000),
      }),
      request.body
    );
    const message = await withTenant(ctx.tenantId, async (tx) => {
      const recipient = await tx.membership.findFirst({ where: { userId: body.recipientId, active: true } });
      if (!recipient) throw notFound("Recipient is not a member of this firm");
      if (body.matterId) await getMatterOrThrow(tx, ctx, body.matterId, "VIEW");
      const created = await tx.message.create({
        data: {
          tenantId: ctx.tenantId,
          senderId: ctx.userId!,
          recipientId: body.recipientId,
          matterId: body.matterId ?? null,
          threadId: body.threadId ?? null,
          body: body.body,
        },
      });
      await notify(tx, {
        tenantId: ctx.tenantId,
        userId: body.recipientId,
        type: "INFO",
        title: "New internal message",
        body: body.body.slice(0, 200),
        link: "#/messages",
      });
      await audit(tx, request, "MESSAGE_SENT", "Message", created.id, { recipientId: body.recipientId });
      return created;
    });
    return reply.code(201).send({ message });
  });

  app.post<{ Params: { id: string } }>("/api/messages/:id/read", async (request) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) throw badRequest("Session required");
    await withTenant(ctx.tenantId, (tx) =>
      tx.message.updateMany({
        where: { id: request.params.id, recipientId: ctx.userId! },
        data: { readAt: new Date() },
      })
    );
    return { ok: true };
  });

  app.get("/api/meetings", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:read");
    const ids = await withTenant(ctx.tenantId, (tx) => visibleMatterIds(tx, ctx));
    const meetings = await withTenant(ctx.tenantId, (tx) =>
      tx.meeting.findMany({
        where: { ...(ids === null ? {} : { OR: [{ matterId: { in: ids } }, { matterId: null }] }) },
        orderBy: { startsAt: "asc" },
        take: 300,
      })
    );
    return { meetings };
  });

  app.post("/api/meetings", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({
        matterId: zUuid.optional(),
        title: z.string().min(1).max(240),
        startsAt: z.coerce.date(),
        endsAt: z.coerce.date(),
        location: z.string().max(240).optional(),
        attendees: z.array(z.string().max(200)).max(100).optional(),
        notes: z.string().max(4000).optional(),
      }),
      request.body
    );
    if (body.endsAt <= body.startsAt) throw badRequest("Meeting must end after it starts");
    const meeting = await withTenant(ctx.tenantId, async (tx) => {
      if (body.matterId) await getMatterOrThrow(tx, ctx, body.matterId, "EDIT");
      const created = await tx.meeting.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: body.matterId ?? null,
          title: body.title,
          startsAt: body.startsAt,
          endsAt: body.endsAt,
          location: body.location ?? null,
          attendees: body.attendees ?? [],
          notes: body.notes ?? null,
          createdBy: ctx.userId,
        },
      });
      for (const attendee of body.attendees ?? []) {
        if (/^[0-9a-f-]{36}$/i.test(attendee)) {
          const member = await tx.membership.findFirst({ where: { userId: attendee, active: true } });
          if (member) {
            await notify(tx, {
              tenantId: ctx.tenantId,
              userId: attendee,
              type: "INFO",
              title: `Meeting: ${body.title}`,
              body: body.startsAt.toISOString(),
              link: "#/calendar",
            });
          }
        }
      }
      await audit(tx, request, "MEETING_CREATED", "Meeting", created.id, { title: body.title });
      return created;
    });
    return reply.code(201).send({ meeting });
  });

  app.delete<{ Params: { id: string } }>("/api/meetings/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    await withTenant(ctx.tenantId, async (tx) => {
      const meeting = await tx.meeting.findFirst({ where: { id: request.params.id } });
      if (!meeting) throw notFound("Meeting not found");
      await tx.meeting.delete({ where: { id: meeting.id } });
      await audit(tx, request, "MEETING_DELETED", "Meeting", meeting.id, {});
    });
    return { ok: true };
  });

  app.get("/api/emails", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "client:read");
    const emails = await withTenant(ctx.tenantId, (tx) =>
      tx.emailLog.findMany({ orderBy: { createdAt: "desc" }, take: 200 })
    );
    return { emails };
  });

  app.post("/api/emails/send", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "client:write");
    const body = parse(
      z.object({
        to: zEmail,
        subject: z.string().min(1).max(200),
        body: z.string().min(1).max(20_000),
        matterId: zUuid.optional(),
        clientId: zUuid.optional(),
      }),
      request.body
    );
    const result = await sendEmail({ to: body.to, subject: body.subject, text: body.body });
    const log = await withTenant(ctx.tenantId, async (tx) => {
      if (body.matterId) await getMatterOrThrow(tx, ctx, body.matterId, "VIEW");
      const created = await tx.emailLog.create({
        data: {
          tenantId: ctx.tenantId,
          toAddress: body.to,
          subject: body.subject,
          body: body.body,
          status: result.status,
          error: result.error ?? null,
          sentAt: result.status === "SENT" ? new Date() : null,
          createdBy: ctx.userId,
        },
      });
      if (body.clientId) {
        await tx.communicationLog.create({
          data: {
            tenantId: ctx.tenantId,
            clientId: body.clientId,
            matterId: body.matterId ?? null,
            channel: "EMAIL",
            direction: "OUTBOUND",
            subject: body.subject,
            body: body.body,
            occurredAt: new Date(),
            createdBy: ctx.userId,
          },
        });
      }
      await audit(tx, request, "EMAIL_SENT", "EmailLog", created.id, { to: body.to, status: result.status });
      return created;
    });
    return reply.code(201).send({ email: log, delivery: result });
  });

  app.get("/api/calendar.ics", async (request, reply) => {
    const ctx = requireAuth(request);
    const now = new Date();
    const { diary, meetings } = await withTenant(ctx.tenantId, async (tx) => {
      let matterIds: string[] | null = null;
      if (ctx.role === "CLIENT" && ctx.userId) {
        const link = await tx.clientPortalLink.findFirst({ where: { userId: ctx.userId, active: true } });
        const matters = link ? await tx.matter.findMany({ where: { clientId: link.clientId }, select: { id: true } }) : [];
        matterIds = matters.map((m) => m.id);
      } else {
        matterIds = await visibleMatterIds(tx, ctx);
      }
      const diaryRows = await tx.courtDiaryEntry.findMany({
        where: {
          status: "SCHEDULED",
          ...(matterIds === null ? {} : { OR: [{ matterId: { in: matterIds } }, { matterId: null }] }),
        },
        orderBy: { scheduledAt: "asc" },
        take: 500,
      });
      const meetingRows = await tx.meeting.findMany({
        where: { ...(matterIds === null ? {} : { OR: [{ matterId: { in: matterIds } }, { matterId: null }] }) },
        orderBy: { startsAt: "asc" },
        take: 500,
      });
      return { diary: diaryRows, meetings: meetingRows };
    });

    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//DeepsLegal360//Legal Diary//EN",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH",
      `X-WR-CALNAME:${icalEscape(ctx.tenant.name)}`,
    ];
    for (const entry of diary) {
      lines.push(
        "BEGIN:VEVENT",
        `UID:diary-${entry.id}@deepslegal360`,
        `DTSTAMP:${icalDate(now)}`,
        `DTSTART:${icalDate(entry.scheduledAt)}`,
        `DTEND:${icalDate(new Date(entry.scheduledAt.getTime() + 60 * 60 * 1000))}`,
        `SUMMARY:${icalEscape(entry.title)}`,
        `DESCRIPTION:${icalEscape(`${entry.type}${entry.notes ? " — " + entry.notes : ""}`)}`,
        ...(entry.location ? [`LOCATION:${icalEscape(entry.location)}`] : []),
        "END:VEVENT"
      );
    }
    for (const meeting of meetings) {
      lines.push(
        "BEGIN:VEVENT",
        `UID:meeting-${meeting.id}@deepslegal360`,
        `DTSTAMP:${icalDate(now)}`,
        `DTSTART:${icalDate(meeting.startsAt)}`,
        `DTEND:${icalDate(meeting.endsAt)}`,
        `SUMMARY:${icalEscape(meeting.title)}`,
        ...(meeting.location ? [`LOCATION:${icalEscape(meeting.location)}`] : []),
        ...(meeting.notes ? [`DESCRIPTION:${icalEscape(meeting.notes)}`] : []),
        "END:VEVENT"
      );
    }
    lines.push("END:VCALENDAR");
    reply.header("content-type", "text/calendar; charset=utf-8");
    reply.header("content-disposition", 'attachment; filename="deepslegal360.ics"');
    return reply.send(lines.join("\r\n"));
  });

  app.get("/api/appointments", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:read");
    const appointments = await withTenant(ctx.tenantId, (tx) =>
      tx.appointmentRequest.findMany({ orderBy: { preferredAt: "asc" }, take: 200 })
    );
    return { appointments };
  });

  app.patch<{ Params: { id: string } }>("/api/appointments/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({ status: z.enum(["REQUESTED", "CONFIRMED", "DECLINED", "COMPLETED", "CANCELLED"]), response: z.string().max(2000).optional() }),
      request.body
    );
    const appointment = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.appointmentRequest.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Appointment not found");
      const updated = await tx.appointmentRequest.update({
        where: { id: existing.id },
        data: { status: body.status, response: body.response ?? existing.response },
      });
      await audit(tx, request, "APPOINTMENT_UPDATED", "AppointmentRequest", updated.id, body);
      return updated;
    });
    return { appointment };
  });

  app.get("/api/enquiries", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:read");
    const enquiries = await withTenant(ctx.tenantId, (tx) =>
      tx.enquiry.findMany({ orderBy: { createdAt: "desc" }, take: 200 })
    );
    return { enquiries };
  });

  app.patch<{ Params: { id: string } }>("/api/enquiries/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({ status: z.enum(["OPEN", "IN_PROGRESS", "ANSWERED", "CLOSED"]), response: z.string().max(5000).optional() }),
      request.body
    );
    const enquiry = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.enquiry.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Enquiry not found");
      const updated = await tx.enquiry.update({
        where: { id: existing.id },
        data: { status: body.status, response: body.response ?? existing.response, respondedAt: new Date() },
      });
      await audit(tx, request, "ENQUIRY_UPDATED", "Enquiry", updated.id, { status: body.status });
      return updated;
    });
    return { enquiry };
  });
}

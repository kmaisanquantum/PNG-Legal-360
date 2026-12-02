import type { Document } from "@prisma/client";
import type { TenantTx } from "../lib/tenant-db";
import type { AuthContext } from "../lib/auth";
import { forbidden, notFound } from "../lib/errors";
import { getMatterOrThrow } from "../lib/access";

export function mergeTemplate(
  body: string,
  context: Record<string, string>
): { text: string; missing: string[] } {
  const missing = new Set<string>();
  const text = body.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_match, key: string) => {
    const value = context[key];
    if (value === undefined || value === null) {
      missing.add(key);
      return "";
    }
    return String(value);
  });
  return { text, missing: [...missing] };
}

/** Loads a document and enforces matter, role and share permissions. */
export async function getDocumentOrThrow(
  tx: TenantTx,
  auth: AuthContext,
  documentId: string,
  level: "VIEW" | "EDIT" = "VIEW"
): Promise<Document> {
  const document = await tx.document.findFirst({ where: { id: documentId } });
  if (!document) throw notFound("Document not found");

  if (auth.role === "CLIENT") {
    if (!auth.userId) throw forbidden("No portal access");
    const link = await tx.clientPortalLink.findFirst({ where: { userId: auth.userId, active: true } });
    if (!link) throw forbidden("No portal access");
    const share = await tx.documentShare.findFirst({ where: { documentId: document.id, clientId: link.clientId } });
    let ownsMatter = false;
    if (document.matterId) {
      const matter = await tx.matter.findFirst({ where: { id: document.matterId } });
      ownsMatter = Boolean(matter && matter.clientId === link.clientId);
    }
    if (document.visibility !== "CLIENT" && !share) throw forbidden("Document is not shared with the client");
    if (document.matterId && !ownsMatter && !share) throw forbidden("Document belongs to another client");
    return document;
  }

  if (document.matterId) {
    await getMatterOrThrow(tx, auth, document.matterId, level);
  }

  if (document.visibility === "RESTRICTED") {
    const privileged = auth.role === "ADMIN" || auth.role === "PARTNER";
    const creator = document.createdBy && document.createdBy === auth.userId;
    const share = auth.userId
      ? await tx.documentShare.findFirst({ where: { documentId: document.id, userId: auth.userId } })
      : null;
    if (!privileged && !creator && !share) throw forbidden("Document is restricted");
  }

  return document;
}

export async function canClientDownload(
  tx: TenantTx,
  auth: AuthContext,
  documentId: string
): Promise<boolean> {
  if (auth.role !== "CLIENT" || !auth.userId) return true;
  const link = await tx.clientPortalLink.findFirst({ where: { userId: auth.userId, active: true } });
  if (!link) return false;
  const share = await tx.documentShare.findFirst({ where: { documentId, clientId: link.clientId } });
  return share ? share.canDownload : true;
}

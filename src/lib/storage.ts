import { execFile } from "node:child_process";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "./config";
import { sign, verifySignature } from "./crypto";
import { badRequest } from "./errors";

const ROOT = path.resolve(config.storageDir);

function safeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(-120) || "file";
}

function objectPath(key: string): string {
  const resolved = path.resolve(ROOT, key);
  if (resolved !== ROOT && !resolved.startsWith(ROOT + path.sep)) {
    throw badRequest("Invalid storage key");
  }
  return resolved;
}

export interface StoredObject {
  key: string;
  sizeBytes: number;
  checksum: string;
}

export async function saveObject(
  tenantId: string,
  filename: string,
  data: Buffer
): Promise<StoredObject> {
  const key = `${tenantId}/${randomUUID()}-${safeName(filename)}`;
  const target = objectPath(key);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, data);
  const { createHash } = await import("node:crypto");
  return {
    key,
    sizeBytes: data.byteLength,
    checksum: createHash("sha256").update(data).digest("hex"),
  };
}

export async function readObject(key: string): Promise<Buffer> {
  return readFile(objectPath(key));
}

export async function deleteObject(key: string): Promise<void> {
  try {
    await unlink(objectPath(key));
  } catch {
    // Missing objects are already deleted from the caller's perspective.
  }
}

export function signedDownloadToken(key: string, tenantId: string, ttlSeconds = config.signedUrlTtlSeconds): string {
  const payload = Buffer.from(
    JSON.stringify({ key, tenantId, exp: Date.now() + ttlSeconds * 1000 })
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function verifyDownloadToken(token: string): { key: string; tenantId: string } {
  const [payload, signature] = token.split(".");
  if (!payload || !signature || !verifySignature(payload, signature)) {
    throw badRequest("Invalid or expired download link");
  }
  const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    key: string;
    tenantId: string;
    exp: number;
  };
  if (!parsed.exp || parsed.exp < Date.now()) throw badRequest("Download link has expired");
  return { key: parsed.key, tenantId: parsed.tenantId };
}

export interface ScanResult {
  status: "CLEAN" | "INFECTED" | "ERROR" | "SKIPPED";
  detail: string;
}

/** Runs the configured scanner against a stored object. Exit 0 is clean, 1 is infected. */
export async function scanObject(key: string): Promise<ScanResult> {
  if (!config.virusScanCommand) {
    return { status: "SKIPPED", detail: "No VIRUS_SCAN_CMD configured" };
  }
  try {
    await promisify(execFile)(config.virusScanCommand, [objectPath(key)], { timeout: 30_000 });
    return { status: "CLEAN", detail: "Scanner exited 0" };
  } catch (error) {
    const err = error as { code?: number | string; stderr?: string; message?: string };
    if (err.code === 1) {
      return { status: "INFECTED", detail: (err.stderr ?? err.message ?? "Scanner reported a threat").slice(0, 1000) };
    }
    return { status: "ERROR", detail: (err.stderr ?? err.message ?? "Scanner failed").slice(0, 1000) };
  }
}

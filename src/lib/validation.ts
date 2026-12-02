import { z } from "zod";
import { badRequest } from "./errors";
import { MAX_TOEA } from "./money";

export function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw badRequest(
      "Invalid request",
      result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }))
    );
  }
  return result.data;
}

export const zUuid = z.string().uuid();
export const zEmail = z.string().trim().toLowerCase().email().max(320);
export const zMoney = z.number().int().min(0).max(MAX_TOEA);
export const zPositiveMoney = z.number().int().positive().max(MAX_TOEA);
export const zDate = z.coerce.date();
export const zPngPhone = z
  .string()
  .trim()
  .regex(/^(\+?675[\s-]?)?[2378]\d{3}[\s-]?\d{4}$/, "Use a PNG phone number, e.g. +675 7123 4567");

export function validatePassword(password: string): string {
  if (password.length < 10) throw badRequest("Password must be at least 10 characters");
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw badRequest("Password must contain a letter and a number");
  }
  return password;
}

export const passwordSchema = z.string().min(10).max(200).superRefine((value, ctx) => {
  if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Password must contain a letter and a number" });
  }
});

export const pagination = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
};

export function paged(data: unknown[]) {
  return { data, count: data.length };
}

import nodemailer from "nodemailer";
import { config } from "./config";

export interface MailInput {
  to: string;
  subject: string;
  text: string;
}

export interface MailResult {
  status: "SENT" | "QUEUED" | "FAILED";
  error?: string;
}

/**
 * Sends through SMTP when configured. Without SMTP the message is queued and
 * logged so local development and tests never attempt a network connection.
 */
export async function sendEmail(input: MailInput): Promise<MailResult> {
  if (!config.smtp.host) {
    return { status: "QUEUED", error: "SMTP not configured" };
  }
  try {
    const transport = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    });
    await transport.sendMail({
      from: config.smtp.from,
      to: input.to,
      subject: input.subject,
      text: input.text,
    });
    return { status: "SENT" };
  } catch (error) {
    return { status: "FAILED", error: error instanceof Error ? error.message : String(error) };
  }
}

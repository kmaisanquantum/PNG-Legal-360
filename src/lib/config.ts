import "dotenv/config";

function optional(name: string, fallback = ""): string {
  return process.env[name] ?? fallback;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function bool(name: string, fallback = false): boolean {
  const v = process.env[name];
  if (v === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

const nodeEnv = process.env.NODE_ENV ?? "development";

export const config = {
  nodeEnv,
  isProduction: nodeEnv === "production",
  host: process.env.HOST ?? "0.0.0.0",
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: required("DATABASE_URL"),
  logLevel: process.env.LOG_LEVEL ?? "info",

  // Legacy direct-API credentials; the browser console uses a separate login.
  adminToken: optional("ADMIN_TOKEN", "dev-platform-token"),
  platformToken: optional("PLATFORM_ADMIN_TOKEN", optional("ADMIN_TOKEN", "dev-platform-token")),
  platformAdminEmail: optional("PLATFORM_ADMIN_EMAIL", "kmaisan@dspng.tech"),
  platformAdminPassword: optional("PLATFORM_ADMIN_PASSWORD"),

  sessionSecret: optional("SESSION_SECRET", "dev-only-session-secret-change-me-32-chars"),
  sessionTtlHours: Number(process.env.SESSION_TTL_HOURS ?? 12),
  cookieName: "dl360_session",
  appUrl: optional("APP_URL", `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, ""),
  trustedOrigins: optional("TRUSTED_ORIGINS", "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean),

  storageDir: optional("STORAGE_DIR", "./storage"),
  virusScanCommand: optional("VIRUS_SCAN_CMD"),
  uploadMaxBytes: Number(process.env.UPLOAD_MAX_BYTES ?? 25 * 1024 * 1024),
  signedUrlTtlSeconds: Number(process.env.SIGNED_URL_TTL_SECONDS ?? 300),

  smtp: {
    host: optional("SMTP_HOST"),
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: bool("SMTP_SECURE", false),
    user: optional("SMTP_USER"),
    pass: optional("SMTP_PASS"),
    from: optional("SMTP_FROM", "no-reply@deepslegal.pg"),
  },

  ai: {
    provider: optional("AI_PROVIDER", "mock"),
    apiKey: optional("AI_API_KEY"),
    baseUrl: optional("AI_BASE_URL", "https://api.openai.com/v1"),
    model: optional("AI_MODEL", "gpt-4o-mini"),
    maxOutputTokens: Number(process.env.AI_MAX_OUTPUT_TOKENS ?? 800),
  },

  payments: {
    provider: optional("PAYMENT_PROVIDER", "stub"),
    webhookSecret: optional("PAYMENT_WEBHOOK_SECRET", "dev-webhook-secret"),
  },

  esignature: {
    provider: optional("ESIGNATURE_PROVIDER", "stub"),
    webhookSecret: optional("ESIGNATURE_WEBHOOK_SECRET", "dev-esign-secret"),
  },

  seedDemo: bool("SEED_DEMO", false),

  onboardingToken: optional("ONBOARDING_TOKEN"),
  trialDays: Number(process.env.TRIAL_DAYS ?? 14),
  defaultGstRateBps: Number(process.env.DEFAULT_GST_RATE_BPS ?? 1000),
};

export type AppConfig = typeof config;

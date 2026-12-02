import type { FastifyInstance } from "fastify";
import { registerHealthRoutes } from "./health";
import { registerAuthRoutes } from "./auth";
import { registerTenantRoutes } from "./tenant";
import { registerClientRoutes } from "./clients";
import { registerLawyerRoutes } from "./lawyers";
import { registerMatterRoutes } from "./matters";
import { registerDiaryRoutes } from "./diary";
import { registerFileRoutes } from "./files";
import { registerBillingRoutes } from "./billing";
import { registerTrustRoutes } from "./trust";

export async function registerApi(app: FastifyInstance) {
  await registerHealthRoutes(app);
  await registerAuthRoutes(app);
  await registerTenantRoutes(app);
  await registerClientRoutes(app);
  await registerLawyerRoutes(app);
  await registerMatterRoutes(app);
  await registerDiaryRoutes(app);
  await registerFileRoutes(app);
  await registerBillingRoutes(app);
  await registerTrustRoutes(app);
}

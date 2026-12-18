import { PRODUCT_HOME_ENV_NAMES } from "@t3tools/shared/productHome";

import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";

// Agents inside a managed T3 service inherit its home and launcher context; CI has neither.
for (const name of [
  ...PRODUCT_HOME_ENV_NAMES,
  "T3_BOOT_SERVICE_UNIT",
  SERVICE_LAUNCHER_CONTEXT_ENV,
]) {
  delete process.env[name];
}

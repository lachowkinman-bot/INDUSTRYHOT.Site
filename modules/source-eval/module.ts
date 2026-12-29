// The source-eval module: its pages and the api paths the web process proxies to the api.
import { defineModule } from "@aihot/contracts/modules";

export const SOURCE_EVAL_MODULE = defineModule({
  name: "source-eval",
  adminPages: [{ path: "admin/source-eval", file: "web/admin.tsx" }],
  apiPaths: [/^\/api\/admin\/source-eval(?:\/|$)/],
});

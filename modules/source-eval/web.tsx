import { defineWebModule } from "@aihot/web/modules";

export const sourceEvalWeb = defineWebModule({
  name: "source-eval",
  admin: {
    content: [{ to: "/admin/source-eval", label: "信源检索评估" }],
  },
});

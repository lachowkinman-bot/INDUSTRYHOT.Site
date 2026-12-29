// What the site's modules add to the web pages (site/modules/index.ts).
import type { WebModule } from "@aihot/web/modules";
import { sourceEvalWeb } from "../../modules/source-eval/web.tsx";

export const WEB_MODULES: readonly WebModule[] = [sourceEvalWeb];

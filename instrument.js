import * as Sentry from "@sentry/node";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, ".env") });

const dsn = String(process.env.SENTRY_DSN || "").trim();

if (dsn) {
  const environment =
    String(process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || "development").trim() ||
    "development";
  const isProduction = environment === "production";

  Sentry.init({
    dsn,
    environment,
    release: String(process.env.SENTRY_RELEASE || "").trim() || undefined,
    sendDefaultPii: false,
    tracesSampleRate: isProduction ? 0.1 : 1.0,
    enableLogs: true,
  });
}

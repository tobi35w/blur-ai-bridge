import "./instrument.js";
import * as Sentry from "@sentry/node";
import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { assessConversation } from './lib/judgePipeline.js';
import { registerChatRoutes } from './routes/chatRoutes.js';
import { registerFeedbackRoutes } from './routes/feedbackRoutes.js';
import { registerFinalizeRoute } from './routes/finalizeRoute.js';
import { registerChallengeRoute } from './routes/challengeRoute.js';
import { createAccessPolicy, protectedPaths, budgetedDependencies, canonicalAccessPath } from './lib/accessPolicy.js';
import { createSessionService } from './lib/sessionService.js';
import { registerSessionRoutes } from './routes/sessionRoutes.js';
import { createAchievementService } from './lib/achievementService.js';
import { createTaskMetrics } from './lib/taskMetrics.js';
import { createEntitlementService } from './lib/entitlements.js';
import { registerAccountRoutes } from './routes/accountRoutes.js';
import { createBillingService } from './lib/billingService.js';
import { registerBillingRoutes } from './routes/billingRoutes.js';
import { createTrainingService } from './lib/trainingService.js';
import { registerTrainingRoutes } from './routes/trainingRoutes.js';

import { createSupabaseBridgeClient } from "./lib/supabase.js";
import { createCorsOptions, securityHeadersMiddleware } from "./lib/httpSecurity.js";
import { registerJudgeRoute } from "./routes/judgeRoute.js";
import { registerTranscribeRoute } from "./routes/transcribeRoute.js";
import { loadRoleplayCatalog, roleplayConfig } from "./lib/roleplay.js";
import { createModelProvider } from "./lib/modelProvider.js";
import { createTranscriptionProvider } from "./lib/transcriptionProvider.js";
import { createTranscribeRelay } from "./lib/transcribeRelay.js";
import { createTranscriptPolisher } from "./lib/transcriptPolish.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, ".env") });
const roleplaySettings = roleplayConfig();
const roleplayCatalog = roleplaySettings.retrievalEnabled
  ? loadRoleplayCatalog(roleplaySettings.catalogPath ? path.resolve(__dirname, roleplaySettings.catalogPath) : "")
  : null;

function parsePositiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

const app = express();
app.disable("x-powered-by");
if (process.env.BRIDGE_TRUST_PROXY === "1") {
  app.set("trust proxy", 1);
}
const corsOptions = createCorsOptions(process.env);
app.use(cors(corsOptions));
app.use(securityHeadersMiddleware);
app.use(
  express.json({
    limit: "256kb",
    verify: (req, _res, buf) => {
      const requestPath = canonicalAccessPath(String(req.originalUrl ?? req.url ?? "").split("?")[0]);
      if (requestPath === "/billing/webhook") {
        req.rawBody = buf;
      }
    },
  }),
);
app.use((req, res, next) => {
  const requestPath = canonicalAccessPath(req.path);
  const route = protectedPaths.has(requestPath) || ['/healthz', '/readyz', '/metricsz'].includes(requestPath) ? requestPath : 'other';
  const method = ['GET', 'POST', 'OPTIONS'].includes(req.method) ? req.method : 'OTHER';
  const routeKey = `${method} ${route}`;
  const stats = ensureRouteMetric(routeKey);
  const startedAt = Date.now();
  stats.active += 1;
  stats.peakActive = Math.max(stats.peakActive, stats.active);

  let finished = false;
  const record = () => {
    if (finished) return;
    finished = true;
    const elapsedMs = Date.now() - startedAt;
    stats.active = Math.max(0, stats.active - 1);
    stats.total += 1;
    stats.lastMs = elapsedMs;
    stats.lastStatus = res.statusCode;
    stats.avgMs =
      stats.total === 1
        ? elapsedMs
        : ((stats.avgMs * (stats.total - 1)) + elapsedMs) / stats.total;
    if (res.statusCode >= 500 || !res.writableFinished) stats.errors += 1;
  };
  res.once("finish", record);
  res.once("close", record);

  next();
});

const PORT = process.env.PORT || 8787;
const SUPABASE_URL = process.env.SUPABASE_URL || process.env.EXPO_PUBLIC_SUPABASE_URL || "";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY || "";
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const DEFAULT_CHAT_OPTIONS = {
  num_predict: 220,
  temperature: 0.7,
  top_p: 0.9
};
const modelProvider = createModelProvider({ defaultOptions: DEFAULT_CHAT_OPTIONS });
const transcriptionProvider = createTranscriptionProvider();
const transcribeRelay = createTranscribeRelay({ corsOptions });
const transcriptPolisher = createTranscriptPolisher({
  complete: modelProvider.complete,
  model: modelProvider.chatModel,
});
const {
  hasSupabaseConfig,
  hasSupabaseAdminConfig,
  supabaseRest,
  supabaseAdminRest,
  getUserIdFromRequest,
} = createSupabaseBridgeClient({
  supabaseUrl: SUPABASE_URL,
  supabaseAnonKey: SUPABASE_ANON_KEY,
  supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
});
const BRIDGE_STARTED_AT = new Date().toISOString();
const taskMetrics = createTaskMetrics();
const MAX_CONCURRENT_LLM_REQUESTS = parsePositiveInt(process.env.BRIDGE_MAX_CONCURRENT_LLM, 80);
const bridgeMetrics = {
  requests: {},
  llm: {
    limit: MAX_CONCURRENT_LLM_REQUESTS,
    active: 0,
    peakActive: 0,
    accepted: 0,
    rejected: 0,
    completed: 0,
    failed: 0,
    avgMs: 0,
    lastMs: 0
  }
};

function ensureRouteMetric(key) {
  if (!bridgeMetrics.requests[key]) {
    bridgeMetrics.requests[key] = {
      active: 0,
      peakActive: 0,
      total: 0,
      errors: 0,
      avgMs: 0,
      lastMs: 0,
      lastStatus: null
    };
  }
  return bridgeMetrics.requests[key];
}

function snapshotBridgeMetrics() {
  const routeEntries = Object.entries(bridgeMetrics.requests)
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, 12)
    .map(([route, stats]) => ({
      route,
      active: stats.active,
      peak_active: stats.peakActive,
      total: stats.total,
      errors: stats.errors,
      avg_ms: Math.round(stats.avgMs),
      last_ms: stats.lastMs,
      last_status: stats.lastStatus
    }));

  return {
    started_at: BRIDGE_STARTED_AT,
    now: new Date().toISOString(),
    llm: {
      limit: bridgeMetrics.llm.limit,
      active: bridgeMetrics.llm.active,
      peak_active: bridgeMetrics.llm.peakActive,
      accepted: bridgeMetrics.llm.accepted,
      rejected: bridgeMetrics.llm.rejected,
      completed: bridgeMetrics.llm.completed,
      failed: bridgeMetrics.llm.failed,
      avg_ms: Math.round(bridgeMetrics.llm.avgMs),
      last_ms: bridgeMetrics.llm.lastMs
    },
    routes: routeEntries,
    tasks: taskMetrics.snapshot()
  };
}

async function withLlmCapacity(label, task) {
  const llm = bridgeMetrics.llm;
  if (llm.active >= llm.limit) {
    llm.rejected += 1;
    const error = new Error(
      `Bridge overloaded: concurrent LLM limit (${llm.limit}) reached for ${label}`
    );
    error.statusCode = 503;
    error.code = "BRIDGE_OVERLOADED";
    throw error;
  }

  llm.active += 1;
  llm.accepted += 1;
  llm.peakActive = Math.max(llm.peakActive, llm.active);
  const startedAt = Date.now();

  try {
    return await taskMetrics.measure(label, task);
  } catch (error) {
    llm.failed += 1;
    throw error;
  } finally {
    const elapsedMs = Date.now() - startedAt;
    llm.completed += 1;
    llm.lastMs = elapsedMs;
    llm.avgMs =
      llm.completed === 1
        ? elapsedMs
        : ((llm.avgMs * (llm.completed - 1)) + elapsedMs) / llm.completed;
    llm.active = Math.max(0, llm.active - 1);
  }
}

app.get("/healthz", (_req, res) => {
  const saturated = bridgeMetrics.llm.active >= bridgeMetrics.llm.limit;
  return res.status(saturated ? 429 : 200).json({
    ok: !saturated,
    service: "blur-ai-bridge",
    ai_provider: modelProvider.name,
    ai_transport: modelProvider.transport,
    ai_worker_mode: modelProvider.workerMode,
    chat_model: modelProvider.chatModel,
    judge_model: modelProvider.judgeModel,
    started_at: BRIDGE_STARTED_AT,
    llm_active: bridgeMetrics.llm.active,
    llm_limit: bridgeMetrics.llm.limit
  });
});

let readiness = null;
app.get("/readyz", async (_req, res) => {
  const configured = modelProvider.isConfigured() && hasSupabaseConfig() && hasSupabaseAdminConfig();
  if (!readiness || Date.now() - readiness.checked > 10000) {
    let version = 0;
    if (configured) {
      try { version = Number(await supabaseAdminRest({ path: '/rest/v1/rpc/blur_schema_version', method: 'POST', body: {} })); } catch {}
    }
    readiness = { checked: Date.now(), version };
  }
  const ok = configured && readiness.version >= 5;
  return res.status(ok ? 200 : 503).json({ ok, service: 'blur-ai-bridge', protocol_version: 5, schema_version: readiness.version, capabilities: ok ? ['durable_sessions', 'authenticated_ai', 'trusted_assessments', 'subscription_tiers', 'reply_credits', 'admin_testing', 'paid_training', 'subscriber_ranks', 'reality_mode', 'feature_previews'] : [], code: ok ? null : 'SERVICE_NOT_READY' });
});

const aiDependencies = { model: modelProvider.judgeModel, complete: modelProvider.complete, judgeTimeoutMs: modelProvider.judgeTimeoutMs, timeoutMs: modelProvider.judgeTimeoutMs, withCapacity: withLlmCapacity, recordUsage: taskMetrics.recordUsage };
const callJudgeLLM = (input, reserveAiBudget) => assessConversation(input, budgetedDependencies({ reserveAiBudget }, aiDependencies));


async function completeOnboardingIfNeeded({ userId, sessionId, scenarioSlug, token }) {
  if (String(scenarioSlug || "") !== "say-something-onboarding") return;
  if (!sessionId) return;

  if (!hasSupabaseAdminConfig()) {
    await supabaseRest({
      path: "/rest/v1/rpc/complete_onboarding",
      method: "POST",
      token,
      body: { p_session_id: sessionId }
    });
    return;
  }

  await supabaseAdminRest({
    path: `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`,
    method: "PATCH",
    body: {
      onboarding_done: true,
      onboarding_step: 1,
      onboarding_last_session_id: sessionId
    },
    prefer: "return=minimal"
  });
}



const entitlements = createEntitlementService({ supabaseAdminRest });
const billing = createBillingService({ supabaseAdminRest });
const training = createTrainingService({ supabaseAdminRest, entitlements });
const sessions = createSessionService({ supabaseRest, supabaseAdminRest, getUserIdFromRequest, entitlements, training });
app.use(createAccessPolicy({ getUserIdFromRequest, supabaseAdminRest, entitlements }));
registerAccountRoutes(app, { entitlements, billing, metrics: snapshotBridgeMetrics, supabaseAdminRest });
registerBillingRoutes(app, { billing });
registerTrainingRoutes(app, { training });
registerSessionRoutes(app, { sessions });
const syncAchievements = createAchievementService({ supabaseRest, supabaseAdminRest });
app.post('/achievements/sync', async (req, res) => {
  try { return res.json(await syncAchievements({ userId: req.userId, token: String(req.headers.authorization).replace(/^Bearer\s+/i,'') })); }
  catch { return res.status(503).json({ error: 'Achievements could not refresh. Your earned progress is saved.' }); }
});

registerJudgeRoute(app, { callJudgeLLM, sessions });
registerTranscribeRoute(app, {
  transcribeAudio: transcriptionProvider.transcribe,
  issueRelayTicket: transcribeRelay.issueRelayTicket,
  issueStreamToken: transcriptionProvider.issueStreamToken,
  polishTranscript: transcriptPolisher.polish,
  withCapacity: withLlmCapacity,
});
registerFeedbackRoutes(app, { dependencies: aiDependencies, getUserIdFromRequest, supabaseAdminRest, sessions, training });

registerChallengeRoute(app, { getUserIdFromRequest, supabaseRest, supabaseAdminRest, dependencies: aiDependencies });

registerFinalizeRoute(app, { getUserIdFromRequest, supabaseRest, supabaseAdminRest, callJudgeLLM, completeOnboardingIfNeeded, syncAchievements, sessions, training });

registerChatRoutes(app, { complete: modelProvider.complete, withCapacity: withLlmCapacity, measureTask: taskMetrics.measure, recordUsage: taskMetrics.recordUsage, model: modelProvider.chatModel, maxModel: modelProvider.maxChatModel, options: DEFAULT_CHAT_OPTIONS, roleplaySettings, roleplayCatalog, sessions });

Sentry.setupExpressErrorHandler(app);

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Blur AI bridge running on http://0.0.0.0:${PORT}`);
});
transcribeRelay.attachToServer(server);
const shutdown = async () => {
  transcribeRelay.close();
  server.close();
  await modelProvider.close();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

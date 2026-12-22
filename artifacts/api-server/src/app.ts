import express, { type ErrorRequestHandler, type Express } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import path from "path";
import { fileURLToPath } from "url";
import router from "./routes";
import webhookRouter from "./routes/webhook";
import { logger } from "./lib/logger";

const app: Express = express();

app.use(
  pinoHttp({
    logger,
    // Successful polling and page-load requests are routine and can flood
    // PM2 logs. Keep failed requests visible without recording every 2xx/3xx.
    customLogLevel(_req, res, error) {
      if (error || res.statusCode >= 500) return "error";
      if (res.statusCode >= 400) return "warn";
      return "silent";
    },
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use((req, res, next) => {
  const requestId = (req as typeof req & { id?: string }).id;
  if (requestId) res.setHeader("x-request-id", requestId);
  next();
});
app.use(cors({ origin: true, credentials: true }));
app.use(cookieParser());
const flowWriteJsonParser = express.json({ limit: "5mb" });
const campaignWriteJsonParser = express.json({ limit: "10mb" });
app.use((req, res, next) => {
  const isFlowCreate = req.method === "POST" && req.path === "/api/flows";
  const isFlowUpdate = req.method === "PUT" && /^\/api\/flows\/[^/]+$/.test(req.path);
  const isCampaignCreate = req.method === "POST" && req.path === "/api/campaigns";
  if (isCampaignCreate) return campaignWriteJsonParser(req, res, next);
  if (isFlowCreate || isFlowUpdate) return flowWriteJsonParser(req, res, next);
  next();
});
// Imported chatbot graphs commonly exceed Express's 100 KB JSON default.
// 512 KB accommodates imported graphs while keeping individual writes bounded.
app.use(express.json({
  limit: "512kb",
  verify(req, _res, buffer) {
    (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
  },
}));
app.use(express.urlencoded({ extended: true }));
const bodyParserErrorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (err?.type === "entity.too.large") {
    res.status(413).json({
      error: "Request body too large. Campaign CSV uploads are limited to 10 MB, flow edits to 5 MB, and other JSON requests to 512 KB.",
    });
    return;
  }
  next(err);
};
app.use(bodyParserErrorHandler);

// API routes
app.use("/api", router);
// Accept the webhook at the root path as well as /api/webhook. Meta callback
// URLs are commonly configured without the API prefix, and both paths are
// safe because webhookRouter contains only Meta's verification/event handlers.
app.use(webhookRouter);

// Serve React frontend static files
// __dirname = <root>/artifacts/api-server/dist
// ../../../ → dist → api-server → artifacts → workspace root
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDist = path.resolve(__dirname, "../../../artifacts/airavata/dist/public");

app.use(express.static(frontendDist));

// SPA fallback – any non-API route returns index.html
app.get("/{*path}", (_req, res) => {
  res.sendFile(path.join(frontendDist, "index.html"));
});

export default app;

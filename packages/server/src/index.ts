import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import { createApp } from "./app.js";
import { openStorage } from "./storage.js";
import { PricingCatalog } from "./pricing.js";
import { startAlertLoop } from "./alerts.js";

const port = Number(process.env.PORT ?? 8787);

const db = await openStorage();
const pricing = await new PricingCatalog(db).load();
const app = createApp({ db, pricing, apiKey: process.env.TOKENLENS_API_KEY });

// Serve the built dashboard when present (packages/web/dist).
const here = path.dirname(fileURLToPath(import.meta.url));
const webDist = path.resolve(here, "../../web/dist");
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api/")) return next();
    res.sendFile(path.join(webDist, "index.html"));
  });
}

// Budget-breach alert evaluator (webhooks). 0 disables.
const alertIntervalMs = Number(process.env.TOKENLENS_ALERT_INTERVAL_MS ?? 60_000);
if (alertIntervalMs > 0) {
  startAlertLoop(db, alertIntervalMs, {
    warnAt: Number(process.env.TOKENLENS_ALERT_WARN_AT ?? 0.85),
  });
}

app.listen(port, () => {
  console.log(`TokenLens listening on http://localhost:${port} (backend: ${db.dialect})`);
});

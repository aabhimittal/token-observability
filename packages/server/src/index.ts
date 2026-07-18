import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import { createApp } from "./app.js";
import { openDb } from "./db.js";

const port = Number(process.env.PORT ?? 8787);
const dbPath = process.env.TOKENLENS_DB ?? "tokenlens.db";

const db = openDb(dbPath);
const app = createApp({ db, apiKey: process.env.TOKENLENS_API_KEY });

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

app.listen(port, () => {
  console.log(`TokenLens listening on http://localhost:${port} (db: ${dbPath})`);
});

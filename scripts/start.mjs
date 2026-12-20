import { runService } from "../server/http-server.js";
if (process.env.NODE_ENV !== "production") await import("./migrate-sqlite.mjs");
runService();

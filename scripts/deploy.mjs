#!/usr/bin/env node
/**
 * Guarded production deploy.
 *
 * Why this exists: two outages came from deploying by hand.
 * - A build made outside a checkout with `.env` shipped without NEXT_PUBLIC_WANA_DSN
 *   (NEXT_PUBLIC_* is inlined at build time), so error reporting silently stopped.
 * - Code that needed a new column was deployed before its D1 migration was applied,
 *   so every event creation failed.
 *
 * Steps (stops at the first failure):
 *   1. Load `.env` and require CLOUDFLARE_ACCOUNT_ID and NEXT_PUBLIC_APP_URL, so the
 *      target account is never picked implicitly by the wrangler login.
 *   2. Validate NEXT_PUBLIC_WANA_DSN (Wana needs the numeric project id in the path).
 *      Pass --allow-missing-wana to deploy without error reporting on purpose.
 *   3. Apply pending remote D1 migrations. Migrations must stay additive so the
 *      currently running code keeps working until the new version is live.
 *   4. Build and deploy with OpenNext.
 *   5. Smoke-test the deployed origin (top page, MCP initialize, Wana tunnel).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const KNOWN_FLAGS = new Set(["--allow-missing-wana", "--help", "-h"]);
// pnpm forwards a literal "--" (`pnpm run deploy -- --allow-missing-wana`), so drop the separator itself.
const args = new Set(process.argv.slice(2).filter((a) => a !== "--"));
const unknown = [...args].filter((a) => !KNOWN_FLAGS.has(a));
// Reject anything unexpected before touching production: a typo must never deploy.
if (args.has("--help") || args.has("-h") || unknown.length > 0) {
    if (unknown.length > 0) console.error(`[deploy] unknown argument(s): ${unknown.join(" ")}`);
    console.log("Usage: pnpm run deploy [--allow-missing-wana]");
    process.exit(unknown.length > 0 ? 1 : 0);
}
const allowMissingWana = args.has("--allow-missing-wana");
const root = resolve(import.meta.dirname, "..");

function fail(message) {
    console.error(`\n[deploy] ${message}`);
    process.exit(1);
}

function loadDotEnv(path) {
    if (!existsSync(path)) return {};
    const values = {};
    for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
        // Accept the same shapes dotenv (used by Next.js) does: `export ` prefixes and trailing
        // ` # comments` on unquoted values, so this script sees the values the build will see.
        const line = raw.trim().replace(/^export\s+/, "");
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        let value = line.slice(eq + 1).trim();
        if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
        else value = value.replace(/\s+#.*$/, "");
        values[line.slice(0, eq).trim()] = value;
    }
    return values;
}

// Explicit environment variables win over `.env`, matching Next.js precedence.
const env = { ...loadDotEnv(resolve(root, ".env")), ...process.env };

function requireVar(name) {
    const value = env[name]?.trim();
    if (!value) fail(`${name} is not set. Put it in .env (see .env.example) or export it.`);
    return value;
}

function checkWanaDsn() {
    const dsn = env.NEXT_PUBLIC_WANA_DSN?.trim();
    if (!dsn) {
        if (allowMissingWana) {
            console.warn("[deploy] NEXT_PUBLIC_WANA_DSN is not set; deploying without error reporting.");
            return;
        }
        fail("NEXT_PUBLIC_WANA_DSN is not set, so production errors would not be reported. "
            + "Set it in .env, or pass --allow-missing-wana if that is intended.");
    }
    let url;
    try {
        url = new URL(dsn);
    } catch {
        fail("NEXT_PUBLIC_WANA_DSN is not a valid URL.");
    }
    const projectId = url.pathname.replace(/^\/+|\/+$/g, "");
    if (!url.username || !/^\d+$/.test(projectId)) {
        fail("NEXT_PUBLIC_WANA_DSN must look like https://<publicKey>@<host>/<numericProjectId>. "
            + "Wana rejects slug project ids with 400 \"Missing project ID\".");
    }
}

function run(label, command, commandArgs) {
    console.log(`\n[deploy] ${label}`);
    const result = spawnSync(command, commandArgs, { cwd: root, env, stdio: "inherit" });
    if (result.status !== 0) fail(`${label} failed (exit ${result.status ?? result.signal}).`);
}

async function smokeTest(origin) {
    const checks = [
        ["top page", () => fetch(origin, { redirect: "manual" }), (s) => s >= 200 && s < 400],
        ["MCP initialize", () => fetch(`${origin}/api/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0", id: 1, method: "initialize",
                params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "deploy-smoke", version: "0" } },
            }),
        }), (s) => s === 200],
    ];
    if (env.NEXT_PUBLIC_WANA_DSN?.trim()) {
        // A deliberately invalid envelope: 400 means the tunnel is configured, 501 means the DSN was not built in.
        checks.push(["Wana tunnel", () => fetch(`${origin}/api/wana/envelope`, {
            method: "POST", headers: { "content-type": "text/plain" }, body: "{}\n{}",
        }), (s) => s === 400]);
    }
    let failed = false;
    for (const [name, request, ok] of checks) {
        try {
            const res = await request();
            await res.body?.cancel();
            const passed = ok(res.status);
            failed ||= !passed;
            console.log(`[deploy]   ${passed ? "ok  " : "FAIL"} ${name} (${res.status})`);
        } catch (error) {
            failed = true;
            console.log(`[deploy]   FAIL ${name} (${error instanceof Error ? error.message : error})`);
        }
    }
    if (failed) fail("Smoke test failed. Check the logs, and roll back with `pnpm exec wrangler rollback` if needed.");
}

const accountId = requireVar("CLOUDFLARE_ACCOUNT_ID");
const origin = requireVar("NEXT_PUBLIC_APP_URL").replace(/\/+$/, "");
checkWanaDsn();
console.log(`[deploy] account ${accountId} -> ${origin}`);

run("Apply pending D1 migrations", "pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "DB", "--remote"]);
run("Build", "pnpm", ["exec", "opennextjs-cloudflare", "build"]);
run("Deploy", "pnpm", ["exec", "opennextjs-cloudflare", "deploy"]);
await smokeTest(origin);
console.log("\n[deploy] done");

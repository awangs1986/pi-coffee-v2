import {githubOAuthOptions} from './github-oauth.js';
import { readFileSync } from "node:fs";
import { parseUserRoutes, type IdentityOptions } from "./identity.js";
import { WebServer, type TlsMaterial } from "./server.js";
import {restartOptions} from './restart.js';
import {rollbackOptions} from './release-rollback.js';
import {releaseAgentIds} from '../../plugin/agents/builtins.js';

const tls = loadTls();
const server = new WebServer({
  pluginPolicyFile:process.env.PI_COFFEE_PLUGIN_POLICY_FILE,
  pluginOperators:process.env.PI_COFFEE_PLUGIN_OPERATORS?.split(',').map(s=>s.trim()),
  maintenanceOperators:process.env.PI_COFFEE_MAINTENANCE_OPERATORS?.split(',').map(s=>s.trim()),
  maintenanceFile:process.env.PI_COFFEE_MAINTENANCE_FILE,
  releaseCenterFile:process.env.PI_COFFEE_RELEASE_CENTER_FILE,
  rollback:rollbackOptions(),
  onShutdown:event=>console.info(JSON.stringify(event)),
  agentIds:releaseAgentIds,
  restart:restartOptions(),
  githubOAuth:githubOAuthOptions(),
  releaseDir:process.env.PI_COFFEE_RELEASE_DIR??process.cwd(),
  host: envString("PI_COFFEE_WEB_BIND", "127.0.0.1"),
  port: envNumber("PI_COFFEE_WEB_PORT", 3000),
  hostUrl: envString("PI_COFFEE_HOST_URL", "ws://127.0.0.1:8788/host"),
  hostToken: process.env.PI_COFFEE_HOST_TOKEN,
  identity: identityOptions(),
  allowUnauthenticated: process.env.PI_COFFEE_ALLOW_UNAUTHENTICATED === "1",
  ...(tls === undefined ? {} : { tls }),
});

await server.start();
console.log(`Web ${server.scheme}://${server.address().host}:${server.address().port}/`);

const shutdown = () => void server.close().then(()=>process.exit(0),()=>process.exit(1));
process.on("SIGINT",shutdown);
process.on("SIGTERM",shutdown);

function envString(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value === undefined || value.length === 0 ? fallback : value;
}

function envNumber(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function loadTls(): TlsMaterial | undefined {
  const certPath = process.env.PI_COFFEE_WEB_TLS_CERT?.trim();
  const keyPath = process.env.PI_COFFEE_WEB_TLS_KEY?.trim();
  if (!certPath && !keyPath) return undefined;
  if (!certPath || !keyPath) throw new Error("PI_COFFEE_WEB_TLS_CERT and PI_COFFEE_WEB_TLS_KEY must be set together");
  return { cert: readFileSync(certPath), key: readFileSync(keyPath) };
}

function identityOptions(): IdentityOptions | undefined {
  const routeFile = process.env.PI_COFFEE_ROUTES_FILE;
  if (!routeFile) return undefined;
  const required = (key: string) => {
    const value = process.env[key];
    if (!value) throw new Error(`${key} is required for multi-user mode`);
    return value;
  };
  return {
    sharedHost:process.env.PI_COFFEE_SHARED_HOST === "1",
    giteaUrl: required("PI_COFFEE_GITEA_URL"),
    clientId: required("PI_COFFEE_GITEA_CLIENT_ID"),
    clientSecret: required("PI_COFFEE_GITEA_CLIENT_SECRET"),
    publicUrl: required("PI_COFFEE_PUBLIC_URL"),
    routes: () => parseUserRoutes(readFileSync(routeFile, "utf8")),
  };
}

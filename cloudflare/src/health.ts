/**
 * /health, /health/live and /health/ready: the build identity, like Trystero's
 * /healthz. `version` and `sha` read `dev` / `unknown` when the Worker was
 * deployed by hand without `--var APP_VERSION:… --var GIT_SHA:…`.
 */

export const HEALTH_PATHS = [
  "/health",
  "/health/live",
  "/health/ready",
] as const;

export function isHealthPath(pathname: string): boolean {
  return (HEALTH_PATHS as readonly string[]).includes(pathname);
}

export interface BuildIdentity {
  APP_VERSION?: string;
  GIT_SHA?: string;
  ENVIRONMENT?: string;
}

export interface HealthBody {
  status: "ok" | "live" | "ready";
  version: string;
  sha: string;
  environment: string;
  runtime: "cloudflare";
  timestamp: string;
}

export function healthBody(
  pathname: string,
  env: BuildIdentity,
  now: Date = new Date(),
): HealthBody {
  const status =
    pathname === "/health/live"
      ? "live"
      : pathname === "/health/ready"
        ? "ready"
        : "ok";
  return {
    status,
    version: env.APP_VERSION || "dev",
    sha: env.GIT_SHA || "unknown",
    environment: env.ENVIRONMENT || "local",
    runtime: "cloudflare",
    timestamp: now.toISOString(),
  };
}

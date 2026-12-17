/**
 * Worker stand-in for server/src/utils/logger.ts (winston + fs), swapped in by
 * build.mjs and vitest.config.ts wherever server code imports `utils/logger`.
 * Writes one JSON line per entry, which Workers Logs indexes (wrangler.toml
 * [observability]). Same surface as the server logger: error/warn/info/http/
 * debug and child().
 */

type Meta = Record<string, unknown>;

function toMeta(meta: unknown): Meta {
    if (meta instanceof Error) return { error: { message: meta.message, name: meta.name } };
    if (meta && typeof meta === 'object') return meta as Meta;
    return meta === undefined ? {} : { detail: meta };
}

function write(level: string, msg: string, meta: unknown, base: Meta): void {
    const line = JSON.stringify({ level, msg, ...base, ...toMeta(meta) });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else if (level !== 'debug') console.log(line);
}

export interface ShimLogger {
    error(msg: string, meta?: unknown): void;
    warn(msg: string, meta?: unknown): void;
    info(msg: string, meta?: unknown): void;
    http(msg: string, meta?: unknown): void;
    debug(msg: string, meta?: unknown): void;
    child(defaultMeta: Meta): ShimLogger;
}

function make(base: Meta): ShimLogger {
    return {
        error: (msg, meta) => write('error', msg, meta, base),
        warn: (msg, meta) => write('warn', msg, meta, base),
        info: (msg, meta) => write('info', msg, meta, base),
        http: (msg, meta) => write('http', msg, meta, base),
        debug: (msg, meta) => write('debug', msg, meta, base),
        child: (defaultMeta) => make({ ...base, ...defaultMeta }),
    };
}

const logger = make({});
export default logger;

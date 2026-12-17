/** Node stand-in for the `cloudflare:workers` module (vitest only). */
export class DurableObject {
    constructor(
        protected readonly ctx: unknown,
        protected readonly env: unknown
    ) {}
}

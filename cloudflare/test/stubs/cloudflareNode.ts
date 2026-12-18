/** Node stand-in for the `cloudflare:node` module (vitest only). */
export function handleAsNodeRequest(_port: number, _request: Request): Promise<Response> {
    return Promise.resolve(new Response('handled by node:http', { status: 200 }));
}

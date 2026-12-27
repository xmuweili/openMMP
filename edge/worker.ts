/**
 * Apple sends its postbacks only to a registrable domain, such as openmmp.io, whatever
 * subdomain an app names. This hands them to the server, which checks and stores them.
 */
export default {
  async fetch(request: Request, env: { SERVER: string }): Promise<Response> {
    try {
      const { pathname } = new URL(request.url)
      // Nothing else is passed on: the caller's address is of no use to the server.
      const reply = await fetch(new URL(pathname, env.SERVER), {
        method: request.method,
        headers: { 'content-type': 'application/json' },
        body: request.method === 'POST' ? await request.text() : null,
        redirect: 'manual', // following one can turn the POST into a GET
        signal: AbortSignal.timeout(20_000),
      })
      // Apple documents that it tries again after a 500, and says nothing about other 5xx codes.
      return new Response(reply.body, { status: Math.min(reply.status, 500) })
    } catch (error) {
      console.error('the server cannot be reached:', error)
      return new Response(null, { status: 500 })
    }
  },
}

// A tiny router: method + path pattern with :params. No dependencies.

export type Ctx<E = any> = {
  req: Request;
  url: URL;
  params: Record<string, string>;
  env: E;
  state: Record<string, any>;
};
export type Handler<E = any> = (ctx: Ctx<E>) => Promise<Response> | Response;

type Route<E> = { method: string; parts: string[]; handler: Handler<E> };

export class Router<E = any> {
  private routes: Route<E>[] = [];

  on(method: string, path: string, handler: Handler<E>) {
    this.routes.push({ method: method.toUpperCase(), parts: split(path), handler });
    return this;
  }
  get(p: string, h: Handler<E>) { return this.on('GET', p, h); }
  post(p: string, h: Handler<E>) { return this.on('POST', p, h); }
  put(p: string, h: Handler<E>) { return this.on('PUT', p, h); }
  patch(p: string, h: Handler<E>) { return this.on('PATCH', p, h); }
  delete(p: string, h: Handler<E>) { return this.on('DELETE', p, h); }

  match(method: string, pathname: string): { handler: Handler<E>; params: Record<string, string> } | null {
    const parts = split(pathname);
    for (const r of this.routes) {
      if (r.method !== method) continue;
      if (r.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        const rp = r.parts[i];
        if (rp.startsWith(':')) params[rp.slice(1)] = decodeURIComponent(parts[i]);
        else if (rp !== parts[i]) { ok = false; break; }
      }
      if (ok) return { handler: r.handler, params };
    }
    return null;
  }
}

function split(p: string) {
  return p.split('/').filter(Boolean);
}

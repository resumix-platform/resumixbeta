// Cloudflare Workers entry. One Durable Object ("main") owns the SQLite database and runs the
// whole app, so wallet transactions stay strictly one-at-a-time, as on the Node server.
// Its alarm runs the agent tick every minute; a cron trigger re-arms the alarm if it ever stops.
import { DurableObject } from 'cloudflare:workers';
import { loadConfig } from './config.ts';
import { openDoSql, type DoStorage } from './db/do-sql.ts';
import { createServices, type Services } from './services.ts';
import { createApp } from './app.ts';
import { AGENTS } from './agents/team.ts';
import { syncAgents, tick, TICK_MS } from './agents/runtime.ts';
import { edgeHandler, stringVars } from './edge.ts';

type Env = Record<string, unknown> & {
  ASSETS: { fetch(input: Request | string): Promise<Response> };
  CORE: { idFromName(name: string): unknown; get(id: unknown): { fetch(req: Request): Promise<Response>; ensureAlarm(): Promise<void> } };
};

export class ResumixCore extends DurableObject<Env> {
  private svc: Services;
  private app: (req: Request) => Promise<Response>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const db = openDoSql(ctx.storage as unknown as DoStorage);
    this.svc = createServices(db, loadConfig(stringVars(env)));
    syncAgents(this.svc, AGENTS);
    this.app = createApp(this.svc);
    ctx.blockConcurrencyWhile(() => this.ensureAlarm());
  }

  async fetch(req: Request) {
    return this.app(req);
  }

  async ensureAlarm() {
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + 5_000);
  }

  async alarm() {
    try {
      await tick(this.svc, AGENTS);
    } catch (e) {
      console.error('[tick]', e);
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + TICK_MS);
    }
  }
}

const core = (env: Env) => env.CORE.get(env.CORE.idFromName('main'));

export default {
  fetch(req: Request, env: Env) {
    return edgeHandler({
      assets: (path) => env.ASSETS.fetch(new Request(new URL(path, 'https://assets.local'))),
      core: (r) => core(env).fetch(r),
      vars: stringVars(env),
    })(req);
  },
  async scheduled(_event: unknown, env: Env) {
    await core(env).ensureAlarm();
  },
};

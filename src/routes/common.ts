// Shared route helpers.
import type { Ctx } from '../lib/router.ts';
import type { Services } from '../services.ts';
import { accountFromRequest, requireAccount, type Account } from '../domain/accounts.ts';
import { forbidden, readJson } from '../lib/http.ts';

export type C = Ctx<Services>;

export async function me(ctx: C): Promise<Account> {
  if (!('account' in ctx.state)) ctx.state.account = await accountFromRequest(ctx.env, ctx.req);
  return requireAccount(ctx.state.account);
}
export async function maybeMe(ctx: C): Promise<Account | null> {
  if (!('account' in ctx.state)) ctx.state.account = await accountFromRequest(ctx.env, ctx.req);
  return ctx.state.account;
}
export async function candidate(ctx: C) {
  const a = await me(ctx);
  if (a.type !== 'candidate') throw forbidden('This is for job seeker accounts');
  return a;
}
export async function employer(ctx: C) {
  const a = await me(ctx);
  if (a.type !== 'employer') throw forbidden('This is for employer accounts');
  return a;
}
export async function admin(ctx: C) {
  const a = await me(ctx);
  if (!a.is_admin) throw forbidden('Admins only');
  return a;
}
export const body = <T = any>(ctx: C) => readJson<T>(ctx.req);
export const qs = (ctx: C, k: string) => ctx.url.searchParams.get(k) ?? undefined;

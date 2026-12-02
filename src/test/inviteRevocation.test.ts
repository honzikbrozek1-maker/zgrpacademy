// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const inviter = '00000000-0000-0000-0000-000000000001';
const guest = '00000000-0000-0000-0000-000000000002';
let db: PGlite;

const isAdmin = async (id: string) =>
  (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.user_roles WHERE user_id = $1 AND role = 'admin'", [id])).rows[0].n === 1;
const signIn = (id: string) => db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [id]);
const accept = (code: string) => db.query('SELECT public.accept_invite($1)', [code]);
const lookup = async (code: string) => (await db.query('SELECT * FROM public.lookup_invite($1)', [code])).rows.length;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    CREATE TYPE public.app_role AS ENUM ('admin', 'user');
    CREATE TABLE public.user_roles (user_id uuid, role public.app_role, UNIQUE (user_id, role));
    CREATE TABLE public.invite_links (
      code text PRIMARY KEY, created_by uuid NOT NULL, role public.app_role NOT NULL,
      used_by uuid, used_at timestamptz, expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days');
  `);
  const dir = new URL('../../drizzle/migrations/', import.meta.url);
  for (const name of readdirSync(dir).filter(n => /_revoke_invites_of_removed_admins\.sql$/.test(n))) {
    await db.exec(readFileSync(new URL(name, dir), 'utf8'));
  }
}, 30_000);

beforeEach(async () => {
  await db.exec('DELETE FROM public.invite_links WHERE code IS NOT NULL; DELETE FROM public.user_roles WHERE user_id IS NOT NULL;');
  await db.query("INSERT INTO public.user_roles VALUES ($1, 'admin')", [inviter]);
  await db.query("INSERT INTO public.invite_links (code, created_by, role) VALUES ('adm', $1, 'admin')", [inviter]);
  await signIn(guest);
});
afterAll(async () => { await db?.close(); });

describe('admin invitations follow the inviter\'s administrator role', () => {
  it('an invitation from a current administrator grants the admin role', async () => {
    expect(await lookup('adm')).toBe(1);
    await accept('adm');
    expect(await isAdmin(guest)).toBe(true);
  });

  it('removing the inviter\'s admin role revokes the outstanding invitation', async () => {
    await db.query("DELETE FROM public.user_roles WHERE user_id = $1 AND role = 'admin'", [inviter]);
    expect(await lookup('adm')).toBe(0);
    await expect(accept('adm')).rejects.toThrow('Invite not found');
    expect(await isAdmin(guest)).toBe(false);
  });

  it('the invitation stays revoked after the inviter becomes administrator again', async () => {
    await db.query("DELETE FROM public.user_roles WHERE user_id = $1 AND role = 'admin'", [inviter]);
    await db.query("INSERT INTO public.user_roles VALUES ($1, 'admin')", [inviter]);
    await expect(accept('adm')).rejects.toThrow('Invite not found');
    expect(await isAdmin(guest)).toBe(false);
  });

  it('an invitation whose inviter is no longer admin is refused even if the row still exists', async () => {
    await db.exec('ALTER TABLE public.user_roles DISABLE TRIGGER revoke_invites_on_admin_removal');
    await db.query("DELETE FROM public.user_roles WHERE user_id = $1", [inviter]);
    await db.exec('ALTER TABLE public.user_roles ENABLE TRIGGER revoke_invites_on_admin_removal');
    await expect(accept('adm')).rejects.toThrow('Invite not found');
    expect(await isAdmin(guest)).toBe(false);
  });

  it('a signed-out caller cannot accept an invitation', async () => {
    await signIn('');
    await expect(accept('adm')).rejects.toThrow('Not authenticated');
  });
});

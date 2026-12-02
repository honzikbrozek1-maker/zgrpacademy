CREATE OR REPLACE FUNCTION public.accept_invite(invite_code text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_role app_role;
  v_used_by uuid;
  v_expires_at timestamptz;
  v_created_by uuid;
  v_rows_updated integer;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  -- Lock the row to prevent race conditions
  SELECT role, used_by, expires_at, created_by
    INTO v_role, v_used_by, v_expires_at, v_created_by
  FROM public.invite_links
  WHERE code = invite_code
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invite not found';
  END IF;

  IF v_used_by IS NOT NULL THEN
    RAISE EXCEPTION 'Invite already used';
  END IF;

  IF v_expires_at < now() THEN
    RAISE EXCEPTION 'Invite expired';
  END IF;

  -- The invitation is only as valid as its author's current administrator role
  IF NOT EXISTS (
    SELECT 1 FROM public.user_roles r
    WHERE r.user_id = v_created_by AND r.role = 'admin'
  ) THEN
    RAISE EXCEPTION 'Invite not found';
  END IF;

  -- Atomically mark invite as used
  UPDATE public.invite_links
  SET used_by = v_uid, used_at = now()
  WHERE code = invite_code AND used_by IS NULL;

  GET DIAGNOSTICS v_rows_updated = ROW_COUNT;

  IF v_rows_updated = 0 THEN
    RAISE EXCEPTION 'Invite already used';
  END IF;

  -- Grant role if admin
  IF v_role = 'admin' THEN
    INSERT INTO public.user_roles (user_id, role)
    VALUES (v_uid, 'admin')
    ON CONFLICT (user_id, role) DO NOTHING;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.lookup_invite(invite_code text)
 RETURNS TABLE(role app_role, used_by uuid, expires_at timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT i.role, i.used_by, i.expires_at
  FROM public.invite_links i
  WHERE i.code = invite_code
    AND (
      i.used_by IS NOT NULL
      OR EXISTS (
        SELECT 1 FROM public.user_roles r
        WHERE r.user_id = i.created_by AND r.role = 'admin'
      )
    )
  LIMIT 1;
$function$;

CREATE OR REPLACE FUNCTION public.revoke_invites_of_removed_admin()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF OLD.role = 'admin' AND NOT EXISTS (
    SELECT 1 FROM public.user_roles r
    WHERE r.user_id = OLD.user_id AND r.role = 'admin'
  ) THEN
    DELETE FROM public.invite_links
    WHERE created_by = OLD.user_id AND used_by IS NULL;
  END IF;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.revoke_invites_of_removed_admin() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS revoke_invites_on_admin_removal ON public.user_roles;
CREATE TRIGGER revoke_invites_on_admin_removal
AFTER DELETE OR UPDATE OF role, user_id ON public.user_roles
FOR EACH ROW EXECUTE FUNCTION public.revoke_invites_of_removed_admin();
-- ---------------------------------------------------------------------------
-- 7. batch apply: one reusable profile, every open market in a county at once
--    (added Nov 25 2026; safe to re-run)
-- ---------------------------------------------------------------------------
-- apply.html (no ?e) groups the open programs by county, and a vendor ticks several and sends once.
-- The single-form rules still own the data: every row goes through the same BEFORE trigger, so the
-- event, organizer and fee come from the program, the deadline and booth limit are enforced, and
-- auto-approve still decides. This function only does what a vendor could do by hand, N times, with one
-- subtransaction per market so one market's refusal cannot lose the rest of the pass.
--
-- Per market input:
--   p_booths  {"<program id>": "<booth type>"}  what the vendor picked for that market. No entry (or a
--             null) falls back to the profile's booth preference when the market offers it, else that
--             market's first type. A type the market does not sell is refused, never stored as given.
--   p_answers {"<question label>": "<answer>"}  the shared answers the page collected once. Each row
--             keeps only the answers its own questions ask for (plus Notes), exactly like one form.
drop function if exists public.apply_batch(uuid[], text, jsonb, text);

create or replace function public.apply_batch(
  p_programs uuid[],
  p_booths   jsonb default '{}'::jsonb,
  p_answers  jsonb default '{}'::jsonb,
  p_note     text  default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me       uuid := auth.uid();
  want     uuid[];
  pid      uuid;
  k        public.apply_kits;
  pr       public.profiles;
  acct     text;
  p        public.market_programs;
  made     public.market_applications;
  answers  jsonb;
  row_ans  jsonb;
  labels   text[];
  booth    text;
  missing  text;
  out_rows jsonb := '[]'::jsonb;
  msg      text;
begin
  if me is null then
    raise exception 'Sign in to apply.' using errcode = '42501';
  end if;

  -- one pass is a handful of markets: dedupe and cap so a stray request cannot spam organizers
  select array_agg(distinct x) into want from unnest(coalesce(p_programs, '{}'::uuid[])) x;
  if want is null or array_length(want, 1) is null then
    raise exception 'Pick at least one market.' using errcode = '22023';
  end if;
  if array_length(want, 1) > 25 then
    raise exception 'Apply to 25 markets at a time.' using errcode = '22023';
  end if;

  select * into k from public.apply_kits where user_id = me;
  select * into pr from public.profiles where id = me;
  select email into acct from auth.users where id = me;
  if coalesce(k.business_name, pr.business_name, pr.full_name, '') = '' then
    raise exception 'Add your business name to your apply kit first.' using errcode = '22023';
  end if;
  if coalesce(k.contact_email, acct, '') = '' then
    raise exception 'Add an email to your apply kit first.' using errcode = '22023';
  end if;

  answers := coalesce(p_answers, '{}'::jsonb);
  if nullif(btrim(coalesce(p_note, '')), '') is not null then
    answers := answers || jsonb_build_object('Notes', btrim(p_note));
  end if;

  foreach pid in array want loop
    msg := null;
    begin
      select * into p from public.market_programs where id = pid;
      if not found then raise exception 'That application form no longer exists.'; end if;

      select array_agg(distinct nullif(coalesce(q ->> 'label', q ->> 'q'), '')) into labels
        from jsonb_array_elements(coalesce(p.questions, '[]'::jsonb)) q;

      -- the same rule the single form applies in the browser: a required question needs an answer.
      -- Name it, so the page can send the vendor straight back to that field.
      select nullif(coalesce(q ->> 'label', q ->> 'q'), '') into missing
        from jsonb_array_elements(coalesce(p.questions, '[]'::jsonb)) q
       where coalesce(q ->> 'required', 'false') in ('true', 't', '1')
         and nullif(coalesce(q ->> 'label', q ->> 'q'), '') is not null
         and nullif(btrim(coalesce(answers ->> coalesce(q ->> 'label', q ->> 'q'), '')), '') is null
       limit 1;
      if missing is not null then
        raise exception 'This market needs an answer to "%".', missing;
      end if;

      booth := nullif(btrim(coalesce(p_booths ->> pid::text, '')), '');
      if booth is null then
        booth := case
          when k.booth_size is not null
               and (coalesce(array_length(p.booth_types, 1), 0) = 0 or k.booth_size = any(p.booth_types))
            then k.booth_size
          else (p.booth_types)[1]
        end;
      end if;
      -- a market that does not sell the chosen type must never receive it
      if coalesce(array_length(p.booth_types, 1), 0) > 0 and not (booth = any(p.booth_types)) then
        raise exception 'This market does not offer a "%" booth; it offers: %.',
          booth, array_to_string(p.booth_types, ', ');
      end if;

      row_ans := coalesce((select jsonb_object_agg(e.key, e.value)
                             from jsonb_each(answers) e
                            where labels is not null and e.key = any(labels)), '{}'::jsonb);
      if answers ? 'Notes' then
        row_ans := row_ans || jsonb_build_object('Notes', answers -> 'Notes');
      end if;

      insert into public.market_applications
        (program_id, vendor_id, booth_type, answers, business_name, contact_name, email, phone, kit, status)
      values
        (pid, me, booth, row_ans,
         coalesce(k.business_name, pr.business_name, pr.full_name),
         coalesce(pr.full_name, k.business_name, 'Vendor'),
         coalesce(k.contact_email, acct),
         nullif(coalesce(k.contact_phone, ''), ''),
         case when k.user_id is null then null else to_jsonb(k) - 'user_id' end,
         'submitted')
      returning * into made;
    exception when others then
      msg := sqlerrm;          -- one market's refusal is a result, not the end of the pass
    end;
    out_rows := out_rows || jsonb_build_object(
      'program_id', pid,
      'event_id',   case when msg is null then made.event_id else p.event_id end,
      'event_name', case when msg is null then made.event_name else p.event_name end,
      'ok',         msg is null,
      'status',     case when msg is null then made.status else null end,
      'booth_type', case when msg is null then made.booth_type else null end,
      'answers',    case when msg is null then made.answers else null end,
      'error',      msg);
    made := null;
    p := null;
  end loop;
  return out_rows;
end $$;
grant execute on function public.apply_batch(uuid[], jsonb, jsonb, text) to authenticated;

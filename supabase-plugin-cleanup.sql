-- ============================================================================
-- Windcros - Plugin system removal: Supabase cleanup (reference only)
--
-- Removes the Supabase objects the removed plugin ecosystem relied on:
--   * profiles, plugin_workspaces, plugin_prs, activity (tables)
--   * set_updated_at() (trigger function) and its *_updated triggers
--   * the no-client RLS policies on those tables
--
-- IMPORTANT: Do NOT run automatically. Back up data first (especially
-- `profiles`), then run in the Supabase SQL Editor yourself.
-- All drops are guarded with `if exists` and are idempotent.
-- ============================================================================

drop trigger if exists trg_profiles_updated on public.profiles;
drop trigger if exists trg_plugin_workspaces_updated on public.plugin_workspaces;
drop trigger if exists trg_plugin_prs_updated on public.plugin_prs;

drop policy if exists "profiles_no_client" on public.profiles;
drop policy if exists "plugin_workspaces_no_client" on public.plugin_workspaces;
drop policy if exists "plugin_prs_no_client" on public.plugin_prs;
drop policy if exists "activity_no_client" on public.activity;

drop table if exists public.activity;
drop table if exists public.plugin_prs;
drop table if exists public.plugin_workspaces;
drop table if exists public.profiles;

drop function if exists public.set_updated_at();

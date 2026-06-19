// [STANDALONE-WEB ADAPTATION]
// Loads the caller's organizations from kit_organization_members + kit_organizations
// and selects the personal org by default. The desktop build pushed the active
// org id to the Electron main process via IPC (`set-org-id`); the web build keeps
// it in localStorage only. Column set matches schema.sql (id, name, is_personal).
import { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { supabase } from '@/lib/supabase';
import { useAuth } from './AuthContext';

export interface Org {
  id: string;
  name: string;
  is_personal: boolean;
  created_at: string;
}

interface OrgContextValue {
  currentOrg: Org | null;
  orgs: Org[];
  loading: boolean;
  error: boolean;
  switchOrg: (orgId: string) => void;
}

const OrgContext = createContext<OrgContextValue | undefined>(undefined);
const STORAGE_KEY = 'onekit_current_org_id';

export function OrgProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [currentOrg, setCurrentOrg] = useState<Org | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!user) {
      setOrgs([]);
      setCurrentOrg(null);
      setLoading(false);
      return;
    }
    let cancelled = false;

    async function load(attempt = 0) {
      const { data: memberships, error: mErr } = await supabase
        .from('kit_organization_members')
        .select('org_id')
        .eq('user_id', user!.id);
      if (cancelled) return;

      if (mErr || !memberships?.length) {
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          if (!cancelled) return load(attempt + 1);
          return;
        }
        setLoading(false);
        setError(true);
        return;
      }

      const orgIds = memberships.map((m) => m.org_id);
      const { data: orgRows } = await supabase
        .from('kit_organizations')
        .select('id, name, is_personal, created_at')
        .in('id', orgIds)
        .order('created_at');
      if (cancelled) return;

      const loaded = (orgRows ?? []) as Org[];
      setOrgs(loaded);
      setError(false);

      const savedId = localStorage.getItem(STORAGE_KEY);
      const selected =
        loaded.find((o) => o.id === savedId) ??
        loaded.find((o) => o.is_personal) ??
        loaded[0] ?? null;
      setCurrentOrg(selected);
      setLoading(false);
    }

    load();
    return () => { cancelled = true; };
  }, [user]);

  const switchOrg = useCallback((orgId: string) => {
    const org = orgs.find((o) => o.id === orgId);
    if (org) {
      setCurrentOrg(org);
      localStorage.setItem(STORAGE_KEY, orgId);
    }
  }, [orgs]);

  return (
    <OrgContext.Provider value={{ currentOrg, orgs, loading, error, switchOrg }}>
      {children}
    </OrgContext.Provider>
  );
}

export function useOrg() {
  const ctx = useContext(OrgContext);
  if (!ctx) throw new Error('useOrg must be used within OrgProvider');
  return ctx;
}

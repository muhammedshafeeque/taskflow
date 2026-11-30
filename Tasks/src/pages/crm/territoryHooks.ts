import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { crmApi, type CrmTerritory, type CrmTerritoryRef } from '../../lib/api';

/** The workspace's sales territories (AUT-47), loaded once per screen. */
export function useTerritories(): CrmTerritory[] {
  const { token } = useAuth();
  const [list, setList] = useState<CrmTerritory[]>([]);
  useEffect(() => {
    if (!token) return;
    let stale = false;
    void crmApi.listTerritories(token).then((r) => {
      if (!stale && r.success && Array.isArray(r.data)) setList(r.data);
    });
    return () => {
      stale = true;
    };
  }, [token]);
  return list;
}

export const territoryIdOf = (t: CrmTerritoryRef | undefined): string => (!t ? '' : typeof t === 'object' ? t._id : t);


import { useEffect, useState } from 'react';
import { getDirectoryAvailability } from '@/lib/agent/directory-availability';
import { getRuntimeKey } from '@/lib/runtime-switch';

export function useConfirmedDirectoryPath(path: string | null): string | null {
  const runtimeKey = getRuntimeKey();
  const [confirmed, setConfirmed] = useState<{ path: string; runtimeKey: string } | null>(null);

  useEffect(() => {
    if (!path) return;
    let active = true;
    void getDirectoryAvailability(path).then((availability) => {
      if (active && runtimeKey === getRuntimeKey()) {
        setConfirmed(availability === 'available' ? { path, runtimeKey } : null);
      }
    });
    return () => { active = false; };
  }, [path, runtimeKey]);

  return confirmed?.path === path && confirmed.runtimeKey === runtimeKey ? path : null;
}

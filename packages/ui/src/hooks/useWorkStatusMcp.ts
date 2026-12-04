import { useEffect, useMemo } from 'react';
import { useConfigStore } from '@/stores/useConfigStore';
import { selectMcpServersForDirectory, useMcpConfigStore } from '@/stores/useMcpConfigStore';
import { useMcpStore } from '@/stores/useMcpStore';

export const useWorkStatusMcp = (directory: string | null) => {
  const configs = useMcpConfigStore((state) => selectMcpServersForDirectory(state, directory));
  const loadConfigs = useMcpConfigStore((state) => state.loadMcpConfigs);
  const status = useMcpStore((state) => directory ? state.getStatusForDirectory(directory) : null);
  const isConnected = useConfigStore((state) => state.isConnected);

  useEffect(() => {
    if (!directory) return;
    void loadConfigs({ directory });
  }, [directory, isConnected, loadConfigs]);

  return useMemo(() => {
    const configured = new Set(configs.map(({ name }) => name));
    const servers = Object.values(status ?? {}).filter(({ name }) => configured.has(name))
      .sort((left, right) => left.name.localeCompare(right.name));
    return { servers, connected: servers.filter((entry) => entry.status.status === 'connected').length };
  }, [configs, status]);
};

import React from 'react';
import { isDesktopLocalOriginActive } from '@/lib/desktop';
import { useOpenInAppsStore } from '@/stores/useOpenInAppsStore';

export const useFileOpenInApps = () => {
  const local = isDesktopLocalOriginActive();
  const apps = useOpenInAppsStore(state => state.availableApps);
  const initialize = useOpenInAppsStore(state => state.initialize);
  React.useEffect(() => {
    if (local) initialize();
  }, [initialize, local]);
  return { local, apps: local ? apps.filter(app => app.id !== 'finder' && app.id !== 'terminal') : [] };
};

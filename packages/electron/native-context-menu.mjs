import { createCopyLinkMenuHook } from './context-menu-clipboard.mjs';

export const createNativeContextMenuOptions = ({ labels, isDev, getAppPageUrls, clipboard, ClipboardItem, onCopyError }) => ({
  labels,
  shouldShowMenu: (_event, properties) => !getAppPageUrls().includes(properties.pageURL),
  prepend: createCopyLinkMenuHook({ clipboard, ClipboardItem, onError: onCopyError }),
  showInspectElement: isDev,
  showSaveImageAs: true,
  showCopyImage: true,
  showCopyLink: true,
});

export type FolderSortData = {
  type: 'folder-sort';
  folderId: string;
  scopeKey: string;
  parentId: string | null;
  rowKey: string;
  sortGroup: string;
};

export const folderSortId = (rowKey: string): string => `folder-sort:${rowKey}`;
export const folderSortGroup = (rowKey: string, scopeKey: string, parentId: string | null): string => (
  JSON.stringify(['folder', rowKey.slice(0, rowKey.indexOf(':folder:')), scopeKey, parentId])
);

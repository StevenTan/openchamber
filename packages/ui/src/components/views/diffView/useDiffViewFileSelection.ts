import { diffEntryKey } from '../diffEntryKey';
import React from 'react';
import { buildDiffTreeRows } from '../diffFileTree';
import { useKeybinds } from '@/hooks/useKeybind';
import type { FileEntry } from './types';

interface DiffViewFileSelectionOptions {
    isTreeMode: boolean;
    changedFiles: FileEntry[];
    displayFile: string | null;
    expandedFiles: Set<string>;
    expandStackedFile: (path: string) => void;
    setExpandedFiles: React.Dispatch<React.SetStateAction<Set<string>>>;
    singleFileOnly: boolean;
    cancelPendingScrollAlignment: () => void;
    setDisplayFile: React.Dispatch<React.SetStateAction<string | null>>;
    setDisplayFileStaged: React.Dispatch<React.SetStateAction<boolean>>;
    diffScrollRef: React.RefObject<HTMLElement | null>;
    shouldPinAfterAlignRef: React.RefObject<boolean>;
    pendingScrollTargetRef: React.RefObject<string | null>;
    setScrollRequestNonce: React.Dispatch<React.SetStateAction<number>>;
    scrollToFile: (path: string) => boolean;
    visible: boolean;
    forcedStaged: boolean | null;
    displayFileStaged: boolean;
}

export function useDiffViewFileSelection({
    isTreeMode, changedFiles, displayFile, expandedFiles, expandStackedFile, cancelPendingScrollAlignment,
    setDisplayFile, setDisplayFileStaged, diffScrollRef, shouldPinAfterAlignRef, pendingScrollTargetRef, setExpandedFiles, singleFileOnly,
    setScrollRequestNonce, scrollToFile, visible, forcedStaged, displayFileStaged,
}: DiffViewFileSelectionOptions) {
    const getFileStaged = React.useCallback((path: string) => {
        if (forcedStaged !== null) {
            return forcedStaged;
        }
        return displayFileStaged && path === displayFile;
    }, [displayFile, displayFileStaged, forcedStaged]);
    const handleSelectFile = React.useCallback((value: string) => {
        void value;
    }, []);
    const treeFileOrder = React.useMemo(
        () => (isTreeMode
            ? buildDiffTreeRows(changedFiles, new Set()).flatMap((row) => (row.kind === 'file' ? [row.file] : []))
            : []),
        [changedFiles, isTreeMode],
    );
    const navigationFiles = isTreeMode ? treeFileOrder : changedFiles;
    const treeSelectedFile = isTreeMode
        ? (treeFileOrder.find((file) => diffEntryKey(file) === displayFile) ?? treeFileOrder[0] ?? null)
        : null;
    const treeSelectedPath = treeSelectedFile ? diffEntryKey(treeSelectedFile) : null;
    React.useEffect(() => {
        if (treeSelectedPath && !expandedFiles.has(treeSelectedPath)) {
            expandStackedFile(treeSelectedPath);
        }
    }, [expandStackedFile, expandedFiles, treeSelectedPath]);

    const handleSelectFileAndScroll = React.useCallback((value: string) => {
        cancelPendingScrollAlignment();
        if (isTreeMode) {
            setDisplayFile(value);
            setDisplayFileStaged(false);
            if (singleFileOnly) setExpandedFiles(new Set([value]));
            else expandStackedFile(value);
            diffScrollRef.current?.scrollTo({ top: 0 });
            return;
        }
        setDisplayFile(value);
        setDisplayFileStaged(false);
        shouldPinAfterAlignRef.current = true;
        pendingScrollTargetRef.current = value;
        expandStackedFile(value);
        setScrollRequestNonce((nonce) => nonce + 1);
        scrollToFile(value);
    }, [cancelPendingScrollAlignment, expandStackedFile, isTreeMode, scrollToFile, setExpandedFiles, singleFileOnly]);

    const stepChangedFile = (event: KeyboardEvent, delta: -1 | 1): boolean | void => {
        if (!visible) return false;
        const target = event.target;
        if (target instanceof HTMLElement && (
            target.isContentEditable
            || target.tagName === 'INPUT'
            || target.tagName === 'TEXTAREA'
            || target.closest('[role="dialog"]')
        )) {
            return false;
        }
        if (navigationFiles.length === 0) return;
        const currentPath = isTreeMode ? treeSelectedPath : displayFile;
        const index = currentPath ? navigationFiles.findIndex((file) => diffEntryKey(file) === currentPath) : -1;
        const nextIndex = index === -1
            ? (delta > 0 ? 0 : navigationFiles.length - 1)
            : index + delta;
        const next = navigationFiles[nextIndex];
        if (!next) return;
        handleSelectFileAndScroll(diffEntryKey(next));
    };
    useKeybinds({
        diff_next_file: (event) => stepChangedFile(event, 1),
        diff_previous_file: (event) => stepChangedFile(event, -1),
    });

    return { treeSelectedFile, handleSelectFileAndScroll, getFileStaged, handleSelectFile };
}

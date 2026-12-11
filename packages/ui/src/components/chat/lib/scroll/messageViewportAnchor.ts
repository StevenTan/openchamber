export interface MessageViewportAnchor {
    readonly messageId: string;
    readonly offsetTop: number;
    readonly slice?: string;
    readonly activity?: { readonly key: string; readonly scrollTop: number };
}

export type ViewportAnchorAlignment = 'missing' | 'moved' | 'aligned';

export const ANCHOR_HOLD_STABLE_FRAMES = 30;
export const ANCHOR_HOLD_MAX_FRAMES = 180;

const isInsideStuckSticky = (node: HTMLElement, container: HTMLElement, containerTop: number): boolean => {
    const view = node.ownerDocument.defaultView;
    if (!view) return false;

    let current: HTMLElement | null = node;
    while (current && current !== container) {
        const computed = view.getComputedStyle(current);
        if (computed.position === 'sticky' && current.getBoundingClientRect().top <= containerTop + 1) {
            return true;
        }
        current = current.parentElement;
    }

    return false;
};

export const captureMessageViewportAnchor = (container: HTMLElement): MessageViewportAnchor | null => {
    const containerTop = container.getBoundingClientRect().top;
    type Candidate = { node: HTMLElement; top: number; activity?: MessageViewportAnchor['activity'] };
    let best: Candidate | null = null;
    let fallback: Candidate | null = null;

    for (const node of container.querySelectorAll<HTMLElement>('[data-message-id]')) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom <= containerTop + 1) continue;
        const region = node.closest<HTMLElement>('[data-activity-scroll]');
        const clip = region?.getBoundingClientRect();
        if (clip && (rect.bottom <= clip.top || rect.top >= clip.bottom || clip.bottom <= containerTop + 1)) continue;
        const top = clip?.top ?? rect.top;
        const candidate: Candidate = { node, top, activity: region ? { key: region.dataset.activityScroll!, scrollTop: region.scrollTop } : undefined };
        if (!fallback || top < fallback.top) fallback = candidate;
        if (best && top >= best.top) continue;
        if (top <= containerTop + 1 && isInsideStuckSticky(node, container, containerTop)) continue;
        best = candidate;
    }

    const chosen = best ?? fallback;
    const messageId = chosen?.node.dataset.messageId;
    if (!chosen || !messageId) return null;
    const slice = chosen.node.dataset.messageSlice;
    if (chosen.activity) return { messageId, offsetTop: chosen.top - containerTop, slice, activity: chosen.activity };
    return slice ? { messageId, offsetTop: chosen.top - containerTop, slice } : { messageId, offsetTop: chosen.top - containerTop };
};

export const REVEAL_ACTIVITY_ROW = 'openchamber:reveal-activity-row';

export type ActivityTarget = { messageId: string; slice?: string; groups: readonly string[]; reasoning?: boolean };

export function revealActivityRow(container: HTMLElement, target: ActivityTarget) {
    for (const region of container.querySelectorAll('[data-activity-scroll]')) {
        region.dispatchEvent(new CustomEvent<ActivityTarget>(REVEAL_ACTIVITY_ROW, { detail: target }));
    }
}

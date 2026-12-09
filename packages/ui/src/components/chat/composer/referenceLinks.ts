import { referenceLinkChip as presentReferenceLinkChip } from '@/lib/messages/referenceLinkChip';
import type { RepositoryUrlMatcher } from '@/lib/source-control/repositoryUrlMatcher';

import { type ComposerReference } from './composerReferences';

const WEB_LINK = /https?:\/\/[^\s<>()"'`]+/gi;

type WebLinkRange = { start: number; end: number; link: string };

export const findWebLinks = (text: string): WebLinkRange[] => {
    if (!text.includes('http')) return [];
    const found: WebLinkRange[] = [];
    for (const match of text.matchAll(WEB_LINK)) {
        const link = match[0].replace(/[.,;:!?*_~]+$/, '');
        found.push({ start: match.index, end: match.index + link.length, link });
    }
    return found;
};

export const referenceLinkChip = (reference: ComposerReference, urls: RepositoryUrlMatcher) => {
    // A shared page's link leaves the text as it lands (its chip sits above it), so no link reads as one.
    if (reference.kind === 'shared-page') {
        const title = reference.title ?? reference.host;
        return { label: title, title, iconHref: '#oc-pages' };
    }
    const { label, title, icon } = presentReferenceLinkChip(reference, urls.descriptorOf);
    return reference.kind === 'change-request'
        ? { label, title, iconHref: `#oc-${icon}`, openUrl: reference.url }
        : { label, title, iconHref: `#oc-${icon}` };
};

const referenceTextLink = (reference: ComposerReference): string => {
    if (reference.kind !== 'shared-page') return reference.url;
    return `https://${reference.host}/p/${reference.receivedId ?? reference.shareKey.slice(reference.shareKey.lastIndexOf('/') + 1)}`;
};

const referenceTextLinks = (reference: ComposerReference): string[] => [
    referenceTextLink(reference),
    ...(reference.kind === 'change-request' ? reference.sourceLinks ?? [] : []),
];

export const withMissingReferenceLinks = (text: string, references: readonly ComposerReference[]): string => {
    const links = new Set(findWebLinks(text).map(({ link }) => link));
    const missing = Array.from(new Set(references
        .filter((reference) => !referenceTextLinks(reference).some((link) => links.has(link)))
        .map(referenceTextLink)));
    if (missing.length === 0) return text;
    const head = text.replace(/\s+$/, '');
    return head ? `${head} ${missing.join(' ')}` : missing.join(' ');
};

import { describe, expect, test } from 'bun:test';

import { githubLikeDescriptor, gitlabLikeDescriptor } from '@/lib/source-control/providers/descriptor.fixture';
import { createRepositoryUrlMatcher } from '@/lib/source-control/repositoryUrlMatcher';

import type { ComposerReference } from './composerReferences';
import { referenceLinkChip, withMissingReferenceLinks } from './referenceLinks';

const urls = createRepositoryUrlMatcher([githubLikeDescriptor(), gitlabLikeDescriptor()], []);

const issue: ComposerReference = {
    kind: 'repository-issue', provider: 'github', number: 6649, title: 'Pasted links stay text', url: 'https://github.com/openchamber/openchamber/issues/6649', contextText: 'issue',
};

test('existing source links satisfy the reference text without adding a canonical link', () => {
    const portal = 'https://portal.example/review/42';
    const reference: ComposerReference = {
        kind: 'change-request', provider: 'gitlab', number: 42, title: 'Fix',
        url: 'https://gitlab.com/group/app/-/merge_requests/42', sourceLinks: [portal],
        head: '', base: '', includeDiff: false, contextText: 'MR context',
    };
    expect(withMissingReferenceLinks(portal, [reference])).toBe(portal);
});

describe('referenceLinkChip', () => {
    test('labels a chip with the number and title the host writes', () => {
        expect(referenceLinkChip(issue, urls)).toEqual({
            label: '#6649 Pasted links stay text',
            title: '#6649 Pasted links stay text',
            iconHref: '#oc-record-circle',
        });
        const mergeRequest: ComposerReference = {
            kind: 'change-request', provider: 'gitlab', number: 7, title: 'Fix', url: 'https://gitlab.com/group/sub/app/-/merge_requests/7', head: 'a', base: 'b', includeDiff: false, contextText: '',
        };
        expect(referenceLinkChip(mergeRequest, urls)).toMatchObject({ label: '!7 Fix', iconHref: '#oc-git-pull-request' });
    });

    test('a change request chip opens the change request, not the portal link it was pasted as', () => {
        const resolved: ComposerReference = {
            kind: 'change-request', provider: 'gitlab', number: 42, title: 'Fix', url: 'https://gitlab.com/group/app/-/merge_requests/42',
            sourceLinks: ['https://portal.example/review/42'], head: '', base: '', includeDiff: false, contextText: '',
        };
        expect(referenceLinkChip(resolved, urls).openUrl).toBe('https://gitlab.com/group/app/-/merge_requests/42');
    });
});

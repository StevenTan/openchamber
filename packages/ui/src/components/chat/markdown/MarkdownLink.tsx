import React from 'react';
import type { ExtraProps } from 'streamdown';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { Button } from '@/components/ui/button';
import { isAppLinkUrl, isExternalHttpUrl, isLoopbackHttpUrl } from '@/lib/url';
import { parseSessionLink } from '@/lib/sessionLinks';
import { parseExtensionInstallLink } from '@/lib/guests/install-link';
import { requestGuestInstall } from '@/lib/guests/install-request';
import { openSessionLink } from '@/lib/router/openSessionFromRoute';
import { isDesktopLocalOriginActive, isDesktopShell, isVSCodeRuntime } from '@/lib/desktop';
import { useConfirmedDirectoryPath } from '@/hooks/useConfirmedDirectoryPath';
import { normalizeFilePath } from '@/lib/path-utils';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { appOwnOrigins } from '@/lib/router/appOrigins';
import { sessionLinkKey } from '@/lib/sessionLinks';
import { SessionMentionChipsContext } from '../message/parts/sessionMentionChips';
import { SessionMentionChipButton } from '../message/parts/SessionMentionChipButton';
import { ReferenceLinkChipsContext } from '../message/parts/referenceLinkChips';
import { ReferenceLinkChipButton } from '../message/parts/ReferenceLinkChipButton';
import { useUIStore } from '@/stores/useUIStore';
import { HoverTooltip } from '@/components/ui/row-tooltip';
import { useI18n } from '@/lib/i18n';
import { parseAgentHref, parseAttachmentHref, parseSkillHref, INLINE_REFERENCE_CHIP_CLASS, INTERACTIVE_REFERENCE_CHIP_CLASS, REFERENCE_CHIP_LABEL_CLASS, buildAgentMentionUrl } from '@/lib/messages/inlineMessageLinks';
import { openAppLinkWithConfirmation } from '../appLinkConfirmation';
import { useOpenChatLink } from '../useOpenChatLink';
import { useMarkdownPresentation, type FileReferenceSource } from './MarkdownPresentationContext';
import { activateMarkdownFile, resolveMarkdownFile, useOpenMarkdownFile, useOpenTappedMarkdownFile, useRevealMarkdownPath } from './markdownFileReferences';
import { localPathFromFileUrl } from '../fileReferenceParser';
import { MarkdownMediaLinkContext, useMarkdownMedia } from './markdown-media-context';
import { openMarkdownDocumentLink } from '@/components/views/files/previews/useMarkdownLocalAssets';
import { claimGuestIdentifier, claimGuestUrl } from '@/lib/guests/links';
import { guestPanelOpensHere } from '@/lib/guests/phone';
import { useGuestsStore } from '@/lib/guests/store';
import { isBuiltInLink, runGuestLink } from './guestLinkClick';

function useConfirmedInlineFile(raw: string, inputKind: FileReferenceSource = 'path'): string | null {
  const { directory, fileReferences, confirmFile } = useMarkdownPresentation();
  const runtimeKey = getRuntimeKey();
  const [confirmed, setConfirmed] = React.useState<{ raw: string; inputKind: FileReferenceSource; directory: string; runtimeKey: string; path: string } | null>(null);
  React.useEffect(() => {
    if (!fileReferences) return;
    let active = true;
    void confirmFile(raw, inputKind).then((path) => {
      if (active && runtimeKey === getRuntimeKey()) setConfirmed(path ? { raw, inputKind, directory, runtimeKey, path } : null);
    });
    return () => { active = false; };
  }, [raw, inputKind, directory, fileReferences, runtimeKey, confirmFile]);
  return fileReferences && confirmed?.raw === raw && confirmed.inputKind === inputKind && confirmed.directory === directory && confirmed.runtimeKey === runtimeKey ? confirmed.path : null;
}

function absoluteFolderPathFromHref(href: string): string | null {
  if (!href.startsWith('/') || href.startsWith('//') || /[?#]/.test(href)) return null;
  try {
    return normalizeFilePath(decodeURIComponent(href), { preserveWhitespace: true });
  } catch {
    return null;
  }
}

const SHORT_INLINE_CODE_CHARS = 32;

export function MarkdownInlineCode({ children, node: _node, ...props }: React.ComponentProps<'code'> & ExtraProps) {
  const raw = _node?.children.map((child) => child.type === 'text' ? child.value : '').join('') ?? '';
  const path = useConfirmedInlineFile(raw);
  const open = useOpenMarkdownFile();
  const openTapped = useOpenTappedMarkdownFile();
  const { directory, fileNavigation, fileReferences } = useMarkdownPresentation();
  const activate = (event: React.MouseEvent | React.KeyboardEvent) => {
    if (path) activateMarkdownFile(event, (external) => { void open(raw, path, external); });
  };
  const checksOnTap = fileNavigation && !fileReferences && resolveMarkdownFile(raw, directory) !== null;
  const tap = (event: React.MouseEvent) => {
    if (event.currentTarget.closest('a, button, [role="button"], summary')) return;
    activateMarkdownFile(event, () => { void openTapped(raw); });
  };
  return (
    <code
      {...props}
      dir="ltr"
      data-streamdown="inline-code"
      data-short={raw.length > 0 && raw.length <= SHORT_INLINE_CODE_CHARS ? '' : undefined}
      data-openchamber-file-link={path ? 'true' : undefined}
      data-openchamber-file-ref={path ? raw : undefined}
      data-openchamber-file-path={path ?? undefined}
      role={path ? 'button' : undefined}
      tabIndex={path ? 0 : undefined}
      onClick={path ? activate : checksOnTap ? tap : undefined}
      onKeyDown={path ? activate : undefined}
    >
      {children}
    </code>
  );
}

export function MarkdownLink(props: React.ComponentProps<'a'> & ExtraProps) {
  const { purpose } = useMarkdownPresentation();
  if (purpose) {
    const { node: _node, children, ...rest } = props;
    return (
      <a {...rest}>
        <MarkdownMediaLinkContext.Provider value={true}>{children}</MarkdownMediaLinkContext.Provider>
      </a>
    );
  }
  return <ScreenMarkdownLink {...props} />;
}

const FILE_LINK_ICONS = new Map(Object.entries({
  ts: 'inline-file-typescript',
  tsx: 'inline-file-react',
  jsx: 'inline-file-react',
  js: 'inline-file-javascript',
  mjs: 'inline-file-javascript',
  cjs: 'inline-file-javascript',
  hs: 'inline-file-javascript',
  py: 'inline-file-python',
  java: 'inline-file-java',
  rs: 'inline-file-rust',
  php: 'inline-file-php',
  css: 'inline-file-css',
  scss: 'inline-file-css',
  less: 'inline-file-css',
  sass: 'inline-file-css',
  cpp: 'inline-file-cplusplus',
  cxx: 'inline-file-cplusplus',
  cc: 'inline-file-cplusplus',
  c: 'inline-file-cplusplus',
  hpp: 'inline-file-cplusplus',
  hh: 'inline-file-cplusplus',
  h: 'inline-file-cplusplus',
  rb: 'inline-file-code',
  go: 'inline-file-code',
  kt: 'inline-file-code',
  swift: 'inline-file-code',
  m: 'inline-file-code',
  mm: 'inline-file-code',
  cs: 'inline-file-code',
  sql: 'inline-file-code',
  json: 'inline-file-json',
  jsonc: 'inline-file-json',
  md: 'inline-file-document',
  mdx: 'inline-file-document',
  markdown: 'inline-file-document',
  mkd: 'inline-file-document',
  mdown: 'inline-file-document',
  txt: 'inline-file-document',
  html: 'inline-file-html',
  htm: 'inline-file-html',
  yaml: 'inline-file-document',
  yml: 'inline-file-document',
  toml: 'inline-file-toml',
  xml: 'inline-file-document',
  csv: 'inline-file-spreadsheet',
  tsv: 'inline-file-spreadsheet',
  xls: 'inline-file-spreadsheet',
  xlsm: 'inline-file-spreadsheet',
  xlsx: 'inline-file-spreadsheet',
  doc: 'inline-file-artifact-document',
  docx: 'inline-file-artifact-document',
  ipynb: 'inline-file-notebook',
  ppt: 'inline-file-presentation',
  pptx: 'inline-file-presentation',
  sh: 'inline-file-shell',
  bash: 'inline-file-shell',
  zsh: 'inline-file-shell',
  fish: 'inline-file-shell',
  ps1: 'inline-file-shell',
  dockerfile: 'inline-file-terminal',
  env: 'inline-file-document',
  dotenv: 'inline-file-document',
  gitignore: 'inline-file-document',
  lock: 'inline-file-document',
  png: 'inline-file-image',
  jpg: 'inline-file-image',
  jpeg: 'inline-file-image',
  gif: 'inline-file-image',
  webp: 'inline-file-image',
  bmp: 'inline-file-image',
  svg: 'inline-file-image',
  ico: 'inline-file-image',
  build: 'inline-file-build',
  bazel: 'inline-file-build',
  bzl: 'inline-file-build',
  ninja: 'inline-file-build',
  gradle: 'inline-file-build',
  mk: 'inline-file-build',
  makefile: 'inline-file-build',
  sha: 'inline-file-hashes',
  sha1: 'inline-file-hashes',
  sha256: 'inline-file-hashes',
  md5: 'inline-file-hashes',
  checksum: 'inline-file-hashes',
  sum: 'inline-file-hashes',
  pdf: 'inline-file-pdf',
  zip: 'inline-file-folder',
  gz: 'inline-file-folder',
  tgz: 'inline-file-folder',
  tar: 'inline-file-folder',
  wmf: 'inline-file-image',
  emf: 'inline-file-image',
  exr: 'inline-file-image',
  apng: 'inline-file-image',
  avci: 'inline-file-image',
  avcs: 'inline-file-image',
  avif: 'inline-file-image',
  cgm: 'inline-file-image',
  drle: 'inline-file-image',
  fits: 'inline-file-image',
  g3: 'inline-file-image',
  heic: 'inline-file-image',
  heics: 'inline-file-image',
  heif: 'inline-file-image',
  heifs: 'inline-file-image',
  hej2: 'inline-file-image',
  hsj2: 'inline-file-image',
  ief: 'inline-file-image',
  jls: 'inline-file-image',
  jp2: 'inline-file-image',
  jpg2: 'inline-file-image',
  jpe: 'inline-file-image',
  jph: 'inline-file-image',
  jhc: 'inline-file-image',
  jpm: 'inline-file-image',
  jpx: 'inline-file-image',
  jpf: 'inline-file-image',
  jxr: 'inline-file-image',
  jxra: 'inline-file-image',
  jxrs: 'inline-file-image',
  jxs: 'inline-file-image',
  jxsc: 'inline-file-image',
  jxsi: 'inline-file-image',
  jxss: 'inline-file-image',
  ktx: 'inline-file-image',
  ktx2: 'inline-file-image',
  btif: 'inline-file-image',
  pti: 'inline-file-image',
  sgi: 'inline-file-image',
  svgz: 'inline-file-image',
  t38: 'inline-file-image',
  tif: 'inline-file-image',
  tiff: 'inline-file-image',
  tfx: 'inline-file-image',
  psd: 'inline-file-image',
  azv: 'inline-file-image',
  uvi: 'inline-file-image',
  uvvi: 'inline-file-image',
  uvg: 'inline-file-image',
  uvvg: 'inline-file-image',
  djvu: 'inline-file-image',
  djv: 'inline-file-image',
  dwg: 'inline-file-image',
  dxf: 'inline-file-image',
  fbs: 'inline-file-image',
  fpx: 'inline-file-image',
  fst: 'inline-file-image',
  mmr: 'inline-file-image',
  rlc: 'inline-file-image',
  dds: 'inline-file-image',
  mdi: 'inline-file-image',
  wdp: 'inline-file-image',
  npx: 'inline-file-image',
  b16: 'inline-file-image',
  tap: 'inline-file-image',
  vtf: 'inline-file-image',
  wbmp: 'inline-file-image',
  xif: 'inline-file-image',
  pcx: 'inline-file-image',
  '3ds': 'inline-file-image',
  ras: 'inline-file-image',
  cmx: 'inline-file-image',
  fh: 'inline-file-image',
  fhc: 'inline-file-image',
  fh4: 'inline-file-image',
  fh5: 'inline-file-image',
  fh7: 'inline-file-image',
  jng: 'inline-file-image',
  sid: 'inline-file-image',
  pic: 'inline-file-image',
  pct: 'inline-file-image',
  pnm: 'inline-file-image',
  pbm: 'inline-file-image',
  pgm: 'inline-file-image',
  ppm: 'inline-file-image',
  rgb: 'inline-file-image',
  tga: 'inline-file-image',
  xbm: 'inline-file-image',
  xpm: 'inline-file-image',
  xwd: 'inline-file-image',
  pps: 'inline-file-presentation',
  pot: 'inline-file-presentation',
  ppam: 'inline-file-presentation',
  pptm: 'inline-file-presentation',
  sldm: 'inline-file-presentation',
  ppsm: 'inline-file-presentation',
  potm: 'inline-file-presentation',
  sldx: 'inline-file-presentation',
  ppsx: 'inline-file-presentation',
  potx: 'inline-file-presentation',
} satisfies Record<string, IconName>));

function localFileIcon(path: string): IconName {
  const filename = path.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
  if (filename === 'skill.md') return 'inline-file-skill';
  const extension = filename.slice(filename.lastIndexOf('.') + 1);
  return FILE_LINK_ICONS.get(extension) ?? 'inline-file-document';
}

const textOf = (node: ExtraProps['node']): string => {
  if (!node) return '';
  let text = '';
  const visit = (child: NonNullable<ExtraProps['node']>['children'][number]) => {
    if (child.type === 'text') text += child.value;
    else if (child.type === 'element') child.children.forEach(visit);
  };
  node.children.forEach(visit);
  return text.trim();
};

const modified = (event: React.MouseEvent | React.KeyboardEvent): boolean => event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;

function GuestIdentifierLink({ identifier, className, children }: { identifier: string; className?: string; children: React.ReactNode }) {
  const { guestLinks, directory } = useMarkdownPresentation();
  const { t } = useI18n();
  const claim = guestLinks ? claimGuestIdentifier(guestLinks, identifier) : null;
  const guest = useGuestsStore((state) => (claim ? state.guests.find((entry) => entry.id === claim.guestId) : undefined));
  const name = guest?.name;
  const openChatLink = useOpenChatLink(directory);
  if (!claim || !guest || !name) return <>{children}</>;
  const pageUrl = claim.action === 'open' && !guestPanelOpensHere(guest) ? claim.url : undefined;
  const activate = (event: React.MouseEvent | React.KeyboardEvent) => {
    if ('key' in event && event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    if (pageUrl) openChatLink(pageUrl);
    else runGuestLink(claim, 'identifier', directory, t);
  };
  const label = pageUrl
    ? pageUrl
    : claim.action === 'open'
      ? t('chat.guestLink.open', { identifier, name })
      : t('chat.guestLink.attach', { identifier, name });
  return (
    <a
      role="button"
      tabIndex={0}
      className={className ? `${className} cursor-pointer` : 'cursor-pointer'}
      data-oc-guest-link={claim.guestId}
      data-openchamber-inline-link
      title={label}
      aria-label={label}
      onClick={activate}
      onKeyDown={activate}
    >
      <span data-openchamber-inline-link-icon data-export-ignore><Icon name="link" /></span>
      {children}
    </a>
  );
}

function ScreenMarkdownLink({ href, children: originalChildren, node, ...props }: React.ComponentProps<'a'> & ExtraProps) {
  if (node?.properties.dataOcGuestLink !== undefined) {
    return <GuestIdentifierLink identifier={textOf(node)} className={props.className}>{originalChildren}</GuestIdentifierLink>;
  }
  if (!href) {
    const { target: _target, rel: _rel, ...inert } = props;
    return <a {...inert}><MarkdownMediaLinkContext.Provider value={true}>{originalChildren}</MarkdownMediaLinkContext.Provider></a>;
  }
  return <ScreenMarkdownHref href={href} node={node} {...props}>{originalChildren}</ScreenMarkdownHref>;
}

function ScreenMarkdownHref({ href, children: originalChildren, node, ...props }: React.ComponentProps<'a'> & ExtraProps & { href: string }) {
  const children = <MarkdownMediaLinkContext.Provider value={true}>{originalChildren}</MarkdownMediaLinkContext.Provider>;
  const presentation = useMarkdownPresentation();
  const { directory } = presentation;
  const { t } = useI18n();
  const openChatLink = useOpenChatLink(directory);
  const openFile = useOpenMarkdownFile();
  const media = useMarkdownMedia();
  const openLinksInBrowserPanel = useUIStore((state) => state.openLinksInBrowserPanel);
  const text = textOf(node);
  const skill = parseSkillHref(href);
  const agent = parseAgentHref(href);
  const attachment = parseAttachmentHref(href);
  const session = isVSCodeRuntime() ? null : parseSessionLink(href, appOwnOrigins());
  const extensionInstall = isVSCodeRuntime() ? null : parseExtensionInstallLink(href);
  const mentionChips = React.useContext(SessionMentionChipsContext);
  const mentionChip = session ? mentionChips.get(sessionLinkKey(session)) : undefined;
  const referenceLink = React.useContext(ReferenceLinkChipsContext).get(href);
  const app = isAppLinkUrl(href);
  const file = presentation.fileNavigation && resolveMarkdownFile(href, directory, 'click', 'href');
  const revealPath = useRevealMarkdownPath();
  const folderUrlPath = presentation.fileNavigation && !file && revealPath ? localPathFromFileUrl(href) : null;
  const absoluteFolder = useConfirmedDirectoryPath(presentation.fileReferences && !file && revealPath && isDesktopLocalOriginActive()
    ? absoluteFolderPathFromHref(href)
    : null);
  const folder = folderUrlPath ?? absoluteFolder;
  const openFolder = useUIStore((state) => state.openContextFolder);
  const probeHref = Boolean(file || folder || app || session || skill || agent || attachment);
  const probe = probeHref ? href : text;
  const path = useConfirmedInlineFile(probe, probeHref ? 'href' : 'path');
  const textFile = Boolean(path && !probeHref);
  const localFilePath = file ? file.resolvedPath : textFile ? path : null;
  const localLinkIcon = folder ? 'inline-file-folder' : localFilePath ? localFileIcon(localFilePath) : null;
  const external = isExternalHttpUrl(href);
  const linkIcon = localLinkIcon ?? (external ? 'inline-link-web' : null);
  const hasMedia = node?.children.some(function containsMedia(child): boolean {
    return child.type === 'element' && (['img', 'picture', 'video', 'audio'].includes(child.tagName) || child.children.some(containsMedia));
  });
  const showPreview = presentation.loopbackPreview && isLoopbackHttpUrl(href) && directory
    && !(isDesktopShell() && openLinksInBrowserPanel);
  const guestClaim = presentation.guestLinks && external && !session && !app && !file && !folder && !textFile && !skill && !agent && !attachment && !extensionInstall
    ? claimGuestUrl(presentation.guestLinks, href)
    : null;
  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (media?.documentAssets && openMarkdownDocumentLink(event, media.documentAssets)) return;
    if (textFile && path) {
      activateMarkdownFile(event, (external) => { void openFile(text, path, external); });
      return;
    }
    if (session) {
      if (!external || !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) {
        event.preventDefault();
        void openSessionLink(session.sessionId, session.messageId);
        return;
      }
    }
    if (app) {
      event.preventDefault();
      event.stopPropagation();
      void openAppLinkWithConfirmation(href);
      return;
    }
    if (skill) return;
    if (file) {
      activateMarkdownFile(event, (external) => { void openFile(href, path ?? undefined, external, 'href'); });
      return;
    }
    if (folder) {
      activateMarkdownFile(event, () => openFolder(directory, folder));
      return;
    }
    if (href.startsWith('#') && !media?.documentAssets) {
      event.preventDefault();
      const id = decodeURIComponent(href.slice(1));
      const root = event.currentTarget.closest('[data-markdown-content]');
      const target = root ? Array.from(root.querySelectorAll<HTMLElement>('[id]')).find((element) => element.id === id) : null;
      target?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (guestClaim && !modified(event) && !isBuiltInLink(href)
      && runGuestLink(guestClaim, 'link', directory, t)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (external && !presentation.disableLinkSafety && !modified(event)) {
      event.preventDefault();
      event.stopPropagation();
      openChatLink(href);
    }
  };
  if (attachment) {
    return (
      <span
        className={attachment.openable ? INTERACTIVE_REFERENCE_CHIP_CLASS : INLINE_REFERENCE_CHIP_CLASS}
        data-attachment-citation={attachment.iconId}
        data-attachment-open={attachment.openable ? attachment.filename : undefined}
        role={attachment.openable ? 'button' : undefined}
        tabIndex={attachment.openable ? 0 : undefined}
        title={attachment.filename}
      >
        <svg className="size-[1.1em] shrink-0" aria-hidden="true"><use href={`#${attachment.iconId}`} /></svg>
        <span className={REFERENCE_CHIP_LABEL_CLASS}>{attachment.filename}</span>
      </span>
    );
  }
  if (extensionInstall) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="my-1 align-middle"
        onClick={() => requestGuestInstall({ source: extensionInstall.source, confirmed: extensionInstall.kind === 'path' })}
      >
        <Icon name="download" className="size-4" />
        {children}
      </Button>
    );
  }

  if (session && mentionChip) {
    return <SessionMentionChipButton chip={mentionChip} target={session} />;
  }
  if (referenceLink) {
    return <ReferenceLinkChipButton chip={referenceLink.chip} url={referenceLink.url} />;
  }
  if (agent) {
    return (
      <a data-openchamber-agent-mention="true" data-openchamber-inline-link href={buildAgentMentionUrl(agent)} target="_blank" rel="noopener noreferrer">
        <span data-openchamber-inline-link-icon data-export-ignore><Icon name="ai-agent" /></span>
        {children}
      </a>
    );
  }
  return (
    <>
      <a
        {...props}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        dir={text === href ? 'ltr' : props.dir}
        className={skill ? INTERACTIVE_REFERENCE_CHIP_CLASS : props.className}
        data-skill-name={skill ?? undefined}
        title={skill ? `$${skill}` : props.title}
        data-openchamber-local-link={localLinkIcon ?? undefined}
        data-openchamber-inline-link={skill ? undefined : ''}
        data-openchamber-file-link={path ? 'true' : undefined}
        data-openchamber-file-ref={path ? probe : undefined}
        data-openchamber-file-path={path ?? undefined}
        data-openchamber-file-ref-kind={path && probeHref ? 'href' : undefined}
        data-openchamber-folder-path={folder ?? undefined}
        onClick={handleClick}
        onAuxClick={(event) => {
          if (!app) return;
          event.preventDefault();
          if (event.button === 1) void openAppLinkWithConfirmation(href);
        }}
        onDragStart={app ? (event) => event.preventDefault() : undefined}
      >
        {skill && <Icon name="book-open" className="size-[1.1em] shrink-0" />}
        {!skill && !hasMedia && linkIcon && (
          <span data-openchamber-inline-link-icon data-export-ignore>
            <Icon name={linkIcon} />
          </span>
        )}
        {skill ? <span className={REFERENCE_CHIP_LABEL_CLASS}>{skill}</span> : children}
      </a>
      {showPreview && (
        <HoverTooltip label={t('terminalView.preview.openTitle')}>
          <Button
            variant="ghost"
            size="xs"
            className="ms-1 align-middle"
            data-export-ignore
            aria-label={t('terminalView.preview.open')}
            onClick={() => useUIStore.getState().openContextPreview(directory, href)}
          >
            <Icon name="global" className="size-3.5" />
          </Button>
        </HoverTooltip>
      )}
    </>
  );
}

import type { useI18n } from '@/lib/i18n';
import type { ToolPart } from '@/lib/opencode/model';
import { getToolMetadata } from '@/lib/toolHelpers';
import { activityToolKinds } from '../lib/turns/activityToolSummary';

const activityLabels = {
    reasoning: 'chat.reasoningTrace.thinking', read: 'chat.permissionCard.summary.read',
    write: 'chat.liveActivity.tool.write', edit: 'chat.permissionCard.summary.edit', patch: 'chat.permissionCard.summary.edit',
    shell: 'chat.permissionCard.summary.shell', glob: 'chat.permissionCard.summary.glob',
    grep: 'chat.permissionCard.summary.grep', webfetch: 'chat.permissionCard.summary.webfetch',
    websearch: 'chat.permissionCard.summary.websearch', skill: 'chat.permissionCard.summary.skill',
    wait_command: 'chat.liveActivity.tool.waitCommand', send_command_input: 'chat.liveActivity.tool.sendInput',
    read_command_output: 'chat.liveActivity.tool.readCommandOutput',
    wait: 'chat.liveActivity.tool.wait', store: 'chat.liveActivity.tool.store', load: 'chat.liveActivity.tool.load',
    list_stores: 'chat.liveActivity.tool.listStores', delete_store: 'chat.liveActivity.tool.deleteStore',
    view_image: 'chat.liveActivity.tool.viewImage', question: 'chat.liveActivity.tool.question',
    subagent: 'chat.liveActivity.tool.subagent', send_message: 'chat.liveActivity.tool.sendMessage',
    followup_task: 'chat.liveActivity.tool.followup', list_agents: 'chat.liveActivity.tool.listAgents',
    wait_agent: 'chat.liveActivity.tool.waitAgent', interrupt_agent: 'chat.liveActivity.tool.interruptAgent',
    todowrite: 'chat.workStatus.section.tasks', web: 'chat.liveActivity.tool.web', control: 'chat.liveActivity.title',
    find_on_page: 'chat.liveActivity.tool.findOnPage', screenshot: 'chat.liveActivity.tool.screenshot',
    click_page: 'chat.liveActivity.tool.clickPage', search_images: 'chat.liveActivity.tool.searchImages',
    query_finance: 'chat.liveActivity.tool.finance', query_weather: 'chat.liveActivity.tool.weather',
    query_time: 'chat.liveActivity.tool.time', query_sports: 'chat.liveActivity.tool.sports',
    codesearch: 'chat.liveActivity.tool.codeSearch', plan_enter: 'chat.liveActivity.tool.planEnter',
    plan_exit: 'chat.liveActivity.tool.planExit', structuredoutput: 'chat.liveActivity.tool.structured',
    fill_form: 'chat.liveActivity.tool.form', press_key: 'chat.liveActivity.tool.key',
    hover: 'chat.liveActivity.tool.hover', drag: 'chat.liveActivity.tool.drag', wait_page: 'chat.liveActivity.tool.waitPage',
    evaluate_page: 'chat.liveActivity.tool.evaluate', read_console: 'chat.liveActivity.tool.console', read_network: 'chat.liveActivity.tool.network',
    highlight: 'chat.liveActivity.tool.highlight', hide_highlight: 'chat.liveActivity.tool.hideHighlight',
    upload_file: 'chat.liveActivity.tool.upload', drop_file: 'chat.liveActivity.tool.drop',
    'browser.playwright': 'chat.liveActivity.tool.web', 'session.archive': 'chat.liveActivity.tool.archive',
    'schedule.status': 'chat.liveActivity.tool.scheduleStatus', 'terminal.list': 'chat.liveActivity.tool.listTerminals',
    'terminal.read': 'chat.liveActivity.tool.readTerminal', 'lead.brief': 'chat.liveActivity.tool.brief',
    'lead.digest': 'chat.liveActivity.tool.digest', 'secret.run': 'chat.liveActivity.tool.protectedCommand',
    'projects.list': 'chat.liveActivity.action.projectsList', 'models.list': 'chat.liveActivity.action.modelsList',
    'models.search': 'chat.liveActivity.action.modelsSearch', 'session.list': 'chat.liveActivity.action.sessionList',
    'session.create': 'chat.liveActivity.action.sessionCreate', 'session.send': 'chat.liveActivity.action.sessionSend',
    'session.fork': 'chat.liveActivity.action.sessionFork', 'session.status': 'chat.liveActivity.action.sessionStatus',
    'session.messages': 'chat.liveActivity.action.sessionMessages', 'session.moveToWorktree': 'chat.liveActivity.action.sessionMove',
    'session.search': 'chat.liveActivity.action.sessionSearch',
    'session.link': 'chat.liveActivity.action.sessionLink', 'session.unlink': 'chat.liveActivity.action.sessionUnlink',
    'session.markDone': 'chat.liveActivity.action.sessionDone', 'session.track': 'chat.liveActivity.action.sessionTrack',
    'pr.watch': 'chat.liveActivity.action.prWatch', 'pr.unwatch': 'chat.liveActivity.action.prUnwatch',
    'wait.list': 'chat.liveActivity.action.waitList', 'wait.start': 'chat.liveActivity.action.waitStart',
    'wait.stop': 'chat.liveActivity.action.waitStop', 'work.name': 'chat.liveActivity.action.workName',
    'file.open': 'chat.liveActivity.action.fileOpen', 'schedule.list': 'chat.liveActivity.action.scheduleList',
    'schedule.create': 'chat.liveActivity.action.scheduleCreate', 'schedule.update': 'chat.liveActivity.action.scheduleUpdate',
    'schedule.run': 'chat.liveActivity.action.scheduleRun', 'schedule.delete': 'chat.liveActivity.action.scheduleDelete',
    'schedule.toggle': 'chat.liveActivity.action.scheduleToggle', 'knowledge.list': 'chat.liveActivity.action.knowledgeList',
    'knowledge.save': 'chat.liveActivity.action.knowledgeSave', 'knowledge.delete': 'chat.liveActivity.action.knowledgeDelete',
    'knowledge.show': 'chat.liveActivity.action.knowledgeShow', 'memory.read': 'chat.liveActivity.action.memoryRead',
    'memory.list': 'chat.liveActivity.action.memoryList', 'memory.save': 'chat.liveActivity.action.memorySave',
    'memory.delete': 'chat.liveActivity.action.memoryDelete', 'notify.send': 'chat.liveActivity.action.notifySend',
    'usage.read': 'chat.liveActivity.action.usageRead', 'image.generate': 'chat.liveActivity.action.imageGenerate',
    'render.page': 'chat.liveActivity.action.renderPage', 'secret.request': 'chat.liveActivity.action.secretRequest',
    'secret.forget': 'chat.liveActivity.action.secretForget',
    'browser.open': 'chat.permissionCard.summary.webfetch', 'browser.snapshot': 'chat.liveActivity.action.viewPage',
    'browser.click': 'chat.liveActivity.tool.clickPage', 'browser.type': 'chat.liveActivity.action.typePage',
    'browser.select': 'chat.liveActivity.action.selectPage', 'browser.scroll': 'chat.liveActivity.action.scrollPage',
    'browser.back': 'contextPanel.browser.back', 'browser.forward': 'contextPanel.browser.forward',
    'browser.inspect': 'chat.liveActivity.action.inspectPage', 'browser.capture': 'chat.liveActivity.tool.screenshot',
    'browser.resize': 'chat.liveActivity.action.resizePage', 'browser.close': 'chat.liveActivity.action.closePage',
    'opencode:session_rename': 'chat.liveActivity.action.sessionRename', 'opencode:session_move': 'chat.liveActivity.action.sessionMoveDirectory',
    'opencode:worktree_create': 'chat.liveActivity.action.worktreeCreate', 'opencode:worktree_list': 'chat.liveActivity.action.worktreeList',
    'opencode:worktree_remove': 'chat.liveActivity.action.worktreeRemove', 'opencode:models': 'chat.liveActivity.action.modelsSearch',
    'opencode:list_mcp_resources': 'chat.liveActivity.action.resourceList', 'opencode:read_mcp_resource': 'chat.liveActivity.action.resourceRead',
    'opencode:schedule_create': 'chat.liveActivity.action.scheduleCreate', 'opencode:schedule_list': 'chat.liveActivity.action.scheduleList',
    'opencode:schedule_pause': 'chat.liveActivity.action.schedulePause', 'opencode:schedule_resume': 'chat.liveActivity.action.scheduleResume',
    'opencode:schedule_delete': 'chat.liveActivity.action.scheduleDelete', 'opencode:automation_create': 'chat.liveActivity.action.scheduleCreate',
    'opencode:automation_list': 'chat.liveActivity.action.scheduleList', 'opencode:automation_pause': 'chat.liveActivity.action.schedulePause',
    'opencode:automation_resume': 'chat.liveActivity.action.scheduleResume', 'opencode:automation_delete': 'chat.liveActivity.action.scheduleDelete',
    'opencode:artifact_create': 'chat.liveActivity.action.artifactCreate', 'opencode:artifact_read': 'chat.liveActivity.action.artifactRead',
    'opencode:artifact_update': 'chat.liveActivity.action.artifactUpdate', 'opencode:artifact_delete': 'chat.liveActivity.action.artifactDelete',
} as const;

const hasLabel = (name: string): name is keyof typeof activityLabels => Object.hasOwn(activityLabels, name);

export function activityToolLabel(name: string, t: ReturnType<typeof useI18n>['t']): string {
    if (hasLabel(name)) return t(activityLabels[name]);
    return getToolMetadata(name.replace(/^(?:mcp_)?openchamber[_.]/, '')).displayName;
}

export function toolRowLabel(part: ToolPart, t: ReturnType<typeof useI18n>['t'], namespace?: string): string {
    const kinds = activityToolKinds(part);
    if (!kinds.length) return namespace ? getToolMetadata(namespace).displayName : t('chat.liveActivity.tool.script');
    if (kinds.every(hasLabel)) return kinds.map(kind => t(activityLabels[kind])).join(' · ');
    return getToolMetadata(part.tool).displayName;
}

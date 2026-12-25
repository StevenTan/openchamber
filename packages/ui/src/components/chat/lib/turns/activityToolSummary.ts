import type { Part, ToolInput } from '@/lib/opencode/model';
import { activityToolName, directToolName, isExecuteTool, normalizeToolName, opencodeNamespaceTool } from '@/lib/opencode/tools';
import { z } from 'zod';

const aliases = new Map(Object.entries({
    patch: 'edit',
    bash: 'shell', exec_command: 'shell', commands_exec_command: 'shell',
    commands_write_stdin: 'write_stdin', commands_clock_sleep: 'wait', clock_sleep: 'wait',
    commands_store: 'store', commands_load: 'load',
    commands_list_stores: 'list_stores', commands_delete_store: 'delete_store',
    file_write: 'write', file_edit: 'edit', file_patch: 'patch', file_read: 'read', file_view_image: 'view_image',
    read_file: 'read', view_file: 'read', edit_file: 'edit', write_to_file: 'write', apply_patch: 'patch',
    grep_search: 'grep', find_by_name: 'glob', search_web: 'websearch', read_url_content: 'webfetch',
    generate_image: 'image.generate', request_question: 'question',
    spawn_agent: 'subagent', collab_spawn_agent: 'subagent',
    collab_send_message: 'send_message', collab_followup_task: 'followup_task', collab_list_agents: 'list_agents',
    collab_wait_agent: 'wait_agent', collab_interrupt_agent: 'interrupt_agent',
} as const));

const webOperations = {
    search_query: 'websearch', open: 'webfetch', click: 'click_page', find: 'find_on_page',
    screenshot: 'screenshot', image_query: 'search_images', finance: 'query_finance',
    weather: 'query_weather', time: 'query_time', sports: 'query_sports',
} as const;

const browserOperations = new Map(Object.entries({
    navigate: 'browser.open', navigate_back: 'browser.back', take_screenshot: 'browser.capture',
    find: 'find_on_page', select_option: 'browser.select', fill_form: 'fill_form', press_key: 'press_key',
    hover: 'hover', drag: 'drag', wait_for: 'wait_page', evaluate: 'evaluate_page',
    console_messages: 'read_console', network_requests: 'read_network', network_request: 'read_network',
    highlight: 'highlight', hide_highlight: 'hide_highlight', file_upload: 'upload_file', drop: 'drop_file',
} as const));

const applicationScopes = new Map(Object.entries({
    openchamber: '', openchamber_control: '', openchamber_memory: 'memory', openchamber_knowledge: 'knowledge',
    openchamber_schedule: 'schedule', openchamber_terminal: 'terminal', openchamber_web: 'browser', browser_panel: 'browser',
    openchamber_notify: 'notify', openchamber_usage: 'usage', openchamber_image: 'image', openchamber_render: 'render', openchamber_secret: 'secret',
} as const));
const defaultActions = new Map(Object.entries({
    openchamber_notify: 'notify.send', openchamber_usage: 'usage.read', openchamber_image: 'image.generate', openchamber_render: 'render.page',
} as const));
const controlShortcuts = new Map(Object.entries({
    search: 'models.search', archive: 'session.archive', markDone: 'session.markDone', track: 'session.track',
    create: 'session.create', send: 'session.send', fork: 'session.fork', status: 'session.status', messages: 'session.messages',
    moveToWorktree: 'session.moveToWorktree', link: 'session.link', unlink: 'session.unlink',
    watch: 'pr.watch', unwatch: 'pr.unwatch', start: 'wait.start', stop: 'wait.stop', name: 'work.name', open: 'file.open',
    brief: 'lead.brief', digest: 'lead.digest',
} as const));

const summaryInput = z.object({
    action: z.string().optional().catch(undefined),
    chars: z.string().optional().catch(undefined),
});

export function activityToolKinds(part: Part): string[] {
    if (part.type === 'reasoning') return ['reasoning'];
    if (part.type !== 'tool') return [];
    const called = activityToolName(part.tool);
    const raw = directToolName(called).toLowerCase().replace(/^openchamber_/, '');
    if (isExecuteTool(called) || raw === 'execute') return [];
    const input: ToolInput = part.state.input;
    const parsed = summaryInput.parse(input);
    const scope = applicationScopes.get(called);
    if (scope !== undefined) {
        const action = defaultActions.get(called) ?? parsed.action;
        if (action) return [scope && !action.includes('.') ? `${scope}.${action}` : controlShortcuts.get(action) ?? action];
        return ['control'];
    }
    const opencode = opencodeNamespaceTool(called);
    if (opencode) return [`opencode:${opencode}`];
    const name = aliases.get(raw) ?? normalizeToolName(raw);
    if (name === 'write_stdin') {
        if (input.close_stdin === true || parsed.chars) return ['send_command_input'];
        return [input.offset !== undefined || input.length !== undefined ? 'read_command_output' : 'wait_command'];
    }
    if (raw === 'web_run') {
        const operations = Object.entries(webOperations).flatMap(([key, kind]) => Array.isArray(input[key]) && input[key].length > 0 ? [kind] : []);
        return operations.length ? operations : ['web'];
    }
    if (raw.startsWith('browser_')) {
        const operation = raw.slice('browser_'.length);
        return [browserOperations.get(operation) ?? `browser.${operation}`];
    }
    return [aliases.get(name) ?? name];
}

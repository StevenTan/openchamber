import { expect, test } from 'bun:test';
import type { ToolInput, ToolPart } from '@/lib/opencode/model';
import { dict as zh } from '@/lib/i18n/messages/zh-CN';
import { activityToolKinds } from './activityToolSummary';
import { activityToolLabel, toolRowLabel } from '../../components/activityToolLabels';
import { temporaryDataDetail } from '@/lib/opencode/tools';
import { activityToolLabelsI18n } from '@/lib/i18n/messages/activity-tool-labels.i18n';
import { activitySessionLabelsI18n } from '@/lib/i18n/messages/activity-session-labels.i18n';
import { activityResourceLabelsI18n } from '@/lib/i18n/messages/activity-resource-labels.i18n';

const part = (tool: string, input: ToolInput = {}): ToolPart => ({
    type: 'tool', tool, id: 'call', callID: 'call', sessionID: 's', messageID: 'm',
    state: { status: 'running', input, metadata: {}, time: { start: 1 } },
});

test('command waits, input and namespaced tools have Chinese operation labels', () => {
    const cases: [string, ToolInput, string][] = [
        ['openchamber_commands_exec_command', { cmd: 'pwd' }, '运行命令'],
        ['mcp_openchamber_commands_write_stdin', { chars: '' }, '等待命令'],
        ['openchamber_commands.write_stdin', { chars: 'yes\n' }, '发送命令输入'],
        ['openchamber_commands_write_stdin', { chars: '', close_stdin: true }, '发送命令输入'],
        ['openchamber_commands_write_stdin', { offset: -10, length: 10 }, '读取命令输出'],
        ['openchamber_commands_clock_sleep', {}, '等待'],
        ['openchamber_commands_store', {}, '保存临时数据'],
        ['openchamber_commands_load', {}, '读取临时数据'],
        ['openchamber_commands_list_stores', {}, '列出临时数据'],
        ['openchamber_commands_delete_store', {}, '删除临时数据'],
        ['file_write', {}, '写入文件'],
        ['runtime.write:2', {}, '写入文件'],
        ['runtime.read:2', {}, '读取文件'],
        ['file_edit', {}, '编辑文件'],
        ['file.view_image', {}, '查看图片'],
        ['openchamber_list_agents', {}, '查看代理列表'],
        ['openchamber_followup_task', {}, '追加代理任务'],
        ['web.run', { search_query: [{ q: 'hello' }] }, '搜索网络'],
        ['web_run', { open: [{ ref_id: 'https://example.com' }] }, '打开网页'],
        ['browser_fill_form', {}, '填写表单'],
        ['browser_evaluate', {}, '运行网页代码'],
        ['browser_network_requests', {}, '查看网络请求'],
        ['openchamber_terminal', { action: 'list' }, '查看终端列表'],
        ['openchamber_terminal', { action: 'terminal.read' }, '读取终端输出'],
        ['openchamber_memory', { action: 'read' }, '读取记忆'],
        ['openchamber_schedule', { action: 'list' }, '查看计划任务'],
        ['openchamber_notify', {}, '发送通知'],
        ['openchamber_usage', {}, '查询用量'],
        ['openchamber_image', {}, '生成图片'],
        ['openchamber_render', {}, '展示页面'],
        ['openchamber_control', { action: 'create' }, '创建会话'],
        ['opencode_session_rename', {}, '重命名会话'],
        ['browser_snapshot', {}, '读取页面'],
    ];
    for (const [tool, input, label] of cases) {
        const kinds = activityToolKinds(part(tool, input));
        expect(kinds.map(kind => activityToolLabel(kind, key => zh[key]))).toEqual([label]);
        expect(toolRowLabel(part(tool, input), key => zh[key])).toBe(label);
    }
});

test('script wrappers have no summary count and application actions use their concrete labels', () => {
    for (const tool of ['execute', 'openchamber_execute', 'mcp_openchamber_execute']) {
        expect(activityToolKinds(part(tool))).toEqual([]);
        expect(toolRowLabel(part(tool), key => zh[key])).toBe('脚本');
    }
    const kinds = activityToolKinds(part('openchamber_control', { action: 'session.create' }));
    expect(kinds).toEqual(['session.create']);
    expect(activityToolLabel(kinds[0], key => zh[key])).toBe('创建会话');
    expect(activityToolKinds(part('file_patch'))).toEqual(activityToolKinds(part('edit')));
});

test('temporary data rows use the key and note captured at the time of the call', () => {
    const save = part('openchamber_commands_store', { key: 'f5', value: 'private', description: '训练样本' });
    const read = part('mcp_openchamber_commands_load', { key: 'f5' });
    expect(temporaryDataDetail(save.tool, save.state)).toBe('f5 · 训练样本');
    expect(temporaryDataDetail(read.tool, read.state)).toBe('f5');
    expect(temporaryDataDetail(read.tool, { ...read.state, status: 'completed', output: 'private', time: { start: 1, end: 2 }, metadata: { storeDescription: '训练样本' } })).toBe('f5 · 训练样本');
});

test('activity operation labels are translated in every supported locale', () => {
    for (const translations of [activityToolLabelsI18n, activitySessionLabelsI18n, activityResourceLabelsI18n]) {
        const english = translations.en;
        const englishValues = Object.values(english);
        for (const [locale, dictionary] of Object.entries(translations)) {
            expect(Object.keys(dictionary)).toEqual(Object.keys(english));
            if (locale !== 'en') for (const [index, value] of Object.values(dictionary).entries()) expect(value).not.toBe(englishValues[index]);
        }
    }
});

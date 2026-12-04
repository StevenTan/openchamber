import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { SessionID } from '@opencode/schema/session-id';
import { z } from 'zod';
import type { SyncEvent } from '@openchamber/sdk/conversations/events';
import type { Session, SessionOutcome } from '@openchamber/sdk/conversations/model';
import type { Collaborate, CollaborationRequest } from '../agent-tool/collaboration-tools.js';
import { createMessageId } from '../dispatch-results/runtime.js';
import { toolPermissionDenied, type ToolPermissionSession } from '../agent-tool/permissions.js';
import type { ConversationStorage } from './conversation-storage.js';
import type { ConversationApi } from './conversation-contract.js';
import type { ConversationInput } from './conversation-input.js';

interface Options {
  storage: ConversationStorage;
  api(id: string, directory?: string): ConversationApi;
  input: ConversationInput;
  initialize(id: string, directory: string, source: { id: string; directory: string }): Promise<void>;
  abortTools(id: string): void;
  activeModel(id: string): Session['model'];
  readSubagentMaxDepth?: (() => Promise<number | undefined>) | undefined;
  nativeParent(id: string, directory: string): Promise<string | undefined>;
}

export function createAgentCollaboration({ storage, api, input, initialize, nativeParent, activeModel, abortTools, readSubagentMaxDepth }: Options) {
  const { catalog, index } = storage;
  const wake = new EventEmitter();
  index.exec(`CREATE TABLE IF NOT EXISTS agent_mail (
    recipient TEXT NOT NULL, message_id TEXT, sender TEXT NOT NULL, kind TEXT NOT NULL,
    PRIMARY KEY(recipient, message_id)
  );
  CREATE TRIGGER IF NOT EXISTS delete_agent_mail AFTER DELETE ON conversations BEGIN
    DELETE FROM agent_mail WHERE recipient = OLD.id;
  END`);
  function notify(recipient: string, messageID: string | undefined, sender: string, kind: string) {
    index.run('INSERT OR IGNORE INTO agent_mail VALUES (?, ?, ?, ?)', [recipient, messageID ?? null, sender, kind]);
    wake.emit(recipient, 'mail');
  }
  const drain = (id: string) => index.transaction(() => {
    const updates = index.all('SELECT sender, message_id AS messageID, kind FROM agent_mail WHERE recipient = ? ORDER BY rowid', [id]);
    index.run('DELETE FROM agent_mail WHERE recipient = ?', [id]);
    return updates;
  });
  async function parent(id: string) {
    const delegated = catalog.delegation(id);
    if (delegated) return delegated.parentID;
    const session = catalog.get(id);
    if (session?.parentID && session.backendID === 'opencode') return nativeParent(id, session.directory);
    return undefined;
  }
  async function ancestry(id: string) {
    const path = [id];
    for (let ancestor = await parent(id); ancestor; ancestor = await parent(ancestor)) path.push(ancestor);
    return path;
  }
  function taskPath(ancestors: string[]) {
    return ['/root', ...ancestors.slice(0, -1).reverse().map(id => catalog.delegation(id)?.name ?? id)].join('/');
  }
  async function resolve(target: string, caller: string, root: string) {
    if (catalog.get(target)) return target;
    const absolute = target.startsWith('/');
    const names = target.split('/');
    if (absolute && names.splice(0, 2)[1] !== 'root') throw new Error('Unknown agent path: ' + target);
    let id = absolute ? root : caller;
    for (const name of names) {
      const child = catalog.childIDs(id).find(key => (catalog.delegation(key)?.name ?? key) === name);
      if (!child || await parent(child) !== id) throw new Error('Unknown agent path: ' + target);
      id = child;
    }
    return id;
  }
  const spawning = new Set<string>();
  async function spawn(source: Session, path: string[], callingApi: ConversationApi, args: Extract<CollaborationRequest, { name: 'spawn_agent' }>['input'], policy: ToolPermissionSession, signal: AbortSignal) {
    const caller = source.id;
    const { task_name: title, message: task, model: requested, reasoning_effort: effort } = args;
    const fork = args.fork_turns === 'all';
    if (fork && (requested || effort)) throw new Error('Full-history children inherit the parent model and reasoning effort');
    const oc = source.backendID === 'opencode';
    const limit = await readSubagentMaxDepth?.() ?? 1;
    if (path.length > limit) throw new Error('Subagent depth limit reached: ' + limit);
    const role = args.agent ?? (oc ? 'general' : 'antigravity');
    await policy.assert({ action: 'subagent', resources: [role], save: [role] }, signal);
    const agents = await callingApi.agents();
    const roles = oc ? agents.filter(item => item.mode !== 'primary') : agents;
    const agent = roles.find(item => item.id === role);
    if (!agent) throw new Error('Unavailable subagent role: ' + role + '. Available: ' + roles.map(item => item.id).join(', '));
    const inherited = activeModel(caller) ?? source.model;
    let model = fork ? inherited : agent.model ?? inherited;
    if (requested || effort || (!fork && agent.model)) {
      const { models } = await callingApi.catalog(caller, false, ['chat']);
      const selected = models.find(item => item.enabled && (requested
        ? requested === item.providerID + '/' + item.modelID || item.providerID === model?.providerID && item.modelID === requested
        : item.providerID === model?.providerID && item.modelID === model.id));
      if (!selected) throw new Error('Unavailable subagent model: ' + (requested ?? model?.id));
      const variant = effort ?? (selected.providerID === model?.providerID && selected.modelID === model.id ? model.variant : undefined);
      if (effort && !selected.variants.some(item => item.id === effort)) throw new Error('Unavailable reasoning effort: ' + effort);
      model = { providerID: selected.providerID, id: selected.modelID, ...variant && { variant } };
    }
    if (!model) throw new Error('Parent session has no selected model');
    const delegation = { parentID: caller, name: title };
    let child: Session;
    if (fork) {
      child = await callingApi.fork(caller, undefined, undefined, session => catalog.change(session.id, session, { delegation, title }));
    } else {
      const id = oc ? SessionID.create() : `ses_ag_${randomUUID().replaceAll('-', '')}`;
      child = await catalog.createDelegated(id, delegation, () => callingApi.create({ id, title, agent: role, model, parentID: caller, permissions: source.permissions }));
    }
    if (oc) await initialize(child.id, child.directory, source);
    if (fork) {
      if (child.agent !== role) await callingApi.agent(child.id, role);
      if (child.model?.id !== model.id || child.model.providerID !== model.providerID || child.model.variant !== model.variant) await callingApi.model(child.id, model);
    }
    const parentPath = taskPath(path);
    const childPath = parentPath + '/' + title;
    const instructions = [`You are the subagent at ${childPath}. Your parent agent is ${parentPath}.`];
    if (fork) instructions.push('The preceding conversation was forked from your parent. Use it only as background for the task below.');
    if (path.length === limit) {
      instructions.push('You have reached the subagent depth limit. Complete the task yourself.');
    } else if (oc) {
      const rules = [...agent.permissions, ...child.permissions ?? []];
      if (roles.every(candidate => toolPermissionDenied('subagent', candidate.id, rules))) {
        instructions.push('You do not have permission to spawn subagents. Complete the task yourself.');
      }
    }
    const text = instructions.join(' ') + '\n\n' + task;
    await input.deliver(child.id, child.directory, { type: 'context', context: { origin: 'agent', text, description: title } }, { signal });
    return { agent_id: child.id, task_name: childPath, parent_id: caller, agent: role, model };
  }
  const collaborate: Collaborate = async (caller, request, policy, signal) => {
    if (request.name === 'wait_agent') {
      const updates = drain(caller);
      if (updates.length) return { updates, reason: 'mail' };
      const deadline = AbortSignal.timeout(request.input.timeout_ms);
      try {
        const [reason] = await once(wake, caller, { signal: AbortSignal.any([signal, deadline]) });
        return { updates: drain(caller), reason };
      } catch (error) {
        signal.throwIfAborted();
        if (deadline.aborted) return { updates: [], reason: 'timeout' };
        throw error;
      }
    }
    const callingApi = api(caller, policy.directory);
    const source = await callingApi.get(caller);
    const path = await ancestry(caller);
    const root = z.string().parse(path.at(-1));
    if (request.name === 'spawn_agent') {
      const name = request.input.task_name;
      const key = caller + '/' + name;
      if (spawning.has(key) || catalog.childIDs(caller).some(id => catalog.delegation(id)?.name === name)) throw new Error('Child name already in use: ' + name);
      spawning.add(key);
      try { return await spawn(source, path, callingApi, request.input, policy, signal); }
      finally { spawning.delete(key); }
    }
    if (request.name === 'list_agents') {
      const statuses = await callingApi.statuses();
      const agents: Array<{ id: string; parentID?: string; task_name: string; title: string; status: string; outcome?: SessionOutcome }> = [];
      const visit = async (id: string, name: string, parentID?: string) => {
        const session = await callingApi.get(id);
        agents.push({ id, task_name: name, ...parentID && { parentID }, title: session.title, status: statuses[id]?.type ?? 'idle', ...session.outcome && { outcome: session.outcome } });
        for (const child of catalog.childIDs(id)) if (await parent(child) === id) await visit(child, name + '/' + (catalog.delegation(child)?.name ?? child), id);
      };
      const prefix = request.input.path_prefix;
      const start = prefix ? await resolve(prefix, caller, root) : root;
      const branch = await ancestry(start);
      if (branch.at(-1) !== root) throw new Error('Agent must belong to this tree');
      await visit(start, taskPath(branch), branch[1]);
      return { agents };
    }
    const target = await resolve(request.input.target, caller, root);
    if (request.name === 'send_message') {
      if (target === caller || (await ancestry(target)).at(-1) !== path.at(-1)) throw new Error('Recipient must be another agent in this tree');
      const id = createMessageId(Date.now());
      const recipient = await callingApi.get(target);
      await api(target, recipient.directory).context(target, { id, origin: 'agent', description: source.title, text: request.input.message, metadata: { senderID: caller }, resume: false, delivery: 'steer' }, { signal });
      notify(target, id, caller, 'message');
      return { messageID: id };
    }
    if (await parent(target) !== caller) throw new Error('Target must be your direct child');
    const recipient = await callingApi.get(target);
    if (request.name === 'interrupt_agent') {
      abortTools(target);
      return api(target, recipient.directory).interrupt(target);
    }
    const id = await input.deliver(target, recipient.directory, { type: 'context', context: { origin: 'agent', text: request.input.message, metadata: { senderID: caller }, delivery: 'steer' } }, { signal });
    if (id) notify(target, id, caller, 'followup');
    return { messageID: id };
  };
  async function report(child: Session, parentID: string, messageID: string | undefined, outcome: SessionOutcome) {
    const message = messageID && await api(child.id, child.directory).message(child.id, messageID);
    const text = message && message.parts.filter(part => part.type === 'text').map(part => part.text).join('\n');
    const description = child.title;
    const state = { succeeded: 'completed', interrupted: 'cancelled', failed: 'error' }[outcome];
    const metadata = { source: 'subagent', childID: child.id, agent: child.agent ?? 'antigravity', state, ...messageID && { messageID } };
    const body = text || (message && message.info.role === 'assistant' && message.info.error?.message) || state;
    const preview = body.length <= 8192 ? body : body.slice(0, 8192) + '\n[Full response: ' + child.id + ', message ' + messageID + ']';
    const context = { origin: 'agent' as const, description, metadata, text: `<subagent sessionID="${child.id}" state="${state}">\n${preview}\n</subagent>` };
    const recipient = api(parentID, child.directory);
    const session = await recipient.get(parentID);
    const resume = session.outcome !== 'interrupted' || ((await recipient.statuses())[parentID]?.type ?? 'idle') !== 'idle';
    await input.deliver(parentID, child.directory, { type: 'context', context: { ...context, resume, delivery: 'steer' } });
    notify(parentID, messageID, child.id, outcome);
  }
  return {
    collaborate,
    userInput: (id: string) => { wake.emit(id, 'user_input'); },
    observe(event: SyncEvent, owner?: string) {
      const outcome = event.type === 'session.idle' ? event.properties.outcome : event.type === 'session.patched' && event.properties.patch.outcome === 'failed' ? 'failed' : undefined;
      if (!outcome || (event.type !== 'session.idle' && event.type !== 'session.patched')) return;
      const child = catalog.get(event.properties.sessionID);
      if (!child?.parentID) return;
      const delegated = catalog.delegation(child.id);
      if (!delegated) {
        if (child.backendID === 'opencode') void nativeParent(child.id, child.directory).then(id => {
          if (id) notify(id, owner, child.id, outcome);
        }).catch(error => console.error('[subagent] Reading parent failed', child.id, error));
        return;
      }
      void report(child, delegated.parentID, owner, outcome).catch(error => {
        notify(delegated.parentID, owner, child.id, 'report_delivery_failed');
        console.error('[subagent] Report delivery failed', child.id, error);
      });
    },
  };
}

import { ChannelTransport } from '../client/channel-transport.js';
import { RegistryClient } from '../client/registry-client.js';
import type { AgentRegistration, ChannelMessage } from '../types/messages.js';
import {NativeWorkflow} from './native-workflow.js';
import { GeminiWebStore } from './store.js';

export interface RelayOptions {
  registryUrl: string; agentId: string; identity: string; allowedSenders: string[]; allowLocalClients?: boolean; projectPath: string; statePath?:string;
}
export function localRegistry(value: string): string {
  const u = new URL(value);
  if (u.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) ||
      u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw new Error('Registry must be a plain loopback HTTP URL');
  return u.origin;
}
/** The relay never opens a browser, reads cookies, or evaluates model output.
 * A worker uses its own approved browser tools and the durable lease protocol. */
export class GeminiWebRelay {
  private transport: ChannelTransport;
  private registry: RegistryClient;
  private localSenders = new Set<string>();
  constructor(private store: GeminiWebStore, private options: RelayOptions) {
    const registryUrl = localRegistry(options.registryUrl);
    if (!options.allowedSenders.length && !options.allowLocalClients) throw new Error('At least one exact sender ID must be allowed');
    this.transport = new ChannelTransport({registryUrl});
    this.registry = new RegistryClient(registryUrl);
  }
  accepts(m: ChannelMessage): boolean {
    return m.toAgentId === this.options.agentId && (m.identity ?? 'global') === this.options.identity &&
      (this.options.allowedSenders.includes(m.fromAgentId) || this.localSenders.has(m.fromAgentId)) && m.kind === 'task_request';
  }
  async tick(): Promise<void> {
    const o = this.options;
    const registration: AgentRegistration = {
      agentId: o.agentId, name: 'Gemini web (Argon)', url: '', wsUrl: '', port: 0,
      projectPath: o.projectPath, projectName: 'Gemini web relay', projectType: 'browser',
      registeredAt: Date.now(), entryType: 'client', identity: o.identity,
      clientInfo: {clientName: 'gemini-web', clientVersion: '0.1.0'},
      card: {name: 'Gemini web (Argon)', description: 'Existing-chat browser worker; requires an approved browser tool and explicit conversation binding.',
        url: '', version: '0.1.0', protocolVersion: '0.3.0',
        capabilities: {streaming: false, pushNotifications: false, stateTransitionHistory: true},
        defaultInputModes: ['text'], defaultOutputModes: ['text'], skills: []},
    };
    await this.transport.registerClient(registration);
    if (o.allowLocalClients) {
      this.localSenders = new Set((await this.registry.listAgents()).filter(a =>
        a.entryType === 'client' && (a.identity ?? 'global') === o.identity &&
        /claude|codex/i.test(a.clientInfo?.clientName ?? '')
      ).map(a => a.agentId));
    }
    // Reconcile persisted snapshots, including requests posted while this process was down.
    for (const summary of await this.registry.listChannelConversations({pendingOnly: true})) {
      const snapshot = await this.registry.getChannelConversation(summary.conversationId);
      if (!snapshot) continue;
      for (const message of snapshot.messages) {
        if (!this.accepts(message)) continue;
        if (snapshot.acknowledgements.some(a => a.messageId === message.messageId && ['answered','failed'].includes(a.state))) continue;
        try {
          const fresh = this.store.enqueue(message);
          if (fresh) await this.transport.postChannelAck({messageId: message.messageId, conversationId: message.conversationId,
            state: 'delivered_to_bridge', actorId: o.agentId, actorType: 'bridge', detail: 'Durably queued; not yet sent to Gemini'});
        } catch (err) {
          // Unbound conversations stay pending: binding later must not require a new request.
          console.error(`[Gemini web] ${message.messageId}: ${String(err)}`);
        }
      }
    }
    if(o.statePath){const native=new NativeWorkflow(o.statePath+'.native.sqlite');try{
      for(const e of native.outbox()){await this.transport.postChannelMessage(e.payload);native.sent(e.id);}
    }finally{native.close();}}
    for (const item of this.store.outbox()) {
      // Stable messageId makes a retry after a lost HTTP response idempotent in the registry.
      await this.transport.postChannelMessage(item.payload);
      await this.transport.postChannelAck({messageId: item.payload.replyTo!, conversationId: item.payload.conversationId,
        state: item.payload.kind === 'error' ? 'failed' : 'answered', actorId: o.agentId, actorType: 'bridge'});
      this.store.sent(item.id);
    }
  }
}

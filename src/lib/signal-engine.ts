/**
 * Signal Engine — declarative automation for trading.
 * Adapted from JFL's flow engine: YAML trigger-action flows
 * where triggers are market events and actions are trade operations.
 *
 * This is the "self-driving loop" for trading:
 * signal detected → validate against strategy → gate check → execute
 */

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { parse as parseYaml } from 'yaml';
import { MapEventBus, MapEvent } from './map-event-bus.js';
import { SignalFlow, FlowExecution, SignalGate } from '../types/flows.js';

/** Simple template interpolation: "Price crossed {{data.level}}" */
function interpolate(template: string, context: Record<string, unknown>): string {
  return template.replace(/\{\{(\w+(?:\.\w+)*)\}\}/g, (_match, path) => {
    const parts = path.split('.');
    let val: unknown = context;
    for (const p of parts) {
      if (val && typeof val === 'object') val = (val as Record<string, unknown>)[p];
      else return '';
    }
    return String(val ?? '');
  });
}

export class SignalEngine {
  private flows: SignalFlow[] = [];
  private executions: FlowExecution[] = [];
  private maxExecutions = 200;
  private lastExecutionByFlow = new Map<string, number>(); // For cooldown

  constructor(
    private eventBus: MapEventBus,
    private projectRoot: string,
  ) {}

  /** Load flows from .jft/flows/ directory */
  loadFlows(): void {
    const flowsDir = join(this.projectRoot, '.jft', 'flows');
    const flowsFile = join(this.projectRoot, '.jft', 'flows.yaml');

    this.flows = [];

    // Load from single file
    if (existsSync(flowsFile)) {
      try {
        const content = parseYaml(readFileSync(flowsFile, 'utf-8'));
        if (content?.flows) {
          this.flows.push(...content.flows);
        }
      } catch (err) {
        console.error('[jft] error loading flows.yaml:', err);
      }
    }

    // Load from directory
    if (existsSync(flowsDir)) {
      const { readdirSync } = require('fs');
      const files = readdirSync(flowsDir).filter(
        (f: string) => f.endsWith('.yaml') || f.endsWith('.yml')
      );

      for (const file of files) {
        try {
          const content = parseYaml(readFileSync(join(flowsDir, file), 'utf-8'));
          if (content?.flows) {
            this.flows.push(...content.flows);
          } else if (content?.name && content?.trigger) {
            // Single flow per file
            this.flows.push(content);
          }
        } catch (err) {
          console.error(`[jft] error loading flow ${file}:`, err);
        }
      }
    }

    // Subscribe enabled flows to event bus
    for (const flow of this.flows) {
      if (!flow.enabled) continue;

      this.eventBus.subscribe({
        id: `flow:${flow.name}`,
        pattern: flow.trigger.pattern,
        callback: (event) => this.executeFlow(flow, event),
      });
    }
  }

  /** Execute a flow in response to a triggering event */
  private async executeFlow(flow: SignalFlow, event: MapEvent): Promise<void> {
    const startTs = Date.now();

    // Check trigger condition
    if (flow.trigger.condition) {
      try {
        // Simple condition evaluation — in production use a safe expression evaluator
        const data = event.data;
        const conditionFn = new Function('data', 'type', 'source',
          `return (${flow.trigger.condition})`
        );
        if (!conditionFn(data, event.type, event.source)) return;
      } catch {
        return; // Condition evaluation failed — skip
      }
    }

    // Check gates
    const gateResult = this.evaluateGates(flow.gate, flow.name);
    if (gateResult) {
      this.recordExecution(flow.name, event.type, gateResult, 0, Date.now() - startTs);
      return;
    }

    // Execute actions
    let actionsExecuted = 0;
    let error: string | undefined;

    for (const action of flow.actions) {
      try {
        const context = {
          ...event,
          asset: event.data.asset,
          price: event.data.price,
          data: event.data,
        };

        switch (action.type) {
          case 'log':
            console.log(`[jft:flow:${flow.name}]`, interpolate(action.message ?? '', context));
            break;

          case 'alert':
            this.eventBus.emit({
              type: 'alert:flow',
              source: `flow:${flow.name}`,
              data: {
                flow: flow.name,
                message: interpolate(action.message ?? '', context),
                severity: 'info',
              },
            });
            break;

          case 'journal':
            this.eventBus.emit({
              type: 'journal:write',
              source: `flow:${flow.name}`,
              data: {
                type: action.event_type ?? 'signal',
                title: interpolate(action.message ?? flow.name, context),
                ...action.data,
              },
            });
            break;

          case 'emit':
            this.eventBus.emit({
              type: action.event_type ?? 'flow:action',
              source: `flow:${flow.name}`,
              data: action.data ?? {},
            });
            break;

          case 'analyze':
            this.eventBus.emit({
              type: 'agent:spawn',
              source: `flow:${flow.name}`,
              data: {
                task: 'analyze',
                asset: action.asset ?? event.data.asset,
                strategy_id: action.strategy_id,
                trigger_event: event.id,
              },
            });
            break;

          case 'execute':
            this.eventBus.emit({
              type: 'trade:request',
              source: `flow:${flow.name}`,
              data: {
                strategy_id: action.strategy_id,
                asset: action.asset ?? event.data.asset,
                side: action.side,
                size_pct: action.size_pct,
                trigger_event: event.id,
              },
            });
            break;

          case 'close':
            this.eventBus.emit({
              type: 'trade:close-request',
              source: `flow:${flow.name}`,
              data: {
                asset: action.asset ?? event.data.asset,
                reason: interpolate(action.message ?? 'flow triggered', context),
              },
            });
            break;

          case 'close-all':
            this.eventBus.emit({
              type: 'trade:emergency-close',
              source: `flow:${flow.name}`,
              data: { reason: 'Emergency close triggered by flow' },
            });
            break;

          case 'webhook':
            if (action.url) {
              // Fire and forget — actual HTTP call would use axios
              this.eventBus.emit({
                type: 'webhook:fire',
                source: `flow:${flow.name}`,
                data: { url: action.url, payload: action.data },
              });
            }
            break;
        }

        actionsExecuted++;
      } catch (err) {
        error = String(err);
        break;
      }
    }

    // Record execution
    this.lastExecutionByFlow.set(flow.name, Date.now());
    this.recordExecution(flow.name, event.type, null, actionsExecuted, Date.now() - startTs, error);

    // Emit flow completed event
    this.eventBus.emit({
      type: 'flow:completed',
      source: `flow:${flow.name}`,
      data: { actionsExecuted, error },
    });
  }

  /** Evaluate gate conditions — returns null if passed, reason string if blocked */
  private evaluateGates(gate: SignalGate | undefined, flowName: string): string | null {
    if (!gate) return null;

    // Time gates
    const now = new Date();
    if (gate.after && now < new Date(gate.after)) return 'time:before-start';
    if (gate.before && now > new Date(gate.before)) return 'time:after-end';

    // Market hours gate (simplified — 9:30-16:00 ET for US equities)
    if (gate.market_hours_only) {
      const hour = now.getUTCHours() - 4; // EST offset
      if (hour < 9.5 || hour > 16) return 'time:outside-market-hours';
    }

    // Cooldown gate
    if (gate.cooldown_hours) {
      const lastExec = this.lastExecutionByFlow.get(flowName);
      if (lastExec) {
        const hoursSince = (Date.now() - lastExec) / (1000 * 60 * 60);
        if (hoursSince < gate.cooldown_hours) return 'cooldown:active';
      }
    }

    // Approval gate
    if (gate.requires_approval) return 'approval:required';

    return null;
  }

  private recordExecution(
    flowName: string, trigger: string, gate: string | null,
    actions: number, durationMs: number, error?: string
  ): void {
    this.executions.push({
      flow_name: flowName,
      ts: new Date().toISOString(),
      trigger_event: trigger,
      gate_result: gate,
      actions_executed: actions,
      duration_ms: durationMs,
      error,
    });

    if (this.executions.length > this.maxExecutions) {
      this.executions = this.executions.slice(-this.maxExecutions);
    }
  }

  /** Get recent flow executions */
  getExecutions(limit = 50): FlowExecution[] {
    return this.executions.slice(-limit);
  }

  /** Get all loaded flows */
  getFlows(): SignalFlow[] {
    return [...this.flows];
  }
}

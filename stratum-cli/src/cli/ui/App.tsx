import React, {
  useReducer,
  useCallback,
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
} from 'react';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import TextInput from './components/TextInput.js';
import type { StratumAgent } from '../../agent/core.js';
import type {
  AgentEvent,
  AgentMode,
  ConfirmRequest,
  DestructiveDecision,
  Message,
  Plan,
  PlanDecision,
  QuestionAnswer,
  QuestionItem,
  RunOptions,
  TokenAccounting,
} from '../../agent/types.js';
import type { PendingInteractions } from '../../host/interactions.js';
import type { SessionOwnership } from '../../host/handoff.js';
import type { DetachOutcome } from '../../host/peer-host-bridge.js';
import { describeDetachRefusalEs, handedOffNoticeEs } from './handoff-text.js';
import type { ProviderConfig, ProviderConfigInput } from '../../config/schema.js';
import { expandEnvVars } from '../../config/loader.js';
import { getByDotPath, formatConfigValue } from '../../config/dot-path.js';
import { resolveMemoryPaths } from '../../config/paths.js';
import { SessionStore, describeSkippedSessions } from '../../session/store.js';
import {
  upsertProvider,
  readRawProvider,
  removeProviderEverywhere,
  setConfigValue,
  setProviderModel,
  setUserPreference,
} from '../../config/writer.js';
import { detectCapabilities, type ModelInfo } from '../../providers/utils.js';
import type { ProviderStatus } from './StatusBar.js';
import type { McpManager, McpStatusSummary } from '../../tools/mcp/manager.js';
import type { ToolRegistry } from '../../tools/registry.js';
import { mcpToolName } from '../../tools/mcp/bridge.js';
import type { ToolCallState } from './ToolCallBlock.js';
import type { SubagentBlockState } from './SubagentBlock.js';
import {
  SubagentView,
  appendTranscriptEvent,
  createTranscriptEventLog,
  findSubagent,
  type SubagentTranscript,
} from './SubagentView.js';
import { applyToolEvent } from './tool-call-reducer.js';
import { DELEGATE_TASK_TOOL } from '../../tools/agent/delegate.js';
import { TODO_TOOL } from '../../tools/todo.js';
import type { TodoItem } from '../../agent/todo.js';
import {
  collectWorkingTreeChanges,
  formatChangesReport,
  formatCompact,
  EMPTY_SUMMARY,
  type ChangesSummary,
} from '../../git/changes.js';
import { Banner } from './Banner.js';
import type { AltScreen } from '../alt-screen.js';
import { modelHint } from './model-list.js';
import { recentSessionRows, type RecentSessionRow } from './banner-info.js';
import type { InitStep } from './InitProgressBlock.js';
import { ConversationView } from './ConversationView.js';
import { CommandPalette } from './CommandPalette.js';
import { ProviderWizard } from './ProviderWizard.js';
import { SelectList } from './components/SelectList.js';
import {
  SESSION_COMMANDS,
  BUSY_COMMANDS,
  isBusyCommand,
  slashCommandName,
  helpText,
} from './session-commands.js';
import { resolveLayout } from './layout.js';
import { describeProfile, strictestPolicy } from '../../agent/profiles.js';
import { formatProfilesReport } from '../../agent/profiles-report.js';
import { listSessionProfiles } from '../../agent/session-profile.js';
import { listEnvironments } from '../../tools/environments.js';
import { formatEnvironmentsReport, formatSessionProfileReport } from '../session-report.js';
import { pushHistory, historyPrev, historyNext } from './input-history.js';
import { theme, applyTheme, themeNames, type ThemeName } from './theme.js';
import { ReasoningPicker } from './ReasoningPicker.js';
import { LiveContext } from './LiveContext.js';
import { usePalette } from './use-palette.js';
import { completeReference, withFileReferences } from './file-references.js';
import { readClipboardImage } from '../clipboard-image.js';
import { saveUserImage, UserImageError } from '../../images/store.js';
import { USER_IMAGE_LIMITS } from '../../agent/user-images.js';
import {
  IMAGE_CHIPS_FULL,
  NO_CLIPBOARD_IMAGE,
  formatImageChips,
  imagePathFromInput,
  loadChipImages,
  messageWithImagesLabel,
  steerWithImages,
} from './image-attach.js';
import { VERBOSITY_LEVELS, type Verbosity } from './tool-groups.js';
import {
  liveTelemetry,
  shouldNotifyTurnEnd,
  turnEndNotification,
  type TurnOutcome,
  type UsageView,
} from './telemetry-format.js';
import { formatContextReport } from './context-format.js';
import { RevertConfirm, type RevertPlanView } from './RevertConfirm.js';
import { useExtensions } from './useExtensions.js';
import type { LoadPluginsOptions } from '../../plugins/index.js';
import { PluginHost } from '../../plugins/host.js';
import { formatPluginsReport } from '../../plugins/report.js';
import {
  describeUndoableTurn,
  fileHint,
  revertFailureText,
  type UndoableTurnView,
} from './undo-format.js';
import { REVERT_SCOPE_NOTE } from '../../snapshots/index.js';
import { formatJobRows, visibleJobs } from './JobsView.js';
import { shortJobCommand, type BackgroundJob } from '../../jobs/types.js';
import { formatJobEndText } from './job-text.js';
import { TURN_REFUSED_HANDED_OFF, useAgentStream } from './useAgentStream.js';
import {
  StratumWriteWatch,
  initializePrompt,
  initializeRetryPrompt,
} from '../../agent/initialize-prompt.js';
import { PLAN_MODE_PROMPT } from '../../agent/plan.js';
import { PlanStore, generatePlanId } from '../../session/plan-store.js';
import { SubagentStore } from '../../session/subagent-store.js';
import { deleteSessionWithArtifacts, describeArtifacts } from '../../session/cleanup.js';
import type { SessionAuditor } from '../../trace/auditor.js';
import { deleteTrace } from '../../trace/store.js';

/** Overlays interactivos de sesión (Hito 3.5): /model y /config_provider. */
type OverlayState =
  | { kind: 'reasoning'; argument: string }
  | { kind: 'model-loading' }
  | { kind: 'model-select'; models: string[]; infos?: ModelInfo[] }
  // UX-1 — `/rewind` elige turno; `/undo` y `/rewind` confirman con la lista.
  | { kind: 'rewind-select'; turns: UndoableTurnView[] }
  | { kind: 'revert-confirm'; count: number; plan: RevertPlanView }
  | { kind: 'model-manual'; note?: string }
  | {
      kind: 'wizard';
      initial: {
        name: string;
        baseUrl: string;
        apiKey: string;
        model: string;
        contextWindow?: number;
      };
    };

export type AgentConvItem = {
  kind: 'agent';
  text: string;
  toolCalls: ToolCallState[];
  /** Pasos de `/init` (UI §5.2). Presente solo en el item que ejecuta `/init`. */
  initSteps?: InitStep[];
  /** Resumen de `/init` una vez terminado: colapsa el bloque de progreso. */
  initSummary?: string;
  /**
   * Bloques de razonamiento del turno (§11): fragmentos `thinking` consecutivos
   * forman un bloque. Sin `/debug` se pintan plegados en una línea.
   */
  thinkingBlocks?: string[];
  /** El último bloque sigue abierto: el siguiente `thinking` se le añade. */
  thinkingOpen?: boolean;
  /**
   * Desde el último texto hubo una tool, una pregunta o un subagente: el texto
   * siguiente es otra respuesta del mismo turno y empieza párrafo.
   */
  textBreak?: boolean;
  /** Subagentes delegados en este turno (Hito 8A). Opcional: items previos no lo traen. */
  subagents?: SubagentBlockState[];
  /** Subagente que emitió el evento más reciente (Hito 8C, marcador ▶ del árbol). */
  speakingSubagentId?: string | null;
  /** maxConcurrency del turno (Hito 8C, cabecera de `<AgentTree>`). */
  maxConcurrency?: number;
  /** Uso del turno (UX-3): se fija al cerrarse; ausente en turnos sin loop. */
  usage?: UsageView;
  /** Cuándo empezó el turno (`AGENT_START`). */
  startedAt?: number;
  /** Cómo y en cuánto acabó; se fija en el `done` (`✓ hecho · 42 s`). */
  outcome?: TurnOutcome;
  /** Ficheros que cambió el turno según su snapshot (`✎ 3 ficheros · +12 −3`). */
  changes?: UndoableTurnView['files'];
  streaming: boolean;
};

/**
 * Algo que espera una respuesta (confirmación, preguntas, plan) o un error
 * fatal cierra la ventana de un subagente: es de solo lectura y no lo enseña.
 */
function leaveSubagentView(state: AppState): Partial<AppState> {
  return state.focusState === 'subagent-view'
    ? { focusState: 'input', viewingSubagentId: null }
    : {};
}

export type ConvItem = { kind: 'user'; text: string; note?: string } | AgentConvItem;

export interface PendingConfirm {
  callId: string;
  toolName: string;
  description: string;
  /** Hito 17 — confirmación con nombre y entorno del target. */
  confirmPhrase?: string;
  environment?: { name: string; tier: 'production' | 'staging' | 'development' };
  forced?: boolean;
}

export interface AppState {
  phase: 'banner' | 'conversation';
  completedItems: ConvItem[];
  currentItem: ConvItem | null;
  inputValue: string;
  thinking: boolean;
  contextUsed: number;
  contextMax: number;
  contextEstimated: boolean;
  /** Máquina de foco (§10): input ↔ block-focus ↔ subagent-view (§5.7). */
  focusState: 'input' | 'block-focus' | 'subagent-view';
  focusedBlockIndex: number;
  /** ids de tool call blocks con output expandido (Space). */
  expandedBlockIds: ReadonlySet<string>;
  /** Confirmación destructiva pendiente (UI §12). */
  pendingConfirm: PendingConfirm | null;
  // ----- Plan & Execute (Hito 7, UI §5.4) -----
  planMode: AgentMode;
  plan: Plan | null;
  pendingApproval: boolean;
  /** Tanda de preguntas pendiente (Hito 2.5, F7); null fuera del gate. */
  pendingQuestions: QuestionItem[] | null;
  // ----- Inspector de subagentes (Hito 8C, §5.7) -----
  /** Transcripts en memoria de los subagentes de la sesión (por subagentId). */
  subagentTranscripts: Map<string, SubagentTranscript>;
  /** Desplegable de selección de subagente abierto (`/subagents`). */
  subagentPicker: boolean;
  /** Subagente cuyo transcript se está inspeccionando; null fuera de la vista. */
  viewingSubagentId: string | null;
  /** `agents.maxConcurrency` de la config (Hito 8C, cabecera del árbol). */
  maxConcurrency: number;
  /** Error fatal del agente (UI §11): bloquea el input de forma permanente. */
  fatalError: { message: string } | null;
  /** `/debug` (UI §5.2): muestra los bloques `⊙ thinking` del agente. */
  debug: boolean;
  // ----- Lista de tareas (Hito 11, UI §5.9) -----
  /** Tareas vivas del turno; vacía cuando el agente no lleva lista. */
  todos: TodoItem[];
  /** Turnos con tareas abiertas sin que el modelo tocara la lista. */
  todoStale: number;
  /** `/todo` y Ctrl+T colapsan el panel sin borrar la lista. */
  todoCollapsed: boolean;
  // ----- Working tree y tokens (Hito 13) -----
  /** Estado del working tree; alimenta el `+N/-M` de la barra y `/changes`. */
  changes: ChangesSummary;
  /** Contabilidad de tokens de la sesión para el medidor de la barra. */
  tokens: TokenAccounting;
  // ----- Telemetría (UX-3) -----
  /** Uso del turno en curso, tal como lo lleva el loop; null fuera de un turno. */
  liveUsage: UsageView | null;
  /** Uso acumulado de la sesión (turnos cerrados). */
  sessionUsage: (UsageView & { turns: number }) | null;
}

/**
 * Texto del contador de tokens para `/context` (Hito 13). Nunca inventa un
 * número: cuando no hay dato dice por qué no lo hay.
 */
function describeTokenUsage(usage: TokenAccounting): string {
  if (usage.status === 'reported') return `${usage.tokens ?? 0} (reportado por el provider)`;
  if (usage.status === 'unsupported') {
    return 'sin dato — este backend no devuelve `usage` en el stream';
  }
  return 'sin dato todavía';
}

/** Uso acumulado para las pastillas; `null` mientras no haya ningún turno. */
function sessionUsageView(agent: StratumAgent): (UsageView & { turns: number }) | null {
  const usage = agent.getSessionUsage();
  return usage.turns > 0 ? usage : null;
}

export type AppAction =
  | { type: 'AGENT_START'; input: string }
  | { type: 'AGENT_EVENT'; event: AgentEvent }
  | {
      type: 'AGENT_FRAME';
      events: AgentEvent[];
      context?: {
        used: number;
        max: number;
        estimated: boolean;
        tokens: TokenAccounting;
        /** Uso del turno en curso; se aplica ANTES de los eventos, para que `done` lo encuentre. */
        turnUsage?: UsageView | null;
      };
    }
  | { type: 'USAGE_UPDATE'; session: (UsageView & { turns: number }) | null }
  | { type: 'TURN_CHANGES'; files: UndoableTurnView['files'] }
  | {
      type: 'CONTEXT_UPDATE';
      used: number;
      max: number;
      estimated: boolean;
      tokens?: TokenAccounting;
    }
  | { type: 'CHANGES_UPDATE'; summary: ChangesSummary }
  | { type: 'INPUT_CHANGE'; value: string }
  | { type: 'SYSTEM_MESSAGE'; text: string }
  /** Mensaje del usuario enviado con el turno en marcha (steering encolado). */
  | { type: 'STEERING_MESSAGE'; text: string }
  | { type: 'INIT_START' }
  | { type: 'INIT_STEP'; step: InitStep }
  | { type: 'INIT_DONE'; summary?: string }
  | { type: 'CLEAR' }
  | { type: 'TOGGLE_DEBUG' }
  | { type: 'ENTER_CONVERSATION' }
  | { type: 'TOGGLE_TODO' }
  | { type: 'CONFIRM_SHOW'; request: PendingConfirm }
  | { type: 'CONFIRM_RESOLVE' }
  | { type: 'QUESTIONS_RESOLVE' }
  | { type: 'PLAN_MODE_START' }
  | { type: 'APPROVE_PLAN'; plan: Plan }
  | { type: 'REJECT_PLAN' }
  | { type: 'FOCUS_BLOCKS' }
  | { type: 'FOCUS_MOVE'; delta: number }
  | { type: 'FOCUS_EXIT' }
  | { type: 'TOGGLE_EXPAND' }
  | { type: 'OPEN_SUBAGENT_PICKER' }
  | { type: 'CLOSE_SUBAGENT_PICKER' }
  | { type: 'ENTER_SUBAGENT_VIEW'; id: string }
  | { type: 'EXIT_SUBAGENT_VIEW' };

/**
 * Bloques navegables con Tab: los del turno en curso, o los del último turno
 * completado (que MessageList mantiene fuera de <Static> precisamente para esto).
 * Incluye tool calls y bloques de subagente (Hito 8A), ambos con `.id`.
 */
function blocksOf(item: AgentConvItem): Array<{ id: string }> {
  return [...item.toolCalls, ...(item.subagents ?? [])];
}

function getActiveBlocks(state: AppState): Array<{ id: string }> {
  if (state.currentItem?.kind === 'agent' && blocksOf(state.currentItem).length > 0) {
    return blocksOf(state.currentItem);
  }
  const last = state.completedItems[state.completedItems.length - 1];
  if (last?.kind === 'agent') return blocksOf(last);
  return [];
}

/**
 * Traduce el historial guardado de una sesión a items de conversación para
 * `/sessions resume <id>` en caliente. El system prompt y los mensajes de tool
 * no se pintan: no son turnos visibles de la conversación.
 */
function messagesToConvItems(messages: Message[]): ConvItem[] {
  const items: ConvItem[] = [];
  for (const msg of messages) {
    if (msg.role === 'user' && msg.content) {
      items.push({ kind: 'user', text: msg.content });
    } else if (msg.role === 'assistant' && msg.content) {
      items.push({ kind: 'agent', text: msg.content, toolCalls: [], streaming: false });
    }
  }
  return items;
}

function updateCurrentAgent(
  current: ConvItem | null,
  updater: (item: AgentConvItem) => AgentConvItem,
): ConvItem | null {
  if (!current || current.kind !== 'agent') return current;
  return updater(current);
}

function updateToolCall(
  toolCalls: ToolCallState[],
  id: string,
  updater: (tc: ToolCallState) => ToolCallState,
): ToolCallState[] {
  return toolCalls.map((tc) => (tc.id === id ? updater(tc) : tc));
}

/** Exportado para tests. */
export function reducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'AGENT_FRAME': {
      const start =
        action.context?.turnUsage !== undefined
          ? { ...state, liveUsage: action.context.turnUsage }
          : state;
      const next = action.events.reduce<AppState>(
        (current, event) => reducer(current, { type: 'AGENT_EVENT', event }),
        start,
      );
      if (!action.context) return next;
      return {
        ...next,
        contextUsed: action.context.used,
        contextMax: action.context.max,
        contextEstimated: action.context.estimated,
        tokens: action.context.tokens,
      };
    }
    case 'AGENT_START': {
      const userItem: ConvItem = { kind: 'user', text: action.input };
      const agentItem: AgentConvItem = {
        kind: 'agent',
        text: '',
        toolCalls: [],
        streaming: true,
        startedAt: Date.now(),
      };
      return {
        ...state,
        phase: 'conversation',
        completedItems: [...state.completedItems, userItem],
        currentItem: agentItem,
        inputValue: '',
        thinking: true,
        focusState: 'input',
        focusedBlockIndex: 0,
      };
    }

    case 'STEERING_MESSAGE': {
      // Va al historial visible, sobre el turno en curso, y no toca su estado:
      // el agente sigue trabajando.
      const item: ConvItem = { kind: 'user', text: action.text, note: 'en cola para el agente' };
      return { ...state, completedItems: [...state.completedItems, item], inputValue: '' };
    }

    case 'SYSTEM_MESSAGE': {
      const item: ConvItem = { kind: 'agent', text: action.text, toolCalls: [], streaming: false };
      return {
        ...state,
        phase: 'conversation',
        completedItems: [...state.completedItems, item],
      };
    }

    case 'INIT_START': {
      const item: AgentConvItem = {
        kind: 'agent',
        text: '',
        toolCalls: [],
        initSteps: [],
        streaming: true,
      };
      return {
        ...state,
        phase: 'conversation',
        completedItems: [...state.completedItems],
        currentItem: item,
        inputValue: '',
        thinking: true,
      };
    }

    // Upsert por `id`: el mismo paso pasa de 'running' a su estado terminal
    // sin duplicarse en el bloque de progreso (§5.2).
    case 'INIT_STEP': {
      return {
        ...state,
        currentItem: updateCurrentAgent(state.currentItem, (item) => {
          const steps = item.initSteps ?? [];
          const idx = steps.findIndex((s) => s.id === action.step.id);
          const next =
            idx >= 0
              ? steps.map((s, i) => (i === idx ? { ...s, ...action.step } : s))
              : [...steps, action.step];
          return { ...item, initSteps: next };
        }),
      };
    }

    case 'INIT_DONE': {
      const finalItem =
        state.currentItem && state.currentItem.kind === 'agent'
          ? { ...state.currentItem, streaming: false, initSummary: action.summary }
          : state.currentItem;
      return {
        ...state,
        completedItems: finalItem ? [...state.completedItems, finalItem] : state.completedItems,
        currentItem: null,
        thinking: false,
      };
    }

    // `/clear` y Ctrl+L (§5.2, §10). Mantiene el sessionId; el historial del LLM
    // lo purga por separado `agent.clearHistory()` en el handler.
    case 'CLEAR': {
      return {
        ...state,
        completedItems: [],
        currentItem: null,
        inputValue: '',
        thinking: false,
        focusState: 'input',
        focusedBlockIndex: 0,
        expandedBlockIds: new Set(),
        plan: null,
        planMode: 'normal',
        pendingApproval: false,
        subagentTranscripts: new Map(),
        subagentPicker: false,
        viewingSubagentId: null,
        fatalError: null,
        todos: [],
        todoStale: 0,
      };
    }

    case 'TOGGLE_DEBUG':
      return { ...state, debug: !state.debug };

    // Lo primero que se envía desde el banner: los overlays (`/model`,
    // `/rewind`…) solo se pintan en la vista de conversación.
    case 'ENTER_CONVERSATION':
      return state.phase === 'conversation' ? state : { ...state, phase: 'conversation' };

    case 'TOGGLE_TODO':
      return { ...state, todoCollapsed: !state.todoCollapsed };

    case 'CONFIRM_SHOW':
      return { ...state, ...leaveSubagentView(state), pendingConfirm: action.request };

    case 'CONFIRM_RESOLVE':
      return { ...state, pendingConfirm: null };

    case 'QUESTIONS_RESOLVE':
      return { ...state, pendingQuestions: null };

    case 'PLAN_MODE_START':
      return { ...state, planMode: 'plan', plan: null, pendingApproval: false };

    case 'APPROVE_PLAN':
      return { ...state, planMode: 'execute', plan: action.plan, pendingApproval: false };

    case 'REJECT_PLAN':
      return { ...state, planMode: 'normal', plan: null, pendingApproval: false };

    case 'FOCUS_BLOCKS': {
      const blocks = getActiveBlocks(state);
      if (blocks.length === 0) return state;
      return { ...state, focusState: 'block-focus', focusedBlockIndex: 0 };
    }

    case 'FOCUS_MOVE': {
      const blocks = getActiveBlocks(state);
      if (blocks.length === 0) return { ...state, focusState: 'input' };
      const next = (state.focusedBlockIndex + action.delta + blocks.length) % blocks.length;
      return { ...state, focusedBlockIndex: next };
    }

    case 'FOCUS_EXIT':
      return { ...state, focusState: 'input' };

    case 'TOGGLE_EXPAND': {
      const blocks = getActiveBlocks(state);
      const block = blocks[state.focusedBlockIndex];
      if (!block) return state;
      const expanded = new Set(state.expandedBlockIds);
      if (expanded.has(block.id)) expanded.delete(block.id);
      else expanded.add(block.id);
      return { ...state, expandedBlockIds: expanded };
    }

    case 'AGENT_EVENT': {
      const ev = action.event;

      // Un turno puede traer varias respuestas del modelo con tools por medio.
      // Sin esta marca sus textos se pintaban pegados («…rápidas:Perfecto…»).
      if (
        /^(tool_|subagent_|questions_|plan_)/.test(ev.type) &&
        state.currentItem?.kind === 'agent' &&
        state.currentItem.text &&
        !state.currentItem.textBreak
      ) {
        return reducer(
          { ...state, currentItem: { ...state.currentItem, textBreak: true } },
          action,
        );
      }

      if (ev.type === 'text_delta') {
        return {
          ...state,
          currentItem: updateCurrentAgent(state.currentItem, (item) => {
            if (!item.textBreak) {
              return { ...item, text: item.text + ev.delta, thinkingOpen: false };
            }
            // La respuesta nueva suele abrir con saltos de línea: sumados al
            // separador dejaban huecos de varias líneas en blanco. Mientras solo
            // llega blanco, el separador sigue pendiente.
            const delta = ev.delta.trimStart();
            if (!delta) return { ...item, thinkingOpen: false };
            return {
              ...item,
              text: `${item.text.trimEnd()}\n\n${delta}`,
              textBreak: false,
              thinkingOpen: false,
            };
          }),
        };
      }

      if (ev.type === 'tool_call_start') {
        // delegate_task se intercepta en el loop y se renderiza como SubagentBlock
        // (vía subagent_started/completed), no como tool call crudo (Hito 8A).
        if (ev.name === DELEGATE_TASK_TOOL) return state;
        // `todo` se intercepta en el loop y se pinta como <TodoView> (Hito 11),
        // no como tool call crudo: el bloque repetiría la misma información.
        if (ev.name === TODO_TOOL) return state;
        return {
          ...state,
          currentItem: updateCurrentAgent(state.currentItem, (current) => {
            // Una tool call cierra el bloque de razonamiento en curso.
            const item = current.thinkingOpen ? { ...current, thinkingOpen: false } : current;
            const exists = item.toolCalls.find((tc) => tc.id === ev.id);
            if (exists) {
              return {
                ...item,
                toolCalls: updateToolCall(item.toolCalls, ev.id, (tc) => ({
                  ...tc,
                  inputSoFar: ev.input_so_far,
                })),
              };
            }
            return {
              ...item,
              toolCalls: [
                ...item.toolCalls,
                {
                  id: ev.id,
                  name: ev.name,
                  // §5.1: pending = en cola (args aún streameando / esperando dispatch)
                  status: 'pending' as const,
                  inputSoFar: ev.input_so_far,
                },
              ],
            };
          }),
        };
      }

      if (ev.type === 'tool_call_ready') {
        return {
          ...state,
          currentItem: updateCurrentAgent(state.currentItem, (item) => ({
            ...item,
            toolCalls: updateToolCall(item.toolCalls, ev.id, (tc) => ({
              ...tc,
              status: 'running' as const,
              input: ev.input,
              startedAt: tc.startedAt ?? Date.now(),
            })),
          })),
        };
      }

      if (ev.type === 'tool_result') {
        return {
          ...state,
          currentItem: updateCurrentAgent(state.currentItem, (item) => ({
            ...item,
            toolCalls: updateToolCall(item.toolCalls, ev.id, (tc) => ({
              ...tc,
              status: 'completed' as const,
              output: ev.result,
              durationMs: ev.durationMs,
            })),
          })),
        };
      }

      if (ev.type === 'tool_error') {
        return {
          ...state,
          currentItem: updateCurrentAgent(state.currentItem, (item) => ({
            ...item,
            toolCalls: updateToolCall(item.toolCalls, ev.id, (tc) => ({
              ...tc,
              status: 'error' as const,
              errorMsg: ev.error,
            })),
          })),
        };
      }

      if (ev.type === 'memory_retrieved') {
        // Indicador discreto (§UI 11): el agente recuperó memoria semántica.
        const n = ev.decisions.length;
        const note: ConvItem = {
          kind: 'agent',
          text: `↳ memoria recuperada: ${n} decisión${n === 1 ? '' : 'es'} relevante${n === 1 ? '' : 's'}`,
          toolCalls: [],
          streaming: false,
        };
        return { ...state, completedItems: [...state.completedItems, note] };
      }

      // Hito 8A/8C — el agente delegó una subtarea: añadir un bloque/nodo de
      // subagente en estado running al turno en curso, e iniciar su transcript
      // en memoria (§5.7) para el inspector `/subagents`.
      if (ev.type === 'subagent_started') {
        const existingSubs =
          state.currentItem?.kind === 'agent' ? (state.currentItem.subagents ?? []) : [];
        const n = existingSubs.length + 1;
        const transcripts = new Map(state.subagentTranscripts);
        transcripts.set(ev.subagentId, {
          id: ev.subagentId,
          profile: ev.profile,
          n,
          task: ev.task,
          status: 'running',
          events: createTranscriptEventLog(),
        });
        return {
          ...state,
          subagentTranscripts: transcripts,
          currentItem: updateCurrentAgent(state.currentItem, (item) => ({
            ...item,
            maxConcurrency: state.maxConcurrency,
            speakingSubagentId: ev.subagentId,
            subagents: [
              ...(item.subagents ?? []),
              {
                id: ev.subagentId,
                profile: ev.profile,
                task: ev.task,
                n,
                status: 'running' as const,
                startedAt: Date.now(),
                toolCalls: [],
              },
            ],
          })),
        };
      }

      // Hito 8C — evento del loop hijo re-emitido envuelto: alimenta los tool
      // calls del nodo del árbol (ignora text_delta ahí) y acumula el evento en
      // el transcript del subagente (§5.6/§5.7). Marca `speakingSubagentId`.
      if (ev.type === 'subagent_event') {
        const prev = state.subagentTranscripts.get(ev.subagentId);
        if (prev) {
          appendTranscriptEvent(prev.events, ev.event);
        }
        const inner = ev.event;
        const affectsToolCalls =
          inner.type === 'tool_call_start' ||
          inner.type === 'tool_call_ready' ||
          inner.type === 'tool_result' ||
          inner.type === 'tool_error';
        const sameSpeaker =
          state.currentItem?.kind === 'agent' &&
          state.currentItem.speakingSubagentId === ev.subagentId;
        // Los tokens del hijo no se muestran en el árbol. El buffer mutable los
        // conserva para `/subagents` sin despertar toda la UI por cada fragmento.
        if (inner.type === 'text_delta' && sameSpeaker) return state;
        return {
          ...state,
          currentItem: updateCurrentAgent(state.currentItem, (item) => ({
            ...item,
            speakingSubagentId: ev.subagentId,
            subagents: affectsToolCalls
              ? (item.subagents ?? []).map((s) =>
                  s.id === ev.subagentId
                    ? { ...s, toolCalls: applyToolEvent(s.toolCalls ?? [], inner) }
                    : s,
                )
              : (item.subagents ?? []),
          })),
        };
      }

      // Hito 8A/8C — el subagente terminó: fijar estado final + resumen + ficheros,
      // cerrar su transcript y, si todos los del turno terminaron, limpiar `speaking`.
      if (ev.type === 'subagent_completed') {
        const r = ev.result;
        const status: SubagentBlockState['status'] =
          r.status === 'completed'
            ? 'completed'
            : r.status === 'cancelled'
              ? 'cancelled'
              : r.status === 'budget_exceeded'
                ? 'budget_exceeded'
                : r.status === 'interrupted'
                  ? 'interrupted'
                  : 'failed';
        const transcripts = new Map(state.subagentTranscripts);
        const prevT = transcripts.get(ev.subagentId);
        if (prevT) {
          transcripts.set(ev.subagentId, {
            ...prevT,
            status,
            iterations: r.usage.iterations,
            tokens: r.usage.tokens,
            durationMs: r.usage.durationMs,
          });
        }
        return {
          ...state,
          subagentTranscripts: transcripts,
          currentItem: updateCurrentAgent(state.currentItem, (item) => {
            const subagents = (item.subagents ?? []).map((s) =>
              s.id === ev.subagentId
                ? {
                    ...s,
                    status,
                    summary: r.summary,
                    filesChanged: r.filesChanged,
                    iterations: r.usage.iterations,
                    durationMs: r.usage.durationMs,
                    error: r.error,
                  }
                : s,
            );
            const anyRunning = subagents.some(
              (s) => s.status === 'running' || s.status === 'queued',
            );
            return {
              ...item,
              subagents,
              speakingSubagentId: anyRunning ? item.speakingSubagentId : null,
            };
          }),
        };
      }

      // Hito 2.5 (F7): el agente abrió la tanda única de preguntas. El gate se
      // resuelve desde <QuestionPrompt> (igual que el destructivo y el de plan);
      // questions_answered solo confirma el cierre.
      if (ev.type === 'questions_asked') {
        return { ...state, ...leaveSubagentView(state), pendingQuestions: ev.questions };
      }
      if (ev.type === 'questions_answered') {
        return { ...state, pendingQuestions: null };
      }

      // Hito 11: la lista de tareas cambió (o se reinyectó al arrancar el turno).
      if (ev.type === 'todo_updated') {
        return { ...state, todos: ev.items, todoStale: ev.stale };
      }

      // Hito 17: un entorno con `requirePlan` escaló el turno a modo plan.
      if (ev.type === 'warning' && ev.message.startsWith('plan_required:')) {
        return { ...state, planMode: 'plan', plan: null, pendingApproval: false };
      }

      // Hito 7 — Fase 2: el agente propuso un plan; abrir el gate de aprobación.
      if (ev.type === 'plan_proposed') {
        return { ...state, ...leaveSubagentView(state), plan: ev.plan, pendingApproval: true };
      }

      // Hito 7 — Fase 3: actualización in-place del estado de un paso.
      if (ev.type === 'plan_step_update') {
        if (!state.plan) return state;
        return {
          ...state,
          plan: {
            ...state.plan,
            steps: state.plan.steps.map((s) =>
              s.id === ev.stepId ? { ...s, status: ev.status } : s,
            ),
          },
        };
      }

      if (ev.type === 'done') {
        const rawCurrent = state.currentItem;
        const finalItem =
          rawCurrent && rawCurrent.kind === 'agent'
            ? {
                ...rawCurrent,
                streaming: false,
                ...(state.liveUsage && state.liveUsage.llmCalls > 0
                  ? { usage: state.liveUsage }
                  : {}),
                ...(rawCurrent.startedAt !== undefined
                  ? {
                      outcome: {
                        stopReason: ev.stopReason,
                        durationMs: Date.now() - rawCurrent.startedAt,
                      },
                    }
                  : {}),
              }
            : rawCurrent;
        const completed = finalItem
          ? [...state.completedItems, finalItem]
          : [...state.completedItems];

        // Hito 7: al terminar un plan en ejecución, colapsar <PlanView> a una
        // línea de resumen (UI §5.4) y volver al modo normal.
        if (state.plan && state.planMode === 'execute') {
          const total = state.plan.steps.length;
          const doneCount = state.plan.steps.filter((s) => s.status === 'done').length;
          const skipped = state.plan.steps.filter((s) => s.status === 'skipped').length;
          const pending = total - doneCount - skipped;
          const summary: ConvItem =
            pending === 0
              ? {
                  kind: 'agent',
                  text: `✓ Plan completado — ${total} paso${total === 1 ? '' : 's'} · ${doneCount} ejecutado${doneCount === 1 ? '' : 's'}${skipped ? ` · ${skipped} omitido${skipped === 1 ? '' : 's'}` : ''}`,
                  toolCalls: [],
                  streaming: false,
                }
              : {
                  kind: 'agent',
                  text: `⚠ Plan incompleto — ${doneCount + skipped}/${total} pasos · interrumpido`,
                  toolCalls: [],
                  streaming: false,
                };
          return {
            ...state,
            completedItems: [...completed, summary],
            currentItem: null,
            thinking: false,
            pendingConfirm: null,
            pendingQuestions: null,
            planMode: 'normal',
            plan: null,
            pendingApproval: false,
          };
        }

        return {
          ...state,
          completedItems: completed,
          currentItem: null,
          thinking: false,
          pendingConfirm: null,
          pendingQuestions: null,
          planMode: 'normal',
          pendingApproval: false,
        };
      }

      // Error fatal (§11): bloque <FatalError> dedicado, no texto inline. El
      // input queda bloqueado permanentemente mientras `fatalError` no sea null.
      if (ev.type === 'error' && ev.fatal) {
        return {
          ...state,
          currentItem: updateCurrentAgent(state.currentItem, (item) => ({
            ...item,
            streaming: false,
          })),
          thinking: false,
          ...leaveSubagentView(state),
          fatalError: { message: ev.message },
        };
      }

      // `thinking` no se renderiza por defecto (§11): solo con /debug activo.
      if (ev.type === 'thinking') {
        return {
          ...state,
          currentItem: updateCurrentAgent(state.currentItem, (item) => {
            const blocks = item.thinkingBlocks ?? [];
            return {
              ...item,
              thinkingBlocks:
                item.thinkingOpen && blocks.length > 0
                  ? [...blocks.slice(0, -1), blocks[blocks.length - 1] + ev.text]
                  : [...blocks, ev.text],
              thinkingOpen: true,
            };
          }),
        };
      }

      return state;
    }

    case 'CONTEXT_UPDATE':
      return {
        ...state,
        contextUsed: action.used,
        contextMax: action.max,
        contextEstimated: action.estimated,
        tokens: action.tokens ?? state.tokens,
      };

    case 'USAGE_UPDATE':
      return { ...state, sessionUsage: action.session, liveUsage: null };

    case 'TURN_CHANGES':
      // Llega justo antes del `done`, que copia el turno vivo a `<Static>`: un
      // turno ya cerrado no se repinta, así que después sería tarde.
      return state.currentItem?.kind === 'agent'
        ? { ...state, currentItem: { ...state.currentItem, changes: action.files } }
        : state;

    case 'CHANGES_UPDATE':
      return { ...state, changes: action.summary };

    case 'INPUT_CHANGE':
      return { ...state, inputValue: action.value };

    // ----- Inspector de subagentes (Hito 8C, §5.7) -----
    case 'OPEN_SUBAGENT_PICKER':
      return { ...state, subagentPicker: true, inputValue: '' };

    case 'CLOSE_SUBAGENT_PICKER':
      return { ...state, subagentPicker: false };

    case 'ENTER_SUBAGENT_VIEW':
      return {
        ...state,
        subagentPicker: false,
        viewingSubagentId: action.id,
        focusState: 'subagent-view',
        focusedBlockIndex: 0,
      };

    case 'EXIT_SUBAGENT_VIEW':
      return {
        ...state,
        viewingSubagentId: null,
        focusState: 'input',
      };

    default:
      return state;
  }
}

interface Props {
  agent: StratumAgent;
  version: string;
  mcpManager?: McpManager;
  /** `mcp.startup === 'eager'`: el banner muestra el panel de arranque (§14). */
  mcpEager?: boolean;
  logoPreRendered: boolean;
  /** Id de la sesión en curso; se propaga al ToolContext para la auditoría SSH. */
  sessionId?: string;
  /** Registry activo, para re-registrar tools MCP tras `/mcp reload`. */
  registry?: ToolRegistry;
  /** Store de subagentes compartido con `chat`, que marca los huérfanos tras guardar. */
  subagentStore?: SubagentStore;
  /** Traza de la sesión y su visor web (`/auditor`). */
  auditor?: SessionAuditor;
  /** Guarda un checkpoint de la sesión; se llama al terminar cada turno. */
  onCheckpoint?: () => void;
  /**
   * La sesión está publicada en `stratumd`: otro cliente puede cancelar el
   * turno, y cada turno se anuncia con su entrada y su modo.
   */
  remote?: RemoteSessionLink;
  /**
   * Decisiones pendientes de la sesión: las puertas de cada turno pasan por
   * aquí. Una confirmación, una tanda de preguntas o un plan abiertos en la TUI
   * también se pueden resolver desde otro cliente (si la sesión está publicada
   * en `stratumd`), y entonces el prompt se retira.
   */
  interactions?: PendingInteractions;
  /**
   * Pantalla alternativa del terminal para la ventana de un subagente: ocupa la
   * pantalla entera y al cerrarla vuelve la conversación con su historial.
   */
  altScreen?: Pick<AltScreen, 'enter' | 'leave'>;
  /** PL1 — plugins de la sesión, para `/plugins` (también lo que no se cargó). */
  onResume?: (id: string) => Promise<void>;
  resumedInChat?: boolean;
  onTheme?: (name: ThemeName) => void;
  plugins?: PluginHost;
  pluginOptions?: LoadPluginsOptions;
}

export interface RemoteSessionLink {
  /** `App` entrega aquí cómo se cancela el turno en curso. */
  bindCancel(cancel: () => void): void;
  expectRun(turn: { input: string; mode: 'normal' | 'plan' }): void;
  /**
   * Algo del resumen publicado cambió en reposo (modelo, provider, agente
   * principal, read-only, perfil): se publica ya, no al cerrar el turno siguiente.
   */
  sessionChanged?(): void;
  /**
   * M10 — de quién es la sesión: mientras se traspasa al daemon (o cuando ya
   * es suya) no empieza ningún turno aquí.
   */
  ownership?: SessionOwnership;
  /** M10 — `/detach`: pasa la sesión a `stratumd`. Nunca lanza. */
  detach?(): Promise<DetachOutcome>;
}

export function App({
  agent,
  version,
  mcpManager,
  mcpEager,
  logoPreRendered,
  sessionId,
  registry,
  subagentStore,
  auditor,
  onCheckpoint,
  remote,
  interactions,
  altScreen,
  plugins,
  pluginOptions,
  onTheme,
  onResume,
  resumedInChat,
}: Props) {
  const { exit } = useApp();
  const { write: writeAboveInk } = useStdout();

  // Getter de un solo uso: devuelve el plan reanudado (si lo hay) para init de UI.
  // useState con función initializer garantiza que getResumePlan() se llame una sola vez.
  const [resumeInfo] = useState(() => agent.getResumePlan());
  // Hito 15 — perfil principal activo (badge `◆`) y filas de la paleta `@`. Los
  // perfiles se descubren una vez por sesión, así que las filas no cambian.
  const [activeAgent, setActiveAgent] = useState<string | null>(
    () => agent.getActiveProfile()?.name ?? null,
  );
  const [pluginVersion, refreshPlugins] = useReducer((n: number) => n + 1, 0);
  const profileRows = useMemo(
    () =>
      agent.delegableProfiles().map((p) => ({
        name: p.name,
        description: describeProfile(p).replace(/\\\|/g, '|'),
      })),
    [agent, pluginVersion],
  );
  // Plan reanudado cuyos pasos hay que seguir persistiendo: el del arranque
  // (`chat --resume`) o el de una sesión cargada con `/sessions resume`. Su
  // fichero vive en el proyecto de esa sesión, que puede no ser el cwd.
  const activePlanRef = useRef<{
    ref: string;
    task: string;
    createdAt: string;
    store: PlanStore;
  } | null>(null);
  if (activePlanRef.current === null && resumeInfo) {
    const ref = agent.getPlanRef();
    if (ref) {
      activePlanRef.current = {
        ref,
        task: resumeInfo.task,
        createdAt: resumeInfo.createdAt,
        store: new PlanStore(resumeInfo.root ?? process.cwd()),
      };
    }
  }
  // SubagentStore (Hito 8B): persiste resultados de subagentes en cada run para
  // que un cuelgue a mitad de un delegate_task se detecte como interrumpido.
  const subagentStoreRef = useRef<SubagentStore>(subagentStore ?? new SubagentStore(process.cwd()));

  const ctxInit = agent.getContextUsage();
  const [initialHistory] = useState<ConvItem[]>(() =>
    resumedInChat
      ? [
          ...messagesToConvItems(agent.getMessages()),
          {
            kind: 'agent',
            toolCalls: [],
            streaming: false,
            text: 'Sesión ' + sessionId + ' reanudada.',
          },
        ]
      : [],
  );
  const [state, dispatch] = useReducer(reducer, {
    phase: resumedInChat ? 'conversation' : 'banner',
    completedItems: initialHistory,
    currentItem: null,
    inputValue: '',
    thinking: false,
    contextUsed: ctxInit.used,
    contextMax: ctxInit.max,
    contextEstimated: ctxInit.estimated,
    focusState: 'input',
    focusedBlockIndex: 0,
    expandedBlockIds: new Set<string>(),
    pendingConfirm: null,
    pendingQuestions: null,
    planMode: resumeInfo ? 'execute' : 'normal',
    plan: resumeInfo?.plan ?? null,
    pendingApproval: false,
    subagentTranscripts: new Map<string, SubagentTranscript>(),
    subagentPicker: false,
    viewingSubagentId: null,
    maxConcurrency: agent.getConfig().agents.maxConcurrency,
    fatalError: null,
    debug: false,
    todos: agent.getTodos(),
    todoStale: 0,
    todoCollapsed: false,
    changes: EMPTY_SUMMARY,
    // Una sesión reanudada arranca con el uso que guardó.
    tokens: agent.getTokenUsage(),
    liveUsage: null,
    sessionUsage: sessionUsageView(agent),
  });
  const [themeName, setThemeName] = useState<ThemeName>(agent.getConfig().tui.theme);
  const [liveContext, setLiveContext] = useState(false);
  const commands = useMemo(
    () => [...SESSION_COMMANDS, ...(plugins?.commands() ?? [])],
    [plugins, pluginVersion],
  );
  const switching = useRef(false);
  const pendingCommand = useRef<AbortController | null>(null);
  useEffect(() => () => pendingCommand.current?.abort(), []);
  useEffect(
    () => plugins?.onNotice((text) => dispatch({ type: 'SYSTEM_MESSAGE', text })),
    [plugins],
  );

  // Abrir la ventana de un subagente: primero a la pantalla alternativa y luego
  // la vista. Al revés, Ink pinta un fotograma de la vista (casi tan alto como
  // el terminal) en la pantalla normal y la hace desplazarse.
  const openSubagentView = useCallback(
    (id: string) => {
      altScreen?.enter(writeAboveInk);
      dispatch({ type: 'ENTER_SUBAGENT_VIEW', id });
    },
    [altScreen, writeAboveInk],
  );

  // -------------------------------------------------------------------------
  // Estado MCP: polling del resumen de conectividad para el status bar.
  // Se actualiza cada 5 s mientras haya servers configurados.
  // -------------------------------------------------------------------------
  const [mcpStatus, setMcpStatus] = useState<McpStatusSummary | undefined>(
    mcpManager ? mcpManager.getStatusSummary() : undefined,
  );
  useEffect(() => {
    if (!mcpManager) return;
    const id = setInterval(() => {
      setMcpStatus(mcpManager.getStatusSummary());
    }, 5000);
    return () => clearInterval(id);
  }, [mcpManager]);

  // -------------------------------------------------------------------------
  // Jobs en segundo plano. Un job cambia de estado cuando quiere, con o sin
  // turno abierto, así que la UI no espera a un evento del agente: se suscribe
  // al JobManager de la sesión. El reloj solo late mientras hay algo que pintar.
  // -------------------------------------------------------------------------
  const [jobs, setJobs] = useState<BackgroundJob[]>(() => agent.jobs?.list() ?? []);
  const [jobsNow, setJobsNow] = useState(() => Date.now());
  useEffect(() => {
    const manager = agent.jobs;
    if (!manager) return;
    return manager.subscribe((ev) => {
      setJobs(manager.list());
      setJobsNow(Date.now());
      if (ev.type === 'started') {
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `[job #${ev.job.id} en segundo plano: ${shortJobCommand(ev.job.command, 80)}]`,
        });
      } else if (ev.type === 'ended' && ev.job.endReason !== 'spawn-error') {
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: formatJobEndText({
            ...ev.job,
            durationMs: (ev.job.endedAt ?? Date.now()) - ev.job.startedAt,
          }),
        });
      }
    });
  }, [agent]);
  // -------------------------------------------------------------------------
  // Runtime Inbox: mensajes enviados con el agente trabajando. Como los jobs,
  // cambia cuando quiere (el loop la drena en sus puntos seguros), así que la
  // UI se suscribe a ella en vez de esperar a un evento del turno.
  // -------------------------------------------------------------------------
  const [pendingSteering, setPendingSteering] = useState(
    () => agent.inbox.pendingUserMessages().length,
  );
  const [inputHint, setInputHint] = useState<string | null>(null);
  useEffect(() => {
    const inbox = agent.inbox;
    setPendingSteering(inbox.pendingUserMessages().length);
    return inbox.subscribe((change) => {
      setPendingSteering(inbox.pendingUserMessages().length);
      const users =
        change.type === 'enqueued'
          ? change.event.type === 'user-message'
            ? 1
            : 0
          : change.events.filter((e) => e.type === 'user-message').length;
      if (users === 0) return;
      if (change.type === 'enqueued' && change.event.type === 'user-message') {
        dispatch({ type: 'STEERING_MESSAGE', text: change.event.text });
      } else if (change.type === 'consumed') {
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `[el agente recibió ${users} ${users === 1 ? 'mensaje' : 'mensajes'}]`,
        });
      } else if (change.type === 'dropped') {
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `[${users} ${users === 1 ? 'mensaje en cola descartado' : 'mensajes en cola descartados'}]`,
        });
      }
    });
  }, [agent]);

  const jobsOnScreen = visibleJobs(jobs, jobsNow).length > 0;
  useEffect(() => {
    if (!jobsOnScreen) return;
    const id = setInterval(() => setJobsNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [jobsOnScreen]);

  // -------------------------------------------------------------------------
  // Health check del provider (Hito 6): polling no bloqueante cada 30 s.
  // El `●` izquierdo del status bar refleja el resultado en tiempo real.
  // -------------------------------------------------------------------------
  const [providerStatus, setProviderStatus] = useState<ProviderStatus>('checking');
  const refreshProviderHealth = useCallback(() => {
    setProviderStatus('checking');
    agent
      .healthCheck()
      .then((ok) => setProviderStatus(ok ? 'connected' : 'disconnected'))
      .catch(() => setProviderStatus('disconnected'));
  }, [agent]);
  useEffect(() => {
    refreshProviderHealth();
    const id = setInterval(refreshProviderHealth, 30000);
    return () => clearInterval(id);
  }, [refreshProviderHealth]);

  // -------------------------------------------------------------------------
  // Confirmación destructiva (UI §12): el dispatcher pausa la ejecución y
  // espera la promesa; el usuario resuelve con S/N/! desde <DestructiveConfirm>.
  // -------------------------------------------------------------------------
  const confirmResolverRef = useRef<((d: DestructiveDecision) => void) | null>(null);
  const allowAllRef = useRef(false);
  const pendingConfirmRef = useRef<PendingConfirm | null>(null);
  pendingConfirmRef.current = state.pendingConfirm;

  const onConfirmDestructive = useCallback((req: ConfirmRequest): Promise<DestructiveDecision> => {
    return new Promise<DestructiveDecision>((resolve) => {
      confirmResolverRef.current = resolve;
      dispatch({
        type: 'CONFIRM_SHOW',
        request: {
          callId: req.callId,
          toolName: req.toolName,
          description: req.description,
          ...(req.confirmPhrase ? { confirmPhrase: req.confirmPhrase } : {}),
          ...(req.environment ? { environment: req.environment } : {}),
          ...(req.forced ? { forced: true } : {}),
        },
      });
    });
  }, []);

  const resolveConfirm = useCallback((decision: DestructiveDecision) => {
    // Hito 17: un «permitir todo» sobre una confirmación forzada o tecleada no
    // se ofrece; si llegase, no convierte la sesión en `allow`.
    const pending = pendingConfirmRef.current;
    if (decision === 'allow-all' && !pending?.forced && !pending?.confirmPhrase) {
      allowAllRef.current = true;
    }
    const resolver = confirmResolverRef.current;
    confirmResolverRef.current = null;
    dispatch({ type: 'CONFIRM_RESOLVE' });
    resolver?.(decision);
  }, []);

  // -------------------------------------------------------------------------
  // Tanda única de preguntas (Hito 2.5, F7): el loop intercepta la tool
  // `question`, emite questions_asked (que abre el gate en el reducer) y espera
  // aquí; <QuestionPrompt> resuelve con las respuestas o con null si se omite.
  // -------------------------------------------------------------------------
  const questionsResolverRef = useRef<((a: QuestionAnswer[] | null) => void) | null>(null);

  const onAskQuestions = useCallback((): Promise<QuestionAnswer[] | null> => {
    return new Promise<QuestionAnswer[] | null>((resolve) => {
      questionsResolverRef.current = resolve;
    });
  }, []);

  const resolveQuestions = useCallback((answers: QuestionAnswer[] | null) => {
    const resolve = questionsResolverRef.current;
    questionsResolverRef.current = null;
    dispatch({ type: 'QUESTIONS_RESOLVE' });
    resolve?.(answers);
  }, []);

  // Hito 17: getRunOptions se define antes que el gate de plan; lo alcanza por ref.
  const onApprovePlanRef = useRef<(p: Plan) => Promise<PlanDecision>>(() =>
    Promise.resolve({ decision: 'reject' }),
  );

  // Refs que reflejan el estado del plan para getRunOptions (sin necesitar deps de state).
  const planModeRef = useRef(state.planMode);
  planModeRef.current = state.planMode;
  const planDataRef = useRef<Plan | null>(state.plan);
  planDataRef.current = state.plan;

  const getRunOptions = useCallback((): Partial<RunOptions> => {
    const opts: Partial<RunOptions> = {
      sessionId,
      trace: auditor?.scope,
      // Hito 15: la política de un perfil principal solo endurece la de la sesión.
      destructivePolicy: strictestPolicy(
        allowAllRef.current ? 'allow' : 'ask',
        agent.getActiveProfile()?.destructivePolicy,
      ),
      onConfirmDestructive,
      onAskQuestions,
      // Hito 17: un entorno con `requirePlan` puede escalar un turno normal a
      // modo plan; el gate de aprobación tiene que estar disponible siempre.
      onApprovePlan: (p) => onApprovePlanRef.current(p),
      onSubagentPersist: (rec) => subagentStoreRef.current.persist(rec),
    };
    // Reanudación de plan (§12.6): inyectar mode/plan para que update_plan esté
    // disponible y el loop pueda actualizar los estados de los pasos.
    if (planModeRef.current === 'execute' && planDataRef.current) {
      opts.mode = 'execute';
      opts.plan = planDataRef.current;
      // El preámbulo de reanudación ya está en el historial; no re-inyectar el checklist.
      opts.isResumePlan = true;
      const active = activePlanRef.current;
      if (active) {
        opts.onPlanPersist = (p, _done) =>
          active.store.save(active.ref, active.task, p, active.createdAt);
      }
    }
    return opts;
  }, [onConfirmDestructive, onAskQuestions, agent, sessionId, auditor]);

  const ownership = remote?.ownership;
  const beginTurn = useMemo(
    () => (ownership ? () => ownership.tryBeginTurn() : undefined),
    [ownership],
  );
  const { send, cancel } = useAgentStream(
    agent,
    dispatch,
    getRunOptions,
    remote?.expectRun,
    interactions,
    beginTurn,
  );
  useEffect(() => {
    remote?.bindCancel(cancel);
  }, [remote, cancel]);

  // M10 — la sesión pasó al daemon (por `/detach` o porque otro cliente lo
  // pidió): este proceso ya no la ejecuta. Se dice y se sale; `chat` guarda su
  // copia local y desmonta lo suyo sin cerrar la sesión en el daemon.
  useEffect(() => {
    if (!ownership) return;
    return ownership.subscribe((state) => {
      if (state !== 'handed-off') return;
      dispatch({ type: 'SYSTEM_MESSAGE', text: handedOffNoticeEs(sessionId ?? '') });
      setTimeout(() => exit(), 150);
    });
  }, [ownership, sessionId, exit]);

  // -------------------------------------------------------------------------
  // Helpers de los comandos de sesión (§5.2, Hito 10)
  // -------------------------------------------------------------------------

  /** Repinta el status bar tras una operación que altera el historial. */
  const refreshContext = useCallback(() => {
    const u = agent.getContextUsage();
    dispatch({
      type: 'CONTEXT_UPDATE',
      used: u.used,
      max: u.max,
      estimated: u.estimated,
      tokens: agent.getTokenUsage(),
    });
  }, [agent]);

  /**
   * Estado del working tree (Hito 13). Se recalcula al arrancar y cada vez que
   * el agente termina un turno: dos invocaciones de git por turno son baratas,
   * hacerlo por tool call no lo sería.
   */
  const refreshChanges = useCallback(() => {
    void collectWorkingTreeChanges(process.cwd())
      .then((summary) => dispatch({ type: 'CHANGES_UPDATE', summary }))
      .catch(() => {
        /* el panel es informativo: un fallo de git nunca interrumpe la sesión */
      });
  }, []);

  // Hito 17 — badges de sesión: read-only, perfil y contexto activo (entorno
  // del último target usado). Se recalculan al cerrar cada turno y tras los
  // comandos que los cambian.
  const readSessionBadges = useCallback(() => {
    const context = agent.getActiveContext();
    return {
      readOnly: agent.isReadOnly(),
      profile: agent.getSessionProfile()?.name ?? null,
      workload: context.workload,
      environment: context.environment
        ? { name: context.environment.name, tier: context.environment.tier, target: context.target }
        : null,
    };
  }, [agent]);
  const [sessionBadges, setSessionBadges] = useState(readSessionBadges);
  const refreshSessionBadges = useCallback(
    () => setSessionBadges(readSessionBadges()),
    [readSessionBadges],
  );
  // Tras un comando que cambia el resumen de la sesión (modelo, provider,
  // agente principal, read-only, perfil): sin esto, el daemon no lo veía hasta
  // cerrar el turno siguiente.
  const publishSessionChange = useCallback(() => remote?.sessionChanged?.(), [remote]);

  useEffect(() => {
    if (!state.thinking) {
      refreshChanges();
      refreshSessionBadges();
      onCheckpoint?.();
    }
  }, [state.thinking, refreshChanges, refreshSessionBadges, onCheckpoint]);

  /** Store de sesiones resuelto desde la config activa (mismas rutas que la CLI). */
  const sessionStore = useCallback(
    () => new SessionStore(resolveMemoryPaths(agent.getConfig()).sessionsDir),
    [agent],
  );

  // Sesiones que la bienvenida ofrece reanudar. Se leen una vez: un fallo deja
  // la lista vacía, no la pantalla sin pintar.
  const [recentSessions] = useState<RecentSessionRow[]>(() => {
    try {
      return recentSessionRows(sessionStore().scan({ last: 8 }).sessions, sessionId, Date.now());
    } catch {
      return [];
    }
  });

  // -------------------------------------------------------------------------
  // Plan & Execute (Hito 7, UI §5.4): el loop emite plan_proposed y espera la
  // decisión del usuario vía onApprovePlan. Se resuelve desde <PlanApproval>,
  // igual que el gate destructivo.
  // -------------------------------------------------------------------------
  const planResolverRef = useRef<((d: PlanDecision) => void) | null>(null);
  onApprovePlanRef.current = (_proposed: Plan): Promise<PlanDecision> =>
    new Promise<PlanDecision>((resolve) => {
      planResolverRef.current = resolve;
    });

  const onApprovePlan = useCallback((_proposed: Plan): Promise<PlanDecision> => {
    // El evento plan_proposed (ya despachado por el stream) abrió el gate;
    // aquí solo guardamos el resolver que <PlanApproval> invocará.
    return new Promise<PlanDecision>((resolve) => {
      planResolverRef.current = resolve;
    });
  }, []);

  const resolvePlanApprove = useCallback((finalPlan: Plan) => {
    const resolve = planResolverRef.current;
    planResolverRef.current = null;
    dispatch({ type: 'APPROVE_PLAN', plan: finalPlan });
    resolve?.({ decision: 'approve', plan: finalPlan });
  }, []);

  const resolvePlanReject = useCallback(() => {
    const resolve = planResolverRef.current;
    planResolverRef.current = null;
    dispatch({ type: 'REJECT_PLAN' });
    // Limpiar la ref del plan para que la sesión no se guarde con un planRef
    // apuntando a un plan que nunca llegó a ejecutarse.
    agent.clearPlanRef();
    resolve?.({ decision: 'reject' });
  }, [agent]);

  // Pausa cooperativa pedida desde otro cliente: el turno deja de avanzar en
  // su siguiente punto seguro. Sin decirlo, parecería un cuelgue.
  useEffect(() => {
    return agent.pause.subscribe((state, previous) => {
      if (state === 'paused') {
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: '[en pausa desde otro cliente · Ctrl+C cancela el turno]',
        });
      } else if (state === 'running' && previous === 'paused') {
        dispatch({ type: 'SYSTEM_MESSAGE', text: '[reanudado]' });
      }
    });
  }, [agent]);

  // Otro cliente resolvió lo que estaba abierto aquí (a través de `stratumd`):
  // el prompt se retira, el estado queda como si se hubiera contestado en esta
  // terminal y se dice quién lo hizo. Lo que se teclee después ya no cuenta.
  useEffect(() => {
    if (!interactions) return;
    return interactions.subscribe((change) => {
      const kind = change.type === 'resolved' ? change.outcome.by?.kind : undefined;
      // M18 — también desde un chat emparejado de un canal externo.
      if (change.type !== 'resolved' || (kind !== 'remote' && kind !== 'channel')) return;
      const { outcome } = change;
      const who = outcome.by?.channel ?? outcome.by?.client ?? 'otro cliente';
      if (outcome.kind === 'approval') {
        confirmResolverRef.current = null;
        if (outcome.decision === 'allow-all') allowAllRef.current = true;
        dispatch({ type: 'CONFIRM_RESOLVE' });
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `[confirmación ${outcome.decision === 'deny' ? 'denegada' : 'aprobada'} desde ${who}]`,
        });
      } else if (outcome.kind === 'question') {
        questionsResolverRef.current = null;
        dispatch({ type: 'QUESTIONS_RESOLVE' });
        dispatch({ type: 'SYSTEM_MESSAGE', text: `[preguntas contestadas desde ${who}]` });
      } else {
        planResolverRef.current = null;
        if (outcome.decision.decision === 'approve') {
          dispatch({ type: 'APPROVE_PLAN', plan: outcome.decision.plan });
        } else {
          dispatch({ type: 'REJECT_PLAN' });
          agent.clearPlanRef();
        }
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `[plan ${outcome.decision.decision === 'approve' ? 'aprobado' : 'rechazado'} desde ${who}]`,
        });
      }
    });
  }, [interactions, agent]);

  /**
   * Lanza el modo plan-and-execute (Fase 1 → 2 → 3) en un único turno del
   * agente. La tarea se envuelve en PLAN_MODE_PROMPT; el plan se persiste de
   * forma incremental en .stratum/plans/ para permitir la reanudación (§12.6).
   */
  const runPlan = useCallback(
    (task: string) => {
      const prompt = PLAN_MODE_PROMPT.replaceAll('$ARGUMENTS', () => withFileReferences(task));
      const planRef = generatePlanId();
      const planStore = new PlanStore(process.cwd());
      const createdAt = new Date().toISOString();
      agent.setPlanRef(planRef);
      // Un plan nuevo sustituye al reanudado: sus pasos ya no se persisten.
      activePlanRef.current = null;

      dispatch({ type: 'PLAN_MODE_START' });
      void send(prompt, {
        displayText: `/plan ${task}`,
        runOptions: {
          mode: 'plan',
          onApprovePlan,
          onPlanPersist: (p, _done) => planStore.save(planRef, task, p, createdAt),
        },
      });
    },
    [agent, send, onApprovePlan],
  );

  // -------------------------------------------------------------------------
  // Overlays de sesión (Hito 3.5): /model y /config_provider
  // -------------------------------------------------------------------------
  const [overlay, setOverlay] = useState<OverlayState | null>(null);
  /** Valor en edición del input de modelo manual (overlay model-manual, Hito 6). */
  const [modelManualValue, setModelManualValue] = useState('');

  // -------------------------------------------------------------------------
  // Paleta de /comandos (UI §5.2)
  // -------------------------------------------------------------------------
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [paletteDismissed, setPaletteDismissed] = useState(false);

  // Con el agente trabajando la paleta sigue disponible, reducida a los
  // comandos que no tocan lo que el loop está usando (`BUSY_COMMANDS`).
  const extensions = useExtensions({
    state,
    agent,
    plugins,
    options: pluginOptions,
    version: pluginVersion,
    refresh: () => {
      refreshPlugins();
      refreshContext();
    },
    pending: pendingCommand,
    busy:
      !!overlay ||
      switching.current ||
      (!!ownership && ownership.state !== 'owner') ||
      state.focusState !== 'input' ||
      state.subagentPicker,
    message: (text) => dispatch({ type: 'SYSTEM_MESSAGE', text }),
    hint: setInputHint,
    jobs,
    now: jobsNow,
  });
  const paletteEligible =
    !extensions.overlay &&
    !state.pendingConfirm &&
    !state.pendingQuestions &&
    !overlay &&
    state.focusState === 'input' &&
    !paletteDismissed;
  const paletteItems = usePalette(
    state.inputValue,
    paletteEligible,
    profileRows,
    state.thinking ? BUSY_COMMANDS : commands,
    state.thinking,
  );
  const effPaletteIndex = Math.min(paletteIndex, Math.max(paletteItems.length - 1, 0));

  // ----- Imágenes adjuntas al próximo mensaje (chips `[imagen N]`) -----
  // Rutas ya guardadas en `~/.stratum/images`; se cargan al enviar. La ref
  // sigue al estado para que los manejadores síncronos vean el valor al día.
  const [imagePaths, setImagePathsState] = useState<string[]>([]);
  const imagePathsRef = useRef<string[]>([]);
  const setImagePaths = useCallback((next: string[]) => {
    imagePathsRef.current = next;
    setImagePathsState(next);
  }, []);
  const inputValueRef = useRef('');
  inputValueRef.current = state.inputValue;
  const [inputResetKey, setInputResetKey] = useState(0);

  /** Guarda los bytes de una imagen y la añade como chip. Avisa si no puede. */
  const addImageBytes = useCallback(
    (bytes: Uint8Array): boolean => {
      if (imagePathsRef.current.length >= USER_IMAGE_LIMITS.perMessage) {
        setInputHint(IMAGE_CHIPS_FULL);
        return false;
      }
      try {
        const saved = saveUserImage(bytes);
        setImagePaths([...imagePathsRef.current, saved]);
        setInputHint(null);
        return true;
      } catch (err) {
        setInputHint(
          err instanceof UserImageError
            ? err.message
            : `No se pudo guardar la imagen: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    },
    [setImagePaths],
  );

  /** Adjunta un fichero de imagen del disco (ruta pegada o arrastrada). */
  const addImageFile = useCallback(
    (path: string): boolean => {
      try {
        if (statSync(path).size > USER_IMAGE_LIMITS.maxBytes) {
          setInputHint(
            `La imagen es demasiado grande (el límite es ${USER_IMAGE_LIMITS.maxBytes / 1024 / 1024} MB).`,
          );
          return false;
        }
        return addImageBytes(readFileSync(path));
      } catch (err) {
        setInputHint(
          `No se pudo leer la imagen: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    },
    [addImageBytes],
  );

  /** Alt+V / Ctrl+V: la imagen del portapapeles como chip. */
  const pasteClipboardImage = useCallback(async () => {
    dispatch({ type: 'ENTER_CONVERSATION' });
    const bytes = await readClipboardImage();
    if (!bytes) {
      setInputHint(NO_CLIPBOARD_IMAGE);
      return;
    }
    addImageBytes(bytes);
  }, [addImageBytes]);

  const handleInputChange = useCallback(
    (value: string) => {
      // Un pegado (o un fichero arrastrado al terminal) llega de golpe: si todo
      // el input es la ruta de una imagen, se adjunta en vez de quedar como texto.
      if (value.length - inputValueRef.current.length > 1) {
        const path = imagePathFromInput(value, { cwd: process.cwd() });
        if (path) {
          dispatch({ type: 'ENTER_CONVERSATION' });
          addImageFile(path);
          dispatch({ type: 'INPUT_CHANGE', value: inputValueRef.current });
          setInputResetKey((k) => k + 1);
          return;
        }
      }
      setPaletteDismissed(false);
      setPaletteIndex(0);
      dispatch({ type: 'INPUT_CHANGE', value });
    },
    [addImageFile],
  );

  /** Completa el comando seleccionado en el input (Tab, o Enter en comandos con args). */
  const completePaletteSelection = useCallback((cmdName: string, hasArgs: boolean) => {
    dispatch({ type: 'INPUT_CHANGE', value: hasArgs ? `${cmdName} ` : cmdName });
    setPaletteIndex(0);
  }, []);

  const ctrlCCountRef = useRef(0);
  const ctrlCTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ----- Historial de inputs enviados (§10) -----
  // Vive en memoria y no persiste entre sesiones. `draft` guarda lo que el
  // usuario tenía escrito antes de empezar a navegar, para restaurarlo con ↓.
  const historyRef = useRef<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const draftRef = useRef('');
  // `executeCommand` se define más abajo; Ctrl+L lo alcanza por ref.
  const executeCommandRef = useRef<((cmd: string) => void) | null>(null);
  const sendWithImagesRef = useRef<((text: string) => boolean) | null>(null);
  /** Mensaje enviado con el turno cerrándose: se envía como turno nuevo al terminar. */
  const deferredSendRef = useRef<string | null>(null);
  // `/verbosity` (UX-3): cuánto detalle llevan los turnos al cerrarse.
  const [verbosity, setVerbosity] = useState<Verbosity>(agent.getConfig().tui.verbosity);
  // `/btw` (UX-4): la pregunta lateral en curso; una a la vez y se corta al salir.
  const sideQuestionRef = useRef<AbortController | null>(null);
  useEffect(() => () => sideQuestionRef.current?.abort(), []);
  // Doble Esc para parar el turno (UX-3): la primera arma, la segunda cancela.
  const [escArmed, setEscArmed] = useState(false);
  const escTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (state.thinking) return;
    if (escTimerRef.current) clearTimeout(escTimerRef.current);
    setEscArmed(false);
  }, [state.thinking]);

  useInput((input, key) => {
    if (key.ctrl && (input === 'c' || (key as { name?: string }).name === 'c')) {
      if (pendingCommand.current) {
        pendingCommand.current.abort();
        setInputHint(null);
        return;
      }
      if (extensions.overlay) {
        extensions.close();
        return;
      }
      if (overlay) {
        setOverlay(null);
        return;
      }
      // §12.12: Ctrl+C en un gate responde «no» Y cancela el turno. Esc es
      // el que responde «no» y deja seguir al agente.
      if (state.pendingConfirm) {
        resolveConfirm('deny');
        cancel();
        return;
      }
      if (state.pendingQuestions) {
        resolveQuestions(null);
        cancel();
        return;
      }
      if (state.pendingApproval) {
        resolvePlanReject();
        cancel();
        return;
      }
      if (state.thinking) {
        cancel();
        return;
      }
      ctrlCCountRef.current++;
      if (ctrlCCountRef.current === 1) {
        ctrlCTimerRef.current = setTimeout(() => {
          ctrlCCountRef.current = 0;
        }, 1000);
      } else {
        if (ctrlCTimerRef.current) clearTimeout(ctrlCTimerRef.current);
        exit();
      }
      return;
    }

    // Ventana de un subagente (Hito 8C, §5.7): de solo lectura, sin entrada de
    // texto. Esc (o q) vuelve al agente principal; ←/→ pasa a otro subagente.
    if (state.focusState === 'subagent-view') {
      if (key.escape || input === 'q') {
        dispatch({ type: 'EXIT_SUBAGENT_VIEW' });
        return;
      }
      if (key.leftArrow || key.rightArrow) {
        const ids = [...state.subagentTranscripts.keys()];
        const at = ids.indexOf(state.viewingSubagentId ?? '');
        if (ids.length > 1 && at >= 0) {
          const next = (at + (key.rightArrow ? 1 : -1) + ids.length) % ids.length;
          dispatch({ type: 'ENTER_SUBAGENT_VIEW', id: ids[next]! });
        }
      }
      return;
    }

    // Desplegable de selección de subagente (§5.7): lo gobierna su <SelectList>
    // cuando hay elementos; si está vacío, Esc lo cierra aquí.
    if (state.subagentPicker) {
      if (key.escape && state.subagentTranscripts.size === 0) {
        dispatch({ type: 'CLOSE_SUBAGENT_PICKER' });
      }
      return;
    }

    // Overlay de modelo manual (Hito 6): el TextInput no gestiona Esc, así que
    // lo cancelamos aquí antes del return genérico de overlays.
    if (overlay?.kind === 'model-manual' && key.escape) {
      setOverlay(null);
      return;
    }

    // Los overlays gestionan su propio input (SelectList / wizard)
    if (overlay || extensions.overlay) return;

    // El prompt de confirmación gestiona su propio input (S/N/!)
    if (state.pendingConfirm) return;

    // El gate de aprobación de plan gestiona su propio input (A/E/R)
    if (state.pendingApproval) return;

    // La tanda de preguntas gestiona su propio input (selector / texto libre)
    if (state.pendingQuestions) return;

    // ----- Paleta de /comandos (§5.2): ↑↓ navega, Tab completa, Esc cierra -----
    if (paletteItems.length > 0) {
      const len = paletteItems.length;
      if (key.upArrow) {
        setPaletteIndex((effPaletteIndex - 1 + len) % len);
        return;
      }
      if (key.downArrow) {
        setPaletteIndex((effPaletteIndex + 1) % len);
        return;
      }
      if (key.tab) {
        const sel = paletteItems[effPaletteIndex];
        if (sel?.file) handleInputChange(completeReference(state.inputValue, sel.name));
        else if (sel) completePaletteSelection(sel.name, sel.hasArgs);
        return;
      }
      if (key.escape) {
        setPaletteDismissed(true);
        return;
      }
    }

    // ----- Imágenes: Alt+V (siempre) y Ctrl+V (menos en Windows, donde el
    // terminal se queda Ctrl+V para pegar texto) leen el portapapeles; con el
    // input vacío, Retroceso quita el último chip. La letra que el input haya
    // escrito se deshace en el tick siguiente.
    if (state.focusState === 'input') {
      const altV = key.meta && !key.ctrl && input.toLowerCase() === 'v';
      const ctrlV = key.ctrl && input === 'v' && process.platform !== 'win32';
      if (altV || ctrlV) {
        const keep = state.inputValue;
        setTimeout(() => dispatch({ type: 'INPUT_CHANGE', value: keep }), 0);
        void pasteClipboardImage();
        return;
      }
      if (
        (key.backspace || key.delete) &&
        state.inputValue === '' &&
        imagePathsRef.current.length > 0
      ) {
        setImagePaths(imagePathsRef.current.slice(0, -1));
        return;
      }
    }

    // ----- Esc Esc: parar el turno (UX-3) -----
    // Una Esc suelta no hace nada con el agente: se pulsa sin querer al cerrar
    // la paleta o un desplegable. Dos seguidas (1,5 s) cancelan como Ctrl+C.
    if (key.escape && state.thinking && state.focusState === 'input') {
      if (escTimerRef.current) clearTimeout(escTimerRef.current);
      if (escArmed) {
        setEscArmed(false);
        cancel();
      } else {
        setEscArmed(true);
        escTimerRef.current = setTimeout(() => setEscArmed(false), 1500);
      }
      return;
    }

    // ----- Ctrl+B: pasar a segundo plano el `exec` en curso (UX-4) -----
    // La llamada vuelve en el acto con un job y el comando sigue vivo. Es un
    // gesto del usuario sobre algo ya aprobado: no relaja ninguna guarda.
    if (key.ctrl && input === 'b' && state.thinking && state.focusState === 'input') {
      const manager = agent.jobs;
      const { jobs: moved, errors } = manager?.backgroundForeground() ?? { jobs: [], errors: [] };
      for (const job of moved) {
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `Comando pasado a segundo plano como job #${job.id}: ${shortJobCommand(job.command, 80)}`,
        });
      }
      for (const error of errors) {
        dispatch({ type: 'SYSTEM_MESSAGE', text: `No se pudo pasar a segundo plano: ${error}` });
      }
      if (moved.length === 0 && errors.length === 0) {
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: manager
            ? 'No hay ningún comando local en primer plano que pasar a segundo plano.'
            : 'Los jobs en segundo plano están desactivados (tools.jobs.enabled: false).',
        });
      }
      setTimeout(() => dispatch({ type: 'INPUT_CHANGE', value: state.inputValue }), 0);
      return;
    }

    // ----- Edición de línea (§10) -----
    // Se evalúan tras la paleta: con el desplegable abierto, ↑↓ le pertenecen.
    // `TextInput` no conoce estos atajos y escribe su letra en el input.
    // Cuál de los dos manejadores corre antes depende de cuándo se montó el
    // input, así que el valor que debe quedar se fija en el tick siguiente,
    // cuando la letra ya está (o no) escrita.
    const settleInput = (value: string): void => {
      setTimeout(() => dispatch({ type: 'INPUT_CHANGE', value }), 0);
    };

    if (key.ctrl && input === 'l') {
      // Con un turno en curso el loop está usando el historial: no se limpia.
      if (state.thinking) {
        settleInput(state.inputValue);
        return;
      }
      executeCommandRef.current?.('/clear');
      settleInput('');
      return;
    }

    // Ctrl+T colapsa el panel de tareas (Hito 11). Ctrl+Shift+T, que sería el
    // atajo natural, no llega al proceso en la mayoría de terminales.
    if (key.ctrl && input === 't') {
      dispatch({ type: 'TOGGLE_TODO' });
      settleInput(state.inputValue);
      return;
    }

    if (key.ctrl && input === 'u') {
      draftRef.current = '';
      setHistoryIndex(null);
      dispatch({ type: 'INPUT_CHANGE', value: '' });
      settleInput('');
      return;
    }

    // ----- Historial de inputs enviados (§10) -----
    if (state.focusState === 'input' && (key.upArrow || key.downArrow)) {
      if (historyRef.current.length === 0) return;
      if (historyIndex === null) draftRef.current = state.inputValue;
      const nav = key.upArrow
        ? historyPrev(historyRef.current, historyIndex, draftRef.current)
        : historyNext(historyRef.current, historyIndex, draftRef.current);
      setHistoryIndex(nav.index);
      dispatch({ type: 'INPUT_CHANGE', value: nav.value });
      return;
    }

    // ----- Máquina de foco (§10): input ↔ block-focus -----
    if (key.tab) {
      if (state.focusState === 'block-focus') {
        dispatch({ type: 'FOCUS_MOVE', delta: key.shift ? -1 : 1 });
      } else if (!/^[/@]/.test(state.inputValue)) {
        dispatch({ type: 'FOCUS_BLOCKS' });
      }
      return;
    }

    if (state.focusState === 'block-focus') {
      if (input === ' ') {
        dispatch({ type: 'TOGGLE_EXPAND' });
      } else if (key.escape) {
        dispatch({ type: 'FOCUS_EXIT' });
      }
    }
  });

  /**
   * Lanza /init usando el agente regular para explorar el repo libremente.
   * El agente usa read_file, write_file y exec para explorar y escribir
   * STRATUM.md, igual que opencode.
   *
   * Las actualizaciones de UI se limitan a tool_call_start y tool_result
   * para evitar el parpadeo de Ink causado por los text_delta a alta frecuencia.
   */
  const runInit = useCallback(
    (focus?: string) => {
      dispatch({ type: 'INIT_START' });

      const cwd = process.cwd();
      const prompt = initializePrompt(cwd, focus);

      void (async () => {
        try {
          let currentTool = '';
          let toolCount = 0;
          let agentText = '';
          // Confirma la escritura real de STRATUM.md, no la que diga el modelo.
          const writes = new StratumWriteWatch();

          const consume = async (input: string): Promise<void> => {
            agentText = '';
            // M10: `/init` es un turno más; con la sesión traspasándose no empieza.
            const endTurn = ownership ? ownership.tryBeginTurn() : () => undefined;
            if (!endTurn) throw new Error(TURN_REFUSED_HANDED_OFF);
            try {
              for await (const event of agent.run(input, {
                compressionMode: 'conservative',
                // F7: `/init` es interactivo — el agente puede abrir la tanda única
                // de preguntas antes de escribir STRATUM.md.
                onAskQuestions,
              })) {
                writes.observe(event);
                if (event.type === 'questions_asked' || event.type === 'questions_answered') {
                  dispatch({ type: 'AGENT_EVENT', event });
                } else if (event.type === 'text_delta') {
                  agentText += event.delta;
                } else if (
                  event.type === 'tool_call_start' &&
                  currentTool !== event.name + event.id
                ) {
                  currentTool = event.name + event.id;
                  toolCount++;
                  dispatch({
                    type: 'INIT_STEP',
                    step: { id: event.id, label: event.name, status: 'running' },
                  });
                } else if (event.type === 'tool_result') {
                  dispatch({
                    type: 'INIT_STEP',
                    step: { id: event.id, label: event.name, status: 'completed' },
                  });
                  currentTool = '';
                } else if (event.type === 'error' && event.fatal) {
                  dispatch({
                    type: 'INIT_STEP',
                    step: {
                      id: `err-${toolCount}`,
                      label: 'Error',
                      status: 'failed',
                      detail: event.message,
                    },
                  });
                }
              }
            } finally {
              endTurn();
            }
          };

          await consume(prompt);

          // Mitigación para modelos pequeños: si el run terminó sin escribir el
          // fichero, reinyectar una instrucción directa una única vez.
          if (writes.shouldRetry) {
            dispatch({
              type: 'INIT_STEP',
              step: {
                id: 'retry',
                label: 'Reintentando con instrucción directa',
                status: 'running',
              },
            });
            await consume(initializeRetryPrompt(cwd));
            dispatch({
              type: 'INIT_STEP',
              step: {
                id: 'retry',
                label: 'Reintentando con instrucción directa',
                status: writes.written ? 'completed' : 'failed',
              },
            });
          }

          if (writes.written) {
            agent.reloadMemory();
            // §5.2: el bloque colapsa a una línea de resumen. Las secciones se
            // cuentan sobre el fichero recién escrito, no sobre lo que dijo el LLM.
            let sections = 0;
            try {
              const md = readFileSync(join(cwd, 'STRATUM.md'), 'utf-8');
              sections = (md.match(/^##\s+/gm) ?? []).length;
            } catch {
              /* el resumen es informativo: si no se puede leer, se omite el dato */
            }
            const parts = [
              sections > 0 ? `${sections} secciones` : null,
              `${toolCount} operaciones`,
            ].filter(Boolean);
            dispatch({
              type: 'INIT_DONE',
              summary: `STRATUM.md actualizado — ${parts.join(' · ')}`,
            });
            return;
          }

          const detail = agentText.trim()
            ? ` Respuesta del agente: ${agentText.trim().slice(0, 500)}`
            : '';
          dispatch({
            type: 'INIT_DONE',
            summary: `El agente terminó sin escribir STRATUM.md.${detail}`,
          });
          return;
        } catch (err) {
          dispatch({
            type: 'INIT_STEP',
            step: { id: 'fatal', label: 'Error', status: 'failed', detail: String(err) },
          });
          dispatch({ type: 'INIT_DONE' });
        }
      })();
    },
    [agent, onAskQuestions, ownership],
  );

  // -------------------------------------------------------------------------
  // /model — selector de modelo en sesión (Hito 3.5)
  // -------------------------------------------------------------------------
  const openModelSelector = useCallback(() => {
    setOverlay({ kind: 'model-loading' });
    const cfg = agent.getActiveProviderConfig();
    // Hito 6: detectar capacidades en vez de fallar en seco. Los modelos vienen
    // SIEMPRE del endpoint en vivo (no de la config), así que un modelo nuevo
    // del provider — p. ej. uno que LiteLLM acaba de añadir — aparece sin tocar
    // .stratumrc.json. Si /models no está soportado, se ofrece entrada manual.
    detectCapabilities(cfg.baseUrl, cfg.apiKey)
      .then((caps) => {
        if (!agent.model && caps.models.length === 1) {
          // Un solo modelo (p. ej. llama.cpp): nada que elegir ni que fijar.
          setOverlay(null);
          agent.switchModel(caps.models[0]!);
          refreshProviderHealth();
          publishSessionChange();
          dispatch({ type: 'SYSTEM_MESSAGE', text: `Modelo: ${caps.models[0]}` });
        } else if (caps.listsModels && caps.models.length > 0) {
          setOverlay({ kind: 'model-select', models: caps.models, infos: caps.infos });
        } else {
          setModelManualValue(agent.model);
          setOverlay({ kind: 'model-manual', note: caps.note });
        }
      })
      .catch((err: unknown) => {
        setModelManualValue(agent.model);
        setOverlay({ kind: 'model-manual', note: String(err) });
      });
  }, [agent, refreshProviderHealth, publishSessionChange]);

  // Aplica un modelo (de la lista o escrito a mano) a la sesión en curso.
  const applyModel = useCallback(
    (model: string) => {
      setOverlay(null);
      const trimmed = model.trim();
      if (!trimmed || trimmed === agent.model) return;
      // Provider sin modelo en la config: la primera elección se guarda como su
      // modelo por defecto, para no preguntar en cada arranque.
      const wasUnset = !agent.model;
      agent.switchModel(trimmed);
      refreshProviderHealth();
      publishSessionChange();
      if (!wasUnset) {
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `Modelo cambiado a ${trimmed} (solo esta sesión; no se ha modificado .stratumrc.json).`,
        });
        return;
      }
      let saved: string | null = null;
      let saveError: string | undefined;
      try {
        saved = setProviderModel(agent.providerName, trimmed);
      } catch (err) {
        saveError = err instanceof Error ? err.message : String(err);
      }
      dispatch({
        type: 'SYSTEM_MESSAGE',
        text: saved
          ? `Modelo: ${trimmed} (guardado como modelo por defecto de "${agent.providerName}" en ${saved}; /model lo cambia en la sesión).`
          : `Modelo: ${trimmed} (solo esta sesión${saveError ? `; no se pudo guardar: ${saveError}` : ''}).`,
      });
    },
    [agent, refreshProviderHealth, publishSessionChange],
  );

  // Provider configurado solo con URL + key: sin modelo no hay a quién hablar,
  // así que se pide antes de nada (al arrancar y tras `/provider`).
  const promptForModel = useCallback(() => {
    dispatch({
      type: 'SYSTEM_MESSAGE',
      text: `El provider "${agent.providerName}" no tiene modelo fijado: elige uno de los que expone.`,
    });
    openModelSelector();
  }, [agent, openModelSelector]);

  useEffect(() => {
    if (!agent.model) promptForModel();
    // Solo al montar.
  }, []);

  // -------------------------------------------------------------------------
  // /config_provider — wizard pre-rellenado con el provider activo (Hito 3.5)
  // -------------------------------------------------------------------------
  const openProviderEditor = useCallback(() => {
    const name = agent.providerName;
    const active = agent.getActiveProviderConfig();
    // Valores crudos del archivo (preservan placeholders ${VAR}); si el provider
    // no está en el archivo escribible, se cae a los valores activos en memoria.
    const raw = readRawProvider(name);
    setOverlay({
      kind: 'wizard',
      initial: {
        name,
        baseUrl: typeof raw?.['baseUrl'] === 'string' ? (raw['baseUrl'] as string) : active.baseUrl,
        apiKey: typeof raw?.['apiKey'] === 'string' ? (raw['apiKey'] as string) : active.apiKey,
        model: typeof raw?.['model'] === 'string' ? (raw['model'] as string) : active.model,
        // Solo si está escrita: sin ella manda lo que declare `/models`.
        contextWindow:
          typeof raw?.['contextWindow'] === 'number' ? (raw['contextWindow'] as number) : undefined,
      },
    });
  }, [agent]);

  const handleWizardComplete = useCallback(
    (result: { name: string; config: ProviderConfigInput; makeDefault: boolean }) => {
      setOverlay(null);
      try {
        const { configPath, backupPath } = upsertProvider(result.name, result.config, false);
        if (result.name === agent.providerName) {
          // Aplicar en caliente a la sesión (con env vars expandidas)
          const expanded = expandEnvVars(result.config) as ProviderConfigInput;
          agent.reconfigureProvider({ model: '', ...expanded } as ProviderConfig);
        }
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text:
            `Provider "${result.name}" guardado en ${configPath}` +
            (backupPath ? ` (backup: ${backupPath})` : '') +
            '. Cambios aplicados a la sesión actual.',
        });
      } catch (err) {
        dispatch({ type: 'SYSTEM_MESSAGE', text: `Error al guardar la config: ${String(err)}` });
      }
    },
    [agent],
  );

  // ----- UX-1: deshacer por turno -----
  /** Calcula qué haría deshacer los `count` últimos turnos y abre la confirmación. */
  const openRevertConfirm = useCallback(
    (count: number) => {
      setOverlay(null);
      void agent
        .planRevert(count)
        .then((plan) => {
          if (plan.turns.length === 0) {
            dispatch({ type: 'SYSTEM_MESSAGE', text: revertFailureText('no-turns') });
            return;
          }
          setOverlay({ kind: 'revert-confirm', count, plan });
        })
        .catch(() => dispatch({ type: 'SYSTEM_MESSAGE', text: revertFailureText('error') }));
    },
    [agent],
  );

  const confirmRevert = useCallback(
    (count: number, force: boolean) => {
      setOverlay(null);
      void agent
        .revertTurns(count, { force })
        .then((result) => {
          if (!result.ok) {
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: revertFailureText(result.reason, result.conflicts),
            });
            return;
          }
          const parts = [
            result.restored.length ? `${result.restored.length} restaurado(s)` : '',
            result.removed.length ? `${result.removed.length} borrado(s)` : '',
            result.skipped.length ? `${result.skipped.length} sin copia` : '',
          ].filter(Boolean);
          const which =
            result.turns.length === 1
              ? `turno ${result.turns[0]}`
              : `${result.turns.length} turnos`;
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `↶ Deshecho ${which}: ${parts.join(' · ') || 'sin ficheros'}. El agente lo sabrá en tu próximo mensaje.`,
          });
          refreshChanges();
        })
        .catch(() => dispatch({ type: 'SYSTEM_MESSAGE', text: revertFailureText('error') }));
    },
    [agent, refreshChanges],
  );

  const executeCommand = useCallback(
    (cmd: string) => {
      if (switching.current) return;
      // M10: mientras la sesión se traspasa al daemon (o ya es suya) solo se
      // consulta: nada que cambie el historial, el modelo o los ajustes, que
      // ya no llegarían a la sesión del daemon.
      if (ownership && ownership.state !== 'owner') {
        const quit = cmd === '/quit' || cmd === '/exit';
        if (!isBusyCommand(cmd) && !(quit && ownership.state === 'handed-off')) {
          dispatch({ type: 'INPUT_CHANGE', value: '' });
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text:
              ownership.state === 'detaching'
                ? 'La sesión se está traspasando a stratumd: ahora solo valen los comandos de solo lectura.'
                : TURN_REFUSED_HANDED_OFF,
          });
          return;
        }
      }
      if (cmd === '/quit' || cmd === '/exit') {
        exit();
        return;
      }

      // Hito 15 — `@perfil tarea`: el subagente atiende la tarea directamente,
      // sin pasar por el agente principal. Un `@` que no nombra un perfil se
      // envía como mensaje normal: puede ser un correo, un paquete npm, etc.
      const mention = cmd.match(/^@(\S+)(?:\s+([\s\S]*))?$/);
      const mentioned = mention
        ? agent.listProfiles().find((p) => p.name === mention[1])
        : undefined;
      if (mention && mentioned) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const taskText = (mention[2] ?? '').trim();
        if (!agent.delegableProfiles().some((p) => p.name === mentioned.name)) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `'${mentioned.name}' es un perfil principal (mode: primary): actívalo con /agent ${mentioned.name}.`,
          });
          return;
        }
        if (!taskText) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `Uso: @${mentioned.name} <tarea> — delega la tarea en ese subagente.`,
          });
          return;
        }
        void send(withFileReferences(taskText), {
          displayText: cmd,
          delegateProfile: mentioned.name,
        });
        return;
      }

      if (cmd === '/help') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        // El ancho útil del mensaje: el de la conversación menos su `paddingX`.
        const { contentWidth } = resolveLayout(
          process.stdout.columns ?? 80,
          process.stdout.rows ?? 24,
        );
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text:
            helpText(contentWidth - 2, commands) +
            '\n\n@perfil tarea · @./ruta o @"ruta con espacios" · Tab completa el fichero',
        });
        return;
      }

      // ----- Contexto y sesión (§5.2, Hito 10) -----

      // `<Static>` ya volcó los turnos anteriores al scrollback del terminal y
      // no puede "desimprimirlos": hay que limpiar la pantalla a mano.
      if (cmd === '/clear') {
        agent.clearHistory();
        setImagePaths([]);
        process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
        dispatch({ type: 'CLEAR' });
        refreshContext();
        return;
      }

      if (cmd === '/compact') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        // M10: compactar reescribe el historial: cuenta como un turno.
        const endCompact = ownership ? ownership.tryBeginTurn() : () => undefined;
        if (!endCompact) return;
        void (async () => {
          try {
            const result = await agent.compactNow(auditor?.scope);
            const text =
              result.kind === 'compressed'
                ? `Contexto comprimido: ${result.tokensBefore} → ${result.tokensAfter} tokens (${result.roundsCompressed} rondas resumidas).`
                : result.kind === 'truncated'
                  ? `Contexto truncado: ${result.tokensBefore} → ${result.tokensAfter} tokens (${result.roundsRemoved} rondas eliminadas)${result.compressorError ? `; el resumen falló: ${result.compressorError}` : ''}.`
                  : result.kind === 'failed'
                    ? `No se pudo resumir el historial: ${result.error}. No se ha tocado nada.`
                    : result.kind === 'pressure'
                      ? 'No hay nada que comprimir: toda la conversación está en la zona protegida.'
                      : 'No había nada que comprimir.';
            dispatch({ type: 'SYSTEM_MESSAGE', text });
            refreshContext();
          } catch (err) {
            dispatch({ type: 'SYSTEM_MESSAGE', text: `Error al comprimir: ${String(err)}` });
          } finally {
            endCompact();
          }
        })();
        return;
      }

      // M10 — pasar la sesión a stratumd sin cambiar de id ni perder contexto.
      if (cmd === '/detach' || cmd === '/desktop') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        if (!remote?.detach) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'La conexión a stratumd está desactivada en esta terminal.',
          });
          return;
        }
        dispatch({ type: 'SYSTEM_MESSAGE', text: 'Traspasando la sesión a stratumd…' });
        void remote.detach().then((outcome) => {
          // `detached`: lo dice la suscripción a `ownership`, que además sale.
          if (outcome.status === 'detached') return;
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text:
              outcome.status === 'unknown'
                ? outcome.message
                : `No se ha traspasado: ${describeDetachRefusalEs(outcome.code, outcome.reason)}. ` +
                  'La sesión se queda aquí.',
          });
        });
        return;
      }

      if (cmd === '/context live') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        setLiveContext((value) => !value);
        refreshContext();
        return;
      }
      if (cmd === '/theme' || cmd.startsWith('/theme ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const next = themeNames.find((name) => name === cmd.slice(6).trim().toLowerCase());
        if (!next) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'Tema actual: ' + themeName + '. Usa /theme ' + themeNames.join(' | '),
          });
          return;
        }
        applyTheme(next);
        onTheme?.(next);
        setThemeName(next);
        let text = 'Tema: ' + next;
        try {
          setUserPreference('tui.theme', next);
        } catch {
          text += ' · solo esta sesión (no se pudo guardar)';
        }
        dispatch({ type: 'SYSTEM_MESSAGE', text });
        return;
      }
      if (cmd === '/context') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const report = agent.getContextReport();
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: formatContextReport({
            usage: agent.getContextUsage(),
            breakdown: report.breakdown,
            reduceAt: report.sessionMemory
              ? { kind: 'compact', fraction: report.budget.compactAt }
              : { kind: 'compress', fraction: agent.compressionThreshold },
            messages: agent.getMessages().length,
            toolCalls: agent.toolCallCount,
            spend: describeTokenUsage(agent.getTokenUsage()),
            provider: `${agent.providerName} / ${agent.model}`,
          }),
        });
        return;
      }

      // Hito 11: colapsa/despliega el panel de tareas sin tocar la lista. El
      // estado vive en el agente, así que esconderlo no le quita contexto.
      if (cmd === '/todo') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        dispatch({ type: 'TOGGLE_TODO' });
        if (state.todos.length === 0) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'El agente no lleva ninguna lista de tareas ahora mismo.',
          });
        }
        return;
      }

      // Jobs en segundo plano: el listado completo (el panel solo enseña los
      // vivos y los recién terminados) y la cancelación a mano.
      if (cmd === '/jobs' || cmd.startsWith('/jobs ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const manager = agent.jobs;
        if (!manager) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'Los jobs en segundo plano están desactivados (tools.jobs.enabled: false).',
          });
          return;
        }
        const [, sub, arg] = cmd.split(/\s+/);
        if (sub === 'cancel') {
          const job = arg ? manager.get(arg) : undefined;
          if (!job) {
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: arg ? `No hay ningún job #${arg}.` : 'Uso: /jobs cancel <id>',
            });
            return;
          }
          if (job.status !== 'running') {
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: `El job #${job.id} ya había terminado (${job.status}).`,
            });
            return;
          }
          // El aviso de fin lo pinta la suscripción al JobManager.
          void manager.cancel(job.id);
          return;
        }
        if (sub !== undefined) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: 'Uso: /jobs · /jobs cancel <id>' });
          return;
        }
        const all = manager.list();
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text:
            all.length === 0
              ? 'No hay jobs en segundo plano en esta sesión.'
              : [
                  'Jobs en segundo plano',
                  '',
                  ...formatJobRows(all, Date.now(), 48).map((row) => `  ${row}`),
                  '',
                  'Para parar uno: /jobs cancel <id>. Al salir de Stratum los que sigan vivos se cancelan.',
                ].join('\n'),
        });
        return;
      }

      // Hito 13: el usuario mira `git status` constantemente mientras el agente
      // trabaja. El desglose completo va aquí; la barra solo lleva el total.
      // UX-1 — deshacer por turno. Nada se toca hasta confirmar sobre la lista.
      if (cmd === '/undo' || cmd === '/rewind') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        if (state.thinking) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: revertFailureText('turn-in-progress') });
          return;
        }
        const turns = agent.getUndoableTurns();
        if (turns.length === 0) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: revertFailureText('no-turns') });
          return;
        }
        if (cmd === '/rewind') {
          setOverlay({ kind: 'rewind-select', turns });
          return;
        }
        openRevertConfirm(1);
        return;
      }

      if (cmd === '/changes') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        void (async () => {
          const summary = await collectWorkingTreeChanges(process.cwd());
          dispatch({ type: 'CHANGES_UPDATE', summary });
          dispatch({ type: 'SYSTEM_MESSAGE', text: formatChangesReport(summary) });
        })();
        return;
      }

      // Trayectoria de la sesión en el navegador. El visor solo lee la traza
      // que escribe el runtime; el agente no interviene.
      if (cmd === '/auditor' || cmd === '/auditor stop') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        if (!auditor?.enabled) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'La traza de sesión está desactivada (trace.enabled: false en .stratumrc.json).',
          });
          return;
        }
        void (async () => {
          try {
            if (cmd === '/auditor stop') {
              const stopped = await auditor.stop();
              dispatch({
                type: 'SYSTEM_MESSAGE',
                text: stopped ? 'Visor de trayectoria cerrado.' : 'El visor no estaba abierto.',
              });
              return;
            }
            const opened = await auditor.open();
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text:
                `Trayectoria de la sesión: ${opened.url}\n` +
                (opened.browser
                  ? 'Abierta en el navegador; se actualiza sola según avanza la sesión.'
                  : 'No se pudo abrir el navegador: abre esa URL a mano.') +
                '\nSolo es accesible desde este equipo y se cierra al salir (o con /auditor stop).',
            });
          } catch (err) {
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: `No se pudo abrir el visor: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        })();
        return;
      }

      if (cmd === '/btw' || cmd.startsWith('/btw ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const question = cmd.slice('/btw'.length).trim();
        if (!question) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: 'Uso: /btw <pregunta>' });
          return;
        }
        // Tras un traspaso la sesión es del daemon: esta copia ya no es la suya.
        if (ownership && ownership.state !== 'owner') {
          dispatch({ type: 'SYSTEM_MESSAGE', text: TURN_REFUSED_HANDED_OFF });
          return;
        }
        if (sideQuestionRef.current) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'Ya hay una pregunta /btw en curso: espera a su respuesta.',
          });
          return;
        }
        const controller = new AbortController();
        sideQuestionRef.current = controller;
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `↳ /btw ${question}\n  (pensando… no entra en la conversación)`,
        });
        void (async () => {
          let answer = '';
          try {
            for await (const text of agent.askSideQuestion(question, {
              trace: auditor?.scope,
              signal: controller.signal,
            })) {
              answer += text;
            }
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: `↳ /btw ${question}\n\n${answer.trim() || '(sin respuesta)'}`,
            });
          } catch (err) {
            if (!controller.signal.aborted) {
              dispatch({
                type: 'SYSTEM_MESSAGE',
                text: `✗ /btw: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          } finally {
            sideQuestionRef.current = null;
          }
        })();
        return;
      }

      if (cmd === '/verbosity' || cmd.startsWith('/verbosity ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const arg = cmd.slice('/verbosity'.length).trim().toLowerCase();
        if (!arg) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `Detalle actual: ${verbosity}. Opciones: ${VERBOSITY_LEVELS.join(' | ')}.`,
          });
          return;
        }
        const level = VERBOSITY_LEVELS.find((v) => v === arg);
        if (!level) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `Nivel desconocido «${arg}». Opciones: ${VERBOSITY_LEVELS.join(' | ')}.`,
          });
          return;
        }
        setVerbosity(level);
        // Se recuerda para las sesiones siguientes; si no se puede escribir, vale
        // para esta y se dice.
        let saved: string;
        try {
          saved = `Guardado en ${setUserPreference('tui.verbosity', level)}.`;
        } catch (err) {
          saved = `Solo para esta sesión: no se pudo guardar (${err instanceof Error ? err.message : String(err)}).`;
        }
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `Detalle: ${level}. Se aplica a los turnos que se cierren a partir de ahora (los ya impresos se quedan como están). ${saved}`,
        });
        return;
      }

      if (cmd === '/debug') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        dispatch({ type: 'TOGGLE_DEBUG' });
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `Modo debug ${state.debug ? 'desactivado' : 'activado'}: los bloques ⊙ thinking ${state.debug ? 'dejan de mostrarse' : 'se muestran'}.`,
        });
        return;
      }

      if (cmd === '/mcp reload') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        if (!mcpManager || !registry) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: 'No hay MCP servers configurados.' });
          return;
        }
        dispatch({ type: 'SYSTEM_MESSAGE', text: 'Reiniciando los servidores MCP…' });
        void (async () => {
          try {
            // Retira las tools del ciclo anterior (un server que deja de
            // conectar no deja tools apuntando a un cliente muerto), cierra y
            // vuelve a conectar.
            const warnings = await mcpManager.reload(registry);
            const summary = mcpManager.getStatusSummary();
            const warnText = warnings.length
              ? `\n\n${warnings.map((w) => `  ⚠ ${w.message}`).join('\n')}`
              : '';
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: `MCP recargado: ${summary.connected}/${summary.total} servers conectados.${warnText}`,
            });
          } catch (err) {
            dispatch({ type: 'SYSTEM_MESSAGE', text: `Error al recargar MCP: ${String(err)}` });
          }
        })();
        return;
      }

      if (extensions.command(cmd)) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        return;
      }
      if (cmd === '/sessions list') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        try {
          const { sessions, skipped } = sessionStore().scan({ last: 10 });
          const skippedNotice = describeSkippedSessions(skipped);
          if (sessions.length === 0) {
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: ['No hay sesiones guardadas.', skippedNotice].filter(Boolean).join('\n\n'),
            });
            return;
          }
          const lines = sessions.map((s) => {
            const summary = s.summary ? `  ${s.summary}` : '';
            return `  ${s.id}\n    ${new Date(s.updatedAt).toLocaleString()} │ ${s.provider} / ${s.model}${summary}`;
          });
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text:
              `Sesiones guardadas (${sessions.length}):\n\n${lines.join('\n\n')}` +
              (skippedNotice ? `\n\n${skippedNotice}` : ''),
          });
        } catch (err) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: `Error: ${String(err)}` });
        }
        return;
      }

      if (cmd === '/sessions resume' || cmd.startsWith('/sessions resume ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const id = cmd.slice('/sessions resume'.length).trim();
        if (!id) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: 'Uso: /sessions resume <id>' });
          return;
        }
        if (!onResume || switching.current) return;
        switching.current = true;
        setInputHint('Guardando y cambiando de sesión…');
        void onResume(id)
          .then(() => exit())
          .catch((err) => {
            switching.current = false;
            setInputHint(null);
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: 'Error al reanudar: ' + (err instanceof Error ? err.message : String(err)),
            });
          });
        return;
      }

      if (cmd.startsWith('/sessions delete')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const id = cmd.slice('/sessions delete'.length).trim();
        if (!id) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: 'Uso: /sessions delete <id>' });
          return;
        }
        try {
          const removed = deleteSessionWithArtifacts(sessionStore(), id);
          deleteTrace(agent.getConfig(), id);
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `Sesión "${id}" eliminada${describeArtifacts(removed)}.`,
          });
        } catch (err) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: `Error: ${String(err)}` });
        }
        return;
      }

      if (cmd.startsWith('/config get')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const key = cmd.slice('/config get'.length).trim();
        if (!key) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: 'Uso: /config get <clave.dot.path>' });
          return;
        }
        const value = getByDotPath(agent.getConfig() as unknown as Record<string, unknown>, key);
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text:
            value === undefined
              ? `Clave no encontrada: ${key}`
              : `${key} = ${formatConfigValue(value)}`,
        });
        return;
      }

      if (cmd.startsWith('/config set')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const rest = cmd.slice('/config set'.length).trim();
        const sp = rest.indexOf(' ');
        if (sp < 0) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: 'Uso: /config set <clave> <valor>' });
          return;
        }
        const key = rest.slice(0, sp);
        const value = rest.slice(sp + 1).trim();
        try {
          // Misma ruta que `stratum config set`: validación fusionada con la
          // global y escritura atómica.
          const configPath = setConfigValue(key, value);
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `${key} = ${value} guardado en ${configPath}.\nLos cambios de provider/MCP requieren reiniciar o usar /provider, /model o /mcp reload.`,
          });
        } catch (err) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `Error al guardar: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }

      // Inspector de subagentes (Hito 8C, §5.7): abre el desplegable de selección.
      // El caso "sin subagentes" lo resuelve el render del picker (línea dim).
      // ----- Perfiles de agente (Hito 15) -----
      if (cmd === '/agents') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: formatProfilesReport(agent.listProfiles(), agent.invalidProfiles(), {
            activeName: agent.getActiveProfile()?.name,
            warnings: agent.profileWarnings(),
          }),
        });
        return;
      }

      if (cmd === '/agent' || cmd.startsWith('/agent ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const target = cmd.slice('/agent'.length).trim();
        if (!target) {
          const active = agent.getActiveProfile()?.name;
          const rows = agent
            .primaryProfiles()
            .map(
              (p) =>
                `  ${p.name === active ? '◆' : '•'} ${p.name} — ${describeProfile(p).replace(/\\\|/g, '|')}`,
            );
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: [
              `Agente principal: ${active ?? 'por defecto'}`,
              '',
              rows.length > 0
                ? 'Perfiles activables:'
                : 'No hay perfiles activables: declara mode: primary o mode: all en su frontmatter.',
              ...rows,
              '',
              'Uso: /agent <perfil> · /agent off',
            ].join('\n'),
          });
          return;
        }
        // Cambiar el prompt y las tools a mitad de un plan dejaría el checklist
        // aprobado en manos de un agente distinto del que lo propuso.
        if (planModeRef.current !== 'normal') {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'No se puede cambiar de agente principal con un plan en curso.',
          });
          return;
        }
        const applied = agent.setPrimaryProfile(
          target === 'off' || target === 'default' ? null : target,
        );
        if (!applied.ok) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: `No se pudo activar: ${applied.error}` });
          return;
        }
        setActiveAgent(applied.profile?.name ?? null);
        publishSessionChange();
        const head = applied.profile
          ? `Agente principal: ${applied.profile.name}. El historial se conserva; el system prompt y las tools cambian desde el próximo mensaje.`
          : 'De vuelta al agente por defecto.';
        dispatch({ type: 'SYSTEM_MESSAGE', text: [head, ...applied.notes].join('\n') });
        refreshContext();
        return;
      }

      // ----- Hito 17: read-only, perfil de sesión y entornos -----
      if (cmd === '/readonly' || cmd.startsWith('/readonly ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const arg = cmd.slice('/readonly'.length).trim().toLowerCase();
        if (arg && arg !== 'on' && arg !== 'off') {
          dispatch({ type: 'SYSTEM_MESSAGE', text: 'Uso: /readonly [on|off]' });
          return;
        }
        const next = arg === '' ? !agent.isReadOnly() : arg === 'on';
        if (
          !next &&
          (agent.getIncident()?.status === 'open' || agent.getActiveProfile()?.readOnly)
        ) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'El incidente abierto o el perfil activo exige solo lectura. Finaliza la investigación o cambia de perfil antes de desactivarla.',
          });
          return;
        }
        agent.setReadOnly(next);
        refreshSessionBadges();
        publishSessionChange();
        refreshContext();
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: next
            ? 'Modo read-only activado: solo observación. Nada que escriba o cambie estado se ejecuta, ' +
              'y ninguna confirmación lo levanta. /readonly off para salir.'
            : 'Modo read-only desactivado: el agente puede volver a hacer cambios (con las confirmaciones de siempre).',
        });
        return;
      }

      if (cmd === '/profile' || cmd.startsWith('/profile ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const target = cmd.slice('/profile'.length).trim();
        if (!target) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: formatSessionProfileReport(
              agent.getSessionProfile(),
              agent.getSessionProfileRequest(),
              agent.getProfileDetection(),
              listSessionProfiles(agent.getConfig()),
            ),
          });
          return;
        }
        if (planModeRef.current !== 'normal') {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'No se puede cambiar de perfil de sesión con un plan en curso.',
          });
          return;
        }
        const applied = agent.setSessionProfile(target);
        if (!applied.ok) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: `No se pudo cambiar: ${applied.error}` });
          return;
        }
        refreshSessionBadges();
        publishSessionChange();
        refreshContext();
        const why = applied.detection
          ? applied.detection.detected
            ? ` (auto: ${applied.detection.reasons.join(', ')})`
            : ' (auto: sin infraestructura a la vista)'
          : '';
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `Perfil de sesión: ${applied.profile.name}${why}. Las tools y el system prompt cambian desde el próximo mensaje.`,
        });
        return;
      }

      if (cmd === '/env') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const context = agent.getActiveContext();
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: formatEnvironmentsReport(listEnvironments(agent.getConfig()), context),
        });
        return;
      }

      // `/subagents` elige de una lista; `/subagents <nombre|n>` abre directamente
      // su ventana (`explorer`, `explorer#2` o `2`; con el nombre solo, el último).
      if (cmd === '/subagents' || cmd.startsWith('/subagents ')) {
        const query = cmd.slice('/subagents'.length).trim();
        if (!query) {
          dispatch({ type: 'OPEN_SUBAGENT_PICKER' });
          return;
        }
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const found = findSubagent([...state.subagentTranscripts.values()], query);
        if (found) openSubagentView(found.id);
        else
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `No hay ningún subagente «${query}» en esta sesión. /subagents los lista.`,
          });
        return;
      }

      if (cmd === '/memory show') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        import('../../memory/show.js')
          .then(({ renderMemoryShow }) => {
            const config = agent.getConfig();
            dispatch({ type: 'SYSTEM_MESSAGE', text: renderMemoryShow(config, process.cwd()) });
          })
          .catch((err: unknown) => {
            dispatch({ type: 'SYSTEM_MESSAGE', text: `Error al cargar memoria: ${String(err)}` });
          });
        return;
      }

      if (cmd === '/memory list') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        import('../../memory/decision-memory.js')
          .then(({ getDecisionMemory }) => {
            const decisions = getDecisionMemory(agent.getConfig()).list();
            if (decisions.length === 0) {
              dispatch({ type: 'SYSTEM_MESSAGE', text: 'No hay decisiones almacenadas.' });
              return;
            }
            const lines = [...decisions]
              .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
              .map(
                (d) =>
                  `  ${d.id}  [${d.type}/${d.importance}]  ${d.timestamp.slice(0, 10)}\n    ${d.title}`,
              );
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: `Decisiones almacenadas (${decisions.length}):\n\n${lines.join('\n')}`,
            });
          })
          .catch((err: unknown) => {
            dispatch({ type: 'SYSTEM_MESSAGE', text: `Error al listar memoria: ${String(err)}` });
          });
        return;
      }

      if (cmd === '/memory search' || cmd.startsWith('/memory search ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const query = cmd.slice('/memory search'.length).trim();
        if (!query) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: 'Uso: /memory search <consulta>' });
          return;
        }
        import('../../memory/decision-memory.js')
          .then(async ({ getDecisionMemory }) => {
            const results = await getDecisionMemory(agent.getConfig()).search(query);
            if (results.length === 0) {
              dispatch({ type: 'SYSTEM_MESSAGE', text: 'Sin resultados relevantes.' });
              return;
            }
            const lines = results.map(
              (r) =>
                `  ${r.record.id}  [${r.record.type}/${r.record.importance}]  score ${r.score.toFixed(2)}\n    ${r.record.title}`,
            );
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: `Decisiones relevantes para "${query}":\n\n${lines.join('\n')}`,
            });
          })
          .catch((err: unknown) => {
            dispatch({ type: 'SYSTEM_MESSAGE', text: `Error en la búsqueda: ${String(err)}` });
          });
        return;
      }

      if (cmd === '/memory forget' || cmd.startsWith('/memory forget ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const id = cmd.slice('/memory forget'.length).trim();
        if (!id) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: 'Uso: /memory forget <id>' });
          return;
        }
        import('../../memory/decision-memory.js')
          .then(async ({ getDecisionMemory }) => {
            const removed = await getDecisionMemory(agent.getConfig()).remove(id);
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: removed ? `Decisión ${id} eliminada.` : `No se encontró la decisión ${id}.`,
            });
          })
          .catch((err: unknown) => {
            dispatch({ type: 'SYSTEM_MESSAGE', text: `Error al eliminar: ${String(err)}` });
          });
        return;
      }

      if ((cmd === '/init' || cmd.startsWith('/init ')) && agent.isReadOnly()) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: '/init escribe STRATUM.md y la sesión es read-only. Sal con /readonly off.',
        });
        return;
      }

      if (cmd === '/init' || cmd.startsWith('/init ')) {
        // /init escribe STRATUM.md: con un perfil que no permite write_file,
        // el agente se quedaría explorando sin poder entregar nada.
        const activeProfile = agent.getActiveProfile();
        if (activeProfile?.allowedTools && !activeProfile.allowedTools.includes('write_file')) {
          dispatch({ type: 'INPUT_CHANGE', value: '' });
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `/init necesita write_file y el perfil activo '${activeProfile.name}' no la permite. Usa /agent off antes.`,
          });
          return;
        }
        const focus = cmd.startsWith('/init ') ? cmd.slice('/init '.length).trim() : undefined;
        runInit(focus);
        return;
      }

      if (cmd === '/diagnose' || cmd.startsWith('/diagnose ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const symptom = cmd.slice('/diagnose'.length).trim();
        if (!symptom || planModeRef.current !== 'normal') {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'Usa /diagnose <síntoma y destino> fuera de un plan en curso.',
          });
          return;
        }
        if (!agent.offeredToolNames().includes('diagnosis')) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'El perfil activo no permite diagnosis. Usa /profile infra y comprueba los permisos de /agent.',
          });
          return;
        }
        void send(symptom, {
          displayText: cmd,
          runOptions: { diagnose: symptom, readOnly: true },
        }).finally(refreshSessionBadges);
        return;
      }

      if (cmd === '/plan' || cmd.startsWith('/plan ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const task = cmd.slice('/plan'.length).trim();
        if (!task) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'Uso: /plan <tarea> — planifica (read-only), pide aprobación y ejecuta.',
          });
          return;
        }
        runPlan(task);
        return;
      }

      if (cmd === '/reasoning' || cmd.startsWith('/reasoning ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        setOverlay({
          kind: 'reasoning',
          argument: cmd.slice('/reasoning'.length).trim().toLowerCase(),
        });
        return;
      }
      if (cmd === '/model') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        openModelSelector();
        return;
      }

      if (cmd === '/provider' || cmd.startsWith('/provider ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const target = cmd.slice('/provider'.length).trim();
        const names = agent.providerNames;

        // `/provider remove <alias>`: lo quita de .stratumrc.json (con su modelo
        // y sus ajustes por modelo) y de esta sesión.
        const removal = target.match(/^(?:remove|rm)\s+(\S+)$/);
        if (removal) {
          const alias = removal[1]!;
          if (alias === agent.providerName) {
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: `"${alias}" es el provider activo: cambia antes a otro con /provider <alias>.`,
            });
            return;
          }
          try {
            const results = removeProviderEverywhere(alias);
            if (names.includes(alias)) agent.forgetProvider(alias);
            const files = results.map((r) => r.configPath).join(', ');
            const promoted = results.find((r) => r.newDefault)?.newDefault;
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text:
                `Provider "${alias}" eliminado de ${files} (copia en .bak).` +
                (promoted ? ` Era el provider por defecto: ahora lo es "${promoted}".` : ''),
            });
          } catch (err) {
            dispatch({
              type: 'SYSTEM_MESSAGE',
              text: `No se pudo eliminar "${alias}": ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          return;
        }
        if (!target) {
          // Sin argumento: listar los providers configurados y el activo.
          const lines = names.map((n) =>
            n === agent.providerName ? `  ▶ ${n} (activo)` : `    ${n}`,
          );
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text:
              `Providers configurados:\n\n${lines.join('\n')}\n\n` +
              `Uso: /provider <alias> para cambiar en esta sesión · ` +
              `/provider remove <alias> para eliminarlo de la config.`,
          });
          return;
        }
        if (target === agent.providerName) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: `"${target}" ya es el provider activo.` });
          return;
        }
        if (!names.includes(target)) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `Provider "${target}" no existe. Disponibles: ${names.join(', ')}`,
          });
          return;
        }
        try {
          agent.switchProvider(target);
          refreshProviderHealth();
          publishSessionChange();
          if (!agent.model) {
            promptForModel();
            return;
          }
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `Provider activo: ${target} (modelo ${agent.model}, solo esta sesión; no se ha modificado .stratumrc.json).`,
          });
        } catch (err) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: `Error al cambiar de provider: ${String(err)}`,
          });
        }
        return;
      }

      if (cmd === '/config_provider') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        openProviderEditor();
        return;
      }

      if (cmd.startsWith('/plugins ')) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const match = /^\/plugins\s+(enable|disable)\s+([a-z0-9-]+)$/.exec(cmd);
        if (!match) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'Usa /plugins enable <id> o /plugins disable <id>.',
          });
          return;
        }
        try {
          const id = match[2]!;
          const enabled = match[1] === 'enable';
          agent.setPluginEnabled(id, enabled);
          refreshPlugins();
          refreshContext();
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: 'Plugin ' + id + (enabled ? ' activado' : ' desactivado') + ' en esta sesión.',
          });
        } catch (error) {
          dispatch({
            type: 'SYSTEM_MESSAGE',
            text: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }

      if (cmd === '/plugins') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: formatPluginsReport(plugins?.report() ?? PluginHost.empty().report()),
        });
        return;
      }

      if (cmd === '/tools') {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        try {
          const tools = registry?.list() ?? [];
          const builtins = tools
            .map((tool) => tool.name)
            .filter((name) => !name.startsWith('mcp__') && !name.startsWith('plugin__'));
          const lines: string[] = ['Tools disponibles:\n'];

          lines.push('  Integradas:');
          for (const t of builtins) lines.push(`    • ${t}`);
          const pluginTools = tools.filter((t) => t.name.startsWith('plugin__'));
          if (pluginTools.length)
            lines.push('\n  Plugins:', ...pluginTools.map((t) => '    • ' + t.name));

          if (mcpManager) {
            const clients = mcpManager.getClients();
            if (clients.length > 0) {
              lines.push('\n  MCP:');
              for (const client of clients) {
                const icon = client.status === 'connected' ? '●' : '○';
                lines.push(`    ${icon} ${client.name} [${client.status}]`);
                const registered = mcpManager.registeredNames(client);
                for (const t of client.tools) {
                  // El nombre registrado lleva hash si el original no era
                  // válido o pasaba de 64 caracteres; se enseña cuando difiere.
                  const name = mcpToolName(client.name, t.name);
                  const note = !registered.has(name)
                    ? '  (omitida: nombre en uso)'
                    : name !== `mcp__${client.name}__${t.name}`
                      ? `  → ${name}`
                      : '';
                  lines.push(`        • ${client.name}/${t.name}${note}`);
                }
              }
            }
          }

          dispatch({ type: 'SYSTEM_MESSAGE', text: lines.join('\n') });
        } catch (err) {
          dispatch({ type: 'SYSTEM_MESSAGE', text: `Error: ${String(err)}` });
        }
        return;
      }

      // Aquí ya no queda ningún comando por casar: un `/algo` que llega hasta
      // este punto no existe, y no se envía al modelo como si fuese un mensaje.
      const unknown = slashCommandName(cmd);
      if (unknown && plugins && plugins.commands().some((c) => c.name === unknown)) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        const controller = new AbortController();
        pendingCommand.current = controller;
        setInputHint(unknown + ' · Ctrl+C cancela');
        void plugins
          .runCommand(
            unknown,
            cmd.slice(unknown.length).trim(),
            controller.signal,
            extensions.display,
          )
          .then((result) => {
            if (controller.signal.aborted || !result) return;
            if ('text' in result) dispatch({ type: 'SYSTEM_MESSAGE', text: result.text });
            else if (result.prompt.trim() && (!ownership || ownership.state === 'owner')) {
              void send(withFileReferences(result.prompt), { displayText: result.prompt });
            }
          })
          .catch(() => dispatch({ type: 'SYSTEM_MESSAGE', text: 'Falló el comando ' + unknown }))
          .finally(() => {
            pendingCommand.current = null;
            setInputHint(null);
          });
        return;
      }
      if (unknown) {
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        dispatch({
          type: 'SYSTEM_MESSAGE',
          text: `✗ Comando desconocido: ${unknown}. Escribe /help para ver los disponibles.`,
        });
        return;
      }

      void send(withFileReferences(cmd), { displayText: cmd });
    },
    [
      send,
      exit,
      runInit,
      runPlan,
      agent,
      openModelSelector,
      openProviderEditor,
      refreshProviderHealth,
      mcpManager,
      registry,
      refreshContext,
      refreshSessionBadges,
      publishSessionChange,
      sessionStore,
      state.debug,
      state.subagentTranscripts,
      openSubagentView,
      verbosity,
      openRevertConfirm,
      ownership,
      remote,
      plugins,
      extensions,
      commands,
      onTheme,
      themeName,
      onResume,
    ],
  );

  // Ctrl+L necesita alcanzar `executeCommand` desde el useInput, que se declara antes.
  executeCommandRef.current = executeCommand;

  /**
   * Turno nuevo con los chips adjuntos. Si la sesión ya no es de este proceso
   * o la carga falla, no sale nada y los chips y el texto se quedan.
   */
  const sendWithImages = useCallback(
    (text: string): boolean => {
      if (ownership && ownership.state !== 'owner') {
        setInputHint(TURN_REFUSED_HANDED_OFF);
        return false;
      }
      const loaded = loadChipImages(imagePathsRef.current, process.cwd());
      if (!loaded.ok) {
        setInputHint(loaded.message);
        return false;
      }
      setImagePaths([]);
      void send(withFileReferences(text), {
        displayText: messageWithImagesLabel(text, loaded.images.length),
        runOptions: { images: loaded.images },
      });
      return true;
    },
    [ownership, send, setImagePaths],
  );
  sendWithImagesRef.current = sendWithImages;

  // Mensaje que llegó cuando el turno ya no aceptaba steering: sale como turno
  // nuevo en cuanto el anterior termina.
  useEffect(() => {
    if (state.thinking) return;
    // Los avisos del input eran del turno que acaba de terminar.
    setInputHint(null);
    if (deferredSendRef.current === null) return;
    const text = deferredSendRef.current;
    deferredSendRef.current = null;
    if (state.fatalError) return;
    if (imagePathsRef.current.length > 0 && !/^[/@]/.test(text)) sendWithImagesRef.current?.(text);
    else executeCommandRef.current?.(text);
  }, [state.thinking, state.fatalError]);

  // Ventana de un subagente en la pantalla alternativa: ocupa la pantalla entera
  // y al cerrarla vuelve la conversación con su historial. Por el `write` de
  // Ink, que vacía su región viva antes y repinta el fotograma después.
  const inSubagentView = state.focusState === 'subagent-view';
  useLayoutEffect(() => {
    if (!altScreen) return;
    if (inSubagentView) altScreen.enter(writeAboveInk);
    else altScreen.leave(writeAboveInk);
  }, [altScreen, inSubagentView, writeAboveInk]);
  // El historial (`<Static>`) se congela mientras la ventana está abierta: lo
  // que se cierre entretanto se imprime al volver, en la pantalla normal, y no
  // en la alternativa, donde se perdería.
  const shownHistoryRef = useRef(state.completedItems);
  if (!inSubagentView) shownHistoryRef.current = state.completedItems;

  // Un turno largo que acaba avisa al terminal (campana / notificación): quien
  // se fue a otra ventana se entera sin mirar. Solo al pasar de trabajando a
  // en reposo, y una vez por turno.
  const wasThinkingRef = useRef(false);
  useEffect(() => {
    const was = wasThinkingRef.current;
    wasThinkingRef.current = state.thinking;
    if (!was || state.thinking) return;
    const last = state.completedItems.at(-1);
    const outcome = last?.kind === 'agent' ? last.outcome : undefined;
    if (outcome && shouldNotifyTurnEnd(outcome) && process.stdout.isTTY) {
      process.stdout.write(turnEndNotification(outcome));
    }
  }, [state.thinking, state.completedItems]);

  // Panel de arranque MCP (§14): solo con `mcp.startup: 'eager'`. Los timeouts
  // se leen de la config para poder distinguir un timeout de un fallo de arranque.
  const [mcpStartup] = useState(() => {
    if (!mcpEager || !mcpManager) return undefined;
    const timeouts: Record<string, number> = {};
    for (const s of agent.getConfig().mcp.servers) timeouts[s.name] = s.startupTimeout;
    return { manager: mcpManager, timeouts };
  });

  const handleSend = useCallback(
    (text: string) => {
      // Un mensaje puede ser solo imágenes: texto vacío y al menos un chip.
      if (!text.trim() && imagePathsRef.current.length === 0) return;

      if (pendingCommand.current || switching.current) return;
      const cmd = text.trim();
      const profileMention =
        cmd.startsWith('@') &&
        agent.listProfiles().some((p) => cmd.split(/\s/, 1)[0] === '@' + p.name);
      if (state.phase === 'banner') dispatch({ type: 'ENTER_CONVERSATION' });

      // El input entero es la ruta de una imagen (no llegó como pegado en
      // bloque): se adjunta, no se envía como texto.
      const asImage = cmd ? imagePathFromInput(cmd, { cwd: process.cwd() }) : null;
      if (asImage) {
        if (addImageFile(asImage)) {
          dispatch({ type: 'INPUT_CHANGE', value: '' });
          setInputResetKey((k) => k + 1);
        }
        return;
      }

      // Historial de inputs (§10): se registra todo lo enviado, comandos incluidos.
      if (cmd) historyRef.current = pushHistory(historyRef.current, cmd);
      setHistoryIndex(null);
      draftRef.current = '';

      // Con el agente trabajando, un mensaje es steering: no cancela nada, se
      // encola y el loop lo incorpora en su siguiente punto seguro. Ctrl+C
      // sigue siendo la única forma de cancelar.
      if (state.thinking) {
        if (cmd.startsWith('/') || profileMention) {
          // Los comandos de consulta sí se ejecutan; el resto espera al final
          // del turno. Enter resuelve la selección de la paleta como en reposo.
          const sel = paletteItems[effPaletteIndex];
          if (sel && !sel.file && sel.name !== cmd) {
            if (sel.hasArgs) completePaletteSelection(sel.name, true);
            else executeCommand(sel.name);
            return;
          }
          if (isBusyCommand(cmd)) {
            setInputHint(null);
            executeCommand(cmd);
            return;
          }
          setInputHint(
            'No disponible mientras el agente trabaja (Ctrl+C cancela). Escribe / para ver lo que sí.',
          );
          return;
        }
        setInputHint(null);
        const queued = steerWithImages(
          agent,
          withFileReferences(cmd),
          imagePathsRef.current,
          process.cwd(),
        );
        if (queued.status === 'load-failed') {
          // Ni el texto ni los chips se tocan: se arregla o se quita la imagen.
          setInputHint(queued.message);
          return;
        }
        if (queued.status === 'accepted') {
          setImagePaths([]);
          return; // la suscripción a la inbox lo pinta
        }
        if (queued.status === 'too-large') {
          // Ni se recorta ni se envía por su cuenta: lo escrito se queda en el
          // input para acortarlo o enviarlo entero cuando acabe el turno.
          setInputHint(
            `Demasiado largo para enviarlo ahora (${queued.chars.toLocaleString('es-ES')} caracteres, límite ` +
              `${queued.limit.toLocaleString('es-ES')}): no se ha enviado. ` +
              'Acórtalo o envíalo cuando el agente termine.',
          );
          return;
        }
        // El turno ya no incorpora mensajes (está cerrando, o no es un turno del
        // agente): no se pierde, se envía como mensaje normal en cuanto acabe.
        // Los chips se quedan y salen con él.
        deferredSendRef.current = cmd;
        dispatch({ type: 'INPUT_CHANGE', value: '' });
        setInputHint('El agente está terminando: tu mensaje saldrá como un turno nuevo.');
        return;
      }
      setInputHint(null);

      // Sin modelo elegido (se canceló el selector) no se puede hablar con el
      // provider: se vuelve a pedir, conservando lo escrito.
      if (!agent.model && (!cmd.startsWith('/') || /^\/(init|plan|compact)(\s|$)/.test(cmd))) {
        promptForModel();
        return;
      }

      // Con imágenes adjuntas, un mensaje normal sale con ellas.
      if (imagePathsRef.current.length > 0 && !cmd.startsWith('/') && !profileMention) {
        sendWithImagesRef.current?.(cmd);
        return;
      }

      // Enter con la paleta abierta: ejecutar (o completar) el comando seleccionado
      if (paletteItems.length > 0 && !paletteItems[effPaletteIndex]?.file) {
        const sel = paletteItems[effPaletteIndex];
        if (sel && sel.name !== cmd) {
          if (sel.hasArgs) {
            completePaletteSelection(sel.name, true);
            return;
          }
          executeCommand(sel.name);
          return;
        }
      }

      executeCommand(cmd);
    },
    [
      state.phase,
      state.thinking,
      state.focusState,
      paletteItems,
      effPaletteIndex,
      completePaletteSelection,
      executeCommand,
      agent,
      promptForModel,
      addImageFile,
      setImagePaths,
    ],
  );

  if (state.phase === 'banner') {
    return (
      <Box>
        <Banner
          version={version}
          onSend={handleSend}
          logoPreRendered={logoPreRendered}
          mcpStartup={mcpStartup}
          profiles={profileRows}
          commands={commands}
          info={{
            provider: agent.providerName,
            model: agent.model,
            cwd: process.cwd(),
            recent: recentSessions,
          }}
        />
      </Box>
    );
  }

  // ----- Ventana de un subagente, solo lectura (Hito 8C, §5.7) -----
  // Ocupa la pantalla (alternativa) en lugar de la conversación, pero dentro de
  // `<ConversationView>`: el `<Static>` del historial no se desmonta, que al
  // volver a montarse reimprimiría todo. Esc/q y ←/→ en useInput.
  let subagentViewNode: React.ReactNode = null;
  if (inSubagentView) {
    const transcript = state.viewingSubagentId
      ? state.subagentTranscripts.get(state.viewingSubagentId)
      : undefined;
    subagentViewNode = transcript ? (
      <SubagentView
        transcript={transcript}
        position={{
          index: [...state.subagentTranscripts.keys()].indexOf(transcript.id),
          total: state.subagentTranscripts.size,
        }}
        expandedBlockIds={state.expandedBlockIds}
      />
    ) : (
      <Box paddingX={1}>
        <Text color={theme.textMuted}>Subagente no encontrado · esc para volver</Text>
      </Box>
    );
  }

  const activeBlocks = getActiveBlocks(state);
  const focusedBlockId =
    state.focusState === 'block-focus' ? (activeBlocks[state.focusedBlockIndex]?.id ?? null) : null;

  // ----- Overlays de sesión (Hito 3.5) -----
  let overlayNode: React.ReactNode = null;
  if (overlay?.kind === 'reasoning') {
    overlayNode = (
      <ReasoningPicker
        agent={agent}
        argument={overlay.argument}
        onClose={(text) => {
          setOverlay(null);
          if (text) dispatch({ type: 'SYSTEM_MESSAGE', text });
        }}
      />
    );
  } else if (overlay?.kind === 'model-loading') {
    overlayNode = (
      <Box borderStyle="single" borderColor={theme.borderSubtle} paddingX={1}>
        <Text color={theme.textMuted}>◌ Obteniendo modelos del provider activo…</Text>
      </Box>
    );
  } else if (overlay?.kind === 'rewind-select') {
    const now = Date.now();
    overlayNode = (
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor={theme.borderAccent}
        paddingX={1}
      >
        <Text color={theme.accent} bold>
          ↶ Volver atrás
          <Text color={theme.textMuted} bold={false}>
            {'  ·  '}se deshace el turno elegido y todos los posteriores
          </Text>
        </Text>
        <Text> </Text>
        <SelectList
          items={overlay.turns.map((t, i) => ({
            label: describeUndoableTurn(t, now),
            value: i + 1,
            hint: fileHint(t),
          }))}
          onSelect={(item) => openRevertConfirm(item.value)}
          onCancel={() => setOverlay(null)}
        />
      </Box>
    );
  } else if (overlay?.kind === 'revert-confirm') {
    const { count, plan } = overlay;
    overlayNode = (
      <RevertConfirm
        plan={plan}
        scopeNote={REVERT_SCOPE_NOTE}
        onConfirm={(force) => confirmRevert(count, force)}
        onCancel={() => setOverlay(null)}
      />
    );
  } else if (overlay?.kind === 'model-select') {
    const current = agent.model;
    overlayNode = (
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor={theme.borderAccent}
        paddingX={1}
      >
        <Text color={theme.accent} bold>
          Modelo
          <Text color={theme.textMuted} bold={false}>
            {'  ·  '}
            {agent.providerName} · {agent.model ? 'solo esta sesión' : 'modelo por defecto'}
          </Text>
        </Text>
        <Text> </Text>
        <SelectList
          items={[
            ...overlay.models.map((m) => ({
              label: m,
              value: m,
              hint: modelHint(
                overlay.infos?.find((i) => i.id === m),
                m === current,
              ),
            })),
            { label: '✎ Escribir modelo manualmente…', value: '\u0000manual' },
          ]}
          initialIndex={Math.max(overlay.models.indexOf(current), 0)}
          onSelect={(item) => {
            if (item.value === '\u0000manual') {
              setModelManualValue(current);
              setOverlay({ kind: 'model-manual' });
              return;
            }
            applyModel(item.value);
          }}
          onCancel={() => setOverlay(null)}
        />
        <Text color={theme.textDisabled}> Esc para cancelar</Text>
      </Box>
    );
  } else if (overlay?.kind === 'model-manual') {
    overlayNode = (
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor={theme.borderAccent}
        paddingX={1}
      >
        <Text color={theme.accent} bold>
          Modelo (manual)
          <Text color={theme.textMuted} bold={false}>
            {'  ·  '}
            {agent.providerName} · {agent.model ? 'solo esta sesión' : 'modelo por defecto'}
          </Text>
        </Text>
        {overlay.note && <Text color={theme.warning}> ⚠ {overlay.note}</Text>}
        <Box>
          <Text color={theme.accent}>❯ </Text>
          <TextInput
            value={modelManualValue}
            onChange={setModelManualValue}
            onSubmit={(v) => applyModel(v)}
            placeholder="nombre exacto del modelo"
            showCursor
          />
        </Box>
        <Text color={theme.textDisabled}> Enter para aplicar · Esc para cancelar</Text>
      </Box>
    );
  } else if (overlay?.kind === 'wizard') {
    overlayNode = (
      <ProviderWizard
        mode="edit"
        existingNames={[]}
        initial={overlay.initial}
        onComplete={handleWizardComplete}
        onCancel={() => setOverlay(null)}
      />
    );
  }

  // ----- Desplegable de selección de subagente (Hito 8C, §5.7) -----
  if (state.subagentPicker) {
    const list = [...state.subagentTranscripts.values()].reverse(); // más reciente primero
    const icon = (s: SubagentTranscript['status']): string =>
      s === 'completed'
        ? '✓'
        : s === 'failed'
          ? '✗'
          : s === 'running'
            ? '⊳'
            : s === 'budget_exceeded'
              ? '⏱'
              : s === 'cancelled'
                ? '⊘'
                : s === 'interrupted'
                  ? '⚠'
                  : '⋯';
    overlayNode = (
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor={theme.borderAccent}
        paddingX={1}
      >
        <Text color={theme.accent} bold>
          Subagentes de la sesión
        </Text>
        <Text> </Text>
        {list.length === 0 ? (
          <>
            <Text color={theme.textDisabled} dimColor>
              — ningún subagente en esta sesión —
            </Text>
            <Text color={theme.textDisabled}> Esc para cerrar</Text>
          </>
        ) : (
          <>
            <SelectList
              items={list.map((t) => ({
                label: `${icon(t.status)} ⊳ ${t.profile}#${t.n}`,
                value: t.id,
                hint:
                  `${t.status}` +
                  (t.iterations !== undefined ? ` · ${t.iterations} it` : '') +
                  (t.durationMs !== undefined ? ` · ${(t.durationMs / 1000).toFixed(1)}s` : ''),
              }))}
              onSelect={(item) => openSubagentView(item.value)}
              onCancel={() => dispatch({ type: 'CLOSE_SUBAGENT_PICKER' })}
            />
            <Text color={theme.textDisabled}> ↑↓ seleccionar · Enter abrir · Esc cerrar</Text>
          </>
        )}
      </Box>
    );
  }

  const paletteNode =
    paletteItems.length > 0 ? (
      <CommandPalette items={paletteItems} selectedIndex={effPaletteIndex} />
    ) : null;

  return (
    <Box flexDirection="column" width="100%">
      <ConversationView
        completedItems={shownHistoryRef.current}
        subagentView={subagentViewNode}
        currentItem={state.currentItem}
        inputValue={state.inputValue}
        onInputChange={handleInputChange}
        onInputSubmit={handleSend}
        thinking={state.thinking}
        providerName={agent.providerName}
        model={agent.model}
        reasoningEffort={
          agent.reasoningOverride ??
          agent.getActiveProviderConfig().models?.[agent.model]?.reasoningEffort
        }
        contextUsed={state.contextUsed}
        contextMax={state.contextMax}
        contextEstimated={state.contextEstimated}
        focusedBlockId={focusedBlockId}
        expandedBlockIds={state.expandedBlockIds}
        fatalError={state.fatalError}
        debug={state.debug}
        pendingConfirm={state.pendingConfirm}
        onConfirmApprove={() => resolveConfirm('approve')}
        onConfirmDeny={() => resolveConfirm('deny')}
        onConfirmAllowAll={() => resolveConfirm('allow-all')}
        palette={paletteNode}
        contextPanel={
          liveContext ? (
            <LiveContext
              agent={agent}
              used={state.contextUsed}
              max={state.contextMax}
              estimated={state.contextEstimated}
            />
          ) : null
        }
        overlay={extensions.overlay ?? overlayNode}
        panels={extensions.panels}
        compactPanels={extensions.compact}
        mcpStatus={mcpStatus}
        providerStatus={providerStatus}
        changes={formatCompact(state.changes)}
        tokens={state.tokens}
        activeAgent={activeAgent}
        readOnly={sessionBadges.readOnly}
        sessionProfile={sessionBadges.profile}
        environment={sessionBadges.environment}
        workload={sessionBadges.workload}
        todos={state.todos}
        todoCollapsed={state.todoCollapsed}
        todoStale={state.todoStale}
        jobs={jobs}
        jobsNow={jobsNow}
        planMode={state.planMode}
        plan={state.plan}
        pendingApproval={state.pendingApproval}
        onPlanApprove={resolvePlanApprove}
        onPlanReject={resolvePlanReject}
        pendingQuestions={state.pendingQuestions}
        onQuestionsSubmit={(answers) => resolveQuestions(answers)}
        onQuestionsCancel={() => resolveQuestions(null)}
        pendingSteering={pendingSteering}
        inputHint={inputHint}
        imageChips={imagePaths.length > 0 ? formatImageChips(imagePaths.length) : null}
        inputResetKey={inputResetKey}
        escArmed={escArmed}
        canBackground={() => (agent.jobs?.foregroundCount ?? 0) > 0}
        verbosity={verbosity}
        telemetry={<TelemetryPills live={state.liveUsage} session={state.sessionUsage} />}
      />
    </Box>
  );
}

/**
 * Pastillas del pie del prompt (UX-3): actividad un tono más clara que el uso,
 * porque es lo que cambia mientras se mira. Sin datos no pinta nada.
 */
function TelemetryPills({
  live,
  session,
}: {
  live: UsageView | null;
  session: (UsageView & { turns: number }) | null;
}) {
  const { activity, usage } = liveTelemetry(live, session);
  if (!activity && !usage) return null;
  return (
    <Text wrap="truncate-start">
      {activity && <Text color={theme.textFaint}>{activity}</Text>}
      {activity && usage && <Text color={theme.textDisabled}>{'   '}</Text>}
      {usage && <Text color={theme.textDisabled}>{usage}</Text>}
    </Text>
  );
}

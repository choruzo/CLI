import type { StratumConfig } from '../config/schema.js';
import type { ToolRegistry } from './registry.js';
import { readFileTool } from './fs/read.js';
import { writeFileTool } from './fs/write.js';
import { editFileTool } from './fs/edit.js';
import { globTool } from './fs/glob.js';
import { listDirectoryTool } from './fs/list.js';
import { grepTool } from './fs/grep.js';
import { createExecTool } from './exec/exec.js';
import { createJobTools } from './jobs.js';
import { webSearchTool } from './web/search.js';
import { webFetchTool } from './web/fetch.js';
import { storeDecisionTool } from './memory/store-decision.js';
import { recallDecisionsTool } from './memory/recall-decisions.js';
import { correctMemoryTool, retireMemoryTool } from './memory/revise-memory.js';
import { readSkillTool } from './skills/read-skill.js';
import { presentPlanTool } from './plan/present-plan.js';
import { updatePlanTool } from './plan/update-plan.js';
import { delegateTaskTool } from './agent/delegate.js';
import { questionTool } from './question.js';
import { todoTool } from './todo.js';
import { registerSshTools } from './ssh/index.js';
import { registerTddTools } from './tdd.js';
import { registerBrowserTools } from './browser/register.js';
import { logQueryTool } from './infra/logs.js';
import { sysInspectTool } from './infra/system.js';
import { serviceStatusTool } from './infra/service.js';
import { netProbeTool } from './infra/network.js';
import { diagnosisTool } from './infra/diagnosis.js';
import { containerInspectTool, kubeInspectTool } from './infra/workloads.js';
import { detectInfrastructure } from '../agent/session-profile.js';

export function registerBuiltinTools(registry: ToolRegistry, config: StratumConfig): void {
  registry.register(readFileTool);
  registry.register(writeFileTool);
  registry.register(editFileTool);
  registry.register(globTool);
  registry.register(listDirectoryTool);
  registry.register(grepTool);
  // Hito 16 — ejecución unificada: `local` siempre, `ssh:<alias>` si hay inventario.
  // La descripción se genera con los targets de esta config.
  registry.register(createExecTool(config));
  // Jobs en segundo plano: inspección de lo que `exec` lanza con `background: true`.
  if (config.tools.jobs.enabled) {
    for (const tool of createJobTools(config)) registry.register(tool);
  }
  registry.register(webSearchTool);
  registry.register(webFetchTool);
  registry.register(storeDecisionTool);
  registry.register(recallDecisionsTool);
  registry.register(correctMemoryTool);
  registry.register(retireMemoryTool);
  // Skills: el cuerpo de una skill del registro de la sesión, por su nombre.
  if (config.skills.enabled) registry.register(readSkillTool);
  // Hito 2.5 (F7) — tanda única de preguntas: control, interceptada por el loop.
  registry.register(questionTool);
  // Hito 11 — lista de tareas del turno: control, interceptada por el loop.
  registry.register(todoTool);
  // Hito 7 — Plan & Execute: tools de control interceptadas por el ReactLoop.
  registry.register(presentPlanTool);
  registry.register(updatePlanTool);
  // Hito 8 — Multi-agente: tool de control de delegación interceptada por el loop.
  registry.register(delegateTaskTool);
  // Hito 9 — SSH nativo: solo si hay inventario configurado (§12.14).
  registerSshTools(registry, config);
  // Hito 13 — evidencia TDD: solo si hay `tools.testCommand` configurado.
  registerTddTools(registry, config);
  // Navegador del agente: solo con un Edge/Chrome/Chromium instalado.
  registerBrowserTools(registry, config);
  // El perfil se puede cambiar en caliente. La visibilidad la decide §12.18.
  for (const tool of [
    sysInspectTool,
    serviceStatusTool,
    logQueryTool,
    netProbeTool,
    containerInspectTool,
    kubeInspectTool,
  ])
    registry.register(tool);
  if (detectInfrastructure(config).detected || ['infra', 'full'].includes(config.session.profile)) {
    registry.register(diagnosisTool);
  }
}

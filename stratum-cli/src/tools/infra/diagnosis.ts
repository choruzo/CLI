import { z } from 'zod';
import type { ToolDefinition } from '../../agent/types.js';
import { DIAGNOSIS_TOOL, OBSERVATION_TOOLS } from './names.js';

export const EVIDENCE_TOOLS = [
  ...OBSERVATION_TOOLS,
  'exec',
  'read_file',
  'grep',
  'glob',
  'list_directory',
] as const;

export const optionId = z.string().regex(/^M[1-4]$/);
export const decisionSchema = z
  .object({
    id: z.union([optionId, z.literal('none')]),
    reason: z.string().trim().min(1).max(320),
  })
  .strict();

export const diagnosisSchema = z
  .object({
    action: z.enum([
      'symptom',
      'hypothesis',
      'observe',
      'confirm',
      'refute',
      'defer',
      'remediation',
      'close',
      'inconclusive',
      'status',
      'history',
      'review',
      'assess',
    ]),
    text: z
      .string()
      .trim()
      .min(1)
      .max(700)
      .optional()
      .describe(
        'Required except for status/history/review or assessing an existing H. Symptom, hypothesis, interpretation, verdict reason, proposal or conclusion.',
      ),
    check: z
      .enum(EVIDENCE_TOOLS)
      .optional()
      .describe(
        'Required for a new hypothesis or a new assess. Choose the actual reader. CPU, memory, disk, inodes and GPU use sys_inspect.',
      ),
    hypothesis: z
      .string()
      .regex(/^H[1-9]\d*$/)
      .optional()
      .describe(
        'Omit when creating. H ids are assigned automatically. Use H1, H2… for observe, confirm, refute, defer, remediation or assess of an open hypothesis.',
      ),
    evidence: z
      .string()
      .regex(/^E[1-9]\d*$/)
      .optional()
      .describe('For observe only. Use an actual E id from a completed read.'),
    observations: z
      .array(
        z
          .object({
            evidence: z.string().regex(/^E[1-9]\d*$/),
            text: z.string().trim().min(1).max(400),
          })
          .strict(),
      )
      .max(5)
      .optional()
      .describe(
        'For assess only. 1–5 observations to confirm or refute. Use each E id once. Combine facts and historical changes from that read in its text.',
      ),
    verdict: z
      .enum(['confirm', 'refute', 'defer'])
      .optional()
      .describe(
        'For assess. confirm needs supporting evidence. refute needs a contradictory fact. defer for insufficient evidence, giving the missing check in reason. Only defer can omit observations.',
      ),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe(
        'Why the observations support an assess verdict. Also accepted instead of text for confirm/refute/defer.',
      ),
    impact: z
      .string()
      .trim()
      .min(1)
      .max(320)
      .optional()
      .describe(
        'At close/inconclusive only. Observed impact and uncertainty, without inventing scope or duration.',
      ),
    verification: z
      .string()
      .trim()
      .min(1)
      .max(320)
      .optional()
      .describe(
        'At close/inconclusive or remediation. Passive check and measurable success criteria.',
      ),
    rollback: z
      .string()
      .trim()
      .min(1)
      .max(320)
      .optional()
      .describe(
        'For remediation only, with verification. Condition to abort and how the operator would restore the previous state. No commands.',
      ),
    precedent: decisionSchema
      .optional()
      .describe(
        'Only at close when history returned interventions. Pick one M id worth reviewing or "none". In reason cite a matching current E id and contrast that reading with past outcomes, even for none. No actions.',
      ),
    prevention: z
      .string()
      .trim()
      .min(1)
      .max(320)
      .optional()
      .describe('At close/inconclusive only. Specific prevention or monitoring proposal.'),
  })
  .strict();
export type DiagnosisInput = z.infer<typeof diagnosisSchema>;

/** Una herramienta de control. Solo ReactLoop posee el registro y las lecturas originales. */
export const diagnosisTool: ToolDefinition = {
  name: DIAGNOSIS_TOOL,
  description:
    'Track a read-only incident. symptom opens it once. After reads, assess one hypothesis per host (text, check, observations, verdict, reason). Or use hypothesis → observe → confirm/refute/defer. remediation only proposes a reversible plan for a confirmed H (hypothesis, text, verification, rollback). history compares prior cases. review checks timeline, dependencies and gaps. status shows the record. Finish with close or inconclusive and post mortem fields.',
  schema: diagnosisSchema,
  serialized: true,
  async execute() {
    return {
      ok: false,
      error: 'Only the agent loop can record incident evidence.',
      recoverable: false,
    };
  },
};

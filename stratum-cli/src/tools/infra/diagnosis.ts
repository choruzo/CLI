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
    ]),
    text: z
      .string()
      .trim()
      .min(1)
      .max(700)
      .optional()
      .describe(
        'Symptom, testable explanation, interpretation, reason, proposal or conclusion. Required except for status.',
      ),
    check: z
      .enum(EVIDENCE_TOOLS)
      .optional()
      .describe(
        'Required for hypothesis only. Choose the reader that provides the evidence. Reuse an existing read from that tool. For CPU, memory, disks and inodes choose sys_inspect. For connectivity choose net_probe. Reserve exec for missing capabilities.',
      ),
    hypothesis: z
      .string()
      .regex(/^H[1-9]\d*$/)
      .optional()
      .describe(
        'Omit for hypothesis. H ids are assigned automatically. Use H1, H2… for observe, confirm, refute, defer or remediation.',
      ),
    evidence: z
      .string()
      .regex(/^E[1-9]\d*$/)
      .optional()
      .describe('For observe only. Use an actual E id from a completed read.'),
  })
  .strict();
export type DiagnosisInput = z.infer<typeof diagnosisSchema>;

/** Una herramienta de control. Solo ReactLoop posee el registro y las lecturas originales. */
export const diagnosisTool: ToolDefinition = {
  name: DIAGNOSIS_TOOL,
  description:
    'Track an incident. symptom → hypothesis (text and check) → read tools → observe (H and E ids) → confirm or refute. If untested, defer with a reason. remediation only proposes a fix. Use close for a supported cause or inconclusive if uncertain. status returns the full record. Saves a local Markdown report automatically.',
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

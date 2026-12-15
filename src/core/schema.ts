/** Parsed recipe shape (spec/recipe-format.md). Core layer: pure data and validation, no IO. */

export const TOP_LEVEL = new Set(['recipe', 'id', 'rev', 'description', 'harness', 'state', 'nodes', 'asserts', 'out']);
export const NODE_FIELDS = new Set(['id', 'uses', 'tier', 'when', 'after', 'with', 'outputs']);

export type Tier = 'strong' | 'weak' | 'local';

export interface StateField {
  name: string;
  type: string;
  optional: boolean;
  values?: string[];
}

export interface Node {
  id: string;
  uses: string;
  tier?: Tier;
  when?: string;
  after: string[];
  with: Record<string, unknown>;
  outputs: string[];
}

export interface Recipe {
  format: number;
  id: string;
  rev?: number;
  description?: string;
  harness: Record<string, unknown>;
  state: StateField[];
  nodes: Node[];
  asserts: { rubric: string };
  out: Record<string, string>;
}

export interface Problem {
  code: string;
  where: string;
  message: string;
}

export class ValidationError extends Error {
  problems: Problem[];
  constructor(problems: Problem[]) {
    super(problems.map((p) => `${p.where}: ${p.message}`).join('\n'));
    this.problems = problems;
  }
}

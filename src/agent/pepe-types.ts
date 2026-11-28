
export interface PepeConfig {
  readonly threshold: number;
  readonly relevanceCutoff: number;
  readonly minMemoryCount: number;
  readonly cooldownMs: number;
  readonly maxKeptMemories: number;
}
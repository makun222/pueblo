// ============================================================================
// amber-context.ts — Amber 上下文 barrel（公共面）
//
// A-5（§9.2 B）：实现已拆分至 ./context/*，本文件仅 re-export 稳定公共面，
// 以保持既有 deep-import（`.../amber-context.js`）与 index.ts 契约不变。
// 行为零变化（move-only）。
// ============================================================================

export { createRunContext } from './context/run-context.js';
export { createAmberContext, resolveAmberContext } from './context/context-builder.js';
export {
    buildPhaseAgentInput,
    buildPhaseInputFromResolvedContext,
} from './context/phase-input.js';
export type { BuildPhaseAgentInputParams } from './context/phase-input.js';
export type { ResolvedAmberContext } from './context/types.js';

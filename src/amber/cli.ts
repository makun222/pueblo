// ============================================================================
// cli.ts — Amber CLI 入口 barrel（公共面）
//
// A-5（§9.2 B）：实现已拆分至 ./cli/*，本文件仅 re-export 稳定公共面，
// 以保持既有 deep-import（`.../cli.js`）与 index.ts 契约不变。
// 行为零变化（move-only）。
// ============================================================================

export { parseCliArgs, parseMaterialArg } from './cli/args.js';
export { buildAmberRunContext, writePhaseArtifact, amberRun } from './cli/run.js';
export { amberInit } from './cli/init.js';


// `@foliwake/eligibility/reader`: what proves a file eligible at delivery. For now, the coalescing and
// admission of index reads (one gate per process or isolate, one share per handler); the proof itself
// moves in with the walk.
export * from '../work/index.js';

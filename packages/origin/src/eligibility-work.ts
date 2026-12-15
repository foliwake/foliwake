// How much eligibility-index work runs at once, and how requests for the same piece share it. Internal to the
// origin package. Pure: no store and no origin wiring; the reader is passed in.
export {
  INDEX_BYTES_AT_ONCE,
  INDEX_READS_AT_ONCE,
  INDEX_WAIT_MS,
  PIECE_CEILINGS,
  PROCESS_WORK_LIMITS,
  type PieceKind,
  type WorkLimits,
} from './eligibility-work-limits.js';
export {
  SYSTEM_CLOCK,
  createManualClock,
  type CancelTimer,
  type ManualClock,
  type WorkClock,
} from './eligibility-work-clock.js';
export {
  createWorkGate,
  type Admission,
  type Reservation,
  type WorkGate,
  type WorkShare,
  type WorkUsage,
} from './eligibility-work-gate.js';
export {
  createPieceWork,
  type AdmittedRead,
  type IncompleteReason,
  type PieceOutcome,
  type PieceReader,
  type PieceRequest,
  type PieceWork,
  type PieceWorkOptions,
} from './eligibility-work-pieces.js';

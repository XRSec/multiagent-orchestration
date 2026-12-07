/**
 * Purpose: Feature barrel export for Scheduled Routines workbench view, table, card, and pure formatters.
 * Context: Exposes RoutinesView, RoutineTable, RoutineCard, and RoutineFormDialog without breaking existing imports.
 * Exports/Usage: Import RoutinesView and RoutineTable from './features/routines/index.ts'.
 * Prerequisites: ./RoutinesView.tsx, ./RoutineTable.tsx, ./RoutineCard.tsx, ./RoutineFormDialog.tsx, ./routineFormatters.ts.
 */
export { RoutinesView } from './RoutinesView.tsx';
export { RoutineTable, type RoutineTableProps } from './RoutineTable.tsx';
export { RoutineCard, type RoutineCardProps, type RoutineRunFeedback } from './RoutineCard.tsx';
export { RoutineFormDialog, type RoutineFormDialogProps } from './RoutineFormDialog.tsx';
export {
  CRON_PRESETS,
  buildRoutineFormInitial,
  computeIntervalMs,
  formatIntervalMs,
  formatRoutineTime,
  formatScheduleCompact,
  formatScheduleLabel,
  resolveStatusBadge,
  validateRoutineForm,
  type CronPreset,
  type IntervalUnit,
  type RoutineFilter,
  type RoutineFormState,
  type RoutineViewMode,
} from './routineFormatters.ts';

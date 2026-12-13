/**
 * Purpose: Barrel export for @multiagent/web-ui atomic UI primitives.
 * Context: Single entry point for Wave 2+ feature components consuming shared UI kit controls.
 * Exports/Usage: Import Button, Input, Textarea, Dialog, Drawer, Badge, CountBadge, SegmentedControl, Switch, Tooltip.
 * Prerequisites: Component modules under src/components/ui/.
 */
export { Button, type ButtonProps, type ButtonSize, type ButtonVariant } from './Button.tsx';
export { Input, Textarea, type InputProps, type InputSize, type TextareaProps } from './Input.tsx';
export { Dialog, type DialogProps } from './Dialog.tsx';
export { Drawer, type DrawerProps } from './Drawer.tsx';
export {
  Badge,
  CountBadge,
  type BadgeProps,
  type BadgeSize,
  type BadgeTone,
  type CountBadgeProps,
} from './Badge.tsx';
export {
  SegmentedControl,
  type SegmentedControlProps,
  type SegmentedOption,
} from './SegmentedControl.tsx';
export { Switch, type SwitchProps } from './Switch.tsx';
export { Tooltip, type TooltipProps } from './Tooltip.tsx';
export {
  Toast,
  toastStore,
  showToast,
  dismissToast,
  pauseToastAutoDismiss,
  resumeToastAutoDismiss,
  clearAllToasts,
  getToastSnapshot,
  subscribeToastStore,
  type ToastProps,
  type ToastKind,
  type ToastItem,
  type ToastAction,
  type ShowToastInput,
} from './Toast.tsx';
export { ToastContainer } from './ToastContainer.tsx';
export {
  WorkbenchErrorBoundary,
  type WorkbenchErrorBoundaryProps,
} from './WorkbenchErrorBoundary.tsx';

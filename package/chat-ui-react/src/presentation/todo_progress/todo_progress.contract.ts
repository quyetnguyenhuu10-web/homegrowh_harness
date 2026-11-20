/** Declaration-only contract extracted from todo_progress.public.tsx. Runtime APIs remain in their original owner. */

export type TodoProgressTask = {
  id: string;
  title: string;
  detail?: string;
  status: "completed" | "in_progress" | "pending";
};

export type TodoProgressPanelProps = {
  tasks: readonly TodoProgressTask[];
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  onAdvance?: () => void;
  onReset?: () => void;
};

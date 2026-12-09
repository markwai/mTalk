import { DndContext, PointerSensor, closestCenter, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToParentElement } from "@dnd-kit/modifiers";
import { SortableContext, rectSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { UsageAccountRow } from "@t3tools/client-runtime/mtalk/usage/rows";
import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, GripVerticalIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "../../components/ui/button";

export function AccountOrderSection(props: {
  readonly rows: readonly UsageAccountRow[];
  readonly disabled: boolean;
  readonly onMove: (from: number, to: number) => void;
  readonly children: ReactNode;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const keys = props.rows.map((row) => row.key);
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToParentElement]}
      onDragEnd={({ active, over }) => {
        if (!over || active.id === over.id || props.disabled) return;
        const from = keys.indexOf(String(active.id));
        const to = keys.indexOf(String(over.id));
        if (from >= 0 && to >= 0) props.onMove(from, to);
      }}
    >
      <SortableContext items={keys} strategy={rectSortingStrategy}>
        <div className="grid gap-3 lg:grid-cols-2">{props.children}</div>
      </SortableContext>
    </DndContext>
  );
}

export function OrderedAccount(props: {
  readonly row: UsageAccountRow;
  readonly index: number;
  readonly count: number;
  readonly canEdit: boolean;
  readonly disabled: boolean;
  readonly onMove: (from: number, to: number) => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: props.row.key, disabled: !props.canEdit || props.disabled });
  const name = [props.row.name, props.row.secondaryLabel].filter(Boolean).join(" · ");
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={isDragging ? "relative z-10 rounded-xl bg-background shadow-md" : undefined}
    >
      {props.canEdit ? (
        <div className="flex items-center justify-end gap-1 pb-1">
          <span
            ref={setActivatorNodeRef}
            {...listeners}
            aria-hidden
            className={
              props.disabled
                ? "hidden"
                : "flex size-6 cursor-grab touch-none items-center justify-center text-muted-foreground active:cursor-grabbing"
            }
          >
            <GripVerticalIcon className="size-3.5" />
          </span>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-disabled={props.disabled || props.index === 0}
            aria-label={gt`Move ${{ name }} up`}
            onClick={() => {
              if (!props.disabled && props.index > 0) props.onMove(props.index, props.index - 1);
            }}
          >
            <ArrowUpIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-disabled={props.disabled || props.index === props.count - 1}
            aria-label={gt`Move ${{ name }} down`}
            onClick={() => {
              if (!props.disabled && props.index < props.count - 1)
                props.onMove(props.index, props.index + 1);
            }}
          >
            <ArrowDownIcon />
          </Button>
        </div>
      ) : null}
      {props.children}
    </div>
  );
}

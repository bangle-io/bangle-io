import {
  $tableHandle,
  type Command,
  type EditorView,
  type Selection,
  TABLE_HANDLE_ATTR,
  type TableHandle,
} from '@bangle.io/prosemirror-plugins';
import { Button, DropdownMenu } from '@bangle.io/ui-components';
import { useAtomValue } from 'jotai';
import { Ellipsis, EllipsisVertical } from 'lucide-react';
import React, { useState } from 'react';
import type { PmEditorService } from '../pm-editor-service';
import { useEditorCoreServices } from '../use-editor-core-services';
import { TableMenuItems } from './table-menu';
import {
  FLOATING_INITIAL_STYLE,
  useFloatingPosition,
} from './use-floating-position';

const handleAttrs = { [TABLE_HANDLE_ATTR]: '' };

export function TableHandles({ editorName }: { editorName: string }) {
  const handles = useAtomValue($tableHandle);
  const { editorEngine } = useEditorCoreServices();
  const view = editorEngine.getEditor(editorName);
  const target = view && handles.get(view);
  if (!view || !target) {
    return null;
  }

  return (
    <>
      <AxisHandle
        axis="row"
        view={view}
        target={target}
        ext={editorEngine.extensions}
      />
      <AxisHandle
        axis="column"
        view={view}
        target={target}
        ext={editorEngine.extensions}
      />
    </>
  );
}

function AxisHandle({
  axis,
  view,
  target,
  ext,
}: {
  axis: 'row' | 'column';
  view: EditorView;
  target: TableHandle;
  ext: PmEditorService['extensions'];
}) {
  const [opened, setOpened] = useState<{
    target: TableHandle;
    previousSelection: Selection;
  }>();
  const isRow = axis === 'row';
  const floatingRef = useFloatingPosition({
    show: true,
    anchorEl: isRow ? target.rowAnchorEl : target.columnAnchorEl,
    placement: isRow ? 'left' : 'top',
    mainAxisOffset: -7,
    allowFlip: false,
  });
  const open = opened?.target === target;
  const run = (command: Command) => {
    const selection = target.selection(axis);
    if (open && selection?.eq(view.state.selection)) {
      command(view.state, view.dispatch, view);
      view.focus();
    }
  };
  const Icon = isRow ? EllipsisVertical : Ellipsis;
  return (
    <div {...handleAttrs} ref={floatingRef} style={FLOATING_INITIAL_STYLE}>
      <DropdownMenu.DropdownMenu
        open={open}
        onOpenChange={(next, { reason }) => {
          if (next) {
            const selection = target.selection(axis);
            if (!selection) return;
            setOpened({ target, previousSelection: view.state.selection });
            view.dispatch(view.state.tr.setSelection(selection));
            return;
          }
          if (
            reason === 'escape-key' &&
            opened?.target === target &&
            target.selection(axis)?.eq(view.state.selection)
          ) {
            view.dispatch(view.state.tr.setSelection(opened.previousSelection));
          }
          setOpened(undefined);
        }}
      >
        <DropdownMenu.DropdownMenuTrigger
          render={
            <Button
              aria-label={
                isRow
                  ? t.app.editor.tableHandle.rowOptions
                  : t.app.editor.tableHandle.columnOptions
              }
              className={isRow ? 'h-5 w-[14px]' : 'h-[14px] w-5'}
              onPointerLeave={(event) => {
                const next = event.relatedTarget;
                if (
                  !open &&
                  !(
                    next instanceof Element &&
                    (view.dom.contains(next) ||
                      next.closest(`[${TABLE_HANDLE_ATTR}]`))
                  )
                ) {
                  target.dismiss();
                }
              }}
              size="icon-xs"
              variant="outline"
              type="button"
            >
              <Icon className="size-3" />
            </Button>
          }
        />
        <DropdownMenu.DropdownMenuContent
          {...handleAttrs}
          align="start"
          className="w-auto"
          finalFocus={() => {
            if (!view.isDestroyed) view.focus();
            return false;
          }}
        >
          {open && (
            <TableMenuItems
              ext={ext}
              state={view.state}
              run={run}
              scope={axis}
            />
          )}
        </DropdownMenu.DropdownMenuContent>
      </DropdownMenu.DropdownMenu>
    </div>
  );
}

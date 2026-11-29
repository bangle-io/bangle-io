import {
  $tableHandle,
  type Command,
  type EditorState,
  TABLE_HANDLE_ATTR,
  type TableCellAlign,
  type TableHandleState,
} from '@bangle.io/prosemirror-plugins';
import { Button, cn, DropdownMenu } from '@bangle.io/ui-components';
import { useAtomValue } from 'jotai';
import { GripHorizontal, GripVertical } from 'lucide-react';
import React, { useReducer, useState } from 'react';
import type { PmEditorService } from '../pm-editor-service';
import { useEditorCoreServices } from '../use-editor-core-services';
import {
  FLOATING_INITIAL_STYLE,
  useFloatingPosition,
} from './use-floating-position';

type EditorView = NonNullable<ReturnType<PmEditorService['getEditor']>>;
type Extensions = PmEditorService['extensions'];
type HandleKind = 'row' | 'column';

// Handles straddle the table border: half of the grip overlaps the cell.
const HANDLE_THICKNESS_PX = 14;
const HANDLE_ATTRS = { [TABLE_HANDLE_ATTR]: '' };

/**
 * Row and column grips for the table cell under the pointer. Clicking a grip
 * selects that row or column and opens a menu of row- or column-scoped
 * actions. All document changes go through table extension commands.
 */
export function TableHandles({ editorName }: { editorName: string }) {
  const handles = useAtomValue($tableHandle);
  const { editorEngine } = useEditorCoreServices();
  // While a grip's menu is open, freeze its target so the menu does not jump
  // away as the pointer moves over other cells or out of the editor.
  const [open, setOpen] = useState<
    { kind: HandleKind; target: TableHandleState } | undefined
  >();

  const editorView = editorEngine.getEditor(editorName);
  if (!editorView) {
    return null;
  }
  const live = handles.get(editorView);
  const targetFor = (kind: HandleKind) =>
    open ? (open.kind === kind ? open.target : undefined) : live;

  const renderHandle = (kind: HandleKind) => {
    const target = targetFor(kind);
    if (!target) {
      return null;
    }
    return (
      <TableHandle
        editorView={editorView}
        ext={editorEngine.extensions}
        key={`${kind}:${target.tablePos}:${kind === 'row' ? target.rowIndex : target.columnIndex}`}
        kind={kind}
        onOpenChange={(isOpen) =>
          setOpen(isOpen ? { kind, target } : undefined)
        }
        target={target}
      />
    );
  };

  return (
    <>
      {renderHandle('row')}
      {renderHandle('column')}
    </>
  );
}

function TableHandle({
  editorView,
  ext,
  kind,
  target,
  onOpenChange,
}: {
  editorView: EditorView;
  ext: Extensions;
  kind: HandleKind;
  target: TableHandleState;
  onOpenChange: (open: boolean) => void;
}) {
  const isRow = kind === 'row';
  const anchorEl = isRow ? target.rowAnchorEl : target.columnAnchorEl;
  const floatingRef = useFloatingPosition({
    show: true,
    anchorEl,
    placement: isRow ? 'left' : 'top',
    mainAxisOffset: -HANDLE_THICKNESS_PX / 2,
    allowFlip: false,
  });

  const select: Command = isRow
    ? ext.table.command.selectRow(target.tablePos, target.rowIndex)
    : ext.table.command.selectColumn(target.tablePos, target.columnIndex);

  // The state the menu's actions will run against: the current document with
  // this handle's row or column selected.
  const selectedState = (): EditorState | undefined => {
    let next: EditorState | undefined;
    select(editorView.state, (tr) => {
      next = editorView.state.apply(tr);
    });
    return next;
  };

  const can = (command: Command) => {
    const state = selectedState();
    return state ? command(state) : false;
  };

  // Editor state is not React state; re-render after a command so menu items
  // that stay open (the alignment radio group) reflect the new document.
  const [, rerender] = useReducer((count: number) => count + 1, 0);

  const run = (command: Command) => {
    if (select(editorView.state, editorView.dispatch)) {
      command(editorView.state, editorView.dispatch, editorView);
    }
    editorView.focus();
    rerender();
  };

  const hideOnLeave = (event: React.PointerEvent) => {
    const next = event.relatedTarget;
    if (
      next instanceof Node &&
      (editorView.dom.contains(next) ||
        (next instanceof Element && next.closest(`[${TABLE_HANDLE_ATTR}]`)))
    ) {
      return;
    }
    ext.tableMenu.command.clearTableHandle()(
      editorView.state,
      editorView.dispatch,
    );
  };

  const label = isRow
    ? t.app.editor.tableHandle.rowOptions
    : t.app.editor.tableHandle.columnOptions;
  const Icon = isRow ? GripVertical : GripHorizontal;
  const state = selectedState();
  const align: TableCellAlign | 'none' =
    (state && ext.table.query.activeTableCell(state)?.align) ?? 'none';

  return (
    <div {...HANDLE_ATTRS} ref={floatingRef} style={FLOATING_INITIAL_STYLE}>
      <DropdownMenu.DropdownMenu
        onOpenChange={(isOpen) => {
          if (isOpen) {
            // Highlight the row/column the menu acts on.
            select(editorView.state, editorView.dispatch);
          }
          onOpenChange(isOpen);
        }}
      >
        <DropdownMenu.DropdownMenuTrigger
          render={
            <Button
              aria-label={label}
              className={cn(
                'rounded-sm text-muted-foreground shadow-xs',
                isRow ? 'h-5 w-[14px]' : 'h-[14px] w-5',
              )}
              onPointerLeave={hideOnLeave}
              size="icon-xs"
              type="button"
              variant="outline"
            >
              <Icon className="size-3" />
            </Button>
          }
        />
        <DropdownMenu.DropdownMenuContent
          {...HANDLE_ATTRS}
          align="start"
          className="w-auto"
          finalFocus={() => {
            editorView.focus();
            return false;
          }}
        >
          {isRow ? (
            <>
              <DropdownMenu.DropdownMenuItem
                disabled={!can(ext.table.command.addRowAbove)}
                onClick={() => run(ext.table.command.addRowAbove)}
              >
                {t.app.editor.tableMenu.addRowAbove}
              </DropdownMenu.DropdownMenuItem>
              <DropdownMenu.DropdownMenuItem
                onClick={() => run(ext.table.command.addRowBelow)}
              >
                {t.app.editor.tableMenu.addRowBelow}
              </DropdownMenu.DropdownMenuItem>
              <DropdownMenu.DropdownMenuSeparator />
              <DropdownMenu.DropdownMenuItem
                className="text-destructive focus:text-destructive"
                disabled={!can(ext.table.command.deleteRow)}
                onClick={() => run(ext.table.command.deleteRow)}
              >
                {t.app.editor.tableMenu.deleteRow}
              </DropdownMenu.DropdownMenuItem>
            </>
          ) : (
            <>
              <DropdownMenu.DropdownMenuItem
                onClick={() => run(ext.table.command.addColumnLeft)}
              >
                {t.app.editor.tableMenu.addColumnLeft}
              </DropdownMenu.DropdownMenuItem>
              <DropdownMenu.DropdownMenuItem
                onClick={() => run(ext.table.command.addColumnRight)}
              >
                {t.app.editor.tableMenu.addColumnRight}
              </DropdownMenu.DropdownMenuItem>
              <DropdownMenu.DropdownMenuSeparator />
              <DropdownMenu.DropdownMenuLabel>
                {t.app.editor.tableMenu.alignColumn}
              </DropdownMenu.DropdownMenuLabel>
              <DropdownMenu.DropdownMenuRadioGroup
                onValueChange={(value) => {
                  run(
                    ext.table.command.setColumnAlign(
                      value === 'left' ||
                        value === 'center' ||
                        value === 'right'
                        ? value
                        : null,
                    ),
                  );
                }}
                value={align}
              >
                <DropdownMenu.DropdownMenuRadioItem value="none">
                  {t.app.editor.tableMenu.alignNone}
                </DropdownMenu.DropdownMenuRadioItem>
                <DropdownMenu.DropdownMenuRadioItem value="left">
                  {t.app.editor.tableMenu.alignLeft}
                </DropdownMenu.DropdownMenuRadioItem>
                <DropdownMenu.DropdownMenuRadioItem value="center">
                  {t.app.editor.tableMenu.alignCenter}
                </DropdownMenu.DropdownMenuRadioItem>
                <DropdownMenu.DropdownMenuRadioItem value="right">
                  {t.app.editor.tableMenu.alignRight}
                </DropdownMenu.DropdownMenuRadioItem>
              </DropdownMenu.DropdownMenuRadioGroup>
              <DropdownMenu.DropdownMenuSeparator />
              <DropdownMenu.DropdownMenuItem
                className="text-destructive focus:text-destructive"
                disabled={!can(ext.table.command.deleteColumn)}
                onClick={() => run(ext.table.command.deleteColumn)}
              >
                {t.app.editor.tableMenu.deleteColumn}
              </DropdownMenu.DropdownMenuItem>
            </>
          )}
        </DropdownMenu.DropdownMenuContent>
      </DropdownMenu.DropdownMenu>
    </div>
  );
}

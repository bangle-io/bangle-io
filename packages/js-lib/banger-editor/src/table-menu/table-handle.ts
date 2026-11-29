import {
  type Command,
  cellAround,
  type EditorState,
  type EditorView,
  Plugin,
  PluginKey,
  TableMap,
} from '../pm';
import { store } from '../store';

/** The cell under the pointer, identified by its table and grid position. */
export type TableHandleTarget = {
  // Start position of the table node.
  tablePos: number;
  rowIndex: number;
  columnIndex: number;
};

export type TableHandleState = TableHandleTarget & {
  // DOM of the first cell in the hovered row; row handles sit on its left edge.
  rowAnchorEl: () => HTMLElement | null;
  // DOM of the header cell in the hovered column; column handles sit on its
  // top edge.
  columnAnchorEl: () => HTMLElement | null;
};

type TableHandleStates = ReadonlyMap<EditorView, TableHandleState>;

const tableHandleKey = new PluginKey<TableHandleTarget | undefined>(
  'table-handle',
);

type TableHandleMeta = { type: 'set'; target: TableHandleTarget | undefined };

// Handle state is keyed by view because every editor shares the application
// store.
const $internalTableHandle = store.atom<TableHandleStates>(new Map());

export const $tableHandle = store.atom((get) => get($internalTableHandle));

/**
 * Data attribute for elements rendered as part of the table handle UI. Moving
 * the pointer from the editor onto such an element keeps the handles visible.
 */
export const TABLE_HANDLE_ATTR = 'data-table-handle';

function sameTarget(
  a: TableHandleTarget | undefined,
  b: TableHandleTarget | undefined,
) {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.tablePos === b.tablePos &&
      a.rowIndex === b.rowIndex &&
      a.columnIndex === b.columnIndex)
  );
}

function tableNodeAt(state: EditorState, pos: number) {
  const node = state.doc.nodeAt(pos);
  return node?.type.spec.tableRole === 'table' ? node : undefined;
}

/**
 * Returns the target only if it still points at an in-range cell of a table
 * in `state`, so stale hover state never resolves to the wrong node.
 */
function validTarget(
  state: EditorState,
  target: TableHandleTarget | undefined,
): TableHandleTarget | undefined {
  if (!target) {
    return undefined;
  }
  const table = tableNodeAt(state, target.tablePos);
  if (!table) {
    return undefined;
  }
  const map = TableMap.get(table);
  if (target.rowIndex >= map.height || target.columnIndex >= map.width) {
    return undefined;
  }
  return target;
}

/** Finds the table cell at a DOM element inside the editor. */
function tableHandleTargetFromDOM(
  view: EditorView,
  element: Element | null,
): TableHandleTarget | undefined {
  const cellDom = element?.closest('td, th');
  if (!cellDom || !view.dom.contains(cellDom)) {
    return undefined;
  }
  let pos: number;
  try {
    pos = view.posAtDOM(cellDom, 0);
  } catch {
    return undefined;
  }
  const $cell = cellAround(view.state.doc.resolve(pos));
  if (!$cell) {
    return undefined;
  }
  const tableStart = $cell.start(-1);
  const table = $cell.node(-1);
  const rect = TableMap.get(table).findCell($cell.pos - tableStart);
  return {
    tablePos: tableStart - 1,
    rowIndex: rect.top,
    columnIndex: rect.left,
  };
}

function setTableHandleForView(
  state: EditorState,
  view: EditorView,
  value: TableHandleState | undefined,
) {
  const current = store.get(state, $internalTableHandle);
  if (value === undefined && !current.has(view)) {
    return;
  }
  const next = new Map(current);
  if (value) {
    next.set(view, value);
  } else {
    next.delete(view);
  }
  store.set(state, $internalTableHandle, next);
}

function cellDomAt(
  view: EditorView,
  tablePos: number,
  row: number,
  column: number,
): HTMLElement | null {
  const table = tableNodeAt(view.state, tablePos);
  if (!table) {
    return null;
  }
  const map = TableMap.get(table);
  if (row >= map.height || column >= map.width) {
    return null;
  }
  const dom = view.nodeDOM(tablePos + 1 + map.positionAt(row, column, table));
  return dom instanceof HTMLElement ? dom : null;
}

function setTarget(target: TableHandleTarget | undefined): Command {
  return (state, dispatch) => {
    if (sameTarget(tableHandleKey.getState(state), target)) {
      return false;
    }
    dispatch?.(
      state.tr
        .setMeta(tableHandleKey, {
          type: 'set',
          target,
        } satisfies TableHandleMeta)
        .setMeta('addToHistory', false),
    );
    return true;
  };
}

/** Hides the row/column handles (e.g. when the pointer leaves the handle UI). */
export function clearTableHandle(): Command {
  return setTarget(undefined);
}

/** Points the row/column handles at a cell; mainly for tests and keyboard UI. */
export function setTableHandleTarget(target: TableHandleTarget): Command {
  return (state, dispatch) => {
    const valid = validTarget(state, target);
    if (!valid) {
      return false;
    }
    return setTarget(valid)(state, dispatch);
  };
}

/**
 * Tracks the table cell under the pointer and publishes the row and column
 * it belongs to, so React can render row/column handles next to it. The
 * target is plugin state so it is remapped through document changes and
 * dropped once its table, row, or column no longer exists.
 */
export function tableHandlePlugin() {
  return new Plugin<TableHandleTarget | undefined>({
    key: tableHandleKey,
    state: {
      init: () => undefined,
      apply(tr, target, _oldState, newState) {
        const meta = tr.getMeta(tableHandleKey) as TableHandleMeta | undefined;
        if (meta?.type === 'set') {
          return validTarget(newState, meta.target);
        }
        if (!target || !tr.docChanged) {
          return target;
        }
        const mapped = tr.mapping.mapResult(target.tablePos, 1);
        if (mapped.deleted) {
          return undefined;
        }
        return validTarget(newState, { ...target, tablePos: mapped.pos });
      },
    },
    props: {
      handleDOMEvents: {
        mousemove(view, event) {
          if (!view.editable) {
            return false;
          }
          const element = event.target instanceof Element ? event.target : null;
          setTarget(tableHandleTargetFromDOM(view, element))(
            view.state,
            view.dispatch,
          );
          return false;
        },
        mouseleave(view, event) {
          const next = event.relatedTarget;
          if (
            next instanceof Element &&
            next.closest(`[${TABLE_HANDLE_ATTR}]`)
          ) {
            return false;
          }
          clearTableHandle()(view.state, view.dispatch);
          return false;
        },
      },
    },
    view(view) {
      const clearOwnedState = () =>
        setTableHandleForView(view.state, view, undefined);

      let published: TableHandleTarget | undefined;

      const sync = () => {
        const target = view.editable
          ? tableHandleKey.getState(view.state)
          : undefined;
        if (!target) {
          published = undefined;
          clearOwnedState();
          return;
        }
        if (
          sameTarget(published, target) &&
          store.get(view.state, $internalTableHandle).has(view)
        ) {
          return;
        }
        published = target;
        const { tablePos, rowIndex, columnIndex } = target;
        setTableHandleForView(view.state, view, {
          ...target,
          rowAnchorEl: () => cellDomAt(view, tablePos, rowIndex, 0),
          columnAnchorEl: () => cellDomAt(view, tablePos, 0, columnIndex),
        });
      };

      sync();

      return {
        update: sync,
        destroy: clearOwnedState,
      };
    },
  });
}

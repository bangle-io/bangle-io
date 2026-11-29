import { CellSelection, cellAround, type EditorView, Plugin } from '../pm';
import { store } from '../store';

export const TABLE_HANDLE_ATTR = 'data-table-handle';

export type TableHandle = {
  cell: HTMLTableCellElement;
  rowAnchorEl: () => HTMLTableCellElement;
  columnAnchorEl: () => HTMLTableCellElement;
  selection: (axis: 'row' | 'column') => CellSelection | undefined;
  dismiss: () => void;
};

const $handles = store.atom<ReadonlyMap<EditorView, TableHandle>>(new Map());
export const $tableHandle = store.atom((get) => get($handles));

function publish(view: EditorView, handle?: TableHandle) {
  const current = store.get(view.state, $handles);
  if (!handle && !current.has(view)) {
    return;
  }
  const next = new Map(current);
  if (handle) {
    next.set(view, handle);
  } else {
    next.delete(view);
  }
  store.set(view.state, $handles, next);
}

/** Hover is local UI state. Discard it whenever the document changes. */
export function tableHandlePlugin() {
  return new Plugin({
    props: {
      handleDOMEvents: {
        mousemove(view, event) {
          const cell =
            event.target instanceof Element
              ? event.target.closest('td, th')
              : null;
          if (
            !view.editable ||
            !(cell instanceof HTMLTableCellElement) ||
            !view.dom.contains(cell)
          ) {
            publish(view);
            return false;
          }
          if (store.get(view.state, $handles).get(view)?.cell === cell) {
            return false;
          }
          // Markdown tables have one header and no spanning cells.
          const row = cell.parentElement;
          const rowAnchor =
            row instanceof HTMLTableRowElement ? row.cells[0] : null;
          const columnAnchor =
            cell.closest('table')?.rows[0]?.cells[cell.cellIndex];
          const doc = view.state.doc;
          const $cell = cellAround(doc.resolve(view.posAtDOM(cell, 0)));
          if (!rowAnchor || !columnAnchor || !$cell) {
            publish(view);
            return false;
          }
          publish(view, {
            cell,
            rowAnchorEl: () => rowAnchor,
            columnAnchorEl: () => columnAnchor,
            selection: (axis) => {
              if (
                view.isDestroyed ||
                !view.editable ||
                view.state.doc !== doc ||
                store.get(view.state, $handles).get(view)?.cell !== cell ||
                !view.dom.contains(cell)
              ) {
                return undefined;
              }
              return axis === 'row'
                ? CellSelection.rowSelection($cell)
                : CellSelection.colSelection($cell);
            },
            dismiss: () => publish(view),
          });
          return false;
        },
        mouseleave(view, event) {
          if (
            !(
              event.relatedTarget instanceof Element &&
              event.relatedTarget.closest(`[${TABLE_HANDLE_ATTR}]`)
            )
          ) {
            publish(view);
          }
          return false;
        },
      },
    },
    view(view) {
      return {
        update(view, previous) {
          if (!view.editable || view.state.doc !== previous.doc) {
            publish(view);
          }
        },
        destroy: () => publish(view),
      };
    },
  });
}

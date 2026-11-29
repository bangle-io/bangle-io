// @vitest-environment jsdom

import { createStore } from 'jotai';
import { afterEach, describe, expect, it } from 'vitest';
import { setupBase } from '../../base';
import { collection } from '../../common';
import { setupParagraph } from '../../paragraph';
import { CellSelection } from '../../pm';
import { store as editorStore } from '../../store';
import { setupTable } from '../../table';
import { createBangerEditorTestSetup } from '../../test-helpers';
import { setupTableMenu, TABLE_HANDLE_ATTR } from '../index';

const table = setupTable();
const tableMenu = setupTableMenu();

function createSetup() {
  return createBangerEditorTestSetup({
    extensions: [
      collection({
        id: 'test-store',
        plugin: { store: editorStore.storePlugin(createStore()) },
      }),
      setupBase(),
      setupParagraph(),
      table,
      tableMenu,
    ],
    builderAliases: {
      doc: { nodeType: 'doc' },
      p: { nodeType: 'paragraph' },
      codeBlock: { nodeType: 'paragraph' },
      table: { nodeType: 'table' },
      row: { nodeType: 'table_row' },
      th: { nodeType: 'table_header' },
      td: { nodeType: 'table_cell' },
    },
  });
}

let setup = createSetup();

afterEach(() => {
  setup.cleanup();
  setup = createSetup();
});

function builders() {
  return {
    doc: setup.nodeBuilder('doc'),
    p: setup.nodeBuilder('p'),
    tableNode: setup.nodeBuilder('table'),
    row: setup.nodeBuilder('row'),
    th: setup.nodeBuilder('th'),
    td: setup.nodeBuilder('td'),
  };
}

function threeByTwo() {
  const { doc, p, tableNode, row, th, td } = builders();
  return doc(
    p('intro<cursor>'),
    tableNode(
      row(th('h1'), th('h2')),
      row(td('a1'), td('a2')),
      row(td('b1'), td('b2')),
    ),
  );
}

function handleState(editor: ReturnType<typeof setup.createEditor>) {
  return editorStore
    .get(editor.view.state, tableMenu.$tableHandle)
    .get(editor.view);
}

function tablePosOf(editor: ReturnType<typeof setup.createEditor>) {
  let found = -1;
  editor.view.state.doc.forEach((node, offset) => {
    if (node.type.name === 'table') {
      found = offset;
    }
  });
  return found;
}

function rowTexts(editor: ReturnType<typeof setup.createEditor>) {
  const tableNode = editor.view.state.doc.nodeAt(tablePosOf(editor));
  const rows: string[][] = [];
  tableNode?.forEach((row) => {
    const cells: string[] = [];
    row.forEach((cell) => {
      cells.push(cell.textContent);
    });
    rows.push(cells);
  });
  return rows;
}

describe('table handle target', () => {
  it('is hidden until a cell is targeted', () => {
    const editor = setup.createEditor(threeByTwo());
    expect(handleState(editor)).toBeUndefined();
  });

  it('publishes the targeted row and column with DOM anchors for both', () => {
    const editor = setup.createEditor(threeByTwo());
    const tablePos = tablePosOf(editor);

    expect(
      tableMenu.command.setTableHandleTarget({
        tablePos,
        rowIndex: 2,
        columnIndex: 1,
      })(editor.view.state, editor.view.dispatch),
    ).toBe(true);

    const state = handleState(editor);
    expect(state).toMatchObject({ tablePos, rowIndex: 2, columnIndex: 1 });
    // Row grips anchor to the row's first cell, column grips to the header.
    expect(state?.rowAnchorEl()?.textContent).toBe('b1');
    expect(state?.columnAnchorEl()?.textContent).toBe('h2');
  });

  it('rejects targets outside the table grid', () => {
    const editor = setup.createEditor(threeByTwo());
    const tablePos = tablePosOf(editor);
    expect(
      tableMenu.command.setTableHandleTarget({
        tablePos,
        rowIndex: 3,
        columnIndex: 0,
      })(editor.view.state, editor.view.dispatch),
    ).toBe(false);
    expect(
      tableMenu.command.setTableHandleTarget({
        tablePos: 0,
        rowIndex: 0,
        columnIndex: 0,
      })(editor.view.state, editor.view.dispatch),
    ).toBe(false);
    expect(handleState(editor)).toBeUndefined();
  });

  it('follows the table when content is inserted before it', () => {
    const editor = setup.createEditor(threeByTwo());
    const tablePos = tablePosOf(editor);
    tableMenu.command.setTableHandleTarget({
      tablePos,
      rowIndex: 1,
      columnIndex: 0,
    })(editor.view.state, editor.view.dispatch);

    editor.view.dispatch(editor.view.state.tr.insertText('more ', 1));

    expect(handleState(editor)).toMatchObject({
      tablePos: tablePos + 5,
      rowIndex: 1,
    });
    expect(handleState(editor)?.rowAnchorEl()?.textContent).toBe('a1');
  });

  it('is dropped when its row no longer exists', () => {
    const editor = setup.createEditor(threeByTwo());
    const tablePos = tablePosOf(editor);
    tableMenu.command.setTableHandleTarget({
      tablePos,
      rowIndex: 2,
      columnIndex: 0,
    })(editor.view.state, editor.view.dispatch);

    table.command.selectRow(tablePos, 2)(
      editor.view.state,
      editor.view.dispatch,
    );
    table.command.deleteRow(editor.view.state, editor.view.dispatch);

    expect(rowTexts(editor)).toEqual([
      ['h1', 'h2'],
      ['a1', 'a2'],
    ]);
    expect(handleState(editor)).toBeUndefined();
  });

  it('is dropped when its table is deleted', () => {
    const editor = setup.createEditor(threeByTwo());
    const tablePos = tablePosOf(editor);
    tableMenu.command.setTableHandleTarget({
      tablePos,
      rowIndex: 0,
      columnIndex: 0,
    })(editor.view.state, editor.view.dispatch);

    table.command.selectRow(tablePos, 0)(
      editor.view.state,
      editor.view.dispatch,
    );
    table.command.deleteTable(editor.view.state, editor.view.dispatch);

    expect(tablePosOf(editor)).toBe(-1);
    expect(handleState(editor)).toBeUndefined();
  });

  it('clears on request and does not touch history', () => {
    const editor = setup.createEditor(threeByTwo());
    const tablePos = tablePosOf(editor);
    tableMenu.command.setTableHandleTarget({
      tablePos,
      rowIndex: 0,
      columnIndex: 1,
    })(editor.view.state, editor.view.dispatch);
    const docBefore = editor.view.state.doc;

    expect(
      tableMenu.command.clearTableHandle()(
        editor.view.state,
        editor.view.dispatch,
      ),
    ).toBe(true);
    expect(handleState(editor)).toBeUndefined();
    expect(editor.view.state.doc).toBe(docBefore);
    // Clearing an already hidden handle is a no-op.
    expect(tableMenu.command.clearTableHandle()(editor.view.state)).toBe(false);
  });

  it('targets the hovered cell on mousemove and clears outside tables', () => {
    const editor = setup.createEditor(threeByTwo());
    const cell = [...editor.view.dom.querySelectorAll('td')].find(
      (node) => node.textContent === 'a2',
    );
    if (!cell) {
      throw new Error('cell not rendered');
    }

    cell.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    expect(handleState(editor)).toMatchObject({
      tablePos: tablePosOf(editor),
      rowIndex: 1,
      columnIndex: 1,
    });

    const paragraph = editor.view.dom.querySelector('p');
    paragraph?.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    expect(handleState(editor)).toBeUndefined();
  });

  it('stays visible when the pointer moves onto the handle UI', () => {
    const editor = setup.createEditor(threeByTwo());
    tableMenu.command.setTableHandleTarget({
      tablePos: tablePosOf(editor),
      rowIndex: 1,
      columnIndex: 0,
    })(editor.view.state, editor.view.dispatch);

    const handle = document.createElement('div');
    handle.setAttribute(TABLE_HANDLE_ATTR, '');
    document.body.append(handle);
    editor.view.dom.dispatchEvent(
      new MouseEvent('mouseleave', { relatedTarget: handle }),
    );
    expect(handleState(editor)).toBeDefined();

    editor.view.dom.dispatchEvent(
      new MouseEvent('mouseleave', { relatedTarget: document.body }),
    );
    expect(handleState(editor)).toBeUndefined();
    handle.remove();
  });
});

describe('row and column selection', () => {
  it('selects a whole row as a cell selection', () => {
    const editor = setup.createEditor(threeByTwo());
    const tablePos = tablePosOf(editor);

    expect(
      table.command.selectRow(tablePos, 1)(
        editor.view.state,
        editor.view.dispatch,
      ),
    ).toBe(true);

    const selection = editor.view.state.selection;
    expect(selection).toBeInstanceOf(CellSelection);
    expect(
      selection instanceof CellSelection && selection.isRowSelection(),
    ).toBe(true);
    const texts: string[] = [];
    if (selection instanceof CellSelection) {
      selection.forEachCell((cell) => {
        texts.push(cell.textContent);
      });
    }
    expect(texts).toEqual(['a1', 'a2']);
  });

  it('selects a whole column as a cell selection', () => {
    const editor = setup.createEditor(threeByTwo());
    table.command.selectColumn(tablePosOf(editor), 1)(
      editor.view.state,
      editor.view.dispatch,
    );

    const selection = editor.view.state.selection;
    expect(
      selection instanceof CellSelection && selection.isColSelection(),
    ).toBe(true);
    const texts: string[] = [];
    if (selection instanceof CellSelection) {
      selection.forEachCell((cell) => {
        texts.push(cell.textContent);
      });
    }
    expect(texts).toEqual(['h2', 'a2', 'b2']);
  });

  it('refuses stale or non-table targets', () => {
    const editor = setup.createEditor(threeByTwo());
    const tablePos = tablePosOf(editor);
    expect(table.command.selectRow(tablePos, 3)(editor.view.state)).toBe(false);
    expect(table.command.selectColumn(tablePos, 2)(editor.view.state)).toBe(
      false,
    );
    expect(table.command.selectRow(0, 0)(editor.view.state)).toBe(false);
  });

  it('row-scoped commands act on the selected row', () => {
    const editor = setup.createEditor(threeByTwo());
    const tablePos = tablePosOf(editor);

    table.command.selectRow(tablePos, 1)(
      editor.view.state,
      editor.view.dispatch,
    );
    table.command.addRowAbove(editor.view.state, editor.view.dispatch);
    expect(rowTexts(editor)).toEqual([
      ['h1', 'h2'],
      ['', ''],
      ['a1', 'a2'],
      ['b1', 'b2'],
    ]);

    // Nothing can be inserted above the header row.
    table.command.selectRow(tablePos, 0)(
      editor.view.state,
      editor.view.dispatch,
    );
    expect(table.command.addRowAbove(editor.view.state)).toBe(false);
  });

  it('column-scoped commands act on the selected column', () => {
    const editor = setup.createEditor(threeByTwo());
    const tablePos = tablePosOf(editor);

    table.command.selectColumn(tablePos, 0)(
      editor.view.state,
      editor.view.dispatch,
    );
    table.command.setColumnAlign('right')(
      editor.view.state,
      editor.view.dispatch,
    );
    table.command.deleteColumn(editor.view.state, editor.view.dispatch);

    expect(rowTexts(editor)).toEqual([['h2'], ['a2'], ['b2']]);
    const remaining = editor.view.state.doc.nodeAt(tablePosOf(editor));
    expect(remaining?.child(0).child(0).attrs.align).toBeNull();
  });
});

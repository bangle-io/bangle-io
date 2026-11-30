import { expect, type Page, test } from '@playwright/test';
import { expandFileTreeFolder, getEditorLocator } from './common';

/**
 * Exercises the NativeFS external-change refresh pipeline end to end:
 * FileSystemObserver → safe live content updates, plus page-return
 * revalidation for structural file-tree changes.
 *
 * The directory picker is stubbed to return an OPFS-backed directory, which
 * behaves like a picked local directory (granted permissions, observer
 * support) but works headless. "External" edits are writes made directly
 * through OPFS handles, bypassing the app's storage layer exactly like a sync
 * tool writing to disk would.
 */

const WORKSPACE_DIR = 'sync-notes';

test.beforeEach(async ({ page }) => {
  await page.addInitScript((workspaceDir) => {
    (
      window as Window & {
        showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>;
      }
    ).showDirectoryPicker = async () => {
      const root = await navigator.storage.getDirectory();
      return root.getDirectoryHandle(workspaceDir, { create: true });
    };
  }, WORKSPACE_DIR);
});

async function externallyWriteFile(
  page: Page,
  relativePath: string,
  content: string,
) {
  await page.evaluate(
    async ({ workspaceDir, relativePath, content }) => {
      const root = await navigator.storage.getDirectory();
      let dir = await root.getDirectoryHandle(workspaceDir, { create: true });
      const segments = relativePath.split('/');
      for (const segment of segments.slice(0, -1)) {
        dir = await dir.getDirectoryHandle(segment, { create: true });
      }
      const fileName = segments[segments.length - 1];
      if (!fileName) {
        throw new Error(`Invalid path: ${relativePath}`);
      }
      const fileHandle = await dir.getFileHandle(fileName, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(content);
      await writable.close();
    },
    { workspaceDir: WORKSPACE_DIR, relativePath, content },
  );
}

async function externallyDeleteFile(page: Page, relativePath: string) {
  await page.evaluate(
    async ({ workspaceDir, relativePath }) => {
      const root = await navigator.storage.getDirectory();
      let dir = await root.getDirectoryHandle(workspaceDir);
      const segments = relativePath.split('/');
      for (const segment of segments.slice(0, -1)) {
        dir = await dir.getDirectoryHandle(segment);
      }
      const fileName = segments.at(-1);
      if (!fileName) {
        throw new Error(`Invalid path: ${relativePath}`);
      }
      await dir.removeEntry(fileName);
    },
    { workspaceDir: WORKSPACE_DIR, relativePath },
  );
}

/** Models the durable copy-then-delete rename used by sync tools and fallbacks. */
async function externallyRenameFile(
  page: Page,
  oldFileName: string,
  newFileName: string,
) {
  await page.evaluate(
    async ({ workspaceDir, oldFileName, newFileName }) => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(workspaceDir);
      const oldHandle = await dir.getFileHandle(oldFileName);
      const oldFile = await oldHandle.getFile();
      const newHandle = await dir.getFileHandle(newFileName, { create: true });
      const writable = await newHandle.createWritable();
      await writable.write(oldFile);
      await writable.close();
      await dir.removeEntry(oldFileName);
    },
    { workspaceDir: WORKSPACE_DIR, oldFileName, newFileName },
  );
}

async function holdFailingSaves(page: Page, fileName: string) {
  return page.evaluateHandle(
    async ({ workspaceDir, fileName }) => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(workspaceDir);
      const handle = await dir.getFileHandle(fileName);
      const prototype = Object.getPrototypeOf(handle) as {
        createWritable: FileSystemFileHandle['createWritable'];
      };
      const originalCreateWritable = prototype.createWritable;
      // The save queue only reports a failure once there are no newer edits
      // behind it. Hold the first write until the full phrase has been typed.
      let finishTyping!: () => void;
      const typed = new Promise<void>((resolve) => {
        finishTyping = resolve;
      });
      prototype.createWritable = async function createWritable(
        this: FileSystemFileHandle,
        options?: FileSystemCreateWritableOptions,
      ) {
        if (this.name === fileName) {
          await typed;
          throw new DOMException('Forced save failure', 'NotAllowedError');
        }
        return originalCreateWritable.call(this, options);
      };
      return {
        finishTyping,
        restoreWrites: () => {
          prototype.createWritable = originalCreateWritable;
        },
      };
    },
    { workspaceDir: WORKSPACE_DIR, fileName },
  );
}

async function createNativeFsWorkspace(page: Page) {
  await page.goto('/');
  if (await page.getByRole('dialog').isVisible()) {
    await page.keyboard.press('Escape');
  }
  await page.getByRole('button', { name: 'Create Workspace' }).click();
  await page
    .getByRole('radio', {
      name: 'Native File System Save workspace data in native file system',
    })
    .click();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Pick Directory' }).click();
  await expect(page.getByText(WORKSPACE_DIR)).toBeVisible();
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(
    page.getByRole('heading', { name: WORKSPACE_DIR }),
  ).toBeVisible();
}

/**
 * Simulates the user leaving the tab and coming back: the page-lifecycle
 * stream sees hidden → visible, which the app treats as a page return and
 * uses to revalidate Native FS workspaces.
 */
async function simulateLeaveAndReturn(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

/** Simulates switching to another app window and focusing Bangle again. */
async function simulateWindowRefocus(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'hasFocus', {
      configurable: true,
      value: () => false,
    });
    window.dispatchEvent(new Event('blur'));
  });
  await page.evaluate(() => {
    Object.defineProperty(document, 'hasFocus', {
      configurable: true,
      value: () => true,
    });
    window.dispatchEvent(new Event('focus'));
    Reflect.deleteProperty(document, 'hasFocus');
  });
}

test('external content stays live while structural changes reconcile on ordinary refocus', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'NativeFS workspaces are Chromium-only',
  );

  await createNativeFsWorkspace(page);

  const observerSupported = await page.evaluate(
    () =>
      typeof (globalThis as { FileSystemObserver?: unknown })
        .FileSystemObserver === 'function',
  );
  test.skip(
    !observerSupported,
    'FileSystemObserver is unavailable in this Chromium build',
  );

  // Seed one app-owned note so a later byte update can prove that the live
  // observer pipeline is running independently of structural tree refreshes.
  await page.getByRole('button', { name: 'New Note' }).click();
  await page.getByLabel('Note name').fill('local-note');
  await page.getByRole('button', { name: 'Create' }).click();
  const editor = getEditorLocator(page, {});
  await expect(editor).toBeVisible();

  const explorer = page.getByTestId('bangle-file-explorer');

  // A new external path is a structural change. The experimental observer
  // cannot distinguish it from an intermediate app rename, so it must not
  // mutate the tree immediately.
  await externallyWriteFile(
    page,
    'external-note.md',
    '# External Note\n\nsynced from another device\n',
  );

  // An update to an existing path remains live. Waiting for it gives us a
  // deterministic observer barrier before asserting that the earlier create
  // was deliberately deferred rather than merely slow.
  await externallyWriteFile(
    page,
    'local-note.md',
    '# Local Note\n\nupdated outside the app\n',
  );
  await expect(editor).toContainText('updated outside the app');
  await expect(
    explorer.getByRole('treeitem', { name: /external-note/ }),
  ).toHaveCount(0);

  // Switching back from another app window performs the authoritative
  // structural re-list even though the Bangle tab stayed visible throughout.
  await simulateWindowRefocus(page);
  await expect(
    explorer.getByRole('treeitem', { name: /external-note/ }),
  ).toBeVisible();

  // A rename-like copy/delete is also structural. Updating the still-open
  // local note afterwards is an observer barrier: once its new bytes are in
  // the editor, the earlier structural records have reached the app but must
  // not have exposed either half of the rename in the tree.
  await externallyRenameFile(page, 'external-note.md', 'renamed-note.md');
  await externallyWriteFile(
    page,
    'local-note.md',
    '# Local Note\n\nrename observer barrier\n',
  );
  await expect(editor).toContainText('rename observer barrier');
  await expect(
    explorer.getByRole('treeitem', { name: /external-note/ }),
  ).toBeVisible();
  await expect(
    explorer.getByRole('treeitem', { name: /renamed-note/ }),
  ).toHaveCount(0);

  await simulateWindowRefocus(page);
  await expect(
    explorer.getByRole('treeitem', { name: /external-note/ }),
  ).toHaveCount(0);
  await expect(
    explorer.getByRole('treeitem', { name: /renamed-note/ }),
  ).toBeVisible();

  // Open the externally renamed note...
  await explorer.getByRole('treeitem', { name: /renamed-note/ }).click();
  await expect(getEditorLocator(page, {})).toContainText(
    'synced from another device',
  );

  // ...and edit it externally again: the open, unmodified editor refreshes
  // to the new disk content instead of showing a stale note.
  await externallyWriteFile(
    page,
    'renamed-note.md',
    '# External Note\n\nupdated by the sync tool\n',
  );
  await expect(getEditorLocator(page, {})).toContainText(
    'updated by the sync tool',
  );

  // Return to the local note, then delete the renamed note externally. A
  // second content barrier proves the disappeared record was observed while
  // the stale tree entry remains deliberately mounted.
  await explorer.getByRole('treeitem', { name: /local-note/ }).click();
  await expect(editor).toContainText('rename observer barrier');
  await externallyDeleteFile(page, 'renamed-note.md');
  await externallyWriteFile(
    page,
    'local-note.md',
    '# Local Note\n\ndelete observer barrier\n',
  );
  await expect(editor).toContainText('delete observer barrier');
  await expect(
    explorer.getByRole('treeitem', { name: /renamed-note/ }),
  ).toBeVisible();

  await simulateWindowRefocus(page);
  await expect(
    explorer.getByRole('treeitem', { name: /renamed-note/ }),
  ).toHaveCount(0);
  await expect(editor).toContainText('delete observer barrier');
});

test('a byte-identical watcher update cannot normalize a locally saved note', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'NativeFS workspaces are Chromium-only',
  );

  await createNativeFsWorkspace(page);
  const observerSupported = await page.evaluate(
    () =>
      typeof (globalThis as { FileSystemObserver?: unknown })
        .FileSystemObserver === 'function',
  );
  test.skip(
    !observerSupported,
    'FileSystemObserver is unavailable in this Chromium build',
  );

  await page.getByRole('button', { name: 'New Note' }).click();
  await page.getByLabel('Note name').fill('self-write-echo');
  await page.getByRole('button', { name: 'Create' }).click();
  const editor = getEditorLocator(page, {});
  await expect(editor).toBeVisible();

  await editor.click();
  await page.keyboard.insertText('xyz   ');
  await expect
    .poll(async () => {
      return page.evaluate(async (workspaceDir) => {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle(workspaceDir);
        const handle = await dir.getFileHandle('self-write-echo.md');
        return (await handle.getFile()).text();
      }, WORKSPACE_DIR);
    })
    .toBe('xyz   ');

  // First establish a visible conflict. Its later dismissal is the
  // user-observable completion signal for the exact-content reconciliation;
  // unrelated services reading the same file cannot satisfy this barrier.
  await externallyWriteFile(
    page,
    'self-write-echo.md',
    'see the spec\n\n[unused]: https://example.com/spec\n',
  );
  const conflictToast = page.getByText(/self-write-echo\.md changed on disk/);
  await expect(conflictToast).toBeVisible();
  await expect
    .poll(() => editor.evaluate((root) => root.textContent))
    .toBe('xyz   ');

  const editorBefore = await editor.evaluate((root) => {
    const selection = root.ownerDocument.getSelection();
    return {
      html: root.innerHTML,
      anchorOffset: selection?.anchorOffset,
      focusOffset: selection?.focusOffset,
    };
  });

  // OPFS does not report an app write back to its own observer consistently,
  // so repeat the exact saved bytes through a handle outside the app. Chrome
  // reports this record identically to a self-write echo.
  await externallyWriteFile(page, 'self-write-echo.md', 'xyz   ');
  await expect(conflictToast).not.toBeVisible();

  await expect
    .poll(() => editor.evaluate((root) => root.textContent))
    .toBe('xyz   ');
  expect(
    await editor.evaluate((root) => {
      const selection = root.ownerDocument.getSelection();
      return {
        html: root.innerHTML,
        anchorOffset: selection?.anchorOffset,
        focusOffset: selection?.focusOffset,
      };
    }),
  ).toEqual(editorBefore);
});

test('page-return revalidation refreshes external changes when FileSystemObserver is unavailable', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'NativeFS workspaces are Chromium-only',
  );

  // Remove the observer API before the app boots: this is the fallback
  // world (non-Chromium engines, older Chrome) where returning to the page
  // is the ONLY reconciliation with external edits.
  await page.addInitScript(() => {
    delete (globalThis as { FileSystemObserver?: unknown }).FileSystemObserver;
  });

  await createNativeFsWorkspace(page);
  await page.getByRole('button', { name: 'New Note' }).click();
  await page.getByLabel('Note name').fill('watched-note');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(getEditorLocator(page, {})).toBeVisible();

  const explorer = page.getByTestId('bangle-file-explorer');

  // With no observer, an external creation does NOT appear on its own...
  await externallyWriteFile(
    page,
    'external-note.md',
    '# External Note\n\nwritten while the user was away\n',
  );

  // ...but coming back to the tab revalidates the workspace: the tree picks
  // up the new file.
  await simulateLeaveAndReturn(page);
  await expect(
    explorer.getByRole('treeitem', { name: /external-note/ }),
  ).toBeVisible();

  // Same for an open, unmodified note: edit it externally while away, and
  // the return refreshes its content.
  await explorer.getByRole('treeitem', { name: /external-note/ }).click();
  await expect(getEditorLocator(page, {})).toContainText(
    'written while the user was away',
  );
  await externallyWriteFile(
    page,
    'external-note.md',
    '# External Note\n\nedited again while away\n',
  );
  // A real departure starts a new return cycle immediately, even when it
  // follows the prior return by less than the burst-dedupe window.
  await simulateLeaveAndReturn(page);
  await expect(getEditorLocator(page, {})).toContainText(
    'edited again while away',
  );
});

test('a refused external change surfaces a toast whose action loads the disk version in place', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'NativeFS workspaces are Chromium-only',
  );

  await createNativeFsWorkspace(page);
  await page.getByRole('button', { name: 'New Note' }).click();
  await page.getByLabel('Note name').fill('conflict-note');
  await page.getByRole('button', { name: 'Create' }).click();
  const editor = getEditorLocator(page, {});
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.type('local wording of the note');
  // Wait until the edit is durably saved so the external write below is a
  // clean conflict, not a dirty-guard skip.
  await expect
    .poll(async () => {
      return page.evaluate(
        async ({ workspaceDir }) => {
          const root = await navigator.storage.getDirectory();
          const dir = await root.getDirectoryHandle(workspaceDir);
          const handle = await dir.getFileHandle('conflict-note.md');
          const file = await handle.getFile();
          return file.text();
        },
        { workspaceDir: WORKSPACE_DIR },
      );
    })
    .toContain('local wording of the note');

  // The parser consumes an unresolved link reference definition and emits
  // nothing, so auto-applying this would arm the next keystroke to delete a
  // line that is still on disk. The user must learn the editor is now showing
  // older content than disk.
  await externallyWriteFile(
    page,
    'conflict-note.md',
    'see the spec\n\n[unused]: https://example.com/spec\n',
  );

  const conflictToast = page.getByText(/conflict-note\.md changed on disk/);
  await expect(conflictToast).toBeVisible();
  // The editor deliberately kept the current version.
  await expect(editor).toContainText('local wording of the note');

  // The offered recovery replaces only this note's content in place — no
  // app reload that could disturb another editor's unsaved work.
  await page.getByRole('button', { name: 'Load disk version' }).click();
  await expect(editor).toContainText('see the spec');
  await expect(editor).not.toContainText('local wording of the note');
  await expect(conflictToast).not.toBeVisible();
});

type OpeningReadWindow = Window & {
  openingRead?: { captured: boolean; observing: boolean };
  services?: {
    core: {
      editorEngine: {
        abortSignal: AbortSignal;
        getEditorLoadStatus(name: string): { status: string };
      };
      fileSystem: {
        readFileAsText(
          path: string,
          options?: { signal?: AbortSignal },
        ): Promise<string | undefined>;
      };
    };
  };
};

/** Holds the opening snapshot until the app's real observer delivers the external write. */
async function holdOpeningReadUntilChange(page: Page, fileName: string) {
  await page.addInitScript((name) => {
    type ChangeRecord = { type: string; relativePathComponents: string[] };
    type ObserverCallback = (records: ChangeRecord[]) => void;
    const scope = window as typeof window &
      OpeningReadWindow & {
        FileSystemObserver: new (
          callback: ObserverCallback,
        ) => {
          observe(
            handle: FileSystemHandle,
            options: { recursive: boolean },
          ): Promise<void>;
          disconnect(): void;
        };
      };
    const state = { captured: false, observing: false };
    scope.openingRead = state;
    let release!: () => void;
    const delivered = new Promise<void>((resolve) => {
      release = resolve;
    });
    scope.FileSystemObserver = class extends scope.FileSystemObserver {
      constructor(callback: ObserverCallback) {
        super((records) => {
          callback(records);
          if (
            records.some(
              (record) =>
                record.type === 'modified' &&
                record.relativePathComponents.join('/') === name,
            )
          ) {
            release();
          }
        });
      }
      override async observe(
        handle: FileSystemHandle,
        options: { recursive: boolean },
      ) {
        await super.observe(handle, options);
        state.observing = true;
      }
    };
    const read = File.prototype.text;
    File.prototype.text = async function () {
      const text = await read.call(this);
      if (this.name === name && text === '') {
        state.captured = true;
        await delivered;
      }
      return text;
    };
  }, fileName);
}

test('typing during startup reconciliation cannot overwrite the active Native FS note', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'NativeFS workspaces are Chromium-only',
  );

  await createNativeFsWorkspace(page);
  const observerSupported = await page.evaluate(
    () =>
      typeof (globalThis as { FileSystemObserver?: unknown })
        .FileSystemObserver === 'function',
  );
  test.skip(
    !observerSupported,
    'FileSystemObserver is unavailable in this Chromium build',
  );

  await page.getByRole('button', { name: 'New Note' }).click();
  await page.getByLabel('Note name').fill('reflow-note');
  await page.getByRole('button', { name: 'Create' }).click();
  const editor = getEditorLocator(page, {});

  // Reopen the empty file and pin the ordering that otherwise depends on
  // browser scheduling. The editor is still loading when the change arrives.
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await holdOpeningReadUntilChange(page, 'reflow-note.md');
  const noteUrl = new URL(page.url());
  noteUrl.searchParams.set('debug', 'true');
  await page.goto(noteUrl.toString());
  await expect(editor).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => (window as OpeningReadWindow).openingRead))
    .toEqual({ captured: true, observing: true });
  expect(
    await editor.evaluate(
      (node) =>
        (
          window as OpeningReadWindow
        ).services?.core.editorEngine.getEditorLoadStatus(
          node.getAttribute('data-editor-name') ?? '',
        ).status,
    ),
  ).toBe('pending');

  // Hand-wrapped list items are extremely common in real Markdown. They never
  // round-trip byte-for-byte, but parsing keeps every word, so the editor must
  // follow disk instead of going stale behind a conflict notice.
  const markdown =
    '- Standup notes:\n  https://example.com/standup\n- second item\n';
  // Only pause the editor's read. Saves, indexing, and our independent OPFS
  // readback must still be able to finish while the user tries to type.
  const correction = await page.evaluateHandle((path) => {
    const core = (window as OpeningReadWindow).services?.core;
    if (!core) throw new Error('Missing debug services');
    const { fileSystem, editorEngine } = core;
    const read = fileSystem.readFileAsText.bind(fileSystem);
    let started!: () => void;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    fileSystem.readFileAsText = async (wsPath, options) => {
      const content = await read(wsPath, options);
      if (
        content &&
        wsPath === path &&
        options?.signal === editorEngine.abortSignal
      ) {
        started();
        await released;
      }
      return content;
    };
    return { pending, release };
  }, `${WORKSPACE_DIR}:reflow-note.md`);
  const readActiveFile = () =>
    page.evaluate(async (workspaceDir) => {
      const dir = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle(workspaceDir);
      const handle = await dir.getFileHandle('reflow-note.md');
      return Array.from(
        new Uint8Array(await (await handle.getFile()).arrayBuffer()),
      );
    }, WORKSPACE_DIR);

  await externallyWriteFile(page, 'reflow-note.md', markdown);
  await correction.evaluate((gate) => gate.pending);
  await editor.click();
  await page.keyboard.insertText('New text typed into the stale editor');
  expect(await editor.evaluate((node) => node.matches(':read-write'))).toBe(
    false,
  );
  expect(await readActiveFile()).toEqual([...Buffer.from(markdown)]);
  await correction.evaluate((gate) => gate.release());

  await expect(editor).toContainText('Standup notes');
  await expect(editor).toContainText('second item');
  await expect(
    page.getByText(/reflow-note\.md changed on disk/),
  ).not.toBeVisible();
  expect(await readActiveFile()).toEqual([...Buffer.from(markdown)]);
  await editor.getByText('second item', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' with a local edit');
  const saved =
    '- Standup notes: https://example.com/standup\n- second item with a local edit';
  // A concurrent commit can invalidate an OPFS File between getFile and arrayBuffer.
  await expect(async () => {
    expect(await readActiveFile()).toEqual([...Buffer.from(saved)]);
  }).toPass({ timeout: 5_000 });
  await page.reload();
  await expect(editor).toContainText('second item with a local edit');
  await expect(editor).toContainText('Standup notes');
  expect(await readActiveFile()).toEqual([...Buffer.from(saved)]);
});

test('an external write never clobbers unsaved local edits in the open editor', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'NativeFS workspaces are Chromium-only',
  );

  await createNativeFsWorkspace(page);
  const observerSupported = await page.evaluate(
    () =>
      typeof (globalThis as { FileSystemObserver?: unknown })
        .FileSystemObserver === 'function',
  );
  test.skip(
    !observerSupported,
    'FileSystemObserver is unavailable in this Chromium build',
  );

  await page.getByRole('button', { name: 'New Note' }).click();
  await page.getByLabel('Note name').fill('conflict-dirty');
  await page.getByRole('button', { name: 'Create' }).click();
  const editor = getEditorLocator(page, {});
  await expect(editor).toBeVisible();

  // Break saves first so the local edit stays pending: the editor then holds
  // the only copy of the user's wording when the external write arrives.
  const saves = await holdFailingSaves(page, 'conflict-dirty.md');
  await editor.click();
  await page.keyboard.type('local wording that exists nowhere else');
  await saves.evaluate((gate) => gate.finishTyping());
  await expect(page.getByText(/Changes could not be saved/)).toBeVisible();

  // A sync tool overwrites the dirty note, then creates a sentinel file.
  // Structural records wait for page return; the sentinel's later appearance
  // proves the authoritative refresh processed both disk changes, so "the
  // editor did not change" below is a real refusal rather than a race.
  await saves.evaluate((gate) => gate.restoreWrites());
  await externallyWriteFile(
    page,
    'conflict-dirty.md',
    '# External\n\noverwritten by the sync tool\n',
  );
  await externallyWriteFile(page, 'sentinel.md', 'marker\n');
  await simulateLeaveAndReturn(page);
  await expect(
    page
      .getByTestId('bangle-file-explorer')
      .getByRole('treeitem', { name: /sentinel/ }),
  ).toBeVisible();

  // Unsaved edits always win over the external copy...
  await expect(editor).toContainText('local wording that exists nowhere else');
  await expect(editor).not.toContainText('overwritten by the sync tool');
  // ...and refusing must not auto-save the editor over disk either: the
  // sync tool's copy survives until the user resolves the conflict.
  await expect
    .poll(async () => {
      return page.evaluate(
        async ({ workspaceDir }) => {
          const root = await navigator.storage.getDirectory();
          const dir = await root.getDirectoryHandle(workspaceDir);
          const handle = await dir.getFileHandle('conflict-dirty.md');
          const file = await handle.getFile();
          return file.text();
        },
        { workspaceDir: WORKSPACE_DIR },
      );
    })
    .toContain('overwritten by the sync tool');
});

test('an externally deleted note stays mounted while its local save is failed', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'NativeFS workspaces are Chromium-only',
  );

  await createNativeFsWorkspace(page);
  const observerSupported = await page.evaluate(
    () =>
      typeof (globalThis as { FileSystemObserver?: unknown })
        .FileSystemObserver === 'function',
  );
  test.skip(
    !observerSupported,
    'FileSystemObserver is unavailable in this Chromium build',
  );

  await page.getByRole('button', { name: 'New Note' }).click();
  await page.getByLabel('Note name').fill('dirty-note');
  await page.getByRole('button', { name: 'Create' }).click();
  const editor = getEditorLocator(page, {});
  await expect(editor).toBeVisible();

  const saves = await holdFailingSaves(page, 'dirty-note.md');
  await editor.click();
  await page.keyboard.type('local content that has not been saved');
  await saves.evaluate((gate) => gate.finishTyping());
  await expect(page.getByText(/Changes could not be saved/)).toBeVisible();

  await externallyDeleteFile(page, 'dirty-note.md');
  await expect(
    page
      .getByTestId('bangle-file-explorer')
      .getByRole('treeitem', { name: /dirty-note/ }),
  ).toBeVisible();

  // Destructive structural changes are reconciled only at the explicit
  // page-return boundary.
  await simulateLeaveAndReturn(page);
  await expect(
    page
      .getByTestId('bangle-file-explorer')
      .getByRole('treeitem', { name: /dirty-note/ }),
  ).not.toBeVisible();

  // The route is now missing from the file tree, but the failed editor is
  // still the only recoverable copy and must remain available to the user.
  await expect(editor).toBeVisible();
  await expect(editor).toContainText('local content that has not been saved');
});

test('existing empty native folders remain usable across reload and external removal', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'NativeFS workspaces are Chromium-only',
  );
  await createNativeFsWorkspace(page);
  await page.evaluate(async (workspaceDir) => {
    const root = await navigator.storage.getDirectory();
    const workspace = await root.getDirectoryHandle(workspaceDir);
    const todo = await workspace.getDirectoryHandle('todo', { create: true });
    await todo.getDirectoryHandle('inner', { create: true });
    await workspace.getDirectoryHandle('keep-empty', { create: true });
    await workspace.getDirectoryHandle('.hidden', { create: true });
  }, WORKSPACE_DIR);
  await page.reload();

  const explorer = page.getByTestId('bangle-file-explorer');
  const keepEmpty = explorer.getByRole('treeitem', { name: /^keep-empty$/ });
  await expect(keepEmpty).toBeVisible();
  await expect(
    explorer.getByRole('treeitem', { name: /todo.*inner/ }),
  ).toBeVisible();
  await expect(
    explorer.getByRole('treeitem', { name: /^\.hidden$/ }),
  ).toHaveCount(0);
  await explorer.getByRole('button', { name: 'Show Notes Only' }).click();
  await expect(keepEmpty).toBeVisible();

  await keepEmpty.focus();
  await page.keyboard.press('Shift+F10');
  await expect(
    page.getByRole('button', { name: 'Rename', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Delete', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', {
      name: 'Rename or delete folders in your file manager.',
    }),
  ).toBeDisabled();
  await page.getByRole('button', { name: 'New Note Here' }).click();
  await explorer.getByRole('textbox').fill('first.md');
  await page.keyboard.press('Enter');
  const editor = getEditorLocator(page, {});
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await editor.fill('A note created inside an existing empty folder');
  await expect
    .poll(() =>
      page.evaluate(async (workspaceDir) => {
        const root = await navigator.storage.getDirectory();
        const workspace = await root.getDirectoryHandle(workspaceDir);
        const folder = await workspace.getDirectoryHandle('keep-empty');
        const file = await folder.getFileHandle('first.md');
        return (await file.getFile()).text();
      }, WORKSPACE_DIR),
    )
    .toContain('A note created inside an existing empty folder');

  await page.reload();
  await expect(getEditorLocator(page, {})).toContainText(
    'A note created inside an existing empty folder',
  );
  // The destination existed empty before the drag; no placeholder note was
  // needed to reveal it or use it as a durable move target.
  const destination = explorer.getByRole('treeitem', { name: /todo.*inner/ });
  await explorer
    .getByRole('treeitem', { name: /^first\.md$/ })
    .dragTo(destination);
  await expect
    .poll(() =>
      page.evaluate(async (workspaceDir) => {
        const root = await navigator.storage.getDirectory();
        const workspace = await root.getDirectoryHandle(workspaceDir);
        const todo = await workspace.getDirectoryHandle('todo');
        const inner = await todo.getDirectoryHandle('inner');
        try {
          const file = await inner.getFileHandle('first.md');
          return (await file.getFile()).text();
        } catch (error) {
          if (error instanceof DOMException && error.name === 'NotFoundError') {
            return undefined;
          }
          throw error;
        }
      }, WORKSPACE_DIR),
    )
    .toContain('A note created inside an existing empty folder');
  await expect
    .poll(() =>
      page.evaluate(async (workspaceDir) => {
        const root = await navigator.storage.getDirectory();
        const workspace = await root.getDirectoryHandle(workspaceDir);
        const folder = await workspace.getDirectoryHandle('keep-empty');
        const entries: string[] = [];
        for await (const entry of folder.values()) {
          entries.push(entry.name);
        }
        return entries;
      }, WORKSPACE_DIR),
    )
    .toEqual([]);
  await page.reload();
  await expect(getEditorLocator(page, {})).toContainText(
    'A note created inside an existing empty folder',
  );
  await expect(keepEmpty).toBeVisible();

  // Move offers the now-empty source folder, as well as the root and all
  // real ancestor folders. It must not offer the current parent as a no-op.
  await explorer
    .getByRole('treeitem', { name: /^first\.md$/ })
    .click({ button: 'right' });
  await page
    .locator('[data-file-tree-context-menu-root="true"]')
    .getByRole('button', { name: 'Move', exact: true })
    .click();
  const moveDialog = page.getByRole('dialog', { name: 'Move "first"' });
  await expect(
    moveDialog.getByRole('option', { name: 'keep-empty/', exact: true }),
  ).toBeVisible();
  await expect(
    moveDialog.getByRole('option', { name: 'todo/', exact: true }),
  ).toBeVisible();
  await expect(
    moveDialog.getByRole('option', { name: '/', exact: true }),
  ).toBeVisible();
  await expect(
    moveDialog.getByRole('option', { name: 'todo/inner/', exact: true }),
  ).toHaveCount(0);
  await moveDialog
    .getByRole('option', { name: 'keep-empty/', exact: true })
    .click();
  await expect(page).toHaveURL(
    `/ws#route=editor&wsPath=${encodeURIComponent(`${WORKSPACE_DIR}:keep-empty/first.md`)}`,
  );
  await page.reload();
  await expect(getEditorLocator(page, {})).toContainText(
    'A note created inside an existing empty folder',
  );

  await page.evaluate(async (workspaceDir) => {
    const root = await navigator.storage.getDirectory();
    const workspace = await root.getDirectoryHandle(workspaceDir);
    await workspace.removeEntry('todo', { recursive: true });
  }, WORKSPACE_DIR);
  await simulateWindowRefocus(page);
  await expect(
    explorer.getByRole('treeitem', { name: /todo.*inner/ }),
  ).toHaveCount(0);
  await expect(keepEmpty).toBeVisible();
});

test('native folder menus explain unavailable mutations without hiding note actions', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'NativeFS workspaces are Chromium-only',
  );
  await createNativeFsWorkspace(page);
  await externallyWriteFile(
    page,
    'populated/visible.md',
    'Visible note stays on disk',
  );
  await externallyWriteFile(
    page,
    'populated/.hidden.txt',
    'Hidden bytes stay on disk',
  );
  await page.evaluate(async (workspaceDir) => {
    const root = await navigator.storage.getDirectory();
    const workspace = await root.getDirectoryHandle(workspaceDir);
    await workspace.getDirectoryHandle('empty', { create: true });
    const populated = await workspace.getDirectoryHandle('populated');
    await populated.getDirectoryHandle('empty-child', { create: true });
  }, WORKSPACE_DIR);
  await page.reload();
  const explorer = page.getByTestId('bangle-file-explorer');
  for (const name of ['empty', 'populated']) {
    await explorer
      .getByRole('treeitem', { name, exact: true })
      .click({ button: 'right' });
    const menu = page.locator('[data-file-tree-context-menu-root="true"]');
    await expect(
      menu.getByRole('button', { name: 'Rename', exact: true }),
    ).toHaveCount(0);
    await expect(
      menu.getByRole('button', { name: 'Delete', exact: true }),
    ).toHaveCount(0);
    await expect(
      menu.getByRole('button', {
        name: 'Rename or delete folders in your file manager.',
      }),
    ).toBeVisible();
    await expect(
      menu.getByRole('button', {
        name: 'Rename or delete folders in your file manager.',
      }),
    ).toBeDisabled();
    await expect(
      menu.getByRole('button', { name: 'New Note Here' }),
    ).toBeEnabled();
    await page.keyboard.press('Escape');
  }
  await expandFileTreeFolder(page, /^populated$/);
  await explorer
    .getByRole('treeitem', { name: 'visible.md', exact: true })
    .click({ button: 'right' });
  const menu = page.locator('[data-file-tree-context-menu-root="true"]');
  await expect(
    menu.getByRole('button', { name: 'Rename', exact: true }),
  ).toBeEnabled();
  await expect(
    menu.getByRole('button', { name: 'Move', exact: true }),
  ).toBeEnabled();
  await expect(
    menu.getByRole('button', { name: 'Delete', exact: true }),
  ).toBeEnabled();
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(
    page.evaluate(async (workspaceDir) => {
      const root = await navigator.storage.getDirectory();
      const workspace = await root.getDirectoryHandle(workspaceDir);
      const populated = await workspace.getDirectoryHandle('populated');
      const visible = await populated.getFileHandle('visible.md');
      const hidden = await populated.getFileHandle('.hidden.txt');
      const child = await populated.getDirectoryHandle('empty-child');
      return {
        visible: await (await visible.getFile()).text(),
        hidden: await (await hidden.getFile()).text(),
        child: child.name,
      };
    }, WORKSPACE_DIR),
  ).resolves.toEqual({
    visible: 'Visible note stays on disk',
    hidden: 'Hidden bytes stay on disk',
    child: 'empty-child',
  });
});

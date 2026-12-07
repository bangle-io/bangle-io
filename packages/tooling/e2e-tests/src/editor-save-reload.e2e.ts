import { expect, test } from '@playwright/test';
import {
  collapseEditorSelectionAfterText,
  createBrowserWorkspaceAndNote,
  getEditorLocator,
  readStoredMarkdown,
  seedBrowserWorkspaceAndNote,
  waitForEditorFocus,
} from './common';

type DebugServices = {
  core: {
    editorEngine: {
      retryFailedSave: (wsPath: string) => boolean;
    };
    fileSystem: {
      writeFile: (wsPath: string, file: File) => Promise<void>;
    };
    workbenchState: {
      reloadUi: () => void;
    };
  };
};

type DebugWindow = Window &
  typeof globalThis & {
    failPendingWrite?: () => void;
    previousBangleServices?: DebugServices;
    services: DebugServices;
  };

test('protects a pending edit on navigation and saves its exact Markdown on retry', async ({
  page,
}) => {
  const initialMarkdown = '# Meeting notes\n\nDecision';
  const appendedText = ' recorded after review.';
  const editedParagraph = `Decision${appendedText}`;
  const expectedMarkdown = initialMarkdown + appendedText;
  const { workspaceName, noteName, wsPath } = await seedBrowserWorkspaceAndNote(
    page,
    {
      workspaceName: 'editor-save-recovery',
      noteName: 'minutes',
      initialMarkdown,
    },
  );
  const editor = getEditorLocator(page, {});
  const paragraph = editor.locator('p');
  const storedMarkdown = () =>
    readStoredMarkdown(page, workspaceName, noteName);

  async function dismissLeavePrompt() {
    const [dialogType] = await Promise.all([
      page.waitForEvent('dialog', { timeout: 5000 }).then(async (dialog) => {
        await dialog.dismiss();
        return dialog.type();
      }),
      page.evaluate(() => window.location.assign('/')),
    ]);
    expect(dialogType).toBe('beforeunload');
    await expect(paragraph).toHaveText(editedParagraph);
  }

  await page.evaluate((target) => {
    const debugWindow = window as DebugWindow;
    const fs = debugWindow.services.core.fileSystem;
    const writeFile = fs.writeFile;
    fs.writeFile = function (path, file) {
      if (path !== target) {
        return writeFile.call(this, path, file);
      }
      fs.writeFile = writeFile;
      return new Promise<void>((_, reject) => {
        debugWindow.failPendingWrite = () => reject(new Error('Write failed'));
      });
    };
  }, wsPath);

  await paragraph.click();
  await collapseEditorSelectionAfterText(page, 'Decision');
  await page.keyboard.insertText(appendedText);
  const failPendingWrite = await page.waitForFunction(
    () => (window as DebugWindow).failPendingWrite,
  );

  await dismissLeavePrompt();

  await failPendingWrite.evaluate((fail) => fail?.());
  const retry = page.getByRole('button', { name: 'Retry save', exact: true });
  await expect(retry).toBeVisible();
  await dismissLeavePrompt();
  expect(await storedMarkdown()).toBe(initialMarkdown);

  await retry.click();
  await expect.poll(storedMarkdown).toBe(expectedMarkdown);
  await expect(retry).toBeHidden();

  // Playwright accepts beforeunload by default, which would hide a stale guard.
  const reloadDialogs: string[] = [];
  page.on('dialog', async (dialog) => {
    reloadDialogs.push(dialog.type());
    await dialog.accept();
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  expect(reloadDialogs).toEqual([]);
  await expect(
    editor.getByRole('heading', { name: 'Meeting notes' }),
  ).toBeVisible();
  await expect(paragraph).toHaveText(editedParagraph);
  expect(await storedMarkdown()).toBe(expectedMarkdown);
});

test('retrying a failed save after UI reload uses the current service graph', async ({
  page,
}) => {
  const workspaceName = 'editor-save-ui-reload';
  const noteName = 'retained-edit';
  const content = 'Unsaved content retained across the UI service reload';

  await createBrowserWorkspaceAndNote(page, { workspaceName, noteName });

  // The full CI runner serves on 127.0.0.1, where debug globals are disabled
  // unless explicitly requested. Reload the same editor route with the test
  // hook enabled so this regression can replace one storage write and retain
  // the old service graph across the real app reload event.
  const debugUrl = new URL(page.url());
  debugUrl.searchParams.set('debug', 'true');
  await page.goto(debugUrl.toString(), { waitUntil: 'domcontentloaded' });
  await expect
    .poll(() =>
      page.evaluate(() => Boolean((window as Partial<DebugWindow>).services)),
    )
    .toBe(true);

  await page.evaluate(() => {
    const debugWindow = window as DebugWindow;
    debugWindow.services.core.fileSystem.writeFile = async () => {
      throw new Error('Injected write failure before UI reload');
    };
  });

  const editor = getEditorLocator(page, {});
  await editor.click();
  await waitForEditorFocus(page, {});
  await page.keyboard.insertText(content);

  const retrySave = page.getByRole('button', { name: 'Retry save' });
  await expect(retrySave).toBeVisible();

  await page.evaluate(() => {
    const debugWindow = window as DebugWindow;
    debugWindow.previousBangleServices = debugWindow.services;
    debugWindow.services.core.workbenchState.reloadUi();
  });

  await expect
    .poll(() =>
      page.evaluate(() => {
        const debugWindow = window as DebugWindow;
        return debugWindow.services !== debugWindow.previousBangleServices;
      }),
    )
    .toBe(true);
  await expect(editor).toHaveAttribute(
    'data-editor-name',
    new RegExp(`${workspaceName}:${noteName}\\.md`),
  );

  const retriedThroughDisposedGraph = await page.evaluate(
    ({ wsPath }) => {
      const debugWindow = window as DebugWindow;
      return debugWindow.previousBangleServices?.core.editorEngine.retryFailedSave(
        wsPath,
      );
    },
    { wsPath: `${workspaceName}:${noteName}.md` },
  );
  expect(retriedThroughDisposedGraph).toBe(true);

  await expect
    .poll(() => readStoredMarkdown(page, workspaceName, noteName))
    .toContain(content);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(getEditorLocator(page, {})).toContainText(content);
});

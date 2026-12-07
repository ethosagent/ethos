import { execFile } from 'node:child_process';
import * as vscode from 'vscode';
import { chromeStatus, createMissionsClient, escapeCodicons, type RunEthos } from './missions';
import { readEthosConfig, resolveCliPath } from './panel';

// Binds `missions.ts` to VS Code: a status bar item with the personality's mission sentence, and the
// commands Ethos: Answer Mission Question, Pause Mission, Undo Mission Action. Every write is the
// `ethos missions` CLI verb (actor `cli`); the extension adds no write path and no widening.
// LIMITATION: this file imports `vscode`, so no unit test loads it; the logic is in `missions.ts`.

const REFRESH_MS = 60_000;

const run: RunEthos = (args) =>
  new Promise((resolve, reject) => {
    execFile(resolveCliPath(), args, { timeout: 30_000 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
  });

export function registerMissionCommands(context: vscode.ExtensionContext): void {
  const client = createMissionsClient(run);
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  item.command = 'ethos.pauseMission';

  const refresh = async (): Promise<void> => {
    try {
      const config = await readEthosConfig();
      const text = config === null ? null : chromeStatus(await client.list(), config.personality);
      if (text === null) item.hide();
      else {
        item.text = `$(rocket) ${escapeCodicons(text)}`;
        item.tooltip = text;
        item.show();
      }
    } catch {
      item.hide(); // no CLI or missions off: show nothing rather than a stale sentence
    }
  };

  const pickMission = async (): Promise<string | undefined> => {
    const rows = await client.list();
    const picked = await vscode.window.showQuickPick(
      rows.map((r) => ({ label: r.title, description: r.sentence, id: r.id })),
      { placeHolder: 'Mission' },
    );
    return picked?.id;
  };

  const guarded = (fn: () => Promise<void>) => async (): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Ethos: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await refresh();
  };

  context.subscriptions.push(
    item,
    { dispose: () => clearInterval(timer) },
    vscode.commands.registerCommand(
      'ethos.pauseMission',
      guarded(async () => {
        const id = await pickMission();
        if (id !== undefined) await client.pause(id);
      }),
    ),
    vscode.commands.registerCommand(
      'ethos.answerMission',
      guarded(async () => {
        const id = await pickMission();
        if (id === undefined) return;
        const questions = await client.questions(id);
        const q = await vscode.window.showQuickPick(
          questions.map((x) => ({ label: x.text.split('\n')[0] ?? x.id, q: x })),
          { placeHolder: 'Question' },
        );
        if (q === undefined) return;
        // The owner decides on the whole question, not its first line: a modal whose detail is the
        // full text, with each option a button (Escape or the close button cancels).
        const chosen = await vscode.window.showInformationMessage(
          'Mission question',
          { modal: true, detail: q.q.text },
          ...q.q.options,
        );
        const index = chosen === undefined ? -1 : q.q.options.indexOf(chosen);
        if (index >= 0) await client.answer(id, q.q.id, index);
      }),
    ),
    vscode.commands.registerCommand(
      'ethos.undoMission',
      guarded(async () => {
        const id = await pickMission();
        if (id === undefined) return;
        const actionId = await vscode.window.showInputBox({ prompt: 'Action id to undo' });
        if (actionId) await client.undo(id, actionId);
      }),
    ),
  );

  const timer = setInterval(() => void refresh(), REFRESH_MS);
  void refresh();
}

import { recordLifecycle } from './lifecycle';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

// Electron cancels a quit silently when a page vetoes its unload. Before the quit gate, that
// happened after the tray and pet were disposed: the process stayed with no UI (Force Quit only).
const pages = {
  unsaved: `<script>addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = ''; });</script>`,
  // Passes the synthetic check, refuses the real unload: work that became unsaved after the check.
  lateVeto: `<script>addEventListener('beforeunload', e => { if (e.isTrusted) { e.preventDefault(); e.returnValue = ''; } });</script>`,
  hung: `<script>addEventListener('load', () => setTimeout(() => { for (;;) {} }, 500));</script>`,
};
async function launch(page: keyof typeof pages): Promise<{ app: ElectronApplication; exited: Promise<unknown>; done(): Promise<void> }> {
  const server: Server = createServer((_request, response) => { response.setHeader('content-type', 'text/html'); response.end(`<!doctype html><title>Quit fixture</title>${pages[page]}`); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Fixture port missing');
  const profile = mkdtempSync(join(tmpdir(), 'pockymoe-quit-gate-'));
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'DISPLAY', 'XAUTHORITY', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ComSpec', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key]!;
  Object.assign(env, { POCKYMOE_DESKTOP_E2E: '1', POCKYMOE_DESKTOP_USER_DATA: profile, POCKYMOE_DESKTOP_WEB_ORIGIN: `http://127.0.0.1:${address.port}`, POCKYMOE_DESKTOP_RELAY_ORIGIN: `http://127.0.0.1:${address.port}` });
  const app = await electron.launch({ ...(process.env.POCKYMOE_PACKAGED_EXECUTABLE ? { executablePath: process.env.POCKYMOE_PACKAGED_EXECUTABLE, args: [] } : { args: [resolve('.')] }), env });
  const exited = new Promise(done => app.process().once('exit', done));
  await recordLifecycle(app, join(process.env.POCKYMOE_DESKTOP_EVIDENCE || profile, `quit-${page}-${Date.now()}.jsonl`));
  await expect.poll(() => app.evaluate(() => '__pockymoeDesktopTest' in globalThis)).toBe(true);
  await expect.poll(() => app.windows().filter(p => p.url().includes('/pet/')).length).toBe(2);
  await expect.poll(() => app.windows().some(p => p.url().startsWith(`http://127.0.0.1:${address.port}`))).toBe(true);
  const main = app.windows().find(p => p.url().startsWith(`http://127.0.0.1:${address.port}`))!;
  await main.waitForLoadState('load');
  // Chromium honours an unload veto only from a page the user has interacted with.
  if (page !== 'hung') await main.mouse.click(20, 60);
  // Answer the quit confirmation: native dialog on macOS/Linux, the local message window on Windows.
  await app.evaluate(({ dialog }) => {
    const state = globalThis as unknown as { quitAsks: number; quitAnswer: number };
    state.quitAsks = 0; state.quitAnswer = 0;
    dialog.showMessageBox = (async () => { state.quitAsks++; return { response: state.quitAnswer, checkboxChecked: false }; }) as typeof dialog.showMessageBox;
    const { messages, windows } = globalThis.__pockymoeDesktopTest;
    setInterval(() => { for (const window of windows.local.keys()) { const view = !window.isDestroyed() && messages.view(window.id); if (view) { state.quitAsks++; messages.respond(window.id, view.id, state.quitAnswer); } } }, 50).unref();
  });
  return { app, exited, done: async () => { try { app.process().kill('SIGKILL'); } catch { /* already gone */ } await new Promise<void>(done => server.close(() => done())); rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } };
}
const quitFromTray = (app: ElectronApplication, answer: number): Promise<void> => app.evaluate(({ app }, answer) => {
  (globalThis as unknown as { quitAnswer: number }).quitAnswer = answer;
  setTimeout(() => app.quit(), 0); // The tray and Cmd/Ctrl+Q both call app.quit().
}, answer);
const within = (exited: Promise<unknown>, ms: number): Promise<boolean> => Promise.race([exited.then(() => true), new Promise<boolean>(done => setTimeout(() => done(false), ms))]);

test('quit with unsaved work asks; Cancel keeps a working app and Quit exits', async () => {
  const { app, exited, done } = await launch('unsaved');
  try {
    await quitFromTray(app, 0);
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { quitAsks: number }).quitAsks)).toBe(1);
    await new Promise(r => setTimeout(r, 500));
    expect(await app.evaluate(({ BrowserWindow }) => ({
      quitting: globalThis.__pockymoeDesktopTest.windows.quitting,
      tray: !globalThis.__pockymoeDesktopTest.tray.tray.isDestroyed(),
      pets: BrowserWindow.getAllWindows().filter(w => !w.isDestroyed() && w.webContents.getURL().includes('/pet/')).length,
    }))).toEqual({ quitting: false, tray: true, pets: 2 });
    await quitFromTray(app, 1);
    expect(await within(exited, 10_000)).toBe(true);
  } finally { await done(); }
});

test('a confirmed quit is not cancelled by a page that refuses the real unload', async () => {
  const { app, exited, done } = await launch('lateVeto');
  try {
    await quitFromTray(app, 0);
    expect(await within(exited, 10_000)).toBe(true);
  } finally { await done(); }
});

test('quit does not wait for or ask about an unresponsive page', async () => {
  const { app, exited, done } = await launch('hung');
  try {
    await new Promise(r => setTimeout(r, 1000));
    await quitFromTray(app, 0);
    expect(await within(exited, 10_000)).toBe(true);
  } finally { await done(); }
});

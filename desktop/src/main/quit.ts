import type { BrowserWindow } from 'electron';

/**
 * Quit runs in two passes. The first `before-quit` is always cancelled while the
 * app flushes delivered alerts and asks every page whether it holds unsaved work
 * (a synthetic beforeunload). Nothing is torn down in that pass, so keeping the
 * app after the confirmation leaves it fully working. The second pass is the real
 * quit: an unload veto is overridden there, because Electron would otherwise cancel
 * the quit silently after the tray and pet were already disposed, leaving a
 * process with no UI that only Force Quit could end.
 */
export interface QuitGateDeps {
  flush(): Promise<unknown>;
  /** Windows whose page asks to keep unsaved work. Must not reject. */
  refusing(): Promise<BrowserWindow[]>;
  /** Ask the user; true discards the unsaved work. */
  confirm(windows: BrowserWindow[]): Promise<boolean>;
  quit(): void;
  /** Last resort when the confirmed quit does not finish. */
  exit(): void;
  watchdogMs?: number;
}
export class QuitGate {
  private proceeding = false;
  private preparing = false;
  private watchdog?: ReturnType<typeof setTimeout>;
  constructor(private deps: QuitGateDeps) {}
  /** True once the user's quit passed the checks and teardown may start. */
  get quitting(): boolean { return this.proceeding; }
  /** Register with `app.prependListener` so the first pass is cancelled before other listeners run. */
  readonly beforeQuit = (event: { preventDefault(): void }): void => {
    if (this.proceeding) { this.armWatchdog(); return; }
    event.preventDefault();
    if (this.preparing) return;
    this.preparing = true;
    void this.prepare().then(proceed => {
      this.preparing = false;
      if (!proceed) return;
      this.proceeding = true;
      // A quit nested in the dispatch of a prevented one is dropped by Electron
      // (windows close, the process stays): quit on a later turn.
      setImmediate(() => this.deps.quit());
    });
  };
  /** `will-prevent-unload`: the user already chose to quit (and confirmed any unsaved work). */
  readonly overrideUnloadVeto = (event: { preventDefault(): void }): void => {
    if (this.proceeding) event.preventDefault();
  };
  private async prepare(): Promise<boolean> {
    await this.deps.flush().catch(() => undefined);
    // Check pages last, closest to the real unload.
    const refusing = await this.deps.refusing();
    if (!refusing.length) return true;
    try { return await this.deps.confirm(refusing); }
    catch (error) { console.error('Cannot confirm quit', error); return false; }
  }
  private armWatchdog(): void {
    if (this.watchdog) return;
    this.watchdog = setTimeout(() => {
      console.error('Quit did not finish; exiting');
      this.deps.exit();
    }, this.deps.watchdogMs ?? 5000);
  }
}

/**
 * Quit-time unload probe. Unlike the update check, a page that does not answer
 * (hung, navigating, crashed) is not a refusal: Chromium itself drops the unload
 * veto of an unresponsive page, so it must not block or prompt the quit.
 */
export async function refusesUnload(window: BrowserWindow, timeoutMs = 1500): Promise<boolean> {
  if (window.isDestroyed() || window.webContents.isDestroyed() || window.webContents.isCrashed()) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      window.webContents.executeJavaScript(`(() => { const event = new Event('beforeunload', {cancelable:true}); return !window.dispatchEvent(event) || event.defaultPrevented; })()`).then(result => result === true, () => false),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

import type { SessionController } from "../core/session/controller.js";

/** The renderer and the hook share one owner, including during asynchronous resume. */
export class SessionOwner {
  closeFailed = false;
  private switching: Promise<void> | undefined;
  private closing: Promise<void> | undefined;

  constructor(public current: SessionController) {}

  switchTo(load: () => Promise<SessionController>): Promise<void> {
    if (this.closing || this.switching) throw new Error("Session is closing or switching");
    const operation = (async () => {
      const next = await load();
      try {
        await this.current.close();
      } catch (error) {
        this.closeFailed = true;
        // The old controller cannot accept another turn after close was attempted.
        try {
          await next.close();
        } catch (nextError) {
          throw new AggregateError([error, nextError], "Both sessions failed to close");
        }
        throw error;
      }
      if (this.closing) await next.close();
      else this.current = next;
    })();
    this.switching = operation.finally(() => {
      this.switching = undefined;
    });
    return this.switching;
  }

  close(): Promise<void> {
    return (this.closing ??= (async () => {
      const results = await Promise.allSettled([this.current.close(), this.switching]);
      const failed = results.filter((result) => result.status === "rejected");
      if (failed.length) throw failed[0]!.reason;
    })());
  }
}
